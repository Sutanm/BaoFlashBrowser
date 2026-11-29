import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, screen, shell, WebContentsView, webContents } from 'electron'
import { backgroundSmoke as background, hiddenSmoke as hidden } from './automation'
import type { Input, IpcMainInvokeEvent, MenuItemConstructorOptions, NavigationEntry, Rectangle, WebContents } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isWebAddress, placeholderTitle, resolveNavigation, sameDocument } from './address'
import { FlashPresenceCache, detectFlashContent } from './flash-probe'
import { browserChannels, browserFailureText, BOOKMARK_BAR_HEIGHT, TAB_BAR_HEIGHT, TOOLBAR_HEIGHT } from '../shared/browser'
import type { BrowserCommand, BrowserFailureCode, BrowserResult, BrowserSessionPrompt, BrowserState, BrowserTab, TabDropZone } from '../shared/browser'
import { hostOf } from '../shared/engine'
import { isSameSite, siteBoundary } from '../shared/site'
import type { BrowserEngine, EngineSource } from '../shared/engine'
import { HeartbeatMonitor } from './heartbeat'
import type { HeartbeatStats } from './heartbeat'
import { heartbeatChannels } from '../shared/heartbeat'
import { getInternalSession, getPageSession, getShellSession } from './sessions'
import { bindRuffleProtocol } from './ruffle'
import { registerPageView } from './page-views'
import * as engineRules from './engine-rules'
import { addBookmarkData, bookmarkNodes, bookmarksExpanded, clearBookmarksData, clearEngineRulesData, clearHistoryData, clearSessionData, createBookmarkFolderData, historyUrlData, importBookmarksData, moveBookmarkData, queryHistoryData, recordHistoryVisitData, removeBookmarkData, removeHistoryVisitsData, setBookmarksExpanded, setSetting, settings as currentSettings, saveSession, storageStatus, updateBookmarkData, updateHistoryFaviconData, updateHistoryTitleData } from './storage'
import { BOOKMARK_BAR_MODES, BOOKMARK_BAR_ROOT, childrenOf, expandedIds, isBookmarkableAddress, showsBookmarkBar } from '../shared/bookmarks'
import type { BookmarkBarMode } from '../shared/bookmarks'
import { decodeBookmarkFile } from '../shared/bookmark-import'
import { bindInternalProtocol, FAVORITES_URL, HISTORY_URL, internalKindOf, internalTitles, internalUrls, isFavoritesUrl, isHistoryUrl, isInternalUrl, isNewTabUrl, isSettingsUrl, parseInternalAddress, SETTINGS_URL } from './internal-pages'
import type { InternalKind } from './internal-pages'
import { bookmarkBarModeLabels, settingsChannels } from '../shared/settings'
import type { PrewarmMode, SettingsSnapshot } from '../shared/settings'
import { ntpChannels } from '../shared/ntp'
import type { NtpCommand, NtpCommandResult, NtpSnapshot } from '../shared/ntp'
import { favoritesChannels } from '../shared/favorites'
import type { FavoritesCommand, FavoritesCommandResult, FavoritesSnapshot } from '../shared/favorites'
import { historyChannels } from '../shared/history'
import type { HistoryQuery } from '../shared/history'
import { importFlashPlugin } from './flash-plugin'
import { flashLoadedPath, flashStatus } from './plugins'
import { shellThemes, windowPalette } from '../shared/shell-theme'
import type { ShellTheme } from '../shared/shell-theme'
import { overlayChannels } from '../shared/overlay'
import { createShellOverlays } from './shell-overlays'
import type { PageFrame } from './shell-overlays'
import { attachPopupChrome } from './popup-chrome'
import { activityLeases } from './activity-lease'
import { bindDevToolsSupport, togglePageDevTools } from './devtools'
import { tabRegistry } from './tab-registry'
import type { TabLifecycleKind } from './tab-registry'
import { CapabilityCallLog, validateCapabilityCall } from './capability-contract'
import type { CapabilityTabSnapshot, CapabilityWorld } from './capability-contract'
import { DEFAULT_PROFILE_ID, browserCodeFor, capabilityFailureText, isShellRef } from '../shared/capability'
import type { ActionContext, CapabilityAction, CapabilityInvocation } from '../shared/capability'
import { SESSION_VERSION, sessionTabCount } from '../shared/session'
import type { SessionSnapshot, SessionTab, SessionWindow } from '../shared/session'

const windowIcon = process.platform === 'win32'
  ? join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'assets', 'next-icon.ico')
  : undefined

/**
 * 标签（架构 §3 主进程与窗口、页面）。
 *
 * `id` 是**全局**稳定业务 ID：跨窗口移动后不变，因此不能按窗口计数。
 * `host` 指向当前拥有该标签的窗口；事件回调只读取 `host`，跨窗口移动时无需重挂监听。
 * `binding` 是 WebContents 绑定代际，替换或销毁时递增，旧代际的迟到事件据此作废。
 */
/**
 * 一次两阶段引擎切换的候选状态。
 *
 * 准备期间 `tab.view` / `tab.engine` 与账本里的绑定代际全部保持旧值；候选视图先按
 * `binding`（旧代际 + 1）绑定，事件在提交前因账本代际未变而全部作废。
 * 只有 `prepare` 成功且 token 仍是当前尝试时才允许提交；其余情况一律只清理候选。
 */
interface EngineAttempt {
  token: number
  engine: BrowserEngine
  source: EngineSource
  view: WebContentsView
  /** 候选视图将要使用的绑定代际（提交时由 `tabRegistry.commitReserved()` 生效）。 */
  binding: number
  cancelled: boolean
  cancelSignal: Promise<'cancelled'>
  cancel: () => void
}

interface Tab {
  id: number
  /** 休眠（丢弃）时为空：省掉一整个渲染进程，切回时按 lastUrl 重建。 */
  view?: WebContentsView
  // `binding` / `navigation` 代际不在标签上：由 `tabRegistry` 持有（A1-b），镜像字段已删除。
  /**
   * 导航代际：普通导航、重定向与同文档历史更新都会推进（由 	abRegistry.bumpNavigation() 推进）。
   *
   * 为什么它不在标签字段上：引擎切换的准备阶段旧页仍然可交互，用户可以在那时导航；
   * 提交时必须比对代际，否则会把用户刚导航到的页面换回快照里的旧地址（2026-11-26 审计复现）。
   * 代际只有一个权威（	abRegistry），标签上留一份副本迟早不一致。
   */
  error: string
  failedUrl?: string
  notice?: BrowserTab['notice']
  initialTitle: string
  /** 当前引擎；来源由 `sourceOf()` 按当前 URL 与站点规则**派生**，避免跨站导航后留下陈旧值。 */
  engine: BrowserEngine
  manualOverride: boolean
  /** 固定标签：排在最左、只显示站点图标、不显示关闭按钮（架构 §3「标签操作」）。 */
  pinned: boolean
  /** 音频静音状态：存在标签上，引擎切换与崩溃重建后要迁移到新 WebContents。 */
  muted: boolean
  /** 两阶段引擎切换：正在准备的候选视图（提交前 `view`/`engine`/`binding` 仍是旧值）。 */
  engineSwitch?: EngineAttempt
  /**
   * 内部页标记（架构 §3 外壳）：`newtab`（`bao://newtab`）或 `settings`（`bao://settings`）。
   * 两种内部页同会话、不同 origin，因此「设置覆盖新标签页」可以就地导航。
   * 内部页不参与引擎切换/站点规则/下载，也没有页面权限。
   */
  internal?: InternalKind
  /** 休眠状态：视图已销毁，切回时重建。 */
  discarded?: boolean
  // 「保持活跃」不是标签字段：它是 `user` owner 的无期限活动租约（`activityLeases`）。
  // `BrowserState.keepAwake` 由租约现算（见 `keptAwake()`），单一事实源在租约表里。
  /** 休眠时展示用的缓存（视图没了就读不到）。 */
  lastUrl?: string
  lastTitle?: string
  /**
   * 最近一次**请求加载**的地址（`load()` 写入）。
   *
   * 与 `lastUrl`（休眠缓存）分开：文档还没提交时 `getURL()` 是空串，而库里/地址栏需要的
   * 是"用户要去的那个地址"。没有它会出现两个真实故障（2026-11-26）：
   * ① 地址栏回车后立刻被清空（投影 address 为空）→ 看起来"地址栏没反应"；
   * ② 会话投影里出现 `url: ''` 的标签 → `sanitizeSession` 整条丢弃 → 整份载荷被拒
   *   （`INVALID_PARAM`）。它只用于展示与恢复，**不参与加载决策**：`revive()` 仍走
   *   `lastUrl`，导航永远以 `getURL()` 为准。
   */
  requestedUrl?: string
  /**
   * 该标签的第一个文档是网页，但它是从新标签页进来的：在最早一条历史按 Back 时回到
   * `bao://newtab`（Chrome 里 NTP 就是历史第 0 项）。
   *
   * 为什么用标记而不是把 NTP 塞进历史：从新标签页进入网页要换 WebContents（内部会话
   * 永不承载 http(s)，见 `leaveNewTab`），NTP 那条历史项留不下来。标记 + 重建 NTP 视图
   * 是等效的替代，代价是页面状态随 Back 丢失（Forward 重新加载）。
   */
  fromNewTab?: boolean
  /** 从新标签页 Back 回来后，Forward 要重开的网页地址。 */
  newTabForwardUrl?: string
  /**
   * 站点图标（`data:` URL，Chromium 的 `FaviconTabHelper` 往标签图标里塞的那一份）。
   *
   * 只在**这个标签**还在那个站点时才更新：导航走了一半、图标后到，不能把新页面的图标
   * 画成上一个站点的（见 `applyFavicon()`）。
   */
  favicon?: string
  /**
   * 收藏夹横条暂时**按住不收**：刚从新标签页离开、新页面还没提交。
   *
   * 为什么需要它：离开 NTP 要换 WebContents（`leaveNewTab`），而 `internal` 在导航**开始**
   * 那一刻就清了，于是横条会比页面先消失——页面区域先变白、再出现内容，观感是"点了没反应"。
   * Chromium 在 `DidFinishNavigation` 才 `UpdateBookmarkBarState(kTabState)`
   * （`bookmark_bar_controller.cc:218-225`），即**新页面提交时**才收横条；这里用
   * `did-navigate` / 失败 / 停止加载三个一次性事件还原同一语义。
   */
  barHold?: boolean
  /** 进入后台的时刻（毫秒），用于 TTL 判定。 */
  backgroundSince?: number
  host?: TabHost
}

interface TabHost {
  notify(tab: Tab): void
  /** 按事件所属标签处理快捷键：跨窗移交后由新宿主处理（2026-11-23 审计 P1-4）。 */
  shortcut(tab: Tab, input: Input): boolean
  /**
   * 在**当前宿主窗口**开一个新标签（无 features 的 `window.open` / `target=_blank`）。
   *
   * 必须由事件发生时的 `tab.host` 解析，而不是创建视图时捕获的窗口：标签可以跨窗口
   * 移交，旧窗口也可能已经关闭。
   */
  openTab(url: string): void
}

interface WindowController extends TabHost {
  readonly shellUrl: string
  readonly flash: boolean
  snapshot(): BrowserState
  run(event: IpcMainInvokeEvent, command: BrowserCommand): BrowserResult | Promise<BrowserResult>
  readonly overlays: ReturnType<typeof createShellOverlays>
  detachTab(id: number): { tab: Tab; index: number } | undefined
  adoptTab(tab: Tab, index?: number, options?: { wake?: boolean; activate?: boolean }): void
  /** 心跳回执（主进程主动测外壳渲染线程是否还能干活）。 */
  heartbeatPong(seq: number): void
  /** 外壳报来首帧：冷启动结束，之后才按卡顿判据统计。 */
  heartbeatReady(source?: string): void
  /** `mainLag`：同一时段主进程自身事件循环最长卡顿（RTT 里也有它的一份）。 */
  heartbeatStats(): HeartbeatStats & { mainLag: number }
  /** 清空心跳样本（诊断/测试用）。 */
  heartbeatReset(): void
  isEmpty(): boolean
  /** 标签数：拖动期判"最后一个标签不能拖出窗口"（见 `tearOffTab` 的守卫）。 */
  tabCount(): number
  /** 窗口仍可接收标签：未请求关闭、未进入关闭流程、未销毁。 */
  isAlive(): boolean
  /** 按事件所属标签处理快捷键：跨窗移交后由新宿主处理（2026-11-23 审计 P1-4）。 */
  shortcut(tab: Tab, input: Input): boolean
  bounds(): Rectangle
  /** 拖动期跟随：把窗口左上角移到屏幕坐标（整数 DIP）。 */
  moveTo(x: number, y: number): void
  /** 跨窗口移交时新窗口该用的尺寸（DIP，见 `canonicalSize`）。 */
  transferSize(): { width: number; height: number }
  /** 拖动期跟随：临时置顶（松手/取消后复位）。 */
  setTopmost(on: boolean): void
  closeWindow(): void
  /** 设置变化后重绘：标题栏 overlay 重新着色 + 重新投影（主题/默认引擎可能都变了）。 */
  refreshSettings(): void
  /** 设置变化后推给本窗口的内部页（`bao://settings` 用独立通道）。 */
  broadcastSettings(): void
  /** 该 WebContents 是否属于本窗口的标签（含内部页）。 */
  ownsContents(contentsId: number): boolean
  /** 内部设置页的可信判定：本窗口标签 ∧ 主帧 ∧ 文档 URL ∈ bao://settings/*。 */
  internalSender(event: IpcMainInvokeEvent): boolean
  /** 设置页里的「管理收藏夹」入口：打开/切到 `bao://favorites` 单例页。 */
  openFavoritesPage(): void
  /** 打开/切到 `bao://history` 单例页。 */
  openHistoryPage(): void
  /** 内部页读到的设置快照（含解析后的亮/暗）。 */
  internalSnapshot(): SettingsSnapshot
  /** 新标签页的可信判定：本窗口标签 ∧ 主帧 ∧ 文档 URL ∈ bao://newtab/*。 */
  ntpSender(event: IpcMainInvokeEvent): boolean
  /** 新标签页读到的状态（主题 + 设置子集 + 插件可用性）。 */
  ntpSnapshot(): NtpSnapshot
  /** 新标签页的窄命令：打开设置、在本标签导航、切换主题。 */
  runNtp(event: IpcMainInvokeEvent, command: NtpCommand): NtpCommandResult
  /** 收藏夹管理页的可信判定：本窗口标签 ∧ 主帧 ∧ 文档 URL ∈ bao://favorites/*。 */
  favoritesSender(event: IpcMainInvokeEvent): boolean
  /** 历史桥只接受外壳/quick 飞窗/本窗口 `bao://history` 主帧。 */
  historySender(event: IpcMainInvokeEvent): boolean
  /** visit id 由主进程回查 URL，再在前台新标签打开。 */
  openHistoryVisit(id: number): boolean
  /** 管理页读到的状态（全量收藏树 + 站点图标 + 主题 + 存储状态）。 */
  favoritesSnapshot(): FavoritesSnapshot
  /** 管理页的窄命令：打开、新建文件夹、改名、删除、移动、导入、展开状态。 */
  runFavorites(command: FavoritesCommand): FavoritesCommandResult | Promise<FavoritesCommandResult>
  /** 会话数据被用户清除：丢掉仍挂着的崩溃恢复提示（库里已经没有了）。 */
  forgetSessionPrompt(): void
  /** 规则/设置变化后重新投影（引擎来源胶囊要立刻按新规则重算）。 */
  refreshProjection(): void
  /** 收藏夹被整体清除后刷新：外壳投影 + 本窗口管理页的新快照。 */
  refreshBookmarks(): void
  /**
   * 冒烟诊断：每个标签的**实际**视图、绑定代际与未提交候选。
   *
   * 只用于验证「提交/回退/清理」的真实现场；不进入 `BrowserState` 投影，也不经过 IPC。
   */
  debugState(): Array<{
    id: number
    engine: BrowserEngine
    binding: number
    /** 主文档导航代际：断言"哪些事件真的推进了它"（子 frame 不该推进）。 */
    navigation: number
    viewId?: number
    viewAlive: boolean
    pendingEngine?: BrowserEngine
  }>
}

/**
 * 共享进程模式：浮层由外壳 `window.open` 产生并复用外壳的渲染进程。
 *
 * **默认开启**（实测常驻 +114 MB → +6 MB，冷路径端到端 218 ms → 144 ms）；`BAO_OVERLAY_SHARED=0`
 * 可以退回"每个浮层一个渲染进程"的老路径（故障域隔离，用于对照或排查）。
 *
 * 代价与兜底：故障域与事件循环都合并了（崩浮层 = 崩外壳，浮层长任务会卡住工具栏）。
 * 外壳 `render-process-gone` 会重载外壳文档自愈，标签由主进程状态重建。
 * 准入规则：浮层只能是外壳自己的同源文档，导航一律钉死。
 * 见 docs/discussions/2026-11-25-overlay-shared-process-demo.md
 */
const sharedOverlayMode = (): boolean => process.env.BAO_OVERLAY_SHARED !== '0'

/**
 * 预热策略（设置项 `overlay.prewarm`）的**唯一入口**。
 *
 * 为什么不让调用点各自读 `currentSettings().overlayPrewarm`：共享进程模式下
 * "预热"要由外壳文档执行（它才是 `window.open` 的发起者），主进程只回答"准不准"。
 * 策略一旦两处各读一次，就会出现"主进程以为预热了、渲染层却照旧冷开"这种对不上的状态
 * ——`overlay.prewarm=never` 在共享模式下长期被忽略，正是这么来的。
 *
 * `BAO_OVERLAY_PREWARM` 仅供测试/度量强制一档（与 `BAO_OVERLAY_SHARED` 同类）。
 * 只接受开/关两个值：中间档 `auto` 已于 2026-11-26 删除（见 `PREWARM_MODES`）。
 */
function overlayPrewarmPolicy(): PrewarmMode {
  const forced = process.env.BAO_OVERLAY_PREWARM
  if (forced === 'always' || forced === 'never') return forced
  return currentSettings().overlayPrewarm
}

export interface BrowserWindowOptions {
  shellUrl: string
  /** 页面视图启用 PPAPI 插件（架构 §3 引擎）。 */
  flash?: boolean
  /** 未检测到插件时的期望路径（用于界面提示）。 */
  flashHint?: string
  /** 接管一个已存在的标签（跨窗口移动）。 */
  adopt?: Tab
  /** 首个标签打开的地址（命令行参数）。 */
  initialAddress?: string
  /**
   * 崩溃恢复：上次没有正常退出时留下的会话。
   *
   * 传进来只是**挂起**，窗口不会自动恢复——外壳顶部显示提示条，等用户点
   * 「恢复标签页」才真的把标签建出来（Chrome 的「恢复页面」气泡语义）。
   * 未决定之前会话不写盘，否则 800 ms 后的一次自动保存就会把待恢复的会话覆盖掉。
   */
  crashSession?: SessionSnapshot
  /**
   * 启动即恢复的会话：设置项 `session.startup = continue` 时由 `index.ts` 传入。
   *
   * 与 `crashSession` 互斥——这是用户主动选择的「继续上次会话」，不需要再问一次。
   */
  initialSession?: SessionSnapshot
  adoptIndex?: number
  x?: number
  y?: number
  width?: number
  height?: number
  /**
   * 窗口左上角就是给定的 `x`/`y`，只夹尺寸、不再做「别盖住落点」的平移。
   *
   * 拖动期的跟随窗口必须准确定位：`placeWindow` 默认会再往左上挪 120/16，跟随窗口出现
   * 的那一帧就会跳一下，而它此后每帧都按同一个锚点跟手（`moveTo`），这一跳会一直留着。
   */
  anchored?: boolean
}

const TAB_LOAD_FAILED = '页面加载失败'
const TAB_CRASHED = '页面已停止响应，点击重新加载恢复'
/** 撤销关闭的保留条目数（架构 §3「撤销关闭」；只留导航栈，不留进程）。 */
const CLOSED_TAB_LIMIT = 10
/**
 * 两阶段引擎切换：候选视图等待「加载完成」的上限。
 *
 * 这不是成功判据（成功只认 did-finish-load），只是防止页面永远不触发加载事件时
 * 把标签卡在准备态；超时按准备失败处理，旧视图继续可用。
 */
const ENGINE_PREPARE_TIMEOUT_MS = 15_000

type EnginePrepareOutcome =
  | { status: 'prepared' }
  | { status: 'degraded'; url: string }
  | { status: 'failed'; reason: string }

/** 关闭标签时保留的恢复数据：E39 的 `getAllEntries()/restore()` 导航栈，以及引擎。 */
interface ClosedTab {
  entries: NavigationEntry[]
  index: number
  engine: BrowserEngine
  manualOverride: boolean
  /** 内部页也要能撤销关闭（语义同 Chrome：恢复的是同一个页，不是新标签）。 */
  internal?: InternalKind
  /** 从新标签页进入的网页标签：恢复后仍要能按 Back 回 NTP。 */
  fromNewTab?: boolean
  /** 休眠标签没有导航栈：记下地址，撤销关闭时按它重建（而不是开一个空白标签）。 */
  lastUrl?: string
}

const controllers = new Map<number, WindowController>()

/**
 * 统一能力层的调用记录（A1-c）。进程级单例：审计要看的是"整个浏览器发生过什么"，
 * 不是"某个窗口发生过什么"。A5 的审计导出会在这里接。
 */
const capabilityCalls = new CapabilityCallLog()
/** 全局标签 ID 序列：跨窗口唯一（架构 §3「每个标签有稳定业务 ID」）。 */
let nextTabId = 1
let nextNoticeId = 1

/* ------------------------------------------------------------------ *
 * 会话恢复（M2）：每个窗口把自己的标签投影登记到这张表，节流后整份写入业务库。
 *
 * 为什么表在模块级而不是窗口内：会话是**进程级**数据（一次启动的多个窗口要一起写），
 * 而窗口会在退出过程中一个个销毁——表跟着窗口走，最后一个窗口关闭时就写不出完整会话了。
 * ------------------------------------------------------------------ */

/** 写盘节流：标题/加载状态会高频变化，但会话只需"最近的样子"。 */
const SESSION_SAVE_DEBOUNCE_MS = 800

/* ------------------------------------------------------------------ *
 * 站点图标（favicon）缓存
 *
 * 进程级共享：同一个图标地址被多少个窗口/标签用到，都只该抓一次。
 *
 * **两张表的键域是刻意分开的**（2026-11-28 审计 P2）：
 * - `iconByUrl`：键 = **图标 URL**，只用于抓取去重。同一个站点下不同页面可以用不同图标
 *   （`<link rel=icon>` 完全可能指到别处），按 origin 去重会把 A 页的图标画到 B 页上；
 * - `originFavicons`：键 = **站点 origin**，只用于投影给外壳——收藏夹横条/面板拿到的是
 *   "一条书签的地址"，它只会算 origin，所以这张表必须按 origin 存。
 *
 * 旧实现把两者混在一起（用 `undefined` 当"在飞"占位）：一次瞬时失败会在 origin 表里留下
 * 永久 `undefined` 占位，`has()` 之后永远为真 → 该站点的图标再也不会重试。现在
 * **值表只放成功值，失败只清在飞表**，一次网络抖动不会变成永久结论。
 * ------------------------------------------------------------------ */

/** `图标 URL → data URL`（只放成功值）。 */
const iconByUrl = new Map<string, string>()
/** 在飞的图标请求：同一 URL 只发一次，失败即摘除（下一轮还能重试）。 */
const iconInflight = new Map<string, Promise<string | undefined>>()
/**
 * `origin → 图标 data URL`：投影给外壳用（收藏夹横条/面板按书签地址查）。
 *
 * 只保留真的拿到的那些——没图标的站点不进投影，界面就不画占位方块。
 */
const originFavicons = new Map<string, string>()
/** 在飞的**按站点**请求（书签兜底路径：`<origin>/favicon.ico`）。 */
const originInflight = new Map<string, Promise<string | undefined>>()
/** 缓存上限：几百个站点的 data URL 也就几十 KB，超了整表丢掉重来（比 LRU 简单且够用）。 */
const FAVICON_CACHE_LIMIT = 256
/** 图标大小上限：`favicon.ico` 可以到几百 KB，标签上那 16px 不需要。 */
const FAVICON_MAX_BYTES = 64 * 1024
/** 抓取超时：图标是装饰，卡住不能拖累标签。 */
const FAVICON_TIMEOUT_MS = 5_000

/**
 * 按**魔数**认图片类型（不信 `Content-Type`）。
 *
 * 老站点（以及一堆 404 兜底页）把 `favicon.ico` 发成 `text/plain` /
 * `application/octet-stream` / `text/html`：按响应头判断就永远拿不到图标。反过来，
 * 认不出的字节必须丢弃——宁可没有图标，也不要往 `<img>` 里塞 HTML 或半张损坏的位图。
 */
function sniffImageType(bytes: Buffer): string | undefined {
  const ascii = (start: number, end: number): string => bytes.subarray(start, end).toString('latin1')
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && ascii(0, 3) === 'GIF') return 'image/gif'
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 1 || bytes[2] === 2) && bytes[3] === 0) {
    // `.ico`：浏览器认 `image/x-icon`（`image/vnd.microsoft.icon` 同样可以）。
    return 'image/x-icon'
  }
  if (bytes.length >= 2 && ascii(0, 2) === 'BM') return 'image/bmp'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  const head = bytes.subarray(0, 512).toString('utf8').trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return undefined
}

const sessionWindows = new Map<number, SessionWindow>()
let sessionTimer: ReturnType<typeof setTimeout> | undefined
/** 退出中：此时窗口接连关闭，会话按"关闭前的样子"保留，不再逐个窗口删除。 */
let sessionQuitting = false
/**
 * 崩溃会话还没被用户回答（恢复/忽略）时为 true：这期间**不写盘**。
 *
 * 不挂起的话，启动后第一次 `publish()` 的 800 ms 节流写就会用"空白新标签页"覆盖掉
 * 待恢复的会话——提示条还在，内容已经没了。
 */
let sessionHeld = false
/**
 * 崩溃恢复提示「还没被回答」时为 true（模块级，跨窗口）。
 *
 * 为什么不能用窗口内的 `crashSession` 判断：用户可以直接关掉带提示的窗口——那一刻
 * `crashSession` 随窗口销毁，但磁盘上那份待恢复会话**一条都没少**。退出时若据此写
 * `clean`，下次启动就不再提示，随后一次写盘就把原 URL 覆盖没了（2026-11-26 审计）。
 */
let restorePromptPending = false

/** 是否有待恢复会话仍在等用户决定（`index.ts` 的退出标记据此决定写 `pending` 还是 `clean`）。 */
export function sessionRestorePending(): boolean {
  return restorePromptPending
}

function writeSessionNow(): void {
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = undefined
  }
  // 挂起期间一个字节都不写：磁盘上那份崩溃会话是用户接下来可能恢复的唯一来源。
  if (sessionHeld) return
  const snapshot: SessionSnapshot = {
    version: SESSION_VERSION,
    savedAt: Date.now(),
    windows: [...sessionWindows.values()]
  }
  // 没有窗口（例如刚启动就被关闭的自动化窗口）时不写：写入空会话等于把上次的会话清掉。
  if (snapshot.windows.length === 0) return
  // 投影侧已经把「不可恢复的标签」滤掉了（见 `sessionWindowSnapshot()`），所以这里数的
  // 就是**校验后的**数量：与 `writeSession()` 的判据同源，不会出现"有标签但全被拒"。
  const tabCount = snapshot.windows.reduce((total, window) => total + window.tabs.length, 0)
  if (tabCount === 0) {
    /**
     * 本次**没有任何可恢复的标签**（典型：只开着设置页，它不落盘；或唯一那个标签还停在
     * 首帧前的空地址上）。
     *
     * 这里不能"什么都不做"：`writeSession()` 会以「载荷未通过校验」拒绝空投影，磁盘上那份
     * 旧会话原样留下，下次启动就会提示恢复用户早就关掉的标签（2026-11-26 审计）。
     * 正确语义是**清掉**它——「没有可恢复的标签」和「保存失败」必须能区分。
     */
    if (!clearSessionData()) {
      console.error('[session] 会话已空，但旧载荷清除失败；下次启动可能重现已关闭的标签。')
    }
    return
  }
  saveSession(snapshot)
}

/** 登记某个窗口的最新投影，并按节流写盘。 */
function scheduleSessionSave(shellContentsId: number, snapshot: SessionWindow): void {
  sessionWindows.set(shellContentsId, snapshot)
  if (sessionQuitting || sessionHeld || sessionTimer) return
  sessionTimer = setTimeout(() => {
    sessionTimer = undefined
    if (!sessionQuitting) writeSessionNow()
  }, SESSION_SAVE_DEBOUNCE_MS)
  sessionTimer.unref?.()
}

/**
 * 用户已经回答崩溃恢复提示：解除挂起，并把当前状态立刻写回（覆盖掉磁盘上的崩溃会话）。
 *
 * 立即写而不是等节流，是为了让"忽略"真的生效：下次启动不该再提示同一份会话。
 */
function releaseSessionHold(): void {
  if (!sessionHeld) return
  sessionHeld = false
  writeSessionNow()
}

/** 挂起会话写盘（`index.ts` 在把崩溃会话交给窗口之前调用）。 */
export function holdSession(): void {
  sessionHeld = true
  // 挂起要连**排队中的**写盘一起取消，否则刚挂起就被一次迟到的节流写穿透。
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = undefined
  }
}

/**
 * 清除已保存的会话（设置页「数据」分区的分类清理）。
 *
 * 三件事缺一不可：
 * 1. 删库里的会话载荷与退出标记（`clearSessionData`）；
 * 2. 挂起本次运行的会话记录——否则 800 ms 后的一次节流写会把当前标签又写回去，
 *    用户看到"清除了但还在"；
 * 3. 清掉仍挂着的崩溃恢复提示：那份会话在内存里，留着会出现"库里已删、按钮还在"的矛盾。
 *
 * 返回 false 只表示存储不可用或写入失败（UI 据此提示），不影响正在浏览的标签。
 */
export function clearStoredSession(): boolean {
  if (!clearSessionData()) return false
  holdSession()
  for (const controller of controllers.values()) controller.forgetSessionPrompt()
  return true
}

/**
 * 立即写盘并在退出期间冻结会话（`index.ts` 在 `before-quit` 调用）。
 *
 * 冻结是必要的：随后的窗口 `closed` 会逐个到达，若那时仍按"窗口关闭即删除"处理，
 * 最终写出的会话会越来越少，用户重启后只能看到最后关闭的那个窗口。
 */
export function flushSession(): void {
  sessionQuitting = true
  writeSessionNow()
}

function fail(code: BrowserFailureCode): BrowserResult {
  return { ok: false, code, message: browserFailureText[code] }
}


/**
 * 解析 window.open 的 features（归档审计 P2：「弹窗窗口固定 1024×768」）。
 * 支持 width/height/left/top（含 screenx/screeny 别名），并夹到合理范围。
 */
function popupSize(details: { features?: string }): { width: number; height: number; x?: number; y?: number } {
  const features = details.features ?? ''
  const read = (name: string): number | undefined => {
    const match = new RegExp(`${name}\\s*=\\s*(\\d+)`, 'i').exec(features)
    return match ? Number(match[1]) : undefined
  }
  const width = Math.min(Math.max(read('width') ?? 1024, 320), 3840)
  const height = Math.min(Math.max(read('height') ?? 768, 240), 2160)
  const x = read('left') ?? read('screenx') ?? read('x')
  const y = read('top') ?? read('screeny') ?? read('y')
  return { width, height, x, y }
}

// 地址解析、占位标题、同文档判定在 `./address`（纯函数 + 单测）：它们的边界值得被单独钉住，
// 而不是靠 30 个 smoke 文件才发现改错了。

/**
 * 站点近似（M1 用「注册域」的最后两段）。
 *
 * 4399 的启动链跨子域（`news.4399.com` → `my.4399.com`），按源严格比较会误拒；
 * 多段公共后缀（`co.uk` 等）与 IP 字面量的边界情况留待 M2 用 PSL 处理。
 */
function currentTheme(): ShellTheme {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

/** 崩溃或销毁后的 WebContents 上部分读取会抛错，投影一律降级为默认值。 */
function safe<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

/**
 * 每个窗口拥有自己的标签顺序、选中关系与 WebContents。
 * 关闭窗口时只释放该窗口拥有的资源，不触碰其它窗口（架构 §3 主进程与窗口）。
 */
export async function createBrowserWindow(options: BrowserWindowOptions): Promise<WindowController> {
  // 冒烟故障注入点：只在跨窗口接管路径生效（不影响普通启动/弹窗）。
  await injectAdoptFault(options)
  const pageSession = getPageSession()
  // Ruffle 资源协议按页面会话绑定（每个会话一次）。
  bindRuffleProtocol(pageSession)
  // 内部页协议只绑内部会话（幂等）：页面会话里加载 `bao://` 会被直接拒绝。
  // 第三个参数是首帧引导数据：`bao://` 的 HTML 在返回前就带上主题变量与快照，
  // 于是第一帧就是真页面（不再需要 `newtab.html` 里手抄的骨架与配色副本）。
  bindInternalProtocol(getInternalSession(), (kind) => ({
    theme: currentTheme(),
    snapshot: kind === 'settings'
      ? internalSnapshot()
      : kind === 'favorites' ? favoritesSnapshot() : kind === 'history' ? {} : ntpState()
  }))
  const plugins = options.flash === true
  const shellUrl = options.shellUrl
  /**
   * 自动化窗口模式：跑冒烟时不显示或不激活原生窗口。
   *
   * 实测教训（2026-11-23）：`showInactive()` 之后再 `setPosition(-32000)` 不生效——
   * Windows 仍按创建时的默认位置摆放，窗口照旧出现在屏幕上。所以位置必须在
   * `BrowserWindow` 构造时就给定，并且再加一层 `setOpacity(0)`：窗口仍是"可见"状态
   * （渲染/合成不被节流，Ruffle 能出帧），但完全透明；同时跳过任务栏、禁用聚焦，
   * 并挂「被激活就 blur」的守卫。弹出窗口也要走同一套（否则它们照样弹出来）。
   */
  const placement = background
    ? { ...placeWindow(options), x: -32000, y: -32000 }
    : placeWindow(options)
  /**
   * 这个窗口的**规范尺寸**（DIP）：拖动期跟随（`moveTo`）每次都用它兜住 `setBounds`，
   * 跨窗口移交（拖出）时新窗口也用它。
   *
   * 为什么不能读 `bounds()` 现算：非整数缩放（本机 150%）下建窗/移动都要按物理像素取整，
   * 请求 1100×760 读回来是 1104×764 这种事每次都会发生。拿读数当下一次的请求值，就构成
   * 一条"每拖出一次大两个像素"的自增链（真机实测：连拖十次 1100 → 1113）。
   * 所以尺寸只认**请求值**，只有用户真的改了窗口大小才更新（见下面的 `resize` 监听）。
   */
  let canonicalSize = { width: placement.width, height: placement.height }
  /** 上一次下发的跟随位置：同一坐标重复下发既没用，还会把窗口推大。 */
  let dragMoveTarget: { x: number; y: number } | undefined
  const window = new BrowserWindow({
    ...placement,
    // 自动化模式下窗口从**创建那一刻**就是透明且不进任务栏的：避免 show 的瞬间
    // 以 opacity 1 闪一下（实测：仅靠 showInactive 之后设 opacity 仍会短暂出现在屏幕上）。
    ...(background ? { opacity: 0 } : {}),
    ...(hidden || background ? { skipTaskbar: true, focusable: false } : {}),
    minWidth: 520,
    minHeight: 360,
    show: false,
    title: 'BaoFlashBrowser Next',
    icon: windowIcon,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      ...windowPalette[currentTheme()],
      height: TAB_BAR_HEIGHT
    },
    webPreferences: {
      session: getShellSession(),
      preload: join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  })

  const shellContentsId = window.webContents.id

  /**
   * 渲染层是否已经画过第一帧（`ready-to-show`）。
   *
   * 从窗口创建起就记下来：这个事件可能早于也可能晚于 `loadURL` 解析，等到 show 的那一刻
   * 才 `once` 会漏掉"已经画过"的情况，白等 1.5 s 兜底。
   */
  let windowPainted = false
  window.once('ready-to-show', () => { windowPainted = true })
  /**
   * 当前页面视图的位置 + WebContents：飞窗的透明投影边距需要它来做鼠标转发
   * （边距落在视图命中区里，不转发就等于吞掉页面上的点击）。
   */
  const pageFrame = (): PageFrame | undefined => {
    const view = active?.view
    const contents = view?.webContents
    if (!view || !contents || contents.isDestroyed() || view.getVisible() === false) return undefined
    return { contents, bounds: view.getBounds() }
  }
  const overlays = createShellOverlays(window, shellUrl, sameDocument, (input) => (active ? handleShortcut(active, input) : false), currentTheme, () => !hidden && !background, overlayPrewarmPolicy, sharedOverlayMode, pageFrame,
    // 气泡的回答（恢复 / 忽略）走与命令通道**同一对函数**：两条入口一套语义，不另写一份。
    (restore) => { if (restore) restoreCrashSession(); else dismissCrashSession() })
  const tabs: Tab[] = []
  const recentlyClosed: ClosedTab[] = []
  let active: Tab | undefined
  let revision = 0
  /** 两阶段引擎切换的尝试序号：只有当前尝试允许提交。 */
  let engineSequence = 0
  let closing = false
  /** 已经收到 `close`（窗口正在关闭）：此时不能再把标签回挂进来。 */
  let closeRequested = false
  /** 崩溃会话：用户点「恢复」之前一直挂着，不自动建标签。 */
  let crashSession = options.crashSession
  // 有待恢复会话 = 提示待回答（跨窗口；见模块级 `restorePromptPending`）。
  if (crashSession) restorePromptPending = true

  /** 崩溃恢复气泡的投影；没有待决会话时为空（气泡随之消失）。 */
  function sessionPromptOf(): BrowserSessionPrompt | undefined {
    if (!crashSession) return undefined
    const count = sessionTabCount(crashSession)
    if (count === 0) return undefined
    return { tabs: count, savedAt: crashSession.savedAt }
  }

  /** 站点规则决定初始引擎；插件不可用时回退到 Ruffle。 */
  function engineFor(address: string | undefined): { engine: BrowserEngine; source: EngineSource } {
    const resolved = engineRules.resolve(hostOf(address ?? ''))
    if (!plugins && resolved.engine === 'ppapi') return { engine: 'ruffle', source: resolved.source }
    return resolved
  }

  /**
   * 引擎来源**派生**值（架构 §3 引擎）。
   *
   * 2026-11-23 审计 P2：来源原来是存下来的快照，跨站导航时（引擎恰好没变）不会刷新，
   * 界面会显示上一个站点的来源。改成按「是否有手动覆盖 + 当前 URL 是否命中站点规则」
   * 现算，天然不会陈旧。
   */
  function sourceOf(tab: Tab): EngineSource {
    // 内部页没有站点概念：来源恒为默认（工具栏对它隐藏引擎胶囊）。
    if (tab.internal) return 'default'
    if (tab.manualOverride) return 'manual'
    const url = tab.failedUrl ?? tab.lastUrl ?? safe(() => tab.view?.webContents.getURL() ?? '', '')
    return engineRules.resolve(hostOf(url)).source
  }

  /** 用户「保持活跃」租约的显式 ID：同一标签重复标记是续租，不会叠加。 */
  function keepAwakeLeaseId(tab: Tab): string {
    return `keep-awake-${tab.id}`
  }

  /**
   * `BrowserState.keepAwake` 的**唯一来源**：该标签此刻是否持有有效的 `user` 租约。
   *
   * 界面语义不变（右键菜单勾选、标签栏的活跃标记），但数据不再存两份：
   * 用户标记 = `user` owner 的无期限 `preventsDiscard` 租约（架构 §7 规则 3）。
   */
  function keptAwake(tab: Tab): boolean {
    return activityLeases.hasOwner(tab.id, 'user')
  }

  /**
   * 地址栏与会话投影要显示的地址（单一实现，两处共用）。
   *
   * 三个真实约束叠在这里：
   * 1. 文档还没提交（首帧前、DNS 未返回）时 `getURL()` 是**空串** → 用 `requestedUrl`；
   * 2. 已经在一个页面上、又发起了新导航且尚未提交时，`getURL()` 是**旧文档**的地址 →
   *    仍要显示 `requestedUrl`，否则地址栏停在旧地址，看起来"回车没反应"（2026-11-26 实测）；
   * 3. 历史前进/后退不经过 `load()`，所以 `requestedUrl` 会在**提交时**清掉
   *    （见 `did-navigate`）——否则 Back 之后地址栏会一直显示上一次输入的地址。
   *
   * 内部页按 Chrome 的语义：设置页与收藏夹管理页立刻显示自己的 `bao://` 地址，
   * 新标签页不显示地址。
   */
  function displayAddress(tab: Tab, liveUrl: string): string {
    if (tab.failedUrl) return tab.failedUrl
    if (tab.internal === 'settings') return liveUrl || SETTINGS_URL
    if (tab.internal === 'favorites') return liveUrl || FAVORITES_URL
    if (tab.internal === 'history') return liveUrl || HISTORY_URL
    if (tab.internal === 'newtab') return ''
    const requested = tab.requestedUrl && tab.requestedUrl !== liveUrl ? tab.requestedUrl : ''
    return requested || liveUrl || tab.lastUrl || ''
  }

  function describe(tab: Tab): BrowserTab {
    // 休眠标签没有视图：用缓存字段展示（标题/地址），其它能力一律为假。
    if (!tab.view) {
      const address = tab.internal === 'newtab'
        ? ''
        : tab.internal === 'settings'
          ? (tab.lastUrl || SETTINGS_URL)
          : tab.internal === 'favorites'
            ? (tab.lastUrl || FAVORITES_URL)
            : tab.internal === 'history' ? (tab.lastUrl || HISTORY_URL) : (tab.lastUrl ?? '')
      return {
        id: tab.id,
        title: tab.lastTitle || tab.initialTitle,
        address,
        canGoBack: tab.fromNewTab === true,
        canGoForward: false,
        loading: false,
        crashed: false,
        error: tab.error,
        notice: tab.notice,
        engine: tab.engine,
        engineSource: sourceOf(tab),
        pinned: tab.pinned,
        muted: tab.muted,
        internal: tab.internal,
        keepAwake: keptAwake(tab),
        discarded: true,
        favicon: tab.favicon
      }
    }
    const contents = tab.view.webContents
    const destroyed = contents.isDestroyed()
    const crashed = !destroyed && contents.isCrashed()
    let url = ''
    let title = ''
    let canGoBack = false
    let canGoForward = false
    let loading = false
    if (!destroyed) {
      url = safe(() => contents.getURL(), '')
      title = safe(() => contents.getTitle(), '')
      if (!crashed) {
        const historyCanGoBack = safe(() => contents.navigationHistory.canGoBack(), false)
        const historyCanGoForward = safe(() => contents.navigationHistory.canGoForward(), false)
        // 新标签页不在页面视图的历史里（换过 WebContents），用标签标记补齐这一层：
        // 网页标签的最早一条历史再按 Back → 回到 NTP；回到 NTP 后 Forward → 重开那个网页。
        canGoBack = historyCanGoBack || (tab.internal === undefined && tab.fromNewTab === true)
        canGoForward = historyCanGoForward || (tab.internal === 'newtab' && !!tab.newTabForwardUrl)
        loading = safe(() => contents.isLoadingMainFrame(), false)
      }
    }
    // 内部页在首帧加载完成前也要显示自己的地址（Chrome 同样立刻显示 chrome://settings）；
    // 新标签页与 Chrome 一致：地址栏不显示 URL（空串 + 占位文案）。
    const address = displayAddress(tab, url)
    const pin = engineRules.resolve(hostOf(address))
    /**
     * 标题的「占位」判定只认**已提交文档**的地址，不能用 `address`。
     *
     * `displayAddress()` 在导航未提交时给的是**目标地址**，而此刻 Chromium 的临时标题是
     * `loading`（英文占位）——拿目标地址去比判定不出占位，标签栏就会显示一个 `loading`。
     * 用已提交的地址（或休眠前的 `lastUrl`）比较，行为与本次改动之前一致。
     */
    const committed = tab.failedUrl ?? (url || tab.lastUrl || '')
    /**
     * 在途候选（两阶段切换，尚未提交）：界面要看得见「正在切向哪个引擎」——
     * 这一条投影就是「点了有回执」的全部依据，没有它，4 s 等待里界面无从变化。
     *
     * `loading` 在候选存续期间一律为真：`isLoadingMainFrame()` 在主文档提交后就变假，
     * 而这时切换其实还没结束（还在等子帧），标签转圈停了会显得像卡死。
     */
    const pending = tab.engineSwitch
    return {
      id: tab.id,
      // 文档还没给出 <title> 时，Chromium 会把标题当成 URL——直接透出去会让标签栏
      // 闪一下 `bao://settings/`。所以「标题等于地址（忽略结尾斜杠）」或「标题本身就是
      // 内部地址」时回落到建标签时给的初始标题。2026-11-24 实测：内部设置页在页面加载
      // 完成前约 60–200 ms 处于这个状态，且 Chromium 给的占位标题不带结尾斜杠。
      title: committed ? (placeholderTitle(title, committed) ? tab.initialTitle : title) : tab.initialTitle,
      address,
      canGoBack,
      canGoForward,
      loading: pending ? true : loading,
      crashed,
      error: tab.error,
      notice: tab.notice,
      engine: tab.engine,
      pendingEngine: pending?.engine,
      engineSource: sourceOf(tab),
      pinnedEngine: pin.source === 'site-rule' ? pin.engine : undefined,
      pinned: tab.pinned,
      muted: tab.muted,
      internal: tab.internal,
      keepAwake: keptAwake(tab),
      favicon: tab.favicon
    }
  }

  function state(): BrowserState {
    return {
      revision,
      theme: currentTheme(),
      settings: currentSettings(),
      activeId: active?.id ?? -1,
      undoCount: recentlyClosed.length,
      flash: plugins,
      flashHint: plugins ? undefined : options.flashHint,
      sessionPrompt: sessionPromptOf(),
      bookmarks: bookmarkNodes(),
      bookmarkBarShown: bookmarkBarShown(active),
      bookmarksExpanded: expandedProjection(),
      favicons: faviconProjection(),
      tabs: tabs.map(describe)
    }
  }

  function publish(): void {
    if (closing || !active || !tabs.includes(active)) return
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    revision += 1
    const snapshot = state()
    window.webContents.send(browserChannels.changed, snapshot)
    overlays.publish(snapshot)
    // 会话投影跟着外壳投影走：标题、地址、置顶、保持活跃任何一处变化都会在这里被登记，
    // 实际写盘由 `scheduleSessionSave()` 节流。
    if (!sessionQuitting) scheduleSessionSave(shellContentsId, sessionWindowSnapshot())
  }

  /** 内部页读到的快照：设置 + **解析后**的亮/暗 + 存储状态 + 插件可用性 + 版本信息。 */
  function internalSnapshot(): SettingsSnapshot {
    return {
      settings: currentSettings(),
      theme: currentTheme(),
      storage: storageStatus(),
      flash: plugins,
      runtime: { app: app.getVersion(), electron: process.versions.electron, chromium: process.versions.chrome },
      // 站点规则按 host 排序后投影：UI 只负责渲染，顺序稳定才不会每次刷新都跳动。
      engineRules: Object.entries(engineRules.rules())
        .map(([host, engine]) => ({ host, engine }))
        .sort((left, right) => left.host.localeCompare(right.host))
    }
  }

  /**
   * 收藏夹管理页（`bao://favorites`）读到的快照。
   *
   * 与外壳那份投影同一代数据（`bookmarkNodes()` 就是内存里那份全量树），额外带上
   * 站点图标表与主题：管理页要画图标、要跟着系统主题变色，而它拿不到 `baoBrowser`，
   * 也就没法像外壳那样从别处取这两样东西。
   */
  function favoritesSnapshot(): FavoritesSnapshot {
    return {
      bookmarks: bookmarkNodes(),
      favicons: faviconProjection(),
      theme: currentTheme(),
      storage: storageStatus(),
      expanded: expandedProjection()
    }
  }

  /**
   * 展开状态的投影：只留库里真实存在的**文件夹** id。
   *
   * 过滤放在投影这一层（而不是每次写入时清理）：文件夹被删掉以后残留的 id 不会再被任何界面
   * 用到，读到的人也不会因为它去展开一个不存在的节点。
   */
  function expandedProjection(): string[] | undefined {
    const stored = bookmarksExpanded()
    if (!stored) return undefined
    const folders = bookmarkNodes().filter((node) => node.kind === 'folder')
    return expandedIds(new Set(stored), folders)
  }

  function notify(tab: Tab): void {
    if (!tabs.includes(tab)) return
    if (active === tab) layout()
    publish()
  }

  /**
   * 收藏夹变了：本窗口投影 + 其它窗口一起重算。
   *
   * 收藏夹是进程级数据（一份库、所有窗口共用）。只 `publish()` 本窗口的话，另一个窗口的
   * 星标会一直停在旧状态，直到它自己碰巧广播一次——那正是"数据明明在库里、界面却不认"的观感。
   */
  function publishBookmarks(): void {
    publish()
    // 管理页（`bao://favorites`）不在外壳投影里：它要自己那份快照，且**每一个**开着的
    // 管理页都要更新（同一窗口里也可以有多个标签指向同一个文档）。
    broadcastFavorites()
    // 新加/改过的收藏可能带来没见过的站点：补一次图标（单飞，重复调用无副作用）。
    ensureBookmarkFavicons()
    for (const other of controllers.values()) {
      if (other !== controller) other.refreshProjection()
    }
  }

  /** 把最新的收藏夹快照推给本窗口里所有管理页标签。 */
  function broadcastFavorites(): void {
    if (closing) return
    const snapshot = favoritesSnapshot()
    for (const tab of tabs) {
      if (tab.internal !== 'favorites') continue
      const contents = tab.view?.webContents
      if (!contents || contents.isDestroyed()) continue
      contents.send(favoritesChannels.changed, snapshot)
    }
  }

  /**
   * 收藏夹横条此刻该不该占位置（`BrowserState.bookmarkBarShown` 的唯一来源）。
   *
   * 规则本体是 `showsBookmarkBar()`；这里只多一件事：**导航途中按住**。从新标签页进网页要
   * 换视图，`internal` 在导航**开始**就清了，而新页面还是白的——横条若此刻就收，用户看到的
   * 是"横条先消失、页面后出现"。Chromium 在导航**提交**时才重算横条状态
   * （`bookmark_bar_controller.cc:218` 的 `DidFinishNavigation` → `UpdateBookmarkBarState`），
   * 这里用 `tab.barHold` 对齐同一语义。
   */
  function bookmarkBarShown(tab: Tab | undefined): boolean {
    if (!tab) return false
    const mode = currentSettings().bookmarkBar
    // 「从不显示」优先：按住也不能把用户明确关掉的东西画出来。
    if (mode === 'never') return false
    if (tab.barHold) return true
    return showsBookmarkBar(mode, tab.internal)
  }

  /**
   * 页面视图的矩形：标签栏、工具栏与收藏夹横条的占位只有这一处算。
   *
   * 未提交的候选视图也用同一份矩形（它在提交前就已经挂载，见 `syncAttemptMount()`），
   * 两处各算一次的话，提交瞬间会出现一帧尺寸跳变。
   */
  function pageBounds(tab: Tab): Rectangle {
    const [width, height] = window.getContentSize()
    // 收藏夹横条占一条固定高度，页面视图必须让开（崩溃恢复气泡不再占位：它是浮层，
    // 见 `docs/reports/2026-11-26-session-bubble.md` §2 对 11-24 那条决策的推翻）。
    // 判定只有一处（`bookmarkBarShown()`）：条画出来了、页面却压在下面一截，
    // 是这类固定高度条最典型的错位（2026-11-26 收藏夹横条）。
    const bar = bookmarkBarShown(tab) ? BOOKMARK_BAR_HEIGHT : 0
    const y = TAB_BAR_HEIGHT + TOOLBAR_HEIGHT + bar
    return { x: 0, y, width, height: Math.max(0, height - y) }
  }

  /**
   * 页面视图与叠加层的矩形重算——**窗口不可见时整段跳过**。
   *
   * `getContentSize()` 在最小化窗口上返回 `0×0`（Windows 平台事实）。套用它就会把页面视图
   * 压成 0×0，而**还原不会补发 `resize`**，于是那块区域一直白到下一次切标签
   * （`select() → layout()`）——2026-11-27 用探针复现：最小化期间页面后台导航（挂机游戏的
   * 登录跳转 / 广告 / SPA 路由）释放收藏夹横条的 `barHold` 就会调到这里，还原后
   * `bounds = 1100×0`、`contentSize` 已恢复 1100×760，渲染进程还在出帧（rAF 正常），
   * 单纯是视图没有面积。
   *
   * 跳过时保留上一次的矩形——它本来就是还原后的正确值。窗口能看见之后由
   * `restore` / `maximize` / `show` 三个事件补一次（见下方的接线）。
   *
   * 注意**不要**在这里做"隐藏→可见"的强制转换：那是老项目（E11 + 每个视图
   * `backgroundThrottling:false`）为了绕开 Electron #52844 才需要的；本项目的页面视图没有
   * 关节流，E39 上最小化→还原本身能恢复出帧（探针实测），只需要把矩形补回去。
   */
  function layout(): void {
    if (window.isDestroyed()) return
    // 最小化期间不重算：这是唯一会把视图压成 0×0 的入口。
    if (window.isMinimized()) return
    overlays.layout()
    if (!active) return
    if (!active.view) return
    const bounds = pageBounds(active)
    // 内容区退化（宽度或高度为 0）时不套用：保留上一次的有效矩形。
    if (bounds.width <= 0 || bounds.height <= 0) return
    active.view.setBounds(bounds)
    // 失败时让外壳绘制带重试动作的内容页，不在工具栏里塞错误文字。
    active.view.setVisible(!active.error)
    // 在途候选已经挂在旧页上面：窗口缩放/横条开关时矩形要跟着走。
    const candidate = active.engineSwitch
    if (candidate && window.contentView.children.includes(candidate.view)) {
      candidate.view.setBounds(bounds)
    }
  }

  /**
   * 引擎决定视图的 preload 与插件开关（架构 §3 引擎）：
   * - `ppapi`：原生 Flash 插件，无页面 preload；
   * - `ruffle`：关闭插件，挂页面 preload 注入本地 Ruffle 运行时。
   * 两种引擎都保持 `sandbox: true` 与 `contextIsolation: true`（沙箱要求见内核补丁记录）。
   */
  function createPageView(engine: BrowserEngine): WebContentsView {
    // 插件不可用时一律走 Ruffle，避免出现「选了 PPAPI 却什么都不显示」。
    const ruffle = engine === 'ruffle' || !plugins
    const view = new WebContentsView({
      webPreferences: {
        session: pageSession,
        preload: ruffle ? join(__dirname, '../preload/page.js') : undefined,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        plugins: !ruffle,
        /**
         * Flash 的绝大多数文本**不指定字体名**，而是走 `PPB_BrowserFont_Trusted`
         * 的「通用字族」（family = DEFAULT/SANS/SERIF），由宿主用 WebPreferences 的
         * 字体映射表解析。Electron 39 的 `font_defaults` 把这些映射填成**系统 UI 字体**，
         * 本机是 `Noto Sans SC`（可变字体，12px 下默认实例偏细偏窄，与老平台观感差异明显）；
         * Electron 11 那一代表里是 Chromium 内置的 `Microsoft YaHei`。
         * 这里显式对齐雅黑，保证与老平台/Chrome 一致（2026-11-27 实测定位，见
         * docs/reports/2026-11-27-flash-font-rendering.md）。
         */
        defaultFontFamily: {
          standard: 'Microsoft YaHei',
          sansSerif: 'Microsoft YaHei'
        },
        /**
         * Ruffle 需要把引导注入**每个子帧**：站点的客户端 SWF 常挂在跨源 iframe 里
         * （2026-11-22 淘米对照：`Couldn't load Ruffle into IFRAME[]: SecurityError`），
         * 父帧的注入被同源策略挡住；让 preload 进子帧后，每个帧各自实例化 Ruffle。
         * `nodeIntegration` 仍为 false，preload 只在隔离世界运行。
         */
        nodeIntegrationInSubFrames: ruffle
      }
    })
    // 登记页面视图：Ruffle 运行时只发给页面视图（架构 §3 IPC 校验发送者）。
    registerPageView(view.webContents.id)
    return view
  }

  /**
   * 内部页视图（`bao://newtab` / `bao://settings`）。
   *
   * 与页面视图**同一套沙箱**（`sandbox/contextIsolation/nodeIntegration`），只是换了会话、
   * preload 与协议；**刻意不调 `registerPageView()`**——内部页不是 Ruffle/broker 的页面视图，
   * 那两条特权通道对它保持关闭。
   *
   * 两种内部页共用同一个 preload：同一个 WebContents 会在两个文档之间就地导航，而 preload
   * 是按文档执行的——按 kind 换 preload 会让「NTP 就地变成设置页」后的设置页拿不到桥。
   * 权限不靠 preload 区分，靠主进程按「标签身份 ∧ 主帧 ∧ 文档 URL」判定（见 `internalSender`）。
   */
  function createInternalView(): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        session: getInternalSession(),
        preload: join(__dirname, '../preload/internal.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        plugins: false,
        nodeIntegrationInSubFrames: false
      }
    })
    // WebContents 的默认底色是纯白；在内部页 HTML/CSS 到达前先铺最终 Fluent 页面色，
    // 避免新标签页经历「白 → 临时色 → 页面色」三段跳。这里必须用解析后的当前主题，
    // 不能只看系统 prefers-color-scheme（用户可能在设置里强制亮色或暗色）。
    view.setBackgroundColor(shellThemes[currentTheme()].colorNeutralBackground2)
    return view
  }

  /** 事件只按 `tab.host` 分发，跨窗口移动时无需重挂监听。 */
  /**
   * 页面级窗口策略（架构 §3 权限与会话「对弹窗、新窗口、导航及外部协议设显式策略」）。
   *
   * 只允许**同站**（协议一致 + 可注册域相同）的 http(s) 弹窗，其余（跨站、`file:`/
   * `about:blank`/自定义协议）拒绝；非 http(s) 的主帧导航与重定向一并拦截。
   *
   * **递归**：真实子窗口自己再开窗、再导航时，装的是同一套策略（2026-11-23 审计 P1-3：
   * 子窗口原先只登记 WebContents，完全没有策略）。子窗口继承 opener 的引擎偏好——
   * PPAPI 需要 `plugins: true`，Ruffle 需要页面 preload 与子帧注入。
   *
   * 新窗口的形态按 Chrome 语义区分（2026-11-24 修订，见
   * `docs/reports/2026-11-24-popup-vs-newtab.md`）：
   * - **没有 `features`**（`<a target="_blank">`、`window.open(url)`）：开**新标签**。
   *   这是用户点链接最常见的路径，用弹窗承载会让每次点链接都多一个窗口；
   * - **有 `features`**（`window.open(url, name, 'width=…')`）或表单 `target=_blank` 的 POST：
   *   用**真实子窗口**承载，保留 `window.opener` 与返回值——Flash 大厅→游戏的交接通道，
   *   POST 体也无法用 GET 重放。弹窗继续沿用 M1 的同站限制。
   */
  function guardContents(
    contents: WebContents,
    context: {
      engine: () => BrowserEngine
      openerUrl: () => string | undefined
      live: () => boolean
      /**
       * 导航策略是否生效。默认等于 `live`；两阶段引擎切换的候选视图在提交前也要遵守
       * 同一套主帧导航/重定向白名单（否则准备期是一段没有策略的窗口）。
       */
      guarded?: () => boolean
      /** 该标签允许的文档地址（页面 http(s) / 内部页仅 bao://settings/*）。 */
      allow: (url: string) => boolean
      /** 在所属窗口开新标签（无 features 的新窗口请求走这条路）。 */
      openTab: (url: string) => void
    }
  ): void {
    contents.setWindowOpenHandler((details) => {
      const { url } = details
      if (!context.live() || !context.allow(url)) return { action: 'deny' }
      // 没有 features、也不是 POST 表单：按 Chrome 语义开新标签（不建窗口）。
      const features = (details.features ?? '').trim()
      if (features === '' && !details.postBody && details.disposition !== 'new-window') {
        context.openTab(url)
        return { action: 'deny' }
      }
      const opener = siteBoundary(context.openerUrl())
      const target = siteBoundary(url)
      if (!isSameSite(opener, target)) {
        console.warn(`[popup] 拒绝非同站弹窗：${url}`)
        return { action: 'deny' }
      }
      const engine = context.engine()
      const ruffle = engine === 'ruffle' || !plugins
      console.info(`[popup] 允许同站弹窗：${url}（引擎 ${engine}）`)
      // 自绘 chrome（架构 A5）：frame:false，右上角浮一个小控制簇，不用 Windows 原生帧。
      const size = popupSize(details)
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: size.width,
          height: size.height,
          x: size.x,
          y: size.y,
          icon: windowIcon,
          // 自动化模式：弹窗从一开始就不显示（否则 Chromium 会在 did-create-window 之后
          // 再 show 一次，屏幕上闪一个窗口）。
          ...(hidden || background ? { show: false, skipTaskbar: true, focusable: false } : {}),
          ...(background ? { x: -32000, y: -32000, opacity: 0 } : {}),
          // 自绘 chrome：rame: false 去掉原生标题栏（Windows 仍保留 1px 的可调整边框，属正常）。
          frame: false,
          backgroundColor: '#ffffff',
          autoHideMenuBar: true,
          webPreferences: {
            session: pageSession,
            preload: ruffle ? join(__dirname, '../preload/page.js') : undefined,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            plugins: !ruffle,
            nodeIntegrationInSubFrames: ruffle
          }
        }
      }
    })

    /**
     * 子窗口同样要：① 登记为「页面视图」（否则 Ruffle 的同步 IPC 会把它拒掉）；
     * ② 装上同一套策略。`did-create-window` 在导航开始前触发，早于 preload 执行。
     */
    contents.on('did-create-window', (child) => {
      const childContents = child.webContents
      if (childContents.isDestroyed()) return
      // 自动化模式下弹窗同样不能出现在屏幕上。
      applyAutomationWindowMode(child)
      registerPageView(childContents.id)
      // 自绘 chrome：window.open 的窗口没有原生标题栏，控制簇由我们画。
      attachPopupChrome(child)
      const childEngine = context.engine()
      guardContents(childContents, {
        engine: () => childEngine,
        openerUrl: () => safe(() => childContents.getURL(), ''),
        live: () => !childContents.isDestroyed(),
        // 子窗口是页面弹窗，只可能是 http(s)。
        allow: isWebAddress,
        /**
         * 子弹窗不是标签，没有自己的宿主：它里面点 `target=_blank` 时**继承 opener 的
         * 当前宿主**（opener 标签可能已经被拖到另一个窗口，旧窗口甚至已关闭）。
         * 弹窗本身的允许/拒绝策略（同站、features 形态）完全不变。
         */
        openTab: (url) => context.openTab(url)
      })
    })

    contents.on('will-frame-navigate', (event) => {
      const guarded = (context.guarded ?? context.live)()
      if (guarded && event.isMainFrame && !context.allow(event.url)) event.preventDefault()
    })
    contents.on('will-redirect', (event) => {
      const guarded = (context.guarded ?? context.live)()
      if (guarded && event.isMainFrame && !context.allow(event.url)) event.preventDefault()
    })
  }

  /**
   * 标签身份与代际（A1-b）：**唯一账本**是 `tabRegistry`，标签上不再有 `binding` /
   * `navVersion` 字段。
   *
   * 为什么删掉字段而不是留一份镜像：两处存同一事实，出岔子时不报错、只会静默丢事件
   * （2026-11-26 实测：引擎切换提交后镜像停在旧代际，`live()` 恒假，该标签所有页面事件
   * 被忽略，表现为「点链接不开窗」）。代际推进同时发出生命周期事件（架构 §7 规则 9）。
   */
  function registerTab(tab: Tab): void {
    tabRegistry.create({ tabId: tab.id, windowId: window.id })
  }

  /**
   * 代际读取。标签不在账本里（已关闭）返回 0：任何捕获到的代际都不会等于 0，
   * 于是那个视图的事件自然全部作废——不需要额外的「已关闭」标记。
   */
  function bindingOf(tab: Tab): number {
    return tabRegistry.snapshot(tab.id)?.bindingId ?? 0
  }

  function navigationOf(tab: Tab): number {
    return tabRegistry.snapshot(tab.id)?.navigationId ?? 0
  }

  /**
   * `bind()` 自足：拿到视图的标签必须先在账本里。
   * 否则 `live()` 恒为假、该页面的事件被**静默**忽略（点击不开窗、加载态不更新，且不报错）。
   */
  function ensureRegistered(tab: Tab): void {
    if (!tabRegistry.snapshot(tab.id)) registerTab(tab)
  }

  function advanceBinding(tab: Tab, kind: TabLifecycleKind): void {
    tabRegistry.bumpBinding(tab.id, kind)
  }

  function advanceNavigation(tab: Tab): void {
    tabRegistry.bumpNavigation(tab.id)
  }

  /**
   * 给视图装事件。`generation` 缺省时取**当前**代际。
   *
   * 注意顺序：先 `ensureRegistered` 再读代际。写成参数默认值 `binding = bindingOf(tab)`
   * 会在登记之前求值（未登记 → 0），之后 `live()` 永远为假——又是一次静默丢事件。
   */
  /**
   * 抓一个图标并内联成 `data:` URL（抓不到返回 `undefined`）。
   *
   * 三个真实约束：
   * 1. **类型靠**字节**判断，不信 `Content-Type`**。大量老站点（以及一堆 404 兜底页）把
   *    `favicon.ico` 发成 `text/plain` / `application/octet-stream` / `text/html`，
   *    按响应头一票否决就永远拿不到图标。这里读回字节后按魔数认（PNG/JPEG/GIF/ICO/BMP/WEBP/SVG）。
   * 2. **大小上限**：`favicon.ico` 可以是多尺寸的大文件（几百 KB 很常见），标签上只有 16px；
   *    超限直接丢。这也是"老站点抓着抓着就崩"的同类问题——别把任意字节塞进渲染进程。
   * 3. **认不出的字节一律丢弃**：宁可没有图标，也不要 `<img>` 里挂一段 HTML/脚本。
   */
  async function fetchFavicon(url: string): Promise<string | undefined> {
    try {
      const response = await pageSession.fetch(url, { signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS) })
      if (!response.ok) return undefined
      // 先看服务端声明的长度：超大图标连读都不用读。
      // 旧实现是 `arrayBuffer()` 之后才判上限——64 KiB 只约束了"接受"，没约束"读取"，
      // 一个异常大的响应会被完整拉进主进程内存（2026-11-28 审计 P2）。
      const declared = Number(response.headers.get('content-length') ?? '')
      if (Number.isFinite(declared) && declared > FAVICON_MAX_BYTES) return undefined
      const body = response.body
      if (!body) return undefined
      const reader = body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          total += value.byteLength
          // 边读边数：超限立刻取消，内存里最多留 FAVICON_MAX_BYTES。
          if (total > FAVICON_MAX_BYTES) {
            await reader.cancel().catch(() => {})
            return undefined
          }
          chunks.push(Buffer.from(value))
        }
      } finally {
        try { reader.releaseLock() } catch { /* 已取消/已结束：无所谓 */ }
      }
      const bytes = Buffer.concat(chunks, total)
      if (bytes.byteLength === 0) return undefined
      const type = sniffImageType(bytes)
      if (!type) return undefined
      return `data:${type};base64,${bytes.toString('base64')}`
    } catch {
      // 超时/网络失败：图标缺失是常态，不是故障，不抛也不写日志。
      return undefined
    }
  }

  /**
   * 抓一次图标：`iconByUrl` 记忆 + `iconInflight` 单飞。
   *
   * **失败不写记忆**：旧实现用 `undefined` 占位并把失败也"缓存"下来，于是同站点一次抖动
   * 就等于永久没有图标（2026-11-28 审计 P2）。
   */
  function loadIcon(url: string): Promise<string | undefined> {
    const cached = iconByUrl.get(url)
    if (cached) return Promise.resolve(cached)
    const inflight = iconInflight.get(url)
    if (inflight) return inflight
    if (iconByUrl.size >= FAVICON_CACHE_LIMIT) iconByUrl.clear()
    const task = fetchFavicon(url)
      .then((dataUrl) => {
        if (dataUrl) iconByUrl.set(url, dataUrl)
        return dataUrl
      })
      .finally(() => {
        if (iconInflight.get(url) === task) iconInflight.delete(url)
      })
    iconInflight.set(url, task)
    return task
  }

  /**
   * 抓一个站点图标并投给标签（Chromium 的 `FaviconTabHelper` + `FaviconService` 的简化版）。
   *
   * 三个真实约束：
   * 1. **按图标 URL 去重**：页面会因为 `<link rel=icon>`、`/favicon.ico` 回落等原因多次上报，
   *    同一地址只抓一次（见 `loadIcon`）；
   * 2. **只在还是同一份文档时应用**：图标是异步来的，等它回来时标签可能已经导航走了——
   *    只比 origin 不够，同源换页（SPA 或普通导航）会把上一页的图标画到新页面上。
   *    所以冻结 `binding + navigation` 两个代际，回来时对不上就不投给标签（2026-11-28 审计 P2）；
   * 3. **投影按站点存**：收藏夹拿到的是"一条书签的地址"，它只会算 origin——所以
   *    `originFavicons` 的键必须是**页面**的 origin，而不是图标自己所在的 origin
   *    （图床/CDN 上的图标否则永远进不了收藏夹投影）。
   *
   * 抓取走**页面会话**（`pageSession.fetch`），所以 cookie/代理/证书策略与实际页面一致；
   * 不新开无痕会话，也不碰 `net.fetch` 的进程级默认。
   */
  async function applyFavicon(tab: Tab, url: string): Promise<void> {
    let iconOrigin = ''
    try {
      iconOrigin = new URL(url).origin
    } catch {
      return
    }
    if (!iconOrigin || iconOrigin === 'null') return
    const pageUrl = safe(() => (tab.view && !tab.view.webContents.isDestroyed() ? tab.view.webContents.getURL() : ''), '')
    let pageOrigin = ''
    try {
      pageOrigin = pageUrl ? new URL(pageUrl).origin : ''
    } catch {
      pageOrigin = ''
    }
    const fence = { binding: bindingOf(tab), navigation: navigationOf(tab) }
    const dataUrl = await loadIcon(url)
    if (!dataUrl) return
    // 站点 → 图标：这一层与"这一页还在不在"无关，抓到了就该给收藏夹用。
    if (pageOrigin && pageOrigin !== 'null') originFavicons.set(pageOrigin, dataUrl)
    if (/^https?:\/\//i.test(pageUrl)) updateHistoryFaviconData(pageUrl, dataUrl)
    // 文档换过、视图重建过、或已经换了宿主窗口：这个图标不属于当前页面。
    if (bindingOf(tab) !== fence.binding || navigationOf(tab) !== fence.navigation) return
    if (!tab.view || tab.view.webContents.isDestroyed()) return
    if (tab.favicon === dataUrl) return
    tab.favicon = dataUrl
    tab.host?.notify(tab)
  }

  /**
   * 收藏夹条目的站点图标：**按站点抓 `<origin>/favicon.ico`**。
   *
   * 书签里的地址可能从来没被打开过（手动添加、以后从别的浏览器导入），它们的图标只能由主
   * 进程去要——这是 Chromium `FaviconService` 的兜底路径（先查缓存，没有就按
   * `/favicon.ico` 抓一次）。抓到就 `publish()`，收藏夹横条与面板随之补上图标。
   */
  async function ensureBookmarkFavicon(url: string): Promise<void> {
    let origin = ''
    try {
      origin = new URL(url).origin
    } catch {
      return
    }
    if (!origin || origin === 'null') return
    // 已经有值就不必再抓。注意**只看值表**：旧实现把 `undefined` 占位也当成"查过了"，
    // 一次瞬时失败之后这个站点就再也不会重试（2026-11-28 审计 P2）。
    if (originFavicons.has(origin)) return
    const inflight = originInflight.get(origin)
    if (inflight) {
      await inflight
      return
    }
    if (originFavicons.size >= FAVICON_CACHE_LIMIT) originFavicons.clear()
    const iconUrl = `${origin}/favicon.ico`
    const task = loadIcon(iconUrl)
      .then((dataUrl) => {
        if (!dataUrl) return dataUrl
        originFavicons.set(origin, dataUrl)
        publish()
        return dataUrl
      })
      .finally(() => {
        if (originInflight.get(origin) === task) originInflight.delete(origin)
      })
    originInflight.set(origin, task)
    await task
  }

  /**
   * 给**所有**收藏夹网址补图标（串行：一个站点一次，别在启动瞬间打满连接）。
   *
   * 单飞：上一轮还没跑完时直接返回——每加一条收藏就重扫一遍会让"加书签"变成一串重复请求。
   *
   * 注意这里是 `faviconSweep = ……finally(清空)` 而不是 `??= (async () => { …… finally { 清空 } })()`：
   * 没有 await 的路径（收藏全是文件夹、或全部命中缓存）会在**赋值之前**就执行 finally，
   * 于是 `faviconSweep` 被写回一个"已完成的 promise"并永远为真——之后每次调用都被当成
   * in-flight 直接返回，图标再也不抓（2026-11-26 实测就是这样一直没图标）。
   */
  let faviconSweep: Promise<void> | undefined
  function ensureBookmarkFavicons(): void {
    if (faviconSweep) return
    faviconSweep = (async () => {
      for (const node of bookmarkNodes()) {
        if (node.kind === 'url' && node.url) await ensureBookmarkFavicon(node.url)
      }
    })().catch(() => {}).finally(() => { faviconSweep = undefined })
  }

  /** 有图标的站点（`origin → data URL`）。只投影真的拿到的，界面查不到就画通用页形。 */
  function faviconProjection(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [origin, dataUrl] of originFavicons) if (dataUrl) out[origin] = dataUrl
    return out
  }

  /** 每个页面视图的 DevTools 摘挂绑定（`contents.id → 解绑`）：重复绑定前先摘掉旧的。 */
  const devToolsSurfaceBindings = new Map<number, () => void>()
  /**
   * 合并同一窗口内的连续触发：`devtools-opened` 在 Electron 里**可能连发两次**
   * （2026-11-28 实测同一次打开打出两行 `opened` 日志），而每次刷新都要摘挂视图 + 还焦点，
   * 连做两遍会多一次渲染表面重建与焦点抖动。所以整个窗口只留一个定时器、只保留最后一次。
   */
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * 摘挂延迟：正常 150 ms。
   *
   * `BAO_DEVTOOLS_REFRESH_MS` 只给冒烟用：把时间窗放大到秒级，才能稳定验证
   * 「切走标签之后这一拍不该再动手」——否则用例得和 150 ms 抢时序，注定偶发。
   * 与 `BAO_DISCARD_TTL_MS` / `BAO_TEAROFF_INIT_DELAY_MS` 同类（默认不设，行为不变）。
   */
  const devtoolsRefreshDelay = (): number => {
    const forced = Number(process.env.BAO_DEVTOOLS_REFRESH_MS)
    return Number.isFinite(forced) && forced > 0 ? forced : 150
  }
  /**
   * 给某个标签的页面视图装上「DevTools 开/关时摘掉再挂回去」的自愈。
   *
   * 为什么需要它：用户 2026-11-28 报告 `https://www.4399.com/` 窗口化时打开 DevTools 不是挤压而是
   * **裁剪**页面，关闭后右侧留一条白边、内容不重绘，要刷新才恢复。本地按同一站点、1600×1000、
   * dpr 1.5、左右两种停靠、以及"焦点在 DevTools 里按 F12 关闭"的真实路径各跑了一遍，**都没能复现**，
   * 所以不猜根因，改成「摘挂一次原生嵌入表面」这种确定性动作 + 把实际尺寸打进日志当证据。
   *
   * 为什么归属判据要写在这里、而不是复用 `bind()` 的 `live()`（2026-11-28 审计 P1）：
   * 1. `detachTab`/`adoptTab` 跨窗口移交时**不递增 binding**（身份与代际都不变），
   *    所以 `live()` 在移交之后仍然为真——旧窗口的闭包会去 `addChildView` 一个已经属于新窗口的视图；
   * 2. 监听器挂在 WebContents 上、跟着标签走，所以移交后新窗口必须**重新绑定**，
   *    否则这条自愈对拖出标签永远不生效。
   * 因此 `bind()` 与 `adoptTab()` 各调一次，`owns()` 用**现解析**的 `tab.host` 判归属。
   */
  function bindDevToolsSurface(tab: Tab, view: WebContentsView): void {
    const contents = view.webContents
    /**
     * 诊断旁路：关掉这条自愈，用来回答"白边到底是不是它挡住的"。
     *
     * `docs/reports/2026-11-28-devtools-handoff.md` §3.1 记的疑问是「这条修法在该场景下的有效性
     * 待确认」——当时的复测仍是 686。有了像素门禁（`devtools-white-edge.test.cjs`）之后，
     * 唯一能定论的办法就是"开/关它各测一次"。默认不设，生产行为不变。
     */
    if (process.env.BAO_NO_DEVTOOLS_SURFACE_REFRESH === '1') return
    // 同一视图可能被绑定多次（`bind` 之后又跨窗口 `adoptTab`）：先摘掉旧的一对监听器。
    devToolsSurfaceBindings.get(contents.id)?.()
    /**
     * 这一拍还该不该由本窗口代劳：视图/归属/账本/窗口都还在，且标签仍是活动标签。
     *
     * `tab === active` 不是可选项：切走之后 `select()` 会按新活动标签重新挂载视图并恢复焦点，
     * 这里再插手就会把旧视图挂到新标签的矩形上（页面、标签栏、输入路由三者错配）。
     */
    const owns = (): boolean =>
      tab.view === view && tab.host === controller && tabs.includes(tab) &&
      tab === active && !contents.isDestroyed() && !window.isDestroyed()

    const schedule = (reason: string): void => {
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        if (!owns()) return
        const bounds = pageBounds(tab)
        if (bounds.width <= 0 || bounds.height <= 0) return
        /**
         * 摘挂视图会**把焦点清空**（2026-11-28 实测：`devtools-opened` 后 150 ms 摘挂页面视图，
         * 焦点从 DevTools 变成 `getFocusedWebContents() === null`）。焦点一没，按键就没有落点：
         * 用户看到的就是"F12 打开后按 F12 关不掉"。所以摘挂前后要把焦点原样还回去。
         *
         * 但**只在窗口本来是前台时**还：后台窗口（自动化、被别的窗口盖住）不能因为这条自愈
         * 抢走用户正在打字的地方——这是 `focusContents()` 立的合同，这里必须一致。
         */
        const focusedBefore = window.isFocused() ? webContents.getFocusedWebContents() : undefined
        if (window.contentView.children.includes(view)) window.contentView.removeChildView(view)
        view.setBounds(bounds)
        window.contentView.addChildView(view)
        view.setVisible(!tab.error)
        overlays.setActivePage(contents)
        if (focusedBefore && !focusedBefore.isDestroyed()) focusedBefore.focus()
        else focusContents(contents)
        console.info(`[devtools] ${reason}: reattached page surface ${bounds.width}x${bounds.height}`)
        void contents.executeJavaScript(
          'window.dispatchEvent(new Event("resize")); requestAnimationFrame(() => window.dispatchEvent(new Event("resize")))',
          true
        ).catch(() => { /* 页面已不可执行（崩溃/导航中）就算了 */ })
      }, devtoolsRefreshDelay())
    }
    const onOpened = (): void => schedule('opened')
    const onClosed = (): void => schedule('closed')
    const dispose = (): void => {
      contents.off('devtools-opened', onOpened)
      contents.off('devtools-closed', onClosed)
      if (devToolsSurfaceBindings.get(contents.id) === dispose) devToolsSurfaceBindings.delete(contents.id)
    }
    devToolsSurfaceBindings.set(contents.id, dispose)
    // 视图销毁（关标签、引擎切换取消、窗口关闭）时把登记摘掉，避免 map 随会话无限增长。
    contents.once('destroyed', dispose)
    contents.on('devtools-opened', onOpened)
    contents.on('devtools-closed', onClosed)
  }

  function bind(tab: Tab, view: WebContentsView, generation?: number): void {
    ensureRegistered(tab)
    const binding = generation ?? bindingOf(tab)
    const contents = view.webContents
    const live = () => tab.view === view && bindingOf(tab) === binding && !contents.isDestroyed()

    contents.on('before-input-event', (event, input) => {
      if (!live() || event.defaultPrevented) return
    if (tab.host?.shortcut(tab, input)) event.preventDefault()
    })
    // F12 / Ctrl+Shift+I 关 DevTools、语言播种（见 devtools.ts 的文件头：为什么必须在这里做）。
    bindDevToolsSupport(contents)
    // DevTools 停靠尺寸变化后摘挂一次页面视图（见 `bindDevToolsSurface` 的说明）。
    bindDevToolsSurface(tab, view)
    guardContents(contents, {
      engine: () => tab.engine,
      openerUrl: () => safe(() => contents.getURL(), ''),
      live,
      // 候选视图（尚未提交）也执行同一套主帧导航/重定向白名单。
      guarded: () => live() || tab.engineSwitch?.view === view,
      // 内部页在同一会话里可以在 `bao://newtab` 与 `bao://settings` 之间就地导航。
      allow: tab.internal ? isInternalUrl : isWebAddress,
      // 跨窗口移交后 `tab.host` 已经指向新窗口：这里必须**现解析**，不能用本闭包捕获的窗口。
      openTab: (url) => tab.host?.openTab(url)
    })
    contents.on('did-start-loading', () => {
      if (!live()) return
      tab.error = ''
      tab.host?.notify(tab)
    })
    contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
      if (!live() || !isMainFrame || code === -3) return
      tab.failedUrl = isWebAddress(url) ? url : undefined
      tab.error = TAB_LOAD_FAILED
      tab.host?.notify(tab)
    })
    contents.on('render-process-gone', (_event, details) => {
      if (!live()) return
      // 拖出/回挂会换宿主窗口，这条日志是"崩溃是不是发生在移交前后"的唯一线索。
      traceDragFollow(`page crashed tab=${tab.id} reason=${details.reason} exit=${details.exitCode}`)
      tab.error = TAB_CRASHED
      tab.host?.notify(tab)
    })
    contents.on('did-stop-loading', () => {
      if (live()) tab.host?.notify(tab)
    })
    /**
     * 站点图标：渲染进程报出候选 URL（可能多个：`.ico` 多尺寸、`<link rel=icon>` 多个）。
     *
     * 取**最后一个**：Chromium 把页面声明的图标按顺序收集，最后一个是页面作者最想用的那个。
     * 候选**必须按页面地址解析**：大量站点写的是协议相对地址（`//s1.example.com/favicon.ico`）
     * 或站内相对路径（`/static/icon.png`），直接当绝对地址会被判成非法 URL 而整个丢掉
     * （2026-11-26 实测：bilibili 的图标就是这么丢的）。
     */
    contents.on('page-favicon-updated', (_event, favicons) => {
      if (!live()) return
      const pageUrl = safe(() => contents.getURL(), '')
      for (const candidate of [...favicons].reverse()) {
        let resolved = ''
        try {
          resolved = new URL(candidate, pageUrl).href
        } catch {
          continue
        }
        if (!/^(https?|data):/i.test(resolved)) continue
        void applyFavicon(tab, resolved)
        return
      }
    })
    contents.on('did-start-navigation', (details) => {
      // 任何主帧导航（含重定向、fragment、pushState）都推进版本：引擎切换准备期间旧页仍可
      // 交互，提交前必须能发现"用户已经导航过"，否则会把他的新页面换回快照里的旧地址。
      if (!live() || !details.isMainFrame) return
      advanceNavigation(tab)
    })
    contents.on('did-navigate', (_event, url) => {
      if (!live()) return
      advanceNavigation(tab)
      // 内部页身份以 URL 为准：任何来源的就地导航（地址栏、页内链接）都能被正确归类，
      // 避免「标签说是新标签页、文档已经是设置页」的陈旧值。
      if (tab.internal) {
        const kind = internalKindOf(url)
        if (kind && kind !== tab.internal) {
          tab.internal = kind
          tab.initialTitle = internalTitles[kind]
        }
      }
      // 历史只收已经提交成功的网页主文档；内部页、失败导航和子框架不会到这条写入路径。
      if (!tab.internal && /^https?:\/\//i.test(url)) recordHistoryVisitData(url)
      tab.failedUrl = undefined
      /**
       * 新文档提交：图标先清掉，等这个页面自己上报。
       *
       * 不清的话，从"有图标"的页面走到"没有图标"的页面（同站点，例如 `/with-icon` →
       * `/no-icon`）会一直挂着**上一个页面**的图标——那正是 Chrome 里"首页的图标跟着你
       * 到处跑"的 bug 形态。清空后同站点的图标会在下一次 `page-favicon-updated` 里
       * 从缓存瞬间补上，所以只有"新页面确实没有图标"时才会看到通用页形。
       */
      if (tab.favicon) tab.favicon = undefined
      // 提交之后 `getURL()` 就是权威：清掉"正在请求的地址"，否则历史前进/后退会让地址栏
      // 一直停在上一次输入的地址上（`displayAddress()` 只在两者不同时才用它）。
      tab.requestedUrl = undefined
      tab.host?.notify(tab)
    })
    /**
     * 页内导航（anchor / `hashchange` / `pushState`）。
     *
     * **只有主帧**才推进主文档代际（2026-11-28 审计）：`did-navigate-in-page` 对子 frame 也会发，
     * 而 iframe 里一次 `location.hash`（广告位、播放器、第三方统计都会做）会让主文档代际凭空 +1，
     * 于是引擎切换在提交阶段（`navigationOf(tab) === navVersion`）把自己判成"用户已经导航过"而取消。
     *
     * 地址栏也不需要跟着子 frame 变：它显示的是主文档地址。所以 `notify` 同样收进 `isMainFrame`。
     */
    contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (!live() || !isMainFrame) return
      advanceNavigation(tab)
      tab.host?.notify(tab)
    })
    contents.on('page-title-updated', (_event, title) => {
      if (!live()) return
      const url = safe(() => contents.getURL(), '')
      if (!tab.internal && /^https?:\/\//i.test(url)) updateHistoryTitleData(url, title)
      tab.host?.notify(tab)
    })
  }

  function load(tab: Tab, url: string): void {
    // 先把"要去的地址"记下来：文档提交前 `getURL()` 是空串，地址栏与会话投影都要用它顶替。
    tab.requestedUrl = url
    if (!tab.view) return
    void tab.view.webContents.loadURL(url).catch(() => {})
  }

  /** `url === null` 表示不自动导航：撤销关闭与引擎切换要先把导航栈 restore 上去。 */
  function addTab(
    initialTitle: string,
    url: string | null,
    engine: BrowserEngine,
    source: EngineSource
  ): Tab {
    const view = createPageView(engine)
    const tab: Tab = {
      id: nextTabId++, view, error: '', initialTitle, engine, manualOverride: source === 'manual', pinned: false, muted: false, host: controller
    }
    tabs.push(tab)
    registerTab(tab)
    bind(tab, view)
    if (url !== null) load(tab, url)
    return tab
  }

  /**
   * 开一个内部页标签（`bao://newtab` / `bao://settings`）。
   *
   * 引擎字段只是占位：内部页没有引擎，也不参与站点规则；`describe()` 会把 `internal`
   * 带给渲染层，工具栏据此隐藏引擎胶囊。
   */
  function openInternalTab(kind: InternalKind): Tab {
    const view = createInternalView()
    const tab: Tab = {
      id: nextTabId++,
      view,
      error: '',
      initialTitle: internalTitles[kind],
      engine: engineFor(undefined).engine,
      manualOverride: false,
      pinned: false,
      muted: false,
      host: controller,
      internal: kind
    }
    tabs.push(tab)
    registerTab(tab)
    bind(tab, view)
    load(tab, internalUrls[kind])
    return tab
  }

  /** 新建标签页：Chrome 的 `Ctrl+T`/「+」语义是**总是**新增一个 NTP，不复用。 */
  function openNewTab(): Tab {
    return openInternalTab('newtab')
  }

  /**
   * 在**本窗口**开一个新标签并导航过去（`<a target="_blank">`、不带 features 的 `window.open`）。
   *
   * 与 `addTab` 的唯一区别是它可能从 `setWindowOpenHandler` 里同步调用：那里窗口可能
   * 已经在关闭，所以先拦掉；引擎按站点规则/默认值解析（新标签没有"继承上一个引擎"的语义）。
   */
  function openUrlInNewTab(url: string): void {
    if (closing || window.isDestroyed() || !isWebAddress(url)) return
    const resolved = engineFor(url)
    const opened = addTab('新标签页', url, resolved.engine, resolved.source)
    select(opened, true)
  }

  /* ------------------------------------------------------------------ *
   * 崩溃恢复（M2）：只在上次异常退出、且用户点了「恢复标签页」之后才走这条路。
   * ------------------------------------------------------------------ */

  /**
   * 从会话条目建一个标签，但**不创建视图**，也不插进 `tabs`（插入顺序由调用方决定）。
   *
   * 只有会话里的活动标签会在恢复后立即加载，其余保持 `discarded` 状态（视图为空），
   * 切回时由 `select()` → `revive()` 重建并重新加载。
   */
  function createRestoredTab(entry: SessionTab): Tab {
    const tab: Tab = {
      id: nextTabId++,
      error: '',
      initialTitle: entry.title || (entry.internal === 'newtab' ? '新标签页' : entry.url),
      manualOverride: entry.manualOverride,
      pinned: entry.pinned,
      muted: entry.muted,
      internal: entry.internal,
      discarded: true,
      lastUrl: entry.url || undefined,
      lastTitle: entry.title || undefined,
      // BYOP：上次退出时用的是原生 Flash，本次启动却没有插件——按 Ruffle 恢复，
      // 否则会恢复出一个「引擎写着 ppapi 但插件不存在」的空页面。
      engine: entry.engine === 'ppapi' && !plugins ? 'ruffle' : entry.engine,
      host: controller
    }
    // 用户「保持活跃」跨重启保留：重建同一条 user 租约（架构 §7 规则 3）。
    if (entry.keepAwake) markKeepAwake(tab)
    return tab
  }

  /** 只有一个未动过的新标签页时才允许被恢复覆盖（Chrome 的「恢复页面」语义）。 */
  function isBlankNewTab(tab: Tab | undefined): boolean {
    if (!tab || tab.internal !== 'newtab' || !tab.view) return false
    return isNewTabUrl(safe(() => tab.view?.webContents.getURL() ?? '', ''))
  }

  /**
   * 把一份会话的标签建进当前窗口。
   *
   * 两条路共用：崩溃恢复（用户点「恢复标签页」）与「继续上次会话」（设置项
   * `session.startup = continue`）。多窗口会话会并回当前窗口（M2 首版不还原窗口布局）；
   * 固定标签仍插到最左前缀；只有一个**未动过**的空白新标签页时把它覆盖掉。
   */
  function applySession(session: SessionSnapshot): void {
    const blank = tabs.length === 1 && isBlankNewTab(tabs[0]) ? tabs[0] : undefined
    const entries = session.windows.flatMap((window) => window.tabs)
    const restored = entries.map(createRestoredTab)
    const pinnedRestored = restored.filter((tab) => tab.pinned)
    const others = restored.filter((tab) => !tab.pinned)
    tabs.unshift(...pinnedRestored)
    tabs.push(...others)
    for (const restoredTab of restored) registerTab(restoredTab)

    const activeIndex = entries.findIndex((entry) => entry.active)
    const chosen = (activeIndex >= 0 ? restored[activeIndex] : undefined) ?? restored[0]
    if (chosen) select(chosen, true)
    if (blank && blank !== chosen) closeTab(blank)
  }

  /** 用户点了气泡的「恢复」：建出崩溃会话的标签，并解除写盘挂起。 */
  function restoreCrashSession(): void {
    const session = crashSession
    if (!session) return
    crashSession = undefined
    restorePromptPending = false
    // 气泡视图由叠加层持有：回答路径已经收起过（`shell-overlays` 的 `answerBubble`），
    // 这里再收一次是为了命令通道（`restore-session`）也走同一套收尾。
    overlays.hideBubble()
    applySession(session)
    // 用户已经回答，解除写盘挂起：当前状态（恢复后的标签）覆盖磁盘上的崩溃会话。
    releaseSessionHold()
    layout()
  }

  /** 用户点了「忽略」（或按 Esc、点 ×）：丢弃崩溃会话，当前窗口保持原样。 */
  function dismissCrashSession(): void {
    if (!crashSession) return
    crashSession = undefined
    restorePromptPending = false
    overlays.hideBubble()
    releaseSessionHold()
    publish()
    layout()
  }

  /**
   * 会话数据被清除时调用：丢掉挂起的崩溃会话，气泡随之消失。
   *
   * 这里**不**解除写盘挂起——清除的语义是"本次运行不再记录会话"，
   * 解除挂起会让 800 ms 后的节流写把当前标签又写回去。
   */
  function forgetSessionPrompt(): void {
    if (!crashSession) return
    crashSession = undefined
    restorePromptPending = false
    overlays.hideBubble()
    publish()
    layout()
  }

  /** 本窗口的会话投影：只记恢复需要的最少字段（滚动位置、表单、导航栈一律不记）。 */
  function sessionWindowSnapshot(): SessionWindow {
    const projected: SessionTab[] = []
    for (const tab of tabs) {
      // 设置页与收藏夹管理页都不落盘：它们是随时可重开的内部页，恢复它们只会让用户
      // 多一个「设置」/「收藏夹」标签（且它们的页面状态——选中哪个文件夹——本来就不记）。
      if (tab.internal === 'settings' || tab.internal === 'favorites' || tab.internal === 'history') continue
      const liveUrl = safe(() => tab.view?.webContents.getURL() ?? '', '')
      const liveTitle = safe(() => tab.view?.webContents.getTitle() ?? '', '')
      // 文档还没提交（首帧前 / DNS 未返回 / 已提交旧文档但新导航在途）时以 requestedUrl 为准，
      // 否则投影里会出现 `url: ''` 的标签（被校验器整条丢弃）。
      const url = tab.internal === 'newtab' ? '' : displayAddress(tab, liveUrl)
      /**
       * 不可恢复的标签**不进投影**。
       *
       * 判据必须与 `shared/session.ts` 的 `sanitizeSessionTab()` 一致（`isWebAddress` 就是
       * 那条规则的实现）：校验器会整条丢弃非 http(s) 的标签，而 `writeSessionNow()` 判断
       * "空投影→清库"时数的是**这里的**标签数。两边不一致时，一个"普通但地址还不合法"的
       * 标签会让整份载荷被拒（`INVALID_PARAM`），本次运行从此不再写会话。2026-11-26 实测：
       * 从新标签页输入中文 → 导航长时间不提交文档 → 每次写盘都失败。宁可少一条投影，
       * 也不要让写盘抛异常。
       */
      if (tab.internal !== 'newtab' && !isWebAddress(url)) continue
      projected.push({
        url,
        title: liveTitle || tab.lastTitle || tab.initialTitle,
        engine: tab.engine,
        manualOverride: tab.manualOverride,
        pinned: tab.pinned,
        muted: tab.muted,
        keepAwake: keptAwake(tab),
        ...(tab.internal === 'newtab' ? { internal: 'newtab' as const } : {}),
        ...(tab === active ? { active: true } : {})
      })
    }
    return { tabs: projected }
  }

  /** 内部页就地导航（NTP ↔ 设置 ↔ 收藏夹）：同一会话，历史项追加（与 Chrome 的 CURRENT_TAB 一致）。 */
  function controlInternal(tab: Tab, target: { kind: InternalKind; url: string }): void {
    // 默认档下横条只在 NTP 显示。覆盖为设置/收藏夹/历史页时，先按住到新文档提交；
    // 否则 `internal` 一改就会先收横条，而目标页此时还没画出来。这与 NTP → 网页的
    // `leaveNewTab()` 是同一个提交时序，只是内部页不需要更换 WebContents。
    const holdBar = bookmarkBarShown(tab) &&
      !showsBookmarkBar(currentSettings().bookmarkBar, target.kind)
    if (holdBar) tab.barHold = true
    tab.internal = target.kind
    tab.initialTitle = internalTitles[target.kind]
    tab.error = ''
    tab.failedUrl = undefined
    tab.notice = undefined
    // 标签里发生了真实导航：从「新标签页 Back 回来」记下的 Forward 目标不再成立。
    tab.newTabForwardUrl = undefined
    // 休眠的内部页先重建视图（两种内部页共用 preload，权限按文档 URL 判定）。
    if (!tab.view) revive(tab)
    load(tab, target.url)
    if (holdBar) holdBarUntilCommitted(tab)
    if (active === tab) layout()
    publish()
  }

  /**
   * 打开内部**单例**页（设置页、收藏夹管理页）。
   *
   * 对齐 Chrome 的 `ShowSingletonTabOverwritingNTP`（`chrome/browser/ui/singleton_tabs.cc:76-94`）：
   * ① 窗口内已有同种标签 → 切过去；
   * ② 当前标签正是新标签页 → **就地覆盖**，不新建标签；
   * ③ 都没有 → 新建前台标签。
   *
   * 单例是按**种类**算的（设置与收藏夹各一个）：它们是两件不同的东西，互相顶掉会丢用户的上下文。
   */
  function openSingletonInternal(kind: InternalKind): Tab {
    const existing = tabs.find((item) => item.internal === kind)
    if (existing) {
      select(existing, true)
      return existing
    }
    const current = active
    if (current && current.internal === 'newtab') {
      controlInternal(current, { kind, url: internalUrls[kind] })
      select(current, true)
      return current
    }
    const opened = openInternalTab(kind)
    select(opened, true)
    return opened
  }

  function openSettingsTab(): Tab {
    return openSingletonInternal('settings')
  }

  function openFavoritesTab(): Tab {
    return openSingletonInternal('favorites')
  }

  function openHistoryTab(): Tab {
    return openSingletonInternal('history')
  }

  /**
   * 导航（外壳地址栏、设置页地址栏，以及后续 NTP realbox 共用）。
   *
   * 内部页的规则对齐 Chrome：
   * - `bao://newtab` / `bao://settings` → 就地切换，历史项追加；
   * - 新标签页里输入 http(s) → **同一个标签**换成页面视图（内部会话永不承载网页）；
   * - 设置页里输入 http(s) → 新开普通标签（既有 P2 决策：设置页原地不动）。
   */
  function navigateTab(tab: Tab | undefined, raw: unknown): BrowserResult {
    if (!tab) return fail('unknown-tab')
    // 用户在准备期间输入新地址：导航优先，取消未提交的引擎切换（不覆盖这次导航）。
    cancelEngineSwitch(tab)
    const address = typeof raw === 'string' ? raw : ''
    // 输入解析只有一处（`resolveNavigation`）：像地址就导航，其余按默认搜索引擎搜索。
    // 内部地址（`bao://settings` 等）必须**先**判，否则会被当成关键词搜出去。
    const engine = currentSettings().searchEngine
    if (tab.internal) {
      const internal = parseInternalAddress(address)
      if (internal) {
        const current = safe(() => tab.view?.webContents.getURL() ?? '', '')
        if (internal.kind !== tab.internal || internal.url !== current) controlInternal(tab, internal)
        return { ok: true, state: state() }
      }
      const opened = resolveNavigation(address, engine)
      if (!opened) return fail('invalid-address')
      // 设置页/收藏夹管理页里输入 http(s) → 新开普通标签，原地不动（既有 P2 决策：
      // 内部页不变成网页容器，否则管理页一被顶掉，用户就回不来了）。
      if (tab.internal === 'settings' || tab.internal === 'favorites' || tab.internal === 'history') {
        const resolved = engineFor(opened)
        select(addTab('新标签页', opened, resolved.engine, resolved.source), true)
      } else {
        leaveNewTab(tab, opened)
      }
      return { ok: true, state: state() }
    }
    const url = resolveNavigation(address, engine)
    if (!url) return fail('invalid-address')
    // 站点规则只决定「初始」引擎：用户在这个标签上手动切换过，就沿用他的选择。
    const resolved = tab.manualOverride
      ? { engine: tab.engine, source: 'manual' as EngineSource }
      : engineFor(url)
    if (resolved.engine !== tab.engine) {
      swapView(tab, resolved.engine, resolved.source)
      load(tab, url)
      return { ok: true, state: state() }
    }
    const contents = tab.view?.webContents
    if (!contents) {
      // 休眠标签：唤醒后再导航。
      revive(tab)
      load(tab, url)
      return { ok: true, state: state() }
    }
    if (contents.isDestroyed() || contents.isCrashed()) {
      rebuild(tab, url)
      return { ok: true, state: state() }
    }
    load(tab, url)
    focusContents(contents)
    return { ok: true, state: state() }
  }

  /**
   * 新标签页 → 网页：同一个标签换成页面视图。
   *
   * 内部会话永远不承载 http(s)（否则网页能 `fetch('bao://settings/…')`），所以这里没有
   * 「原地导航」这个选项；NTP 也不在这条新历史里——由 `fromNewTab` + `returnToNewTab`
   * 补出「Back 回 NTP」（`docs/discussions/2026-11-24-new-tab-page-alignment.md` §7 D1）。
   */
  function leaveNewTab(tab: Tab, url: string): void {
    // 手动切过引擎的标签，Forward 回来要沿用同一个引擎。
    const resolved = tab.manualOverride
      ? { engine: tab.engine, source: 'manual' as EngineSource }
      : engineFor(url)
    // 横条按住到新页面提交为止（见 `Tab.barHold`）：要在 `swapView` 之前置位，
    // 否则第一次投影里横条已经收了。
    tab.barHold = true
    // 先清内部身份：`swapView` 才会建页面视图并走站点规则。
    tab.internal = undefined
    tab.initialTitle = '新标签页'
    tab.fromNewTab = true
    tab.newTabForwardUrl = undefined
    swapView(tab, resolved.engine, resolved.source)
    load(tab, url)
    holdBarUntilCommitted(tab)
  }

  /**
   * 新页面**提交**（或明确失败/停止加载）后放开横条，并重排一次页面视图。
   *
   * 三个一次性事件都必须挂：只挂 `did-navigate` 的话，地址打不开时横条会永远按住；
   * 只挂 `did-stop-loading` 的话，慢页面会在白屏期间一直不收，看起来像卡住。
   * 谁先到都行——`release` 是幂等的。
   */
  function holdBarUntilCommitted(tab: Tab): void {
    const contents = tab.view?.webContents
    if (!contents || contents.isDestroyed()) {
      tab.barHold = false
      return
    }
    const release = (): void => {
      contents.removeListener('did-navigate', release)
      contents.removeListener('did-fail-load', release)
      contents.removeListener('did-stop-loading', release)
      contents.removeListener('destroyed', release)
      if (!tab.barHold) return
      tab.barHold = false
      if (active === tab) layout()
      publish()
    }
    contents.once('did-navigate', release)
    contents.once('did-fail-load', release)
    contents.once('did-stop-loading', release)
    contents.once('destroyed', release)
  }

  /**
   * 网页标签的 Back 走到最早一条历史：回到新标签页（重建内部视图）。
   *
   * 旧 WebContents 连同页面状态一起丢弃；Forward 用 `newTabForwardUrl` 重新加载同一地址
   * （这是「NTP 不在页面视图历史里」的既定代价，见方案 §7 D1）。
   */
  function returnToNewTab(tab: Tab): void {
    const url = safe(() => tab.view?.webContents.getURL() ?? '', '')
    tab.newTabForwardUrl = url || undefined
    tab.internal = 'newtab'
    tab.initialTitle = '新标签页'
    tab.error = ''
    tab.failedUrl = undefined
    tab.notice = undefined
    swapView(tab, tab.engine, tab.manualOverride ? 'manual' : 'default')
    load(tab, internalUrls.newtab)
    // 与 Chrome 一致：Back 回到 NTP 后焦点落回地址栏（视图已经是 NTP，交给外壳）。
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.focus()
    if (active === tab) layout()
    publish()
  }

  /**
   * 「后台窗口永不抢前台」合同（沿用旧项目 `focusActive()` 的做法，2026-11-23）：
   * 只有窗口本身已经是前台窗口时，才把焦点交给它的 WebContents。
   *
   * 没有这道闸门时，`select()/swapView()/navigate()` 里的 `webContents.focus()` 会把
   * 一个后台窗口（自动化、或被别的窗口盖住的窗口）拉到前台——用户正在别处打字就被打断。
   */
  function focusContents(contents: WebContents): void {
    if (window.isDestroyed() || !window.isFocused()) return
    if (!contents.isDestroyed()) contents.focus()
  }

  /** 后台标签休眠阈值：10 分钟（开关见设置项 `tab.discard`）。 */
  // 默认 10 分钟；BAO_DISCARD_TTL_MS / BAO_DISCARD_SWEEP_MS 仅供测试缩短时间片。
  // TODO(M3)：TTL 做成设置项 tab.discardTtl（5/10/30 分钟），见 docs/reports/2026-11-24-tab-discard.md §4。
  const DISCARD_TTL_MS = Number(process.env.BAO_DISCARD_TTL_MS ?? 10 * 60_000)
  /** 扫描周期：30 秒。 */
  const DISCARD_SWEEP_MS = Number(process.env.BAO_DISCARD_SWEEP_MS ?? 30_000)

  /**
   * 休眠判定的诊断钩子（ADR-0004 §5）：`BAO_DISCARD_TRACE` 指定文件，未设置时是空操作。
   *
   * 误杀时的第一个问题永远是「它为什么觉得可以睡」，所以理由必须落在**具体命中项**上。
   */
  function traceDiscard(line: string): void {
    const file = process.env.BAO_DISCARD_TRACE
    if (!file) return
    const { appendFileSync } = require('node:fs') as typeof import('node:fs')
    try { appendFileSync(file, `${Date.now()} ${line}\n`) } catch { /* ignore */ }
  }

  /** 每个标签上一次被拒绝的原因：同一原因只记一次，避免 30 秒一轮刷屏。 */
  const discardBlocked = new Map<number, string>()

  function noteDiscardBlocked(tab: Tab, reason: string, detail = ''): void {
    if (discardBlocked.get(tab.id) === reason) return
    discardBlocked.set(tab.id, reason)
    traceDiscard(`tab=${tab.id} 拒绝休眠：${reason} engine=${tab.engine}${detail}`)
  }

  /**
   * 这个标签的**页面上**有没有 Flash 内容（ADR-0004 §2 硬门禁）。
   *
   * 判定逻辑、缓存语义与三个历史坑（不用引擎判定、阴性不缓存、跨帧遍历、fail-closed）
   * 都在 `./flash-probe`，那里是纯模块、有单测，A1 的 Capability 校验层（`flash-content`）
   * 必须复用同一份实现。这里只做接线：把「取主帧」这件唯一需要 Electron 的事做成闭包传进去。
   */
  const flashPresence = new FlashPresenceCache()

  function flashContentOf(tab: Tab, contents: WebContents): Promise<boolean> {
    return detectFlashContent({
      tabId: tab.id,
      binding: bindingOf(tab),
      cache: flashPresence,
      // 主帧已 detach 或 WebContents 已销毁时 getter 会抛：交给纯层按「有 Flash」处理。
      frames: () => {
        try {
          return contents.mainFrame?.framesInSubtree
        } catch {
          return undefined
        }
      }
    })
  }

  /** 让标签进入休眠：销毁它的视图（省掉一整个渲染进程），只保留元数据。 */
  function discardTab(tab: Tab): void {
    cancelEngineSwitch(tab)
    const view = tab.view
    if (!view) return
    tab.lastUrl = safe(() => view.webContents.getURL(), tab.lastUrl ?? '')
    tab.lastTitle = safe(() => view.webContents.getTitle(), tab.lastTitle ?? '')
    if (window.contentView.children.includes(view)) window.contentView.removeChildView(view)
    advanceBinding(tab, 'tab-discarded')
    tab.view = undefined
    tab.discarded = true
    tab.backgroundSince = undefined
    tab.error = ''
    tab.notice = undefined
    discardBlocked.delete(tab.id)
    flashPresence.forget(tab.id)
    traceDiscard(`tab=${tab.id} 休眠 engine=${tab.engine} url=${tab.lastUrl}`)
    if (!view.webContents.isDestroyed()) view.webContents.close()
    publish()
  }

  /**
   * 把标签的**逻辑**静音状态应用到视图的 WebContents。
   *
   * 静音状态存在标签上（`Tab.muted`），不是 WebContents 上：休眠会销毁 WebContents，
   * 会话恢复/引擎切换/崩溃重建会换一个新的，所以每个新建或重建视图的入口都必须
   * 调一次，否则会出现「界面显示静音、实际没静音」。
   */
  function applyMuted(tab: Tab, view: WebContentsView): void {
    const contents = view.webContents
    if (contents.isDestroyed()) return
    contents.setAudioMuted(tab.muted)
  }

  /** 唤醒休眠标签：重建视图并按休眠前的地址重新加载（引擎沿用当前值）。
   *  TODO(M3)：可选恢复导航栈与滚动位置，见 docs/reports/2026-11-24-tab-discard.md §4。 */
  function revive(tab: Tab): void {
    if (tab.view) return
    const view = tab.internal ? createInternalView() : createPageView(tab.engine)
    tab.view = view
    advanceBinding(tab, 'tab-revived')
    tab.discarded = false
    bind(tab, view)
    // 静音跟着标签走：休眠丢掉了 WebContents，醒来必须重新应用（与 swapView 同一条规则）。
    applyMuted(tab, view)
    const url = tab.lastUrl || (tab.internal ? internalUrls[tab.internal] : '')
    if (url) load(tab, url)
    publish()
  }

  /**
   * 定时扫描：把「后台超过 TTL」的标签置为休眠。
   *
   * 守卫（任何一条命中都不休眠）：当前标签、内部页、置顶标签、有效活动租约、正在加载、
   * 含 Flash 内容、正在出声、非 http(s)。
   *
   * 中间两条是 [ADR-0004](../../../docs/adr/0004-liveness-over-memory-reclaim.md) 的硬门禁：
   * **游戏连续性 > 自动化可重复性 > 内存回收**。含 Flash 内容的标签永不自动休眠（游戏状态只在
   * 内存里，销毁视图就丢存档）；加载中被睡会连首屏都拿不回来。"不出声"对游戏是噪声而不是信号
   * ——菜单/读条/回合制等待都可以长时间没音频，所以它只对普通网页有意义。
   *
   * 「用户保持活跃」不再单独判断：它是 `user` owner 的租约，和下载 / 会话恢复 / DevTools
   * 走同一条 `blocksDiscard()` 判定（架构 §7 规则 4）。谁在租约表里，就谁说了算。
   */
  // TODO(M3)：守卫链预留给「自动判定挂机」（长时间无交互 + 持续音频输出），见同一份报告的 §4。
  /** 扫描不可重入：Flash 判定是异步的，两轮重叠会重复探测、重复决策。 */
  let sweepInFlight = false

  /**
   * 休眠资格判定返回的拒绝原因（`undefined` = 现在可以睡）。只用于诊断日志。
   */
  type DiscardRefusal =
    | 'closing'
    | 'discard-off'
    | 'replaced'
    | 'active'
    | 'internal'
    | 'pinned'
    | 'engine-switch'
    | 'lease'
    | 'destroyed'
    | 'crashed'
    | 'loading'
    | 'audible'
    | 'not-web'
    | 'no-background-since'
    | 'ttl'
    | 'navigated'

  /**
   * 休眠资格的**唯一**判据（2026-11-28 审计 P2）。
   *
   * 为什么必须提成函数：`flashContentOf()` 是跨帧异步探测，等它回来的那几百毫秒里，
   * 用户可以授予租约（下载/播放）、固定标签、把 `tab.discard` 改成 never、发起引擎切换、
   * 把标签拖到别的窗口……旧实现只在探测**前**判一次、探测**后**补三条（view/active/loading），
   * 于是"探测前合格、探测后不合格"的标签仍然会被 `discardTab()` 睡掉。
   *
   * 对 Flash 浏览器来说错误休眠 = 游戏进度丢失，ADR-0004 把这条列为最高优先级硬门禁，
   * 所以这里**同一份判据跑两遍**，两次都通过才允许睡。
   */
  function discardVerdict(tab: Tab, contents: WebContents | undefined, now: number): DiscardRefusal | undefined {
    if (closing || closeRequested || window.isDestroyed()) return 'closing'
    if (currentSettings().tabDiscard === 'never') return 'discard-off'
    // 视图被重建/移交（`tab.view` 换人）时，手上这个 contents 已经不是该睡的那个。
    if (!contents || tab.view?.webContents !== contents) return 'replaced'
    if (tab === active) return 'active'
    if (tab.internal) return 'internal'
    if (tab.pinned) return 'pinned'
    if (tab.engineSwitch) return 'engine-switch'
    if (activityLeases.blocksDiscard(tab.id, now)) return 'lease'
    if (contents.isDestroyed()) return 'destroyed'
    if (contents.isCrashed()) return 'crashed'
    if (contents.isLoading()) return 'loading'
    if (safe(() => contents.isCurrentlyAudible(), false)) return 'audible'
    if (!isWebAddress(safe(() => contents.getURL(), ''))) return 'not-web'
    if (tab.backgroundSince === undefined) return 'no-background-since'
    if (now - tab.backgroundSince < DISCARD_TTL_MS) return 'ttl'
    return undefined
  }

  async function sweepDiscard(): Promise<void> {
    if (sweepInFlight || closing || window.isDestroyed()) return
    sweepInFlight = true
    try {
      const now = Date.now()
      // 先回收过期租约再判定：owner 崩溃或忘记释放时，标签不会被永久锁活。
      activityLeases.sweepExpired(now)
      if (currentSettings().tabDiscard === 'never') return
      for (const tab of tabs) {
        const contents = tab.view?.webContents
        if (!contents) continue
        const first = discardVerdict(tab, contents, now)
        if (first === 'lease') {
          // 租约期间不计入后台时长：休眠资格从租约结束时刻重新计时，
          // 否则「挂了 1 小时的标签被下载租约保护 2 分钟」会在租约一结束就被立刻丢弃。
          tab.backgroundSince = now
          continue
        }
        // 正在做两阶段引擎切换的标签先不睡：切换是用户/自动化**刚发起**的动作，而
        // `discardTab()` 第一件事就是 `cancelEngineSwitch()`——睡掉它等于把用户的操作取消掉。
        // 候选准备最长 15 s，睡晚一轮没有代价。
        if (first === 'engine-switch') {
          noteDiscardBlocked(tab, 'engine-switch-pending')
          continue
        }
        // ADR-0004 硬门禁①：加载中的标签不睡（否则连首屏都回不来，更别说页面里的游戏）。
        if (first === 'loading') {
          noteDiscardBlocked(tab, 'loading')
          continue
        }
        // 第一次见到这个后台标签：从"现在"开始计 TTL，这一轮不睡。
        if (first === 'no-background-since') {
          tab.backgroundSince = now
          continue
        }
        if (first !== undefined) continue
        // 冻结"这次判定针对哪一个文档"：探测期间发生主帧导航就作废这次结果
        // （新文档可能带 Flash，旧探测答的是旧文档）。
        const fence = { binding: bindingOf(tab), navigation: navigationOf(tab) }
        // ADR-0004 硬门禁②：含 Flash 内容的标签永不自动休眠。
        // 只有**真要睡**的标签才付这次跨帧探测：探测放在 TTL 之后，才不会被"早期阴性"骗过
        // （页面可以在首次探测之后才插入播放器）。阳性结果由绑定代际粘住。
        if (await flashContentOf(tab, contents)) {
          noteDiscardBlocked(tab, 'flash-content', ` url=${safe(() => contents.getURL(), '')}`)
          continue
        }
        // 探测是异步的：**同一份判据**再跑一遍，并额外比对代际。
        const second = discardVerdict(tab, contents, Date.now())
        if (second === 'lease') {
          tab.backgroundSince = Date.now()
          continue
        }
        if (second !== undefined) {
          traceDiscard(`tab=${tab.id} 探测后不再合格：${second}`)
          continue
        }
        if (bindingOf(tab) !== fence.binding || navigationOf(tab) !== fence.navigation) {
          traceDiscard(`tab=${tab.id} 探测期间导航/重建，放弃休眠`)
          continue
        }
        discardTab(tab)
      }
    } finally {
      sweepInFlight = false
    }
  }

  /** 切换活动标签时维护「后台起点」：新活动标签清零，旧活动标签重新计时。 */
  function markBackground(tab: Tab | undefined): void {
    if (!tab) return
    tab.backgroundSince = undefined
  }

  function select(tab: Tab, focus = true): void {
    // 休眠标签先唤醒：重建视图 + 重新加载，再走正常的切换流程。
    if (!tab.view) revive(tab)
    const view = tab.view
    if (!view) return
    if (active !== tab) {
      const previous = active
      if (previous && previous.view && window.contentView.children.includes(previous.view)) {
        window.contentView.removeChildView(previous.view)
      }
      active = tab
      // 新活动标签清零；刚离开的那个从此刻开始计「后台时间」。
      markBackground(tab)
      if (previous) previous.backgroundSince = Date.now()
      window.contentView.addChildView(view)
      overlays.setActivePage(view.webContents)
      // 在途候选跟着活动标签走：离开的标签摘掉候选（否则它留在 children 里挡住新标签），
      // 进入的标签若有候选则挂上。
      if (previous) syncAttemptMount(previous)
      syncAttemptMount(tab)
      layout()
    }
    if (focus) {
      // 新标签页与 Chrome 一致：焦点进地址栏（外壳收到状态后聚焦输入框），而不是页面。
      if (tab.internal === 'newtab') {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.focus()
      } else {
        focusContents(view.webContents)
      }
    }
    publish()
  }

  /**
   * 换一个 WebContents（同引擎重建或换引擎）。旧代际事件立即作废。
   * 用于渲染进程崩溃恢复与引擎切换（架构 §3 页面、§3 引擎、§6 M1）。
   */
  function swapView(tab: Tab, engine: BrowserEngine, source: EngineSource): WebContentsView {
    // 其它换视图路径（崩溃重建、跨引擎导航）优先于未提交的引擎切换：先取消候选。
    cancelEngineSwitch(tab)
    const previous = tab.view
    // 内部页重建仍是内部页：不能因为崩溃/快捷键把它换成页面视图。
    const view = tab.internal ? createInternalView() : createPageView(engine)
    advanceBinding(tab, 'tab-rebuilt')
    tab.view = view
    tab.engine = engine
    tab.manualOverride = source === 'manual'
    tab.error = ''
    tab.failedUrl = undefined
    tab.notice = undefined
    bind(tab, view)
    // 静音状态跟着标签走：切引擎重建 WebContents 后必须重新应用（审计 P2）。
    applyMuted(tab, view)
    const measured = active === tab
    if (measured) {
      window.contentView.addChildView(view)
      overlays.setActivePage(view.webContents)
      layout()
    }
    if (previous && window.contentView.children.includes(previous)) window.contentView.removeChildView(previous)
    if (previous && !previous.webContents.isDestroyed()) previous.webContents.close()
    if (measured && !overlays.panelVisible()) focusContents(view.webContents)
    return view
  }

  function rebuild(tab: Tab, url: string): void {
    swapView(tab, tab.engine, tab.manualOverride ? 'manual' : 'default')
    load(tab, url)
  }

  /**
   * 引擎切换（两阶段）：先准备候选视图并等它**真的加载完成**，成功后才提交；
   * 开始新的切换、崩溃重建、休眠、关闭或跨窗口移交都会取消未提交的候选。
   *
   * 结果语义（与文案一一对应）：
   * - `ok`：已提交。若导航栈恢复不了但已用当前地址重开，会带一条 notice（“已切换但降级”），
   *   不会声称回退；
   * - `engine-switch-failed`：**未提交**，旧视图/引擎/代际全部保持不变；
   * - `engine-switch-cancelled`：被新请求/关闭/移交取代，只清理候选。
   *
   * 不承诺恢复 POST 体、Flash 运行时内存态：这些当前接口没有可靠恢复手段。
   */
  async function switchEngine(tab: Tab, engine: BrowserEngine): Promise<BrowserResult> {
    if (tab.engine === engine) {
      // 切回当前引擎 = 取消在途候选；当前页面从未被替换。
      cancelEngineSwitch(tab)
      return { ok: true, state: state() }
    }
    // 新的切换请求取代旧准备：旧候选只清理，不提交。
    cancelEngineSwitch(tab)
    if (!tabs.includes(tab)) return fail('unknown-tab')
    if (!tab.view) revive(tab)
    const oldView = tab.view
    if (!oldView) return fail('engine-switch-failed')

    const oldContents = oldView.webContents
    const destroyed = oldContents.isDestroyed()
    const entries = destroyed ? [] : safe(() => oldContents.navigationHistory.getAllEntries(), [])
    const index = destroyed
      ? 0
      : safe(() => oldContents.navigationHistory.getActiveIndex(), Math.max(entries.length - 1, 0))
    const currentUrl = destroyed ? '' : safe(() => oldContents.getURL(), '')
    const fallbackUrl = tab.failedUrl ?? (isWebAddress(currentUrl) ? currentUrl : '')

    const attempt = createEngineAttempt(tab, engine, 'manual')
    // 准备期间旧页仍可交互：记下此刻的导航版本，提交前必须仍然一致。
    const navVersion = navigationOf(tab)
    const outcome = await Promise.race([
      prepareEngineCandidate(attempt, entries, index, fallbackUrl),
      attempt.cancelSignal
    ])

    if (outcome === 'cancelled') {
      if (tab.engineSwitch === attempt) cancelEngineSwitch(tab)
      return fail('engine-switch-cancelled')
    }
    // 准备期间可能已被新请求取代、标签被关闭/移交，旧视图被重建，或**用户在旧页上导航过**。
    const stillCurrent = tab.engineSwitch === attempt && !attempt.cancelled &&
      tabs.includes(tab) && tab.view === oldView && navigationOf(tab) === navVersion
    if (!stillCurrent) {
      if (tab.engineSwitch === attempt) cancelEngineSwitch(tab)
      if (navigationOf(tab) !== navVersion) {
        // 导航已经生效，用户看到的页面比快照新：不能拿旧栈把它换回去。
        console.error('引擎切换已取消：准备期间旧页发生了导航，提交会覆盖更新的页面。')
      }
      return fail('engine-switch-cancelled')
    }
    if (outcome.status === 'failed') {
      cancelEngineSwitch(tab)
      console.error(`引擎切换未提交（${outcome.reason}），保留原引擎与页面。`)
      return fail('engine-switch-failed')
    }

    commitEngineAttempt(tab, attempt, outcome.status === 'degraded' ? outcome.url : undefined)
    return { ok: true, state: state() }
  }

  /** 取消未提交的引擎切换：只关闭候选，已提交状态不动。 */
  function cancelEngineSwitch(tab: Tab): boolean {
    const attempt = tab.engineSwitch
    if (!attempt) return false
    tab.engineSwitch = undefined
    attempt.cancelled = true
    attempt.cancel()
    detachAttemptView(tab, attempt)
    closeView(attempt.view)
    // 候选可能正挂在窗口里：快照必须跟上去，否则工具栏会一直停在「正在切换」。
    publish()
    return true
  }

  function closeView(view: WebContentsView | undefined): void {
    const contents = view?.webContents
    if (contents && !contents.isDestroyed()) contents.close()
  }

  /** 建候选视图：按「旧代际 + 1」绑定，事件在提交前全部作废（账本代际尚未推进）。 */
  function createEngineAttempt(tab: Tab, engine: BrowserEngine, source: EngineSource): EngineAttempt {
    const view = createPageView(engine)
    const binding = tabRegistry.reserveBinding(tab.id) ?? 1
    bind(tab, view, binding)
    applyMuted(tab, view)
    let cancel = () => {}
    const cancelSignal = new Promise<'cancelled'>((resolve) => {
      cancel = () => resolve('cancelled')
    })
    const attempt: EngineAttempt = {
      token: ++engineSequence,
      engine,
      source,
      view,
      binding,
      cancelled: false,
      cancelSignal,
      cancel
    }
    tab.engineSwitch = attempt
    /**
     * **候选先挂上去，再开始加载**（2026-11-27）：切换过程必须看得见。
     *
     * 旧实现要等 `did-finish-load` 才把候选挂进窗口，于是点击到提交之间（实测 4 s，
     * 上限 15 s）界面一个字节都不变。挂载与「提交」本来是两件事：提交决定**最终留谁**
     * （失败仍原样保留旧视图），挂载只决定**用户此刻看见什么**。
     */
    syncAttemptMount(tab)
    publish()
    return attempt
  }

  /**
   * 把活动标签上在途的候选挂到窗口里（或从窗口里摘下来）。
   *
   * 只挂活动标签：非活动标签的候选看不见，挂上去只会挡住当前标签的页面。
   * 摘下来之后必须把叠加层的输入目标还给已提交视图——`setActivePage()` 换的是
   * `before-input-event` / `before-mouse-event` 的落点，不还回去 Esc 会打在一个已经
   * 不在窗口里的候选上。
   */
  function syncAttemptMount(tab: Tab): void {
    const attempt = tab.engineSwitch
    if (!attempt || window.isDestroyed()) return
    const mounted = window.contentView.children.includes(attempt.view)
    const should = active === tab
    if (should && !mounted) {
      attempt.view.setBounds(pageBounds(tab))
      attempt.view.setVisible(true)
      window.contentView.addChildView(attempt.view)
      overlays.setActivePage(attempt.view.webContents)
      return
    }
    if (!should && mounted) {
      window.contentView.removeChildView(attempt.view)
      const restore = active?.view
      if (restore) overlays.setActivePage(restore.webContents)
    }
  }

  /**
   * 卸载未提交的候选（取消/失败/关闭/移交都走这里）：旧视图从来没被销毁，摘掉候选
   * 就等于「什么都没变」。焦点只在候选自己拿着时才还回去——`navigateTab()` 也会取消
   * 切换，那时焦点该留在地址栏，不能被这里抢回页面。
   */
  function detachAttemptView(tab: Tab, attempt: EngineAttempt): void {
    const contents = attempt.view.webContents
    const hadFocus = !contents.isDestroyed() && contents.isFocused()
    if (window.contentView.children.includes(attempt.view)) window.contentView.removeChildView(attempt.view)
    if (active !== tab || !tab.view) return
    overlays.setActivePage(tab.view.webContents)
    if (hadFocus && !overlays.panelVisible()) focusContents(tab.view.webContents)
  }

  /**
   * 等候选视图**真实的加载结果**：`did-finish-load` 才算成功。
   * `did-fail-load`（非 -3）、渲染进程崩溃、销毁或超时都按失败返回。
   */
  function createLoadWaiter(contents: WebContents): {
    promise: Promise<'loaded' | 'failed'>
    cancel: () => void
  } {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let settle: (outcome: 'loaded' | 'failed') => void = () => {}
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      try {
        contents.removeListener('did-finish-load', onFinish)
        contents.removeListener('did-fail-load', onFail)
        contents.removeListener('render-process-gone', onGone)
        contents.removeListener('destroyed', onDestroyed)
      } catch {
        // 已销毁的 emitter 不再接受监听器操作。
      }
    }
    const finish = (outcome: 'loaded' | 'failed') => {
      if (done) return
      done = true
      cleanup()
      settle(outcome)
    }
    const onFinish = () => finish('loaded')
    // -3 = ERR_ABORTED：被后续导航取代，交给后续事件判断。
    const onFail = (_event: Electron.Event, code: number, _description: string, _url: string, isMainFrame: boolean) => {
      if (isMainFrame && code !== -3) finish('failed')
    }
    const onGone = () => finish('failed')
    const onDestroyed = () => finish('failed')
    const promise = new Promise<'loaded' | 'failed'>((resolve) => {
      settle = resolve
    })
    contents.on('did-finish-load', onFinish)
    contents.on('did-fail-load', onFail)
    contents.on('render-process-gone', onGone)
    contents.once('destroyed', onDestroyed)
    timer = setTimeout(() => finish('failed'), ENGINE_PREPARE_TIMEOUT_MS)
    timer.unref?.()
    return { promise, cancel: () => finish('failed') }
  }

  /** 候选“加载完成”之外再确认确实落在可承载的页面地址上（避免把空白/错误页当成功）。 */
  function candidateAddressReady(contents: WebContents): boolean {
    return isWebAddress(safe(() => contents.getURL(), ''))
  }

  /** 冒烟一次性开关：读走即删除，避免影响后续切换。 */
  function takeEngineFault(name: string): boolean {
    if (process.env[name] !== '1') return false
    delete process.env[name]
    return true
  }

  /**
   * 准备候选视图。成功只认“导航真实完成”（did-finish-load）：
   * - 有导航栈 → `restore()` 后等加载完成；
   * - `restore()` 失败 → 用当前地址重开，成功则返回 `degraded`（已提交但历史降级）；
   * - 没有可恢复地址的空白页 → 视图本身即准备完成。
   */
  async function prepareEngineCandidate(
    attempt: EngineAttempt,
    entries: NavigationEntry[],
    index: number,
    fallbackUrl: string
  ): Promise<EnginePrepareOutcome> {
    const contents = attempt.view.webContents
    const delay = Number(process.env.BAO_ENGINE_SWITCH_PREPARE_DELAY_MS ?? 0)
    if (Number.isFinite(delay) && delay > 0) await new Promise((done) => setTimeout(done, delay))
    if (attempt.cancelled) return { status: 'failed', reason: 'cancelled' }

    // 注入：让候选真实加载一个不可达地址，验证失败分支只清理候选、旧视图保持可用。
    if (takeEngineFault('BAO_ENGINE_SWITCH_FAIL')) {
      const waiter = createLoadWaiter(contents)
      void contents.loadURL('http://127.0.0.1:1/').catch(() => {})
      const outcome = await Promise.race([waiter.promise, attempt.cancelSignal])
      waiter.cancel()
      return outcome === 'loaded' ? { status: 'prepared' } : { status: 'failed', reason: 'load' }
    }

    let restoreFailed = takeEngineFault('BAO_ENGINE_SWITCH_RESTORE_FAIL')
    if (!restoreFailed && entries.length > 0) {
      const waiter = createLoadWaiter(contents)
      /**
       * `restore()` 自己可能一直不返回（审计 P2：Electron 39 没有给恢复独立的截止时间）。
       * 所以**先把调用挂上**，再和「加载完成 / 取消 / 15 s 超时」赛跑：超时后即使 `restore()`
       * 仍然挂着，切换也会结束并清掉候选，不会永久占着 `engineSwitch`（那会连带卡住休眠门禁
       * 和后续切换）。
       */
      const restoreCall = contents.navigationHistory.restore({ entries, index }).then(
        () => 'ok' as const,
        (error: unknown) => {
          // restore() 会异步拉起导航；失败时旧页面仍在，改用当前地址重开。
          console.error('引擎切换：导航栈恢复调用失败，尝试按当前地址重新打开。', error)
          return 'error' as const
        }
      )
      const first = await Promise.race([restoreCall, waiter.promise, attempt.cancelSignal])
      if (first === 'cancelled') {
        waiter.cancel()
        return { status: 'failed', reason: 'cancelled' }
      }
      if (first === 'failed') {
        waiter.cancel()
        return { status: 'failed', reason: 'restore-load' }
      }
      if (first === 'error') {
        waiter.cancel()
        restoreFailed = true
      } else {
        // 'ok'（restore 已返回）或 'loaded'（加载先完成）：都还要等加载真正结束。
        const outcome = await Promise.race([waiter.promise, attempt.cancelSignal])
        waiter.cancel()
        if (outcome === 'cancelled') return { status: 'failed', reason: 'cancelled' }
        if (outcome !== 'loaded') return { status: 'failed', reason: 'restore-load' }
        return candidateAddressReady(contents)
          ? { status: 'prepared' }
          : { status: 'failed', reason: 'restore-load' }
      }
    }

    if (attempt.cancelled) return { status: 'failed', reason: 'cancelled' }
    if (!fallbackUrl) {
      return restoreFailed ? { status: 'failed', reason: 'no-fallback' } : { status: 'prepared' }
    }
    const waiter = createLoadWaiter(contents)
    void contents.loadURL(fallbackUrl).catch(() => {})
    const outcome = await Promise.race([waiter.promise, attempt.cancelSignal])
    waiter.cancel()
    if (outcome === 'loaded' && candidateAddressReady(contents)) {
      return restoreFailed ? { status: 'degraded', url: fallbackUrl } : { status: 'prepared' }
    }
    return { status: 'failed', reason: restoreFailed ? 'fallback-load' : 'load' }
  }

  /** 提交候选：此刻才切视图、推进绑定代际、更新引擎并关闭旧视图。 */
  function commitEngineAttempt(tab: Tab, attempt: EngineAttempt, degradedUrl?: string): void {
    const previous = tab.view
    const view = attempt.view
    tab.engineSwitch = undefined
    // 提交预留代际：账本先推进（并发出 engine-committed 事件），镜像无条件跟上。
    // 注意 `commitReserved` 返回 true 才是正常路径——写成 `if (!commit) 同步镜像` 会让
    // 镜像永远停在旧代际，`live()` 从此恒为假，页面事件全部被忽略（2026-11-26 实测）。
    tabRegistry.commitReserved(tab.id, attempt.binding, 'engine-committed')
    tab.view = view
    tab.engine = attempt.engine
    tab.manualOverride = attempt.source === 'manual'
    tab.error = ''
    tab.failedUrl = undefined
    tab.notice = degradedUrl
      ? { id: nextNoticeId++, message: `已切换引擎，但导航历史未能恢复，已重新打开 ${degradedUrl}` }
      : undefined
    // 准备期间用户可能改过静音：提交时再对齐一次。
    applyMuted(tab, view)
    if (active === tab) {
      window.contentView.addChildView(view)
      overlays.setActivePage(view.webContents)
      layout()
    }
    if (previous && window.contentView.children.includes(previous)) window.contentView.removeChildView(previous)
    closeView(previous)
    if (active === tab && !overlays.panelVisible()) focusContents(view.webContents)
    publish()
  }

  /**
   * 恢复导航栈。`restore()` 只能还原 URL 与滚动/表单状态，POST 体等无法还原 ——
   * 失败时退回最后一个已知地址并给出可理解的恢复动作（架构 §3 引擎）。
   */
  async function restoreHistory(
    tab: Tab,
    entries: NavigationEntry[],
    index: number,
    failure: string
  ): Promise<void> {
    if (entries.length === 0) {
      if (tab.internal) load(tab, internalUrls[tab.internal])
      return
    }
    const view = tab.view
    if (!view) return
    try {
      await view.webContents.navigationHistory.restore({ entries, index })
    } catch (error) {
      if (tab.view !== view || view.webContents.isDestroyed()) return
      const fallback = entries[index]?.url || entries.at(-1)?.url
      tab.notice = { id: nextNoticeId++, message: failure }
      if (fallback) load(tab, fallback)
      tab.host?.notify(tab)
      console.error('无法恢复导航栈。', error)
    }
  }

  /** 把当前标签的引擎记为站点规则（架构 §3 引擎「用户手动切换时可确认记为站点规则」）。 */
  function rememberActiveEngine(tab: Tab): BrowserResult {
    const host = hostOf(tab.failedUrl ?? tab.lastUrl ?? safe(() => tab.view?.webContents.getURL() ?? '', ''))
    if (!host) return fail('no-site')
    if (!engineRules.remember(host, tab.engine)) return fail('site-rule-save-failed')
    tab.manualOverride = false
    publish()
    return { ok: true, state: state() }
  }

  /** 取消当前站点的引擎规则，回到「手动切换」状态（记住要可撤销）。 */
  function forgetActiveEngine(tab: Tab): BrowserResult {
    const host = hostOf(tab.failedUrl ?? tab.lastUrl ?? safe(() => tab.view?.webContents.getURL() ?? '', ''))
    if (!host) return fail('no-site')
    if (!engineRules.forget(host)) return fail('site-rule-save-failed')
    tab.manualOverride = true
    publish()
    return { ok: true, state: state() }
  }

  /** 复制标签页：同 URL、同引擎，作为新标签插到末尾并激活（架构 §3「标签操作」）。 */
  function duplicateTab(tab: Tab): void {
    // 内部页复制出同类内部页：用页面视图去加载 `bao://` 会直接失败（协议只在内部会话）。
    const copy = tab.internal
      ? openInternalTab(tab.internal)
      : addTab(
          tab.initialTitle,
          safe(() => tab.view?.webContents.getURL() ?? tab.lastUrl ?? '', '') || null,
          tab.engine,
          sourceOf(tab)
        )
    // 复制标签继承「保持活跃」标记（挂机场景复制出来的标签同样不该被休眠）：
    // 租约按 tabId 归属，副本必须**新申请**一条自己的，而不是共享原标签的。
    if (keptAwake(tab)) setKeepAwake(copy, true)
    // 也从新标签页起步：复制出来同样能按 Back 回 NTP。
    copy.fromNewTab = tab.fromNewTab
    select(copy, true)
  }

  /**
   * 固定 / 取消固定标签。
   *
   * 固定标签始终排在未固定标签之前（与浏览器习惯一致）：固定时插到最后一条固定标签之后，
   * 取消固定时插到第一条未固定标签之前，保持相对顺序。
   */
  function setPinned(tab: Tab, pinned: boolean): void {
    if (tab.pinned === pinned) return
    const index = tabs.indexOf(tab)
    if (index < 0) return
    tabs.splice(index, 1)
    tab.pinned = pinned
    if (pinned) {
      let insertAt = 0
      for (let cursor = 0; cursor < tabs.length; cursor += 1) {
        if (tabs[cursor].pinned) insertAt = cursor + 1
      }
      tabs.splice(insertAt, 0, tab)
    } else {
      const firstUnpinned = tabs.findIndex((item) => !item.pinned)
      tabs.splice(firstUnpinned < 0 ? tabs.length : firstUnpinned, 0, tab)
    }
    publish()
  }

  /** 静音 / 取消静音：状态记在标签上，重建后由 `swapView` 迁移。 */
  function toggleMuted(tab: Tab): void {
    tab.muted = !tab.muted
    const contents = tab.view?.webContents
    if (contents && !contents.isDestroyed()) contents.setAudioMuted(tab.muted)
    publish()
  }

  /**
   * 原生菜单项的统一分发（2026-11-28 审计 P2）。
   *
   * 右键菜单曾经直接调 `reloadTab` / `closeTab` / `setPinned` / `toggleMuted` / `setKeepAwake`，
   * 而同一批动作从 Vue/IPC 走的是 `runCapability`。于是「策略覆盖」与调用记录
   * （`__baoCapabilityCalls`）只对**部分用户路径**生效——文档里那句「标签动作统一走能力入口」
   * 因此是不成立的。
   *
   * 菜单回调是同步的（`click: () => void`），所以这里是"发出去 + 失败回报"：
   * 结果不能返回给菜单，失败必须自己送回外壳，否则用户看到的就是"点了没反应"。
   */
  function dispatchTabAction(tab: Tab, action: CapabilityAction): void {
    void runCapability({ context: uiContext(), action, target: { tabId: tab.id } })
      .then((result) => {
        if (result.ok) return
        overlays.notifyFailure(browserFailureText[result.code] ?? browserFailureText['invalid-command'])
      })
      .catch((error: unknown) => {
        console.error('标签右键菜单动作失败。', error)
        overlays.notifyFailure(browserFailureText['invalid-command'])
      })
  }

  /** 标签右键菜单：原生菜单，光标位置弹出（比自绘菜单更贴合系统习惯）。 */
  function showTabMenu(tab: Tab): void {
    // 读标签的**逻辑**静音状态而不是当前 WebContents：休眠标签根本没有 WebContents，
    // 按实际值取会把「已静音」显示成「静音标签页」，点下去反而取消静音。
    const muted = tab.muted
    const awake = keptAwake(tab)
    // 内部页没有引擎/静音/复制语义：只留重载、关闭与撤销。
    const template: MenuItemConstructorOptions[] = tab.internal
      ? [
          { label: '重新加载', click: () => dispatchTabAction(tab, { name: 'tab.reload' }) },
          { type: 'separator' },
          { label: '关闭标签页', click: () => dispatchTabAction(tab, { name: 'tab.close' }) },
          { label: '撤销关闭的标签页', enabled: recentlyClosed.length > 0, click: () => void undoClose() }
        ]
      : [
          { label: '重新加载', click: () => dispatchTabAction(tab, { name: 'tab.reload' }) },
          { label: '复制标签页', click: () => dispatchTabAction(tab, { name: 'tab.duplicate' }) },
          { type: 'separator' },
          {
            label: tab.pinned ? '取消固定标签页' : '固定标签页',
            click: () => dispatchTabAction(tab, { name: 'tab.pin', value: !tab.pinned })
          },
          { label: muted ? '取消静音' : '静音标签页', click: () => dispatchTabAction(tab, { name: 'tab.mute', value: !muted }) },
          {
            label: awake ? '允许自动休眠' : '保持活跃（不自动休眠）',
            type: 'checkbox',
            checked: awake,
            click: () => dispatchTabAction(tab, { name: 'tab.keepAwake', value: !awake })
          },
          { type: 'separator' },
          { label: '关闭标签页', click: () => dispatchTabAction(tab, { name: 'tab.close' }) },
          { label: '撤销关闭的标签页', enabled: recentlyClosed.length > 0, click: () => void undoClose() }
        ]
    Menu.buildFromTemplate(template).popup({ window })
    // 冒烟诊断（仅未打包）：原生菜单是系统弹窗，Playwright 点不到；把模板留出来，
    // 用例才能调用某个菜单项的 `click`，验证它真的经过能力入口（见 `__baoCapabilityCalls`）。
    if (!app.isPackaged) {
      (globalThis as unknown as Record<string, unknown>).__baoLastTabMenu = template
    }
  }

  /**
   * 收藏夹横条的右键菜单（Chromium 的 `BookmarkBarView::ShowContextMenu`）。
   *
   * 只有两件事：横条自己显示不显示（三档单选），以及打开收藏夹面板。
   * 刻意**不放**「添加网页」——那是星标的活，混进来会让人以为横条是"新建收藏"的入口。
   */
  function showBookmarkBarMenu(): void {
    const mode = currentSettings().bookmarkBar
    const choose = (value: BookmarkBarMode): void => {
      const outcome = setSetting('bookmark.bar', value)
      if (outcome === 'ok') {
        refreshAllWindows()
        return
      }
      // 菜单回调跑在主进程里，没有"命令结果"可返回：失败必须自己送回外壳，
      // 否则用户看到的就是"点了没反应"（与 `set-setting` 命令同一套文案）。
      overlays.notifyFailure(outcome === 'invalid'
        ? browserFailureText['invalid-setting']
        : browserFailureText['settings-save-failed'])
    }
    const template: MenuItemConstructorOptions[] = [
      {
        label: '显示收藏夹栏',
        submenu: BOOKMARK_BAR_MODES.map((value) => ({
          label: bookmarkBarModeLabels[value],
          type: 'radio' as const,
          checked: mode === value,
          click: () => choose(value)
        }))
      },
      { type: 'separator' },
      { label: '打开收藏夹', click: () => overlays.requestBookmarks() },
      /**
       * 管理页入口：Chromium 的横条右键菜单里同样有 `Manage bookmarks…`
       * （`bookmark_bar_view.cc` 的组织菜单），只是它放在「书签管理器」那一条上。
       */
      { label: '管理收藏夹…', click: () => openFavoritesTab() }
    ]
    Menu.buildFromTemplate(template).popup({ window })
  }

  /**
   * 给标签挂上用户「保持活跃」租约（幂等：显式 leaseId 让重复标记变成续租）。
   *
   * 单独拆出来是因为有两个生产者：右键菜单（`setKeepAwake`）和会话恢复
   * （历史会话里标记过的标签要在重启后重新拿到同一条租约）。
   */
  function markKeepAwake(tab: Tab): void {
    activityLeases.acquire({
      leaseId: keepAwakeLeaseId(tab),
      tabId: tab.id,
      owner: 'user',
      preventsDiscard: true,
      reason: '用户标记「保持活跃」（右键菜单）'
    })
    tab.backgroundSince = undefined
  }

  /**
   * 用户标记「保持活跃」：挂机/游戏标签不被自动休眠；取消标记后重新开始计时。
   *
   * 标记 = `user` owner 的无期限 `preventsDiscard` 租约（架构 §7 规则 3）。
   * 取消标记释放该标签上的全部 `user` 租约，而不是按 ID 删一条：即使有其他入口
   * 申请过 user 租约，用户关掉开关也应该整体生效。
   */
  function setKeepAwake(tab: Tab, value: boolean): void {
    if (value) {
      markKeepAwake(tab)
    } else {
      activityLeases.releaseOwner(tab.id, 'user')
      // 取消标记后从此刻重新计休眠时间（而不是沿用标记前的时间戳）。
      tab.backgroundSince = tab === active ? undefined : Date.now()
    }
    publish()
  }

  function reloadTab(tab: Tab): void {
    // 重新加载优先于未提交的引擎切换：避免提交时用旧导航栈覆盖这次加载。
    cancelEngineSwitch(tab)
    if (!tab.view) {
      // 休眠标签：重新加载等价于唤醒。
      revive(tab)
      return
    }
    const contents = tab.view.webContents
    const url = contents.isDestroyed() ? '' : safe(() => contents.getURL(), '')
    const fallback = tab.failedUrl || url || (tab.internal ? internalUrls[tab.internal] : '')
    if (contents.isDestroyed() || contents.isCrashed()) {
      if (fallback) rebuild(tab, fallback)
      return
    }
    if (tab.failedUrl) load(tab, tab.failedUrl)
    else contents.reload()
  }

  /**
   * 该标签值不值得放进「最近关闭」。
   *
   * 对齐 Chrome 的 `IsTabInteresting`（`components/sessions/core/tab_restore_service_helper.cc:1098-1109`）：
   * 只有一条导航、且就是新标签页的标签不入栈——「撤销关闭」恢复它没有任何信息量。
   * 有历史的 NTP（例如 NTP → 设置 → 后退回 NTP）仍然要能恢复。
   */
  function isRestorable(entries: NavigationEntry[]): boolean {
    if (entries.length > 1) return true
    return !!entries[0] && !isNewTabUrl(entries[0].url)
  }

  function rememberClosed(tab: Tab): void {
    // 休眠标签没有导航栈可留：只记引擎，撤销关闭时按 URL 重建。
    if (!tab.view) {
      if (tab.lastUrl && !isNewTabUrl(tab.lastUrl)) {
        recentlyClosed.push({
          entries: [], index: 0, engine: tab.engine, manualOverride: tab.manualOverride,
          internal: tab.internal, fromNewTab: tab.fromNewTab, lastUrl: tab.lastUrl
        })
        if (recentlyClosed.length > CLOSED_TAB_LIMIT) recentlyClosed.shift()
      }
      return
    }
    const contents = tab.view.webContents
    if (contents.isDestroyed()) return
    const entries = safe(() => contents.navigationHistory.getAllEntries(), [])
    if (entries.length === 0 || !isRestorable(entries)) return
    recentlyClosed.push({
      entries,
      index: safe(() => contents.navigationHistory.getActiveIndex(), entries.length - 1),
      engine: tab.engine,
      manualOverride: tab.manualOverride,
      internal: tab.internal,
      fromNewTab: tab.fromNewTab
    })
    if (recentlyClosed.length > CLOSED_TAB_LIMIT) recentlyClosed.shift()
  }

  function closeTab(tab: Tab): void {
    const index = tabs.indexOf(tab)
    if (index < 0) return
    // 关闭优先于未提交的引擎切换：先取消候选，避免它变成孤儿。
    cancelEngineSwitch(tab)
    const wasActive = active === tab
    rememberClosed(tab)
    tabs.splice(index, 1)
    // 标签关闭就清空它的全部租约：不然租约表会随着「标记过保持活跃的标签」一直长。
    activityLeases.releaseTab(tab.id)
    tabRegistry.close(tab.id)
    advanceBinding(tab, 'tab-closed')
    tab.host = undefined
    if (tab.view && window.contentView.children.includes(tab.view)) window.contentView.removeChildView(tab.view)
    if (active === tab) active = undefined
    if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    if (wasActive) {
      const next = tabs[index] ?? tabs[index - 1]
      select(next ?? openNewTab(), true)
    }
    publish()
  }

  /** 撤销关闭：新建 WebContents 并用 E39 导航栈恢复（架构 §3「撤销关闭」）。 */
  function undoClose(): BrowserResult {
    const closed = recentlyClosed.pop()
    if (!closed) return fail('nothing-to-undo')
    // 内部页撤销关闭要重建**内部视图**，否则会变成"内部标签里跑页面语义"。
    const tab = closed.internal
      ? openInternalTab(closed.internal)
      : addTab('新标签页', null, closed.engine, closed.manualOverride ? 'manual' : 'default')
    tab.fromNewTab = closed.fromNewTab
    select(tab, true)
    if (closed.entries.length === 0 && closed.lastUrl) {
      // 休眠标签没有导航栈：按关闭前的地址重建（与 Chrome 一样重新加载，不恢复页面状态）。
      load(tab, closed.lastUrl)
    } else {
      void restoreHistory(tab, closed.entries, closed.index,
        closed.entries[closed.index]?.url ? '无法恢复完整历史，已打开最后一个地址' : '无法恢复此前关闭的标签页')
    }
    return { ok: true, state: state() }
  }

  /** 标签排序：只改顺序，不动 WebContents（架构 §3「排序」）。 */
  /**
   * 移动标签（拖动排序）。
   *
   * 固定标签必须保持在最左的前缀里（审计 P2：原实现允许把未固定标签拖到固定标签之前，
   * 打破固定前缀）。目标位置按分组夹取，再夹到数组范围内。
   */
  function moveTab(tab: Tab, index: number): void {
    const from = tabs.indexOf(tab)
    if (from < 0 || !Number.isFinite(index)) return
    const pinnedCount = tabs.filter((item) => item.pinned).length
    const low = tab.pinned ? 0 : pinnedCount
    const high = tab.pinned ? Math.max(pinnedCount - 1, 0) : tabs.length - 1
    const to = Math.min(Math.max(Math.trunc(index), low), high)
    if (to === from) return
    tabs.splice(from, 1)
    tabs.splice(to, 0, tab)
    publish()
  }

  function cycleTab(step: number): void {
    if (!active || tabs.length < 2) return
    const index = tabs.indexOf(active)
    select(tabs[(index + step + tabs.length) % tabs.length])
  }

  /**
   * 标签级快捷键由主进程处理：页面视图获得焦点时渲染层的 keydown 收不到，
   * 只有 `before-input-event` 能覆盖「焦点在网页里」的情况（架构 §3 标签合同、§6 M1 输入）。
   */
  function handleShortcut(tab: Tab, input: Input): boolean {
    if (input.type !== 'keyDown') return false
    // F11 / Esc 是窗口级动作，不受 Ctrl 修饰键影响（架构 §3 标签合同的 F11 验证项）。
    if (input.key === 'F11') {
      window.setFullScreen(!window.isFullScreen())
      return true
    }
    if (input.key === 'Escape' && window.isFullScreen()) {
      window.setFullScreen(false)
      return true
    }
    /**
     * F12：页面视图的原生 DevTools（架构 §4「原生 DevTools 优先」）。
     *
     * 必须放在下面 `input.control` 的早退**之前**，也不能要求修饰键：F12 是 Chrome/Edge
     * 同款的单键入口，而应用菜单已被 `Menu.setApplicationMenu(null)` 移除，
     * Electron 不会再有任何默认 accelerator 帮我们打开 DevTools（2026-11-28 补）。
     */
    if (input.key === 'F12') {
      if (tabs.includes(tab)) toggleDevTools(tab)
      return true
    }
    if (!input.control || input.alt || input.meta) return false
    // Ctrl+, ：设置页（Chrome/Edge 同款入口）。
    if (input.key === ',' || input.code === 'Comma') {
      openSettingsTab()
      return true
    }
    if (input.key === 'Tab') {
      cycleTab(input.shift ? -1 : 1)
      return true
    }
    const key = input.key.toLowerCase()
    if (key === 't') {
      if (input.shift) undoClose()
      else select(openNewTab(), true)
      return true
    }
    if (key === 'w') {
      // 用事件对应的标签，而不是本窗口的 active：跨窗移交后事件仍由原监听器触发，
      // 只有按 `tab.host` 分发才不会关错窗口的标签（2026-11-23 审计 P1-4）。
      if (tabs.includes(tab)) closeTab(tab)
      return true
    }
    // Ctrl+H：Chromium 的 IDC_SHOW_HISTORY，打开完整的历史记录单例页。
    if (key === 'h' && !input.shift) {
      openHistoryTab()
      return true
    }
    // Ctrl+Shift+I：与 F12 等价的 DevTools 开关（Chrome 同时保留两个入口）。
    if (key === 'i' && input.shift) {
      if (tabs.includes(tab)) toggleDevTools(tab)
      return true
    }
    return false
  }

  /**
   * 切换当前标签页面的 DevTools。应用菜单被移除后，入口只有 F12 与 Ctrl+Shift+I；
   * 停靠侧与语言偏好都交给 `devtools.ts`（分区级持久化，用户改过就沿用）。
   */
  function toggleDevTools(tab: Tab): void {
    if (!tab.view) return
    togglePageDevTools(tab.view.webContents)
  }

  /** 摘除标签但保留其 WebContents：跨窗口移动时页面状态与插件内存态不变。 */
  function detachTab(id: number): { tab: Tab; index: number } | undefined {
    const index = tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return undefined
    const [tab] = tabs.splice(index, 1)
    // 移交时取消未提交的引擎切换：候选视图不跟着标签走，直接清理。
    cancelEngineSwitch(tab)
    const wasActive = active === tab
    tab.host = undefined
    if (tab.view && window.contentView.children.includes(tab.view)) window.contentView.removeChildView(tab.view)
    if (wasActive) {
      active = undefined
      const next = tabs[index] ?? tabs[index - 1]
      if (next) select(next, false)
      else overlays.setActivePage(undefined)
    }
    publish()
    return { tab, index }
  }

  /**
   * 接管一个标签（跨窗口移交成功、或目标窗初始化失败后的回挂）。
   *
   * `index` 只是调用方在**另一个窗口**里看到的旧位置，不能盲信：等待期间源窗口可能
   * 排序、固定或关闭过。真正落位按本窗口**当前**的固定分组夹取——固定标签只进最左
   * 前缀，未固定标签不能插到固定前缀之前。
   */
  function adoptTab(tab: Tab, index = 0, options: { wake?: boolean; activate?: boolean } = {}): void {
    // 不递增 binding：现有监听器仍然有效，只是改按新宿主分发。
    tab.host = controller
    /**
     * DevTools 自愈跟着标签走（2026-11-28 审计 P1）。
     *
     * 监听器挂在 WebContents 上、跟着标签跨窗口走，但**闭包捕获的是建窗时的那个窗口**。
     * 不移交绑定的话：旧窗口的闭包会在移交后任意时刻把页面重新挂回旧窗口（`live()` 不递增
     * binding，判不出来）；新窗口则完全没有这条自愈。所以这里重新绑一次，旧闭包随后因
     * `tab.host` 不再指向它而自然失效。
     */
    if (tab.view) bindDevToolsSurface(tab, tab.view)
    tab.error = ''
    const requested = Number.isFinite(index) ? Math.trunc(index) : 0
    const pinnedCount = tabs.filter((item) => item.pinned).length
    const at = tab.pinned
      ? Math.min(Math.max(requested, 0), pinnedCount)
      : Math.min(Math.max(requested, pinnedCount), tabs.length)
    tabs.splice(at, 0, tab)
    // 跨窗口移交：身份与代际都不变，只换归属窗口（拖出标签不是重建页面）。
    tabRegistry.migrate(tab.id, window.id)
    /**
     * `wake: false` 用于**失败回挂**：休眠标签本来就没有视图，`select()` 会顺手 `revive()`
     * 把它唤醒并重新加载——那不是"退回原窗口"，是白丢一次休眠（2026-11-26 审计）。
     * 只把元数据与租约挂回去，等用户切到它时再按正常路径唤醒。
     *
     * `activate: false` 用于**拖回标签栏**：Chromium 里拖出去又拖回来的后台标签，回来
     * 之后仍在后台（活动标签是原来那个），不能因为"它刚从别的窗口回来"就抢走选中。
     * 视图此时已经从跟随窗口摘下来了，`select()` 之外没有任何地方需要它出现。
     */
    if (options.wake === false || options.activate === false) {
      publish()
      return
    }
    select(tab, true)
  }

  /** 冒烟诊断：真实视图 id、绑定代际与未提交候选（不进入 UI 投影）。 */
  /**
   * 外壳渲染线程心跳（2026-11-25 演示 §7.7-1）。
   *
   * 共享进程把工具栏与浮层放进同一条渲染主线程，长任务会互相排队；而被占住的主线程**无法**
   * 回答任何 IPC，所以"有没有卡"只能由主进程主动测。回执的往返时间就等于被阻塞的时长。
   *
   * 开关：开发态默认开（test 里要用），成品只在 `BAO_HEARTBEAT=1` 时开。
   * 诊断写入 `BAO_HEARTBEAT_TRACE`（未设置时只 `console.warn` 一次）。
   */
  const heartbeatEnabled = !app.isPackaged || process.env.BAO_HEARTBEAT === '1'
  const heartbeatStallMs = Number(process.env.BAO_HEARTBEAT_STALL_MS ?? 200)
  // `warmup: true`：外壳画出第一帧之前不算卡顿（见 `main/heartbeat.ts` 文件头的 2026-11-26 实测）。
  const heartbeat = new HeartbeatMonitor({ stallMs: heartbeatStallMs, warmup: true })
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let heartbeatWarned = false
  /**
   * 主进程**自己**事件循环最长的一次卡顿（毫秒）。
   *
   * 为什么主进程也要测：一次往返是「主进程发出 → 渲染线程回执 → 主进程处理回执」，
   * **任何一侧**卡住都会把 RTT 抬起来。没有这一项时，主进程的启动/GC 会被误报成
   * 「外壳渲染线程被阻塞」——2026-11-26 的 331 ms 就是照这个错误结论读的。
   * 50 ms 采样一次，取相邻两次采样之间的超期量。
   */
  let mainLagMax = 0
  let mainLagLast = Date.now()
  const mainLagTimer = setInterval(() => {
    const now = Date.now()
    const late = now - mainLagLast - 50
    if (late > mainLagMax) mainLagMax = late
    mainLagLast = now
  }, 50)
  mainLagTimer.unref?.()

  function traceHeartbeat(line: string): void {
    const file = process.env.BAO_HEARTBEAT_TRACE
    if (!file) return
    const { appendFileSync } = require('node:fs') as typeof import('node:fs')
    try {
      appendFileSync(file, `${Date.now()} ${line}\n`)
    } catch {
      // 诊断写盘失败不影响浏览。
    }
  }

  function startHeartbeat(): void {
    if (!heartbeatEnabled || heartbeatTimer) return
    const interval = Number(process.env.BAO_HEARTBEAT_INTERVAL_MS ?? 100)
    heartbeatTimer = setInterval(() => {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return
      window.webContents.send(heartbeatChannels.ping, heartbeat.tick())
    }, interval)
    heartbeatTimer.unref?.()
  }

  function stopHeartbeat(): void {
    if (!heartbeatTimer) return
    clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }

  /**
   * 外壳报来首帧：preload 在 `load` 之后用两次 rAF 发的 `heartbeatChannels.ready`。
   *
   * 冷启动的那笔账照报不误，但只报一次 info——它不是卡顿，是「新渲染进程 + 首帧」的
   * 固有代价（本机实测 200–350 ms，其中没有超过 54 ms 的单个任务）。
   */
  function heartbeatReady(source = 'first-paint'): void {
    const boot = heartbeat.markReady()
    if (boot <= 0) return
    traceHeartbeat(`boot rtt=${Math.round(boot)}ms source=${source} mainLag=${Math.round(mainLagMax)}ms`)
    if (boot > heartbeatStallMs) {
      console.info(`[heartbeat] 外壳冷启动 ${Math.round(boot)} ms（首帧之前：含渲染进程启动、文档解析与首帧，不计入卡顿）`)
    }
  }
  function debugState(): ReturnType<WindowController['debugState']> {
    return tabs.map((tab) => {
      const contents = tab.view?.webContents
      return {
        id: tab.id,
        engine: tab.engine,
        binding: bindingOf(tab),
        navigation: navigationOf(tab),
        viewId: contents?.id,
        viewAlive: Boolean(contents && !contents.isDestroyed()),
        pendingEngine: tab.engineSwitch?.engine
      }
    })
  }

  const controller: WindowController = {
    heartbeatPong(seq: number): void {
      const rtt = heartbeat.onPong(seq)
      if (rtt === undefined) return
      // 每一跳都落盘（只有显式设了 `BAO_HEARTBEAT_TRACE` 才写）：事后才分得清
      // 「首帧前的一次性冷启动」和「运行期真的被占住」。
      traceHeartbeat(
        `sample rtt=${Math.round(rtt)}ms ready=${heartbeat.isReady ? 1 : 0} mainLag=${Math.round(mainLagMax)}ms`
      )
      // 首帧之前的往返是冷启动，交给 `heartbeatReady()` 报告，不进卡顿统计。
      if (!heartbeat.isReady || rtt <= heartbeatStallMs) return
      traceHeartbeat(`stall rtt=${Math.round(rtt)}ms mainLag=${Math.round(mainLagMax)}ms`)
      // 长任务期间每 10 次告警一次，避免刷屏。
      if (!heartbeatWarned || heartbeat.stats().stalls % 10 === 0) {
        heartbeatWarned = true
        // 主进程自己卡住时也把 RTT 抬高：写清是哪一侧，别再让人去查错方向。
        const mainSide = mainLagMax >= heartbeatStallMs / 2
          ? `；同一时间主进程自身卡了约 ${Math.round(mainLagMax)} ms（RTT 含这一段）`
          : ''
        console.warn(`[heartbeat] 外壳渲染线程被阻塞约 ${Math.round(rtt)} ms（阈值 ${heartbeatStallMs} ms${mainSide}）`)
      }
    },
    heartbeatReady,
    heartbeatStats: () => ({ ...heartbeat.stats(), mainLag: Math.round(mainLagMax) }),
    heartbeatReset: () => {
      heartbeat.reset()
      mainLagMax = 0
      mainLagLast = Date.now()
    },
    shellUrl,
    flash: plugins,
    overlays,
    snapshot: state,
    notify,
    isEmpty: () => tabs.length === 0,
    tabCount: () => tabs.length,
    isAlive: () => !closing && !closeRequested && !window.isDestroyed(),
    bounds: () => window.getBounds(),
    /**
     * 拖动期跟随：只改位置，**尺寸钉死在规范尺寸上**。
     *
     * 为什么不能只调 `setPosition`：DIP ↔ 物理像素的换算在非整数缩放（本机 150%）下不是
     * 幂等的。`setPosition` 内部按「当前位置 + 当前尺寸」重建 DIP 矩形再换成物理像素，
     * 取整来回一圈就会在每条边上多出 1 px；下一次再读到的尺寸已经变大，于是再涨 1 px……
     * 实测一次拖动里窗口从 1100×760 长到 1517×1177 还在涨（真机探针，OS 级输入）。
     * 把尺寸显式钉回去，换算就落在同一个物理矩形上，涨不起来。
     *
     * 另一条同等重要：位置没变就不下发。跟随窗口压在指针底下，窗口自己动一下就会让系统
     * 再发一批"同一坐标"的 `pointermove`，每个都会走到这里；不过滤的话，光是这些空转
     * 就能把窗口刷大一圈。
     */
    moveTo: (x: number, y: number) => {
      if (window.isDestroyed()) return
      const nextX = Math.round(x)
      const nextY = Math.round(y)
      if (dragMoveTarget && dragMoveTarget.x === nextX && dragMoveTarget.y === nextY) return
      dragMoveTarget = { x: nextX, y: nextY }
      window.setBounds({ x: nextX, y: nextY, width: canonicalSize.width, height: canonicalSize.height })
    },
    transferSize: () => ({ ...canonicalSize }),
    setTopmost: (on: boolean) => {
      if (window.isDestroyed()) return
      try {
        window.setAlwaysOnTop(on)
      } catch {
        // 窗口正在销毁：忽略即可，没有需要回滚的状态。
      }
    },
    closeWindow: () => {
      if (!window.isDestroyed()) window.destroy()
    },
    detachTab,
    adoptTab,
    openTab: (url) => openUrlInNewTab(url),
    shortcut: handleShortcut,
    refreshSettings: () => {
      updateWindowControls()
      // 预热开关切换要立刻生效：打开就马上升温，关掉就立刻释放已建好的文档。
      if (overlayPrewarmPolicy() === 'always') overlays.prewarm()
      else overlays.release()
    },
    broadcastSettings,
    ownsContents,
    internalSender,
    internalSnapshot,
    openFavoritesPage: () => { openFavoritesTab() },
    openHistoryPage: () => { openHistoryTab() },
    ntpSender,
    ntpSnapshot: ntpState,
    runNtp,
    favoritesSender,
    historySender,
    openHistoryVisit,
    favoritesSnapshot,
    runFavorites,
    forgetSessionPrompt,
    refreshProjection: () => {
      if (!active) return
      // 设置可能改变外壳高度（收藏夹横条就是第一例）：先重排页面视图再投影，
      // 否则横条要等到下一次切标签才把页面让出来。
      layout()
      publish()
    },
    /**
     * 收藏夹被**整体**改动后刷新本窗口（分类清理的「收藏」档）。
     *
     * 与 `publishBookmarks()` 的区别：那个还要补图标、并顺带刷新其它窗口，是给"某一条
     * 收藏变了"用的；这里是进程级的一次性操作，调用方自己遍历所有窗口，所以只做
     * 「投影 + 管理页广播」两件事。
     */
    refreshBookmarks: () => {
      publish()
      broadcastFavorites()
    },
    debugState,
    run
  }

  function activeTab(): Tab | undefined {
    return active
  }

  /**
   * 校验器要的「当前事实」：先把目标标签的快照算好，再交给纯校验器。
   *
   * 为什么在这里算而不是在校验器里：Flash 判定必须跨帧执行脚本（异步），而校验器是纯同步的。
   * 快照是**校验那一刻**的真相，包含它才能让「含 Flash 内容的标签不得销毁」这条门禁生效。
   */
  async function capabilityWorld(invocation: CapabilityInvocation): Promise<CapabilityWorld> {
    const target = invocation.target
    const tabId = target && !isShellRef(target) ? target.tabId : undefined
    const tab = tabId === undefined ? undefined : tabs.find((entry) => entry.id === tabId)
    const identity = tab ? tabRegistry.snapshot(tab.id) : undefined
    let snapshot: CapabilityTabSnapshot | undefined
    if (tab && identity) {
      const contents = tab.view?.webContents
      const alive = Boolean(contents && !contents.isDestroyed())
      // Flash 判定只对「销毁 WebContents」的动作有意义（ADR-0004 门禁在 `tab.discard` 上）。
      // 其他动作一律不探：那是一次跨帧脚本执行，给每次点击加这个延迟只会让 UI 变慢
      // （2026-11-26 实测：导航被拖慢后，地址栏 Enter 与后续动作之间出现可见的时间窗）。
      const needsFlashProbe = invocation.action.name === 'tab.discard'
      const flashContent = needsFlashProbe && alive && contents ? await flashContentOf(tab, contents) : false
      snapshot = {
        tabId: tab.id,
        bindingId: identity.bindingId,
        navigationId: identity.navigationId,
        loading: alive && contents ? safe(() => contents.isLoadingMainFrame(), false) : false,
        flashContent
      }
    }
    return {
      tab: (id) => (snapshot && snapshot.tabId === id ? snapshot : undefined),
      blockedByLease: (id) => activityLeases.blocksDiscard(id),
      // 外壳元素表随指认 UI 落地；在那之前任何 ShellRef 都会被判为"不存在"，这是对的。
      shellElement: () => false
    }
  }

  /**
   * 外壳动作的上下文。UI 适配层的职责就是这一行（架构 §5 规则 2）：
   * 把「当前活动标签」翻译成显式 `tabId`，并把操作者标成 `human-ui`。
   */
  function uiContext(): ActionContext {
    return { actor: 'human-ui', profileId: DEFAULT_PROFILE_ID }
  }

  /**
   * 统一能力入口（A1-c）：**校验 → 记录 → 分发**。
   *
   * 执行仍然走本控制器已有的函数（`setKeepAwake` / `closeTab` / `navigateTab` …）：动作实现
   * 依赖闭包状态（标签表、视图、窗口），搬出去等于重写；这一片先把「谁能做什么」的判定与审计
   * 接上。UI 不再直接改状态，而是走这里——这就是架构 §5 规则 6「人类与自动化共用同一条执行
   * 路径」的落点。
   */
  async function runCapability(invocation: CapabilityInvocation): Promise<BrowserResult> {
    const world = await capabilityWorld(invocation)
    const decision = validateCapabilityCall(invocation, world)
    capabilityCalls.append(invocation, decision)
    if (!decision.ok) {
      // 界面对不上能力的 21 个码：能对上的映射回去，其余统一 `capability-denied`，
      // 细节留在调用记录的稳定码里（message 也带上）。
      return { ok: false, code: browserCodeFor(decision.code), message: `${decision.message}（${decision.code}）` }
    }
    const tab = decision.tabId === undefined ? undefined : tabs.find((entry) => entry.id === decision.tabId)
    if (!tab) return fail('unknown-tab')
    // 分发一律**幂等**：能力动作携带的是"要变成什么"（value / index），不是"翻转一下"。
    // UI 与自动化共用这条路径时，翻转语义在重试下会变成两次翻转。
    switch (invocation.action.name) {
      case 'tab.activate':
        select(tab)
        return { ok: true, state: state() }
      case 'tab.close':
        closeTab(tab)
        return { ok: true, state: state() }
      case 'tab.reload':
        reloadTab(tab)
        return { ok: true, state: state() }
      case 'tab.move':
        moveTab(tab, invocation.action.index)
        return { ok: true, state: state() }
      case 'tab.duplicate':
        duplicateTab(tab)
        return { ok: true, state: state() }
      case 'tab.pin':
        if (tab.pinned !== invocation.action.value) setPinned(tab, invocation.action.value)
        return { ok: true, state: state() }
      case 'tab.mute':
        if (tab.muted !== invocation.action.value) toggleMuted(tab)
        return { ok: true, state: state() }
      case 'tab.keepAwake':
        setKeepAwake(tab, invocation.action.value)
        return { ok: true, state: state() }
      case 'tab.navigate':
        return navigateTab(tab, invocation.action.address)
      case 'tab.setEngine':
        return switchEngine(tab, invocation.action.engine)
      case 'tab.dragDetach':
        return runDragFollow(controller, {
          id: tab.id,
          phase: 'detach',
          screenX: invocation.action.screenX,
          screenY: invocation.action.screenY
        })
      case 'tab.tearoff':
        return tearOffTab(controller, {
          type: 'tearoff',
          id: tab.id,
          screenX: invocation.action.screenX,
          screenY: invocation.action.screenY,
          zone: invocation.action.zone
        })
      default:
        return fail('invalid-command')
    }
  }

  async function run(event: IpcMainInvokeEvent, command: BrowserCommand): Promise<BrowserResult> {
    if (closing) return fail('window-closed')
    const sender = overlays.sender(event)
    if (!sender) return fail('forbidden-sender')
    if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
      return fail('invalid-command')
    }
    if (sender !== 'shell' && command.type !== 'snapshot') {
      const engineAction = command.type === 'set-engine' || command.type === 'remember-engine' || command.type === 'forget-engine'
      // 齿轮飞窗（quick）只允许「写设置」和「打开设置页」；引擎面板只允许引擎操作，
      // 外加「打开设置页」（插件缺失时点 Flash 档要跳到设置页的导入入口）。
      // 收藏夹面板与快捷设置共用同一个飞窗文档（同一个 `quick` 角色）：它额外能收藏/删除/打开收藏，
      // 以及「打开收藏夹管理页」（面板里只做浏览，整理在管理页里做）。
      const settingsAction = command.type === 'set-setting' || command.type === 'open-settings' ||
        command.type === 'open-favorites'
      // 收藏夹/编辑气泡与快捷设置共用同一个飞窗文档（同一个 `quick` 角色）：
      // 它们额外能改写、新建文件夹、删除、打开收藏（**收藏当前页**是外壳的事，不在这一档里）。
      const bookmarkAction = command.type === 'update-bookmark' || command.type === 'remove-bookmark' ||
        command.type === 'open-bookmark' || command.type === 'create-bookmark-folder' ||
        command.type === 'set-bookmarks-expanded'
      const fromPanel = sender === 'panel' && overlays.panelVisible() &&
        (engineAction || command.type === 'open-settings')
      const fromQuick = sender === 'quick' && overlays.quickVisible() && (settingsAction || bookmarkAction)
      if (!fromPanel && !fromQuick) return fail('forbidden-sender')
    }

    switch (command.type) {
      case 'snapshot':
        break
      case 'add':
        select(openNewTab(), true)
        break
      case 'open-settings':
        openSettingsTab()
        break
      /** 打开收藏夹管理页：入口在外壳（横条空态/右键菜单）与收藏夹飞窗底部。 */
      case 'open-favorites':
        openFavoritesTab()
        break
      case 'select':
      case 'close': {
        const tab = tabs.find(({ id }) => id === command.id)
        if (!tab) return fail('unknown-tab')
        // A1-c：标签动作统一走能力入口（校验 → 记录 → 分发）。
        return runCapability({
          context: uiContext(),
          action: { name: command.type === 'select' ? 'tab.activate' : 'tab.close' },
          target: { tabId: tab.id }
        })
      }
      case 'duplicate':
      case 'pin':
      case 'mute':
      case 'tab-menu': {
        const tab = tabs.find(({ id }) => id === command.id)
        if (!tab) return fail('unknown-tab')
        /**
         * 右键菜单：**弹出**菜单是纯外壳交互（不改变浏览器状态），但菜单项**必须**走能力层。
         *
         * 2026-11-28 审计 P2：以前这里把整条 `tab-menu` 都判成"不进能力层"，于是菜单项回调
         * 直接调 `reloadTab`/`closeTab`/…，策略与审计日志对这条用户路径完全失效。
         * 现在 `showTabMenu()` 里的每一项都经 `dispatchTabAction()` → `runCapability`。
         */
        if (command.type === 'tab-menu') {
          showTabMenu(tab)
          break
        }
        return runCapability({
          context: uiContext(),
          action: command.type === 'duplicate'
            ? { name: 'tab.duplicate' }
            : command.type === 'pin'
              ? { name: 'tab.pin', value: !tab.pinned }
              : { name: 'tab.mute', value: !tab.muted },
          target: { tabId: tab.id }
        })
      }
      case 'keep-awake': {
        const tab = tabs.find(({ id }) => id === command.id)
        if (!tab) return fail('unknown-tab')
        // A1-c：外壳不再直接改租约表，而是走统一能力入口（校验 + 记录 + 分发）。
        return runCapability({
          context: { actor: 'human-ui', profileId: DEFAULT_PROFILE_ID },
          action: { name: 'tab.keepAwake', value: command.value },
          target: { tabId: tab.id, expectedBindingId: bindingOf(tab), expectedNavigationId: navigationOf(tab) }
        })
      }
      // 崩溃恢复的两个回答（只有外壳能发，sender 校验在前面已经收窄）。
      case 'restore-session':
        if (!crashSession) return fail('no-session')
        restoreCrashSession()
        break
      case 'dismiss-session':
        if (!crashSession) return fail('no-session')
        dismissCrashSession()
        break
      case 'drag-detach':
        // 这次手势的授权点：和 tearoff 一样过能力层（身份 + 策略），后面三个相位是内部同步。
        return runCapability({
          context: uiContext(),
          action: { name: 'tab.dragDetach', screenX: command.screenX, screenY: command.screenY },
          target: { tabId: command.id }
        })
      case 'drag-move':
        // 每帧一次相位同步，不进能力层：否则一次拖动会灌进上百条审计记录。
        return runDragFollow(controller, {
          phase: 'move',
          id: command.id,
          screenX: command.screenX,
          screenY: command.screenY
        })
      case 'drag-drop':
        return runDragFollow(controller, {
          phase: 'drop',
          id: command.id,
          screenX: command.screenX,
          screenY: command.screenY,
          zone: command.zone
        })
      case 'drag-cancel':
        return runDragFollow(controller, { phase: 'cancel', id: command.id, screenX: 0, screenY: 0 })
      case 'tearoff':
        // 拖出是显式动作（ADR-0004 §3b：不需要 save→ack），但同样要过能力层的身份与策略校验。
        return runCapability({
          context: uiContext(),
          action: {
            name: 'tab.tearoff',
            screenX: command.screenX,
            screenY: command.screenY,
            zone: command.zone
          },
          target: { tabId: command.id }
        })
      case 'undo-close':
        return undoClose()
      case 'set-engine': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        // 内部页没有引擎：静默换视图会让设置页变成网页容器。
        if (tab.internal) return fail('invalid-command')
        if (command.engine !== 'ppapi' && command.engine !== 'ruffle') return fail('invalid-command')
        if (command.engine === 'ppapi' && !plugins) return fail('engine-unavailable')
        return runCapability({
          context: uiContext(),
          action: { name: 'tab.setEngine', engine: command.engine },
          target: { tabId: tab.id }
        })
      }
      case 'remember-engine':
      case 'forget-engine': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        if (tab.internal) return fail('no-site')
        return command.type === 'remember-engine' ? rememberActiveEngine(tab) : forgetActiveEngine(tab)
      }
      /**
       * 设置写入（架构 §4 数据）。
       *
       * 顺序是刻意的：先落库（失败就返回稳定错误码、**不应用**），成功后才广播。
       * 反过来的话，磁盘满/只读时会变成「界面变了但重启后自己变回去」。
       */
      case 'set-setting': {
        const outcome = setSetting(command.key, command.value)
        if (outcome === 'invalid') return fail('invalid-setting')
        if (outcome === 'unavailable') return fail('storage-unavailable')
        if (outcome === 'save-failed') return fail('settings-save-failed')
        refreshAllWindows()
        break
      }
      case 'move': {
        const tab = tabs.find(({ id }) => id === command.id)
        if (!tab) return fail('unknown-tab')
        return runCapability({
          context: uiContext(),
          action: { name: 'tab.move', index: command.index },
          target: { tabId: tab.id }
        })
      }
      /**
       * 收藏当前页（地址栏星标，Chromium 的 `BookmarkCurrentTab`）。
       *
       * 和 Chromium 一样：**先落库再弹气泡**——`AddIfNotBookmarked` 只往库里加，气泡是"编辑
       * 刚加的那条"。所以这里自己取当前标签的地址与标题，界面不传任何地址；内部页不是站点，
       * 直接拒绝（星标在内部页也不显示）。
       */
      case 'bookmark-page': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        if (tab.internal) return fail('no-site')
        const url = displayAddress(tab, safe(() => tab.view?.webContents.getURL() ?? '', '')).trim()
        if (!isBookmarkableAddress(url)) return fail('invalid-address')
        // 幂等：同一地址只收藏一次（Chromium 按 URL 判重，不看标题）。
        if (!bookmarkNodes().some((entry) => entry.kind === 'url' && entry.url === url)) {
          const title = String(describe(tab).title ?? '')
          if (!addBookmarkData({ parentId: BOOKMARK_BAR_ROOT, kind: 'url', title, url })) {
            return fail('bookmark-save-failed')
          }
          publishBookmarks()
        }
        break
      }
      /**
       * 改写一条收藏（编辑气泡 / 完整编辑器）：名称、地址、文件夹可以只给一个或几个。
       *
       * 地址必须是 http(s)（与"能不能收藏"同一条规则）；文件夹只要求是库里存在的节点，
       * 「不是文件夹」由 `checkPlacement`（经 `moveBookmark`）拒——那是存储层的规则，
       * 这里不重复写一遍。
       */
      case 'update-bookmark': {
        if (typeof command.id !== 'string' || command.id.length === 0) return fail('invalid-command')
        const title = typeof command.title === 'string' ? command.title : undefined
        const url = typeof command.url === 'string' ? command.url.trim() : undefined
        if (url !== undefined && !isBookmarkableAddress(url)) return fail('invalid-address')
        const parentId = typeof command.parentId === 'string' && command.parentId.length > 0
          ? command.parentId
          : undefined
        if (title === undefined && url === undefined && parentId === undefined) return fail('invalid-command')
        const changes = {
          ...(title === undefined ? {} : { title }),
          ...(url === undefined ? {} : { url }),
          ...(parentId === undefined ? {} : { parentId })
        }
        const outcome = updateBookmarkData(command.id, changes)
        if (outcome !== 'ok') {
          // 分清楚「哪里不对」：一次提交三个字段时，"整体失败"必须能被用户理解成
          // "什么都没改" + 具体原因（2026-11-28 审计 P1）。
          return fail(outcome === 'placement'
            ? 'bookmark-placement'
            : outcome === 'invalid-url'
              ? 'bookmark-url-kind'
              : outcome === 'invalid-title'
                ? 'invalid-command'
                : 'bookmark-save-failed')
        }
        publishBookmarks()
        break
      }
      /** 新建文件夹（完整编辑器的「新建文件夹」）：父节点必须是文件夹，名字不能空白。 */
      case 'create-bookmark-folder': {
        const title = typeof command.title === 'string' ? command.title.trim() : ''
        if (!title) return fail('invalid-command')
        const parentId = typeof command.parentId === 'string' && command.parentId.length > 0
          ? command.parentId
          : BOOKMARK_BAR_ROOT
        if (!createBookmarkFolderData({ title, parentId })) return fail('bookmark-save-failed')
        publishBookmarks()
        break
      }
      case 'remove-bookmark': {
        if (typeof command.id !== 'string' || command.id.length === 0) return fail('invalid-command')
        if (!removeBookmarkData(command.id)) return fail('bookmark-save-failed')
        publishBookmarks()
        break
      }
      /**
       * 打开一条收藏：地址取自库里，不取自界面。
       *
       * 这样"被导航的地址"只可能是用户自己收藏过的东西——收藏夹面板因此不需要 `navigate`
       * 那样的任意导航能力（它和快捷设置共用一个飞窗文档）。
       */
      case 'open-bookmark': {
        if (typeof command.id !== 'string' || command.id.length === 0) return fail('invalid-command')
        const node = bookmarkNodes().find((entry) => entry.id === command.id && entry.kind === 'url')
        if (!node?.url) return fail('bookmark-missing')
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        return navigateTab(tab, node.url)
      }
      case 'bookmark-bar-menu':
        showBookmarkBarMenu()
        break
      /** 展开状态（飞窗/管理页点箭头）：与内存快照一起广播，别的窗口的树也跟着变。 */
      case 'set-bookmarks-expanded': {
        setBookmarksExpanded(Array.isArray(command.ids) ? command.ids : [])
        publishBookmarks()
        break
      }
      case 'navigate': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        return runCapability({
          context: uiContext(),
          action: { name: 'tab.navigate', address: command.address },
          target: { tabId: tab.id }
        })
      }
      case 'back': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        cancelEngineSwitch(tab)
        if (tab.internal) {
          if (!tab.view) return fail('unknown-tab')
          tab.view.webContents.navigationHistory.goBack()
          break
        }
        const contents = tab.view?.webContents
        const canGoBack = !!contents && !contents.isDestroyed() &&
          safe(() => contents.navigationHistory.canGoBack(), false)
        // 最早一条历史再往后退：这个标签是从新标签页进来的 → 回到 NTP。
        if (!canGoBack && tab.fromNewTab) {
          returnToNewTab(tab)
          break
        }
        if (!contents) return fail('unknown-tab')
        contents.navigationHistory.goBack()
        break
      }
      case 'forward': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        cancelEngineSwitch(tab)
        if (tab.internal === 'newtab' && tab.newTabForwardUrl) {
          const view = tab.view
          const canForward = !!view && safe(() => view.webContents.navigationHistory.canGoForward(), false)
          if (!canForward) {
            leaveNewTab(tab, tab.newTabForwardUrl)
            break
          }
        }
        if (!tab.view) return fail('unknown-tab')
        tab.view.webContents.navigationHistory.goForward()
        break
      }
      case 'reload': {
        const tab = activeTab()
        if (!tab) return fail('unknown-tab')
        return runCapability({
          context: uiContext(),
          action: { name: 'tab.reload' },
          target: { tabId: tab.id }
        })
      }
      default:
        return fail('invalid-command')
    }
    return { ok: true, state: state() }
  }

  // 共享进程模式（proto）：放行外壳自己发起的叠加层 window.open，其余一律拒绝。
  window.webContents.setWindowOpenHandler((details) => {
    if (!overlays.isOverlayUrl(details.url)) return { action: 'deny' }
    return {
      action: 'allow',
      createWindow: (options) => {
        // Electron 在运行时把 guest 放进 options.webContents，但类型定义里没有这个字段。
        const guest = (options as unknown as { webContents: Electron.WebContents }).webContents
        // 静默创建（2026-11-25）：浮层文档是"后台预热"建出来的，用户此刻可能在别的应用里打字。
        // 记录这一瞬间的焦点，adopt 之后如果被 guest 抢走就还回去。
        const seed = { window: BrowserWindow.getFocusedWindow(), contents: webContents.getFocusedWebContents() }
        if (!overlays.adoptShared(guest)) {
          guest.close()
          return guest
        }
        restoreSeedFocus(seed, guest)
        return guest
      }
    }
  })
  window.webContents.on('before-input-event', (event, input) => {
    if (overlays.escape(input) || (active && handleShortcut(active, input))) event.preventDefault()
  })
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault())
  window.webContents.on('will-redirect', (event) => event.preventDefault())

  /**
   * 外壳渲染进程自愈。
   *
   * 共享飞窗把工具栏和浮层放进了同一个渲染进程（常驻 +114 MB → +6 MB），代价是故障域合并：
   * 浮层里一次崩溃/OOM 会连工具栏一起带走（实测：崩浮层 → 外壳 `isCrashed: true`，
   * 只剩一个窗口壳）。标签页面是各自独立的 WebContents，不受牵连；所以恢复只需要重载外壳
   * 文档，标签、引擎、租约这些状态都在主进程里，重载后由 `snapshot` 重建。
   *
   * 限流：60 秒内最多重载 3 次——崩溃循环时反复闪屏比停住更糟。
   */
  const shellCrashes: number[] = []
  window.webContents.on('render-process-gone', (_event, details) => {
    if (closing || closeRequested || window.isDestroyed()) return
    if (details.reason === 'clean-exit') return
    const now = Date.now()
    shellCrashes.push(now)
    while (shellCrashes.length > 0 && now - shellCrashes[0] > 60_000) shellCrashes.shift()
    // 外壳没了，浮层视图的「打开」状态对不上（共享模式下它已随进程一起死），先按关闭处理。
    overlays.release()
    if (shellCrashes.length > 3) return
    traceSelfHeal(details.reason)
    window.webContents.reload()
    // 常驻档在自愈重载后要自己回来：重载前浮层已按关闭处理，新文档不会替用户悬停。
    window.webContents.once('did-finish-load', () => {
      if (!window.isDestroyed() && overlayPrewarmPolicy() === 'always') overlays.prewarm()
    })
  })

  /**
   * 自愈的诊断钩子（仅测试用）：把「崩溃 → 重载 → 工具栏回来没有」写进文件。
   *
   * 为什么用文件而不是断言：渲染进程崩溃后，Playwright 的 Page 句柄永久失效
   * （`Target crashed`，也不会再发 `window` 事件），测试驱动没法从页面侧确认恢复。
   * 所以由主进程自己写证据，测试只读文件。环境变量 `BAO_SELFHEAL_TRACE` 未设置时是空操作。
   */
  function traceSelfHeal(reason: string): void {
    const file = process.env.BAO_SELFHEAL_TRACE
    if (!file) return
    const { appendFileSync } = require('node:fs') as typeof import('node:fs')
    const write = (line: string): void => {
      try { appendFileSync(file, `${Date.now()} ${line}\n`) } catch { /* ignore */ }
    }
    write(`gone reason=${reason}`)
    window.webContents.once('did-finish-load', () => {
      void window.webContents.executeJavaScript('({ gear: Boolean(document.querySelector(".gear-button")), tabs: document.querySelectorAll(".tab").length })')
        .then((value) => write(`recovered ${JSON.stringify(value)}`))
        .catch((error) => write(`recover-failed ${String((error as Error).message)}`))
    })
  }

  function updateWindowControls(): void {
    if (closing || window.isDestroyed()) return
    window.setTitleBarOverlay({
      ...windowPalette[currentTheme()],
      height: TAB_BAR_HEIGHT
    })
    publish()
  }

  /** 设置变化后推给本窗口的内部页：设置页拿设置快照，新标签页拿 NTP 快照，管理页拿收藏夹快照。 */
  function broadcastSettings(): void {
    const settingsSnapshot = internalSnapshot()
    const ntpSnapshot = ntpState()
    // 主题也在管理页的快照里：系统主题一变它就得重绘，所以一起推（同一个 snapshot 实例）。
    const bookmarksSnapshot = favoritesSnapshot()
    for (const tab of tabs) {
      const contents = tab.view?.webContents
      if (!contents || contents.isDestroyed()) continue
      if (tab.internal === 'settings') contents.send(settingsChannels.changed, settingsSnapshot)
      else if (tab.internal === 'newtab') contents.send(ntpChannels.changed, ntpSnapshot)
      else if (tab.internal === 'favorites') contents.send(favoritesChannels.changed, bookmarksSnapshot)
    }
  }

  function ownsContents(contentsId: number): boolean {
    return tabs.some((tab) => tab.view?.webContents.id === contentsId)
  }

  /**
   * 内部设置页的可信判定（三条件同时成立）：
   * ① 是本窗口亲自创建的内部页标签视图；② 是主帧；③ 文档 URL ∈ `bao://settings/*`。
   *
   * 普通页面三条都过不了：它不在标签的 `internal` 集合里，也已被 `guardContents`
   * 的 allow 拦在 `bao://` 之外；`registerPageView` / `overlays.sender` 两条既有特权
   * 通道对它同样是关闭的。
   */
  function internalSender(event: IpcMainInvokeEvent): boolean {
    if (closing) return false
    const tab = tabs.find((item) => item.internal === 'settings' && item.view?.webContents.id === event.sender.id)
    if (!tab) return false
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    return isSettingsUrl(frame.url)
  }

  /**
   * 新标签页的可信判定（与设置页同构的三条件）：
   * ① 是本窗口亲自创建的新标签页视图；② 是主帧；③ 文档 URL ∈ `bao://newtab/*`。
   */
  function ntpSender(event: IpcMainInvokeEvent): boolean {
    if (closing) return false
    const tab = tabs.find((item) => item.internal === 'newtab' && item.view?.webContents.id === event.sender.id)
    if (!tab) return false
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    return isNewTabUrl(frame.url)
  }

  /**
   * 收藏夹管理页的可信判定（与设置页同构的三条件）：
   * ① 是本窗口亲自创建的**管理页**视图；② 是主帧；③ 文档 URL ∈ `bao://favorites/*`。
   *
   * 它是唯一能改收藏夹的内部页，所以这条判定同时是「谁能改收藏」的边界：
   * 网页拿不到这个通道，NTP 与设置页也拿不到（它们的 `tab.internal` 不是 `favorites`）。
   */
  function favoritesSender(event: IpcMainInvokeEvent): boolean {
    if (closing) return false
    const tab = tabs.find((item) => item.internal === 'favorites' && item.view?.webContents.id === event.sender.id)
    if (!tab) return false
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    return isFavoritesUrl(frame.url)
  }

  function historySender(event: IpcMainInvokeEvent): boolean {
    if (closing) return false
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    if (event.sender.id === window.webContents.id) return sameDocument(frame.url, shellUrl)
    if (overlays.sender(event) === 'quick') return true
    const tab = tabs.find((item) => item.internal === 'history' && item.view?.webContents.id === event.sender.id)
    return Boolean(tab && isHistoryUrl(frame.url))
  }

  function openHistoryVisit(id: number): boolean {
    const url = historyUrlData(id)
    if (!url || !/^https?:\/\//i.test(url)) return false
    openUrlInNewTab(url)
    return true
  }

  /**
   * 管理页的写命令（唯一的收藏夹写入口，除了外壳/飞窗那几条）。
   *
   * 校验分两层，与外壳那套一致：
   * 1. **形状**：命令类型与字段类型（页面只能传 id 与字符串，传不了任意对象）；
   * 2. **内容**：id 必须在库里、父节点必须是文件夹——后者由存储层判（`addBookmark` /
   *    `moveBookmark` 的规则一处实现），这里不重写一遍。
   */
  function runFavorites(command: FavoritesCommand): FavoritesCommandResult | Promise<FavoritesCommandResult> {
    if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
      return { ok: false, code: 'invalid-command' }
    }
    const id = typeof (command as { id?: unknown }).id === 'string' ? (command as { id: string }).id : ''
    const title = typeof (command as { title?: unknown }).title === 'string' ? (command as { title: string }).title : ''
    switch (command.type) {
      /**
       * 双击打开：**新前台标签页**（`command_manager.ts:556-558`）。
       *
       * 地址取自库里（`bookmarkNodes()`），页面传不了 URL；打开后管理页留在原标签，
       * 用户可以继续整理——这正是 Chromium 的行为。
       */
      case 'open': {
        if (!id) return { ok: false, code: 'invalid-command' }
        const node = bookmarkNodes().find((entry) => entry.id === id && entry.kind === 'url')
        if (!node?.url) return { ok: false, code: 'bookmark-missing' }
        openUrlInNewTab(node.url)
        return { ok: true, snapshot: favoritesSnapshot() }
      }
      case 'create-folder': {
        if (!title.trim()) return { ok: false, code: 'invalid-command' }
        const parentId = typeof (command as { parentId?: unknown }).parentId === 'string'
          ? (command as { parentId: string }).parentId
          : BOOKMARK_BAR_ROOT
        const createdId = createBookmarkFolderData({ title, parentId })
        if (!createdId) return { ok: false, code: 'bookmark-save-failed' }
        publishBookmarks()
        return { ok: true, snapshot: favoritesSnapshot(), createdId }
      }
      case 'rename': {
        if (!id) return { ok: false, code: 'invalid-command' }
        if (!title.trim()) return { ok: false, code: 'invalid-command' }
        if (!updateBookmarkData(id, { title })) return { ok: false, code: 'bookmark-save-failed' }
        publishBookmarks()
        return { ok: true, snapshot: favoritesSnapshot() }
      }
      case 'remove': {
        if (!id) return { ok: false, code: 'invalid-command' }
        if (!removeBookmarkData(id)) return { ok: false, code: 'bookmark-save-failed' }
        publishBookmarks()
        return { ok: true, snapshot: favoritesSnapshot() }
      }
      /**
       * 拖动排序 / 换文件夹。
       *
       * 存储层先做 `checkPlacement()`（环、永久根、目标不是文件夹），失败给 `placement`——
       * 这与"写盘失败"是两句不同的话，界面各自提示。界面不乐观更新：拖进自己的子孙这种
       * 操作必须**当场拒绝**，先画再回滚会让人以为自己拖成功了。
       */
      case 'move': {
        if (!id) return { ok: false, code: 'invalid-command' }
        const parentId = typeof (command as { parentId?: unknown }).parentId === 'string'
          ? (command as { parentId: string }).parentId
          : ''
        const index = Number((command as { index?: unknown }).index)
        if (!parentId || !Number.isFinite(index)) return { ok: false, code: 'invalid-command' }
        const outcome = moveBookmarkData(id, parentId, Math.trunc(index))
        if (outcome === 'unavailable') return { ok: false, code: 'storage-unavailable' }
        if (outcome === 'placement') return { ok: false, code: 'bookmark-placement' }
        publishBookmarks()
        return { ok: true, snapshot: favoritesSnapshot() }
      }
      /**
       * 导入：**主进程开选择框**（`import-file`）或页面拖放交上文本（`import-html`）。
       *
       * 为什么主进程开框：`<input type=file>` 的"文件类型"标签由系统按 HTML 友好名拼出来，
       * 而这台机器的 `HKCR\htmlfile\FriendlyTypeName` 是条被顶替的 IE 资源串，对话框里会显示成
       * 「此网站已被禁止使用动态传感器和光传感器。(*.shtml;*.html;…)」（2026-11-27 实测截图）。
       * 自己给过滤器名（"书签文件"）就绕开了系统那条名字。
       *
       * 上限 8 MB 是防御：一份几万条的书签导出也就几百 KB，超过这个量级的"书签文件"
       * 不会是用户想导入的东西，而 IPC 载荷不该无界。
       */
      case 'import-file': {
        return dialog.showOpenDialog(window, {
          title: '导入收藏夹',
          buttonLabel: '导入',
          properties: ['openFile'],
          filters: [
            { name: '书签文件（HTML）', extensions: ['html', 'htm'] },
            { name: '所有文件', extensions: ['*'] }
          ]
        }).then((choice) => {
          if (choice.canceled || choice.filePaths.length === 0) {
            return { ok: true, snapshot: favoritesSnapshot(), cancelled: true }
          }
          let html: string
          try {
            // 按字节读再解码：Windows 上的导出偶尔是带 BOM 的 UTF-16，直接 `utf8` 会读到乱码。
            html = decodeBookmarkFile(readFileSync(choice.filePaths[0]))
          } catch (error) {
            console.error('[favorites] 读取书签文件失败。', error)
            return { ok: false, code: 'invalid-command', reason: 'unreadable' }
          }
          return applyImportedHtml(html)
        }, () => ({ ok: false, code: 'invalid-command', reason: 'unreadable' }))
      }
      case 'import-html': {
        const html = typeof (command as { html?: unknown }).html === 'string'
          ? (command as { html: string }).html
          : ''
        return applyImportedHtml(html)
      }
      /** 展开状态：与外壳那条命令写的是同一份数据（`meta` 表）。 */
      case 'set-expanded': {
        const ids = (command as { ids?: unknown }).ids
        setBookmarksExpanded(Array.isArray(ids) ? ids : [])
        publishBookmarks()
        return { ok: true, snapshot: favoritesSnapshot() }
      }
      default:
        return { ok: false, code: 'invalid-command' }
    }
  }

  /** 导入的共同尾巴：校验 → 解析合并 → 广播 → 报数（两条命令共用）。 */
  function applyImportedHtml(html: string): FavoritesCommandResult {
    if (!html.trim()) return { ok: false, code: 'invalid-command', reason: 'empty' }
    if (html.length > 8 * 1024 * 1024) return { ok: false, code: 'invalid-command' }
    const outcome = importBookmarksData(html)
    if (!outcome.ok) {
      if (outcome.reason === 'unavailable') return { ok: false, code: 'storage-unavailable' }
      return { ok: false, code: 'invalid-command', reason: outcome.reason }
    }
    publishBookmarks()
    return {
      ok: true,
      snapshot: favoritesSnapshot(),
      imported: {
        folders: outcome.folders,
        urls: outcome.urls,
        skipped: outcome.skipped,
        toolbarFolder: outcome.toolbarFolder
      }
    }
  }

  /** 新标签页读到的状态：设置子集 + 解析后的主题 + 插件可用性。 */
  function ntpState(): NtpSnapshot {
    const settings = currentSettings()
    return {
      theme: currentTheme(),
      settings: {
        themeMode: settings.themeMode,
        defaultEngine: settings.defaultEngine,
        locale: settings.locale
      },
      flash: plugins,
      flashHint: plugins ? undefined : options.flashHint,
      storage: storageStatus()
    }
  }

  /**
   * 新标签页的窄命令。
   *
   * 两个动作都会让发送方文档消失（设置页覆盖 NTP，或 NTP 换成页面视图），所以先返回
   * IPC 结果、再用 `setImmediate` 执行——否则回复会打在已销毁的帧上。
   */
  function runNtp(event: IpcMainInvokeEvent, command: NtpCommand): NtpCommandResult {
    const tab = tabs.find((item) => item.internal === 'newtab' && item.view?.webContents.id === event.sender.id)
    if (!tab || !isNewTabUrl(safe(() => tab.view?.webContents.getURL() ?? '', ''))) {
      return { ok: false, code: 'forbidden-sender' }
    }
    if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
      return { ok: false, code: 'invalid-command' }
    }
    if (command.type === 'open-settings') {
      setImmediate(() => { if (!closing) openSettingsTab() })
      return { ok: true }
    }
    if (command.type === 'navigate') {
      const url = resolveNavigation(
        typeof command.address === 'string' ? command.address : '',
        currentSettings().searchEngine
      )
      if (!url) return { ok: false, code: 'invalid-address' }
      setImmediate(() => { if (!closing && tabs.includes(tab)) navigateTab(tab, url) })
      return { ok: true }
    }
    if (command.type === 'set-theme') {
      const outcome = setSetting('theme.mode', (command as { mode?: unknown }).mode)
      if (outcome === 'invalid') return { ok: false, code: 'invalid-setting' }
      if (outcome === 'unavailable') return { ok: false, code: 'storage-unavailable' }
      if (outcome === 'save-failed') return { ok: false, code: 'settings-save-failed' }
      refreshAllWindows()
      return { ok: true }
    }
    return { ok: false, code: 'invalid-command' }
  }

  /**
   * 系统主题变化（`themeSource: 'system'` 时由操作系统触发）：
   * 外壳/叠加层重绘 + 内部页也要拿到新的解析主题，否则设置页会停在上一个亮/暗。
   */
  function onNativeThemeUpdated(): void {
    updateWindowControls()
    broadcastSettings()
    // 叠加层常驻（合并视图后一直存在），主题变化必须主动推给它；
    // 之前靠「打开飞窗时顺带 publish」偶然生效，并行/预热的时序一变就漏。
    publish()
  }

  nativeTheme.on('updated', onNativeThemeUpdated)
  window.on('resize', layout)
  /**
   * 规范尺寸跟随**用户**改窗口：读 `getNormalBounds()`（最大化/最小化时也给还原尺寸，
   * Chromium 拖出的新窗口就是还原尺寸，不是工作区大小）。
   *
   * 容差 2 px：我们自己钉尺寸时读回来的值会带取整误差，那不是"用户改了尺寸"，不能记。
   */
  window.on('resize', () => {
    if (window.isDestroyed()) return
    const normal = window.getNormalBounds()
    if (Math.abs(normal.width - canonicalSize.width) <= 2 &&
        Math.abs(normal.height - canonicalSize.height) <= 2) return
    canonicalSize = { width: normal.width, height: normal.height }
  })
  /**
   * 最小化/隐藏期间 `layout()` 会被守卫跳过（`getContentSize()` 是 `0×0`），
   * 而**还原不会补发 `resize`**，所以这三种"又能看见了"的转换必须补一次：
   * - `restore` / `maximize`：最小化→还原（含任务栏点击、最大化按钮）；
   * - `show`：`hide()` → `show()`（接管窗口、托盘、自动化 `showInactive` 路径）。
   *
   * 幂等：矩形没变时 `setBounds` 是空操作，重叠触发（maximize 常连带 resize）不会抖。
   */
  window.on('restore', layout)
  window.on('maximize', layout)
  window.on('show', layout)
  // 关闭一旦开始就标记出来：跨窗口移交的回挂路径据此拒绝把标签塞进正在关闭的窗口。
  window.on('close', () => {
    closeRequested = true
  })
  // 后台标签休眠扫描：每 30 秒一次；开关在设置里（`tab.discard = never` 时整个机制停用，
  // 挂机/自动化场景需要后台标签一直运行）。
  const discardTimer = setInterval(() => { void sweepDiscard() }, DISCARD_SWEEP_MS)
  // 心跳：开发态默认开（前台/隐藏冒烟都用它做长任务门槛），成品只在 `BAO_HEARTBEAT=1` 时开。
  startHeartbeat()
  /**
   * 兜底：8 s 还没等到首帧信号就当作已就绪。
   *
   * 否则一旦 preload 的首帧信号因任何原因没发出来（脚本报错、文档被换掉），心跳会永远停在
   * 冷启动期——不再报卡顿，等于观测瞎掉；宁可退化成"把冷启动也算进去"，也不能不测。
   */
  const heartbeatReadyFallback = setTimeout(() => heartbeatReady('fallback'), 8_000)
  heartbeatReadyFallback.unref?.()
  window.on('closed', () => {
    // 最早抓一次会话投影：后面会逐个关闭 WebContents，标题/地址会退化成空值。
    const finalSession = sessionWindowSnapshot()
    clearInterval(discardTimer)
    clearTimeout(heartbeatReadyFallback)
    // DevTools 摘挂的定时器持有窗口闭包：关窗时必须清掉，否则 150 ms 后还会跑一次闭包。
    clearTimeout(refreshTimer)
    clearInterval(mainLagTimer)
    stopHeartbeat()
    closing = true
    /**
     * 拖动中源窗口消失：跟随窗口**留下**（Chromium 同语义，没有"原位"可回），但会话必须清掉
     * 并取消置顶（2026-11-28 审计 P1）。留着会同时坏三件事：一个永远置顶、无法结束的孤儿窗口；
     * `dragFollow` 永久非空，之后所有合法拖出都被 `invalid-command` 拒掉；别的窗口事件还能
     * 操作这个僵尸会话。
     *
     * 建窗还在飞的那一段不在这里处理——`runDragFollow` 在 `await` 之后会看到
     * `source.isAlive() === false` 并就地收尾（见那里的注释）。
     */
    if (dragFollow?.source === controller) {
      const session = stopDragFollow()
      traceDragFollow(`source window closed during follow tab=${session?.tabId ?? '-'}; follow window keeps the tab`)
    }
    controllers.delete(shellContentsId)
    overlays.dispose()
    nativeTheme.off('updated', onNativeThemeUpdated)
    for (const tab of tabs) {
      cancelEngineSwitch(tab)
      tabRegistry.close(tab.id)
      advanceBinding(tab, 'tab-closed')
      tab.host = undefined
      // 窗口关闭只清理**仍属于本窗口**的标签租约：拖出中的标签已从 `tabs` 摘除，
      // 它的租约必须跟着 tabId 活到新窗口（架构 §7：租约按稳定业务身份归属）。
      activityLeases.releaseTab(tab.id)
      if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    }
    tabs.length = 0
    active = undefined
    // 会话固化：还有别的窗口时，本窗口应从会话里消失；退出过程中或最后一个窗口时保留
    // （Windows 上关掉最后一个窗口就是退出，保留它下次才能恢复）。
    sessionWindows.set(shellContentsId, finalSession)
    if (!sessionQuitting && sessionWindows.size > 1) sessionWindows.delete(shellContentsId)
    writeSessionNow()
  })

  controllers.set(shellContentsId, controller)

  if (options.adopt) {
    // 两阶段接管（2026-11-23 审计 P1-4）：接管放到外壳加载成功之后。
    // 原先先接管再 loadURL，一旦窗口创建/加载失败，`window.on('closed')` 会把
    // 被移交标签的 WebContents 一起关掉，源窗口再想接回时页面已经没了。
  } else if (options.initialAddress) {
    // 命令行带了地址：首个标签按站点规则决定引擎后直接打开（此时不会提示恢复会话）。
    const resolved = engineFor(options.initialAddress)
    const opened = addTab('新标签页', options.initialAddress, resolved.engine, resolved.source)
    select(opened, true)
  } else if (options.initialSession && sessionTabCount(options.initialSession) > 0) {
    // 设置项 `session.startup = continue`：用户主动要求每次恢复，不再提示。
    applySession(options.initialSession)
  } else {
    // 启动只开一个标签页：正常退出后重启**不恢复**会话，崩溃恢复也要等用户点提示条。
    // 多标签由「新建标签页」、崩溃恢复与冒烟测试覆盖。
    select(openNewTab(), false)
  }

  try {
    await window.loadURL(shellUrl)
    if (options.adopt) adoptTab(options.adopt, options.adoptIndex ?? 0)
    // 库里已有的收藏在启动时补一次站点图标（只影响横条/面板里的那一列图标，失败不阻断启动）。
    ensureBookmarkFavicons()
    // 预热飞窗（**在 show 之前**）：外壳文档已经加载完（上面的 await loadURL），此时窗口还不可见，
    // 用户不可能正在输入，所以"建浮层文档"与"用户打字"这两件事不可能重叠。
    // 这条顺序是被实测逼出来的：放到 show 之后、空闲时刻建时，开窗恰好落进"用户填好地址、
    // 还没敲回车"的窗口，回车会被吞掉（见 docs/discussions/2026-11-25-overlay-shared-process-demo.md §7.4）。
    // 自动化模式不预热——那会给「页面视图计数」类断言多一个 webContents。
    // 预热开关（设置项 overlay.prewarm，见 overlayPrewarmPolicy）：开=文档启动后常驻
    // （共享模式每窗口 5–9 MB；第一次点开就是热的）；关=完全不预热，用到才建。
    // 共享模式下 `prewarm()` 只是把"现在就建"推给外壳文档（`overlay-prewarm` 事件），
    // 主进程不自己建——但闸门（canPrewarm / 策略）仍在这里，所以必须调。
    // BAO_NO_PREWARM=1 只用于度量。
    if (!hidden && !background && !closing && !window.isDestroyed() &&
        process.env.BAO_NO_PREWARM !== '1' && overlayPrewarmPolicy() === 'always') overlays.prewarm()
    if (hidden) {
      // 保持 show:false：屏幕与任务栏都不出现（代价：Ruffle 出帧会被节流）。
    } else if (background) {
      applyAutomationWindowMode(window)
    } else if (options.adopt) {
      /**
       * 接管窗口（拖出标签、跨窗移交通道的落点）**立刻 show**，不等首帧。
       *
       * 这条路径的用户动作是"我把标签拖出来了"，窗口必须跟手：这个窗口接管的页面视图是
       * 现成的 WebContents，晚出现 200–350 ms 反而像拖拽没反应。空半帧的代价可以接受
       * （Chromium 自己的拖出窗口也一样，先出窗口再让内容跟上）。
       */
      window.show()
    } else {
      /**
       * 等首帧再 show（2026-11-26 实测）。
       *
       * `await loadURL` 解析时渲染层还没画出第一帧：此时 show 会露出 200–300 ms 的空窗口
       * （本机 FCP 664–780 ms，show 在 430 ms），这段窗口里点齿轮开飞窗也只是排在启动任务
       * 后面，观感正是「一起动就卡一下」。`ready-to-show` 表示渲染层已经画过第一帧，等到它
       * 再 show，窗口一出现就是完整的一帧，第一次点击也落在空闲的渲染线程上。
       */
      showWhenPainted(window, windowPainted)
    }
  } catch (error) {
    closing = true
    controllers.delete(shellContentsId)
    if (!window.isDestroyed()) window.destroy()
    throw error
  }

  return controller
}

/**
 * 窗口出现时机：等渲染层画出第一帧（理由见调用处）。
 *
 * `painted` 由窗口创建时的 `ready-to-show` 监听器维护：已经画过就直接 show，
 * 不能再 `once` 一次（那一次永远不会再来）。接管窗口不走这条路——它们要立刻出现。
 * 兜底 1500 ms：隐藏窗口的首帧在个别环境会被节流，绝不能让窗口永远不出现——
 * 一个"等不到首帧就永远不显示"的浏览器比一次白闪严重得多。
 */
function showWhenPainted(target: BrowserWindow, painted: boolean): void {
  if (target.isDestroyed()) return
  if (painted) {
    target.show()
    return
  }
  let shown = false
  const show = (): void => {
    if (shown || target.isDestroyed()) return
    shown = true
    clearTimeout(fallback)
    target.show()
  }
  const fallback = setTimeout(show, 1_500)
  fallback.unref?.()
  target.once('ready-to-show', show)
}

/**
 * 自动化窗口模式：把窗口做成「可见但完全不可见」。
 *
 * - 未打包构建 + `BAO_SMOKE_BACKGROUND=1`：跳过任务栏、透明（opacity 0）、不可聚焦、
 *   `showInactive()`（不激活）；仍然是一次正常 show，所以渲染/合成不被节流。
 * - `BAO_SMOKE_HIDDEN=1`：直接隐藏（更安静，但 Ruffle 出帧会被节流）。
 *
 * 关掉焦点是刻意的：`webContents.focus()`（切标签、引擎切换）会激活窗口，所以还挂了
 * 「被激活就 blur」的守卫，保证整轮跑动中前台焦点不被打断。
 */
function applyAutomationWindowMode(window: BrowserWindow): void {
  if (!background || window.isDestroyed()) return
  window.on('focus', () => {
    if (!window.isDestroyed()) window.blur()
  })
  window.showInactive()
}

/**
 * 静默创建浮层文档之后把焦点还回去。
 *
 * 实测（2026-11-25，`app/scripts/probe-overlay-focus*.cjs`）：`window.open` + `createWindow`
 * 把 guest 接成 WebContentsView 的做法**不会**改变 OS 激活，也不会移动 WebContents 焦点——
 * 前台悬停预热、后台空闲、以及"用户正在记事本里打字"三种场景下，
 * `BrowserWindow.getFocusedWindow()` / `win.isFocused()` / `webContents.getFocusedWebContents()`
 * 全程不变，按键照常落进原来的输入框。
 *
 * 那为什么还要这一手：这条链路上游**具备**抢焦点的能力（Chromium
 * `WebContentsImpl::CreateNewWindow` 在 `!renderer_started_hidden` 时会先 `widget_view->Show()`
 * 再 `contents_to_load->Focus()`，见 web_contents_impl.cc:5408/5529），当前只是被 Electron 的
 * WCV 宿主形态挡掉了。常驻预热把这个动作挪到了"用户没在操作本窗口"的时刻，一旦上游形态变化
 * （例如 guest 退回真窗口），代价就是随机吞键这种最难复现的故障。所以这里加一道确定性还原：
 * 只在外壳窗口仍 active、且焦点确实被 guest 拿走时才动手，绝不把后台窗口拉到前台。
 */
function restoreSeedFocus(
  seed: { window: BrowserWindow | null; contents: WebContents | null },
  guest: WebContents
): void {
  const owner = seed.window
  if (!owner || owner.isDestroyed() || !owner.isFocused()) return
  if (webContents.getFocusedWebContents() !== guest) return
  const target = seed.contents && !seed.contents.isDestroyed() ? seed.contents : owner.webContents
  if (!target.isDestroyed()) target.focus()
}

/**
 * 新窗口落在拖放点附近，并夹到最近的显示器工作区内。
 *
 * `anchored`（拖动期的跟随窗口）例外：它必须**原样**落在给定坐标上——它从出现到松手
 * 每一帧都在跟手，任何额外平移都会变成一次"窗口跳了一下"，而后续每帧用的锚点又不带这个
 * 偏移，于是跳完就再也回不来。尺寸仍然按工作区夹。
 */
function placeWindow(options: BrowserWindowOptions): { x?: number; y?: number; width: number; height: number } {
  const width = options.width ?? 1100
  const height = options.height ?? 760
  if (options.x === undefined || options.y === undefined) return { width, height }
  const { workArea } = screen.getDisplayNearestPoint({ x: options.x, y: options.y })
  const fitted = {
    width: Math.min(width, workArea.width),
    height: Math.min(height, workArea.height)
  }
  if (options.anchored) return { ...fitted, x: Math.round(options.x), y: Math.round(options.y) }
  return {
    ...fitted,
    x: Math.min(Math.max(options.x - 120, workArea.x), workArea.x + workArea.width - fitted.width),
    y: Math.min(Math.max(options.y - 16, workArea.y), workArea.y + workArea.height - fitted.height)
  }
}

/**
 * 目标窗没建成、且无处可回挂时的确定性清理。
 *
 * 只关 WebContents、释放租约并断开宿主，不写撤销栈：标签的页面已经不可用/没有窗口
 * 可承载，留一条「撤销关闭」只会恢复出空白。任何一步都不依赖源窗口仍然存在。
 */
function discardDetachedTab(tab: Tab): void {
  // 标签已没有窗口可承载：账本先注销（它不会再被任何窗口列出），代际推进只剩
  // 「作废在飞事件」的意义，所以仍然保留。
  tabRegistry.close(tab.id)
  tab.host = undefined
  activityLeases.releaseTab(tab.id)
  const view = tab.view
  tab.view = undefined
  tab.discarded = true
  // 页面可能已经被外部销毁（此时 `view.webContents` 取不到）：只关还活着的那一个。
  const contents = view?.webContents
  if (contents && !contents.isDestroyed()) contents.close()
}

/**
 * 把标签拖出窗口（架构 §3「拖出窗口」、审计 §3 跨窗口移交）。
 *
 * 同一 WebContents 换宿主，页面状态与插件内存态保留。目标窗口初始化是异步的，等待期间
 * 源窗口可能被排序、改固定甚至关闭，所以失败分支必须显式区分：
 * - 源窗口还能接收标签 → 按**当前**固定分组回挂；
 * - 源窗口已关闭 / 页面已失效 → 清理 WebContents 与租约，绝不回挂到已销毁窗口。
 */
async function tearOffTab(
  source: WindowController,
  command: Extract<BrowserCommand, { type: 'tearoff' }>
): Promise<BrowserResult> {
  if (!source.isAlive()) return fail('window-closed')
  /**
   * 最后一个标签不给拖出（产品决定，2026-11-28）。
   *
   * Chromium 允许：它会连源窗口一起关掉。但那等于"一次误拖搬走整扇窗口"，与"拖标签"的
   * 预期不符；要新窗口走窗口动作（文件菜单/新窗口命令），不要把窗口的最后一块内容变成
   * 拖拽的副作用。
   */
  if (source.tabCount() <= 1) return fail('tearoff-last-tab')
  const size = source.transferSize()
  /**
   * 落点分区由外壳给（见 `TabDropZone`）：标签栏要排序、外壳要取消，这两种都不该开新窗。
   *
   * 以前只看"释放点在不在窗口矩形内"就静默返回 `ok`：最大化时窗口铺满工作区，
   * 于是"拖到页面上想拖出"永远被吞掉，界面表现为"松手复原"。
   */
  if (command.zone === 'tabs' || command.zone === 'chrome') return fail('tearoff-zone')
  if (!command.zone) {
    // 没有分区信息的调用方（脚本/测试）：沿用旧判据，落在本窗口内就不处理。
    const frame = source.bounds()
    const inside = command.screenX >= frame.x && command.screenX < frame.x + frame.width &&
      command.screenY >= frame.y && command.screenY < frame.y + frame.height
    if (inside) return { ok: true, state: source.snapshot() }
  }

  const detached = source.detachTab(command.id)
  if (!detached) return fail('unknown-tab')
  const tab = detached.tab

  try {
    await createBrowserWindow({
      shellUrl: source.shellUrl,
      flash: source.flash,
      adopt: tab,
      adoptIndex: detached.index,
      // 窗口矩形是整数 DIP：小数会被截断，150% 缩放下与物理像素取整方向可能相反。
      x: Math.round(command.screenX),
      y: Math.round(command.screenY),
      width: size.width,
      height: size.height
    })
  } catch (error) {
    // 显式失败分支：先判断源窗口此刻还能不能接回这个标签。
    if (!source.isAlive()) {
      discardDetachedTab(tab)
      console.error('跨窗口移动失败，原窗口已关闭，标签已清理。', error)
      return fail('tearoff-source-closed')
    }
    /**
     * 休眠标签**本来就没有视图**：这不是"页面丢了"，而是"要重建"。按失效处理会直接丢掉
     * 用户的标签（连同租约与会话），2026-11-26 审计就是这条。回挂时不要唤醒它。
     */
    if (tab.discarded && !tab.view) {
      source.adoptTab(tab, detached.index, { wake: false })
      console.error('跨窗口移动失败，标签处于休眠态，按元数据退回原窗口。', error)
      return fail('tearoff-failed')
    }
    // `view.webContents` 在页面被外部销毁后可能已经取不到：一律按「页面已失效」处理。
    const contents = tab.view?.webContents
    if (!contents || contents.isDestroyed()) {
      discardDetachedTab(tab)
      console.error('跨窗口移动失败，被移交页面已失效，标签已清理。', error)
      return fail('tearoff-page-lost')
    }
    // 回挂按源窗口**当前**的分组落位（adoptTab 内部夹取），不使用旧索引硬插。
    source.adoptTab(tab, detached.index)
    console.error('跨窗口移动失败，标签已退回原窗口。', error)
    return fail('tearoff-failed')
  }

  // 成功路径同样要防「源窗口在等待期间已经关闭」：`closeWindow()` 对已销毁窗口是空操作。
  if (source.isAlive() && source.isEmpty()) source.closeWindow()
  return { ok: true, state: source.snapshot() }
}

/**
 * 拖动期"跟随窗口"（Chromium 的 detach 语义，`tab_drag_controller.cc:1492`
 * `DetachIntoNewBrowserAndRunMoveLoop`）。
 *
 * 时序：外壳的拖动反馈发现落点分区离开标签栏带（`content`/`outside`）→
 * `drag-follow:detach` 把标签摘到一个新窗口 → 之后每次 `pointermove` 上报 `move`，
 * 窗口跟着指针走 → 松手 `drop`（落在标签栏带就回挂源窗口，否则窗口就地留下）或 `cancel`。
 *
 * 为什么由渲染层上报位置、而不是主进程 16ms 轮询 `screen.getCursorScreenPoint()`：
 * 指针捕获本来就在源窗口的外壳上，`pointermove` 是现成的；轮询要多一个定时器，
 * 而且在合成事件（冒烟）里会跑到真实光标的位置上去，测试就不确定了。
 *
 * 与 Chromium 的差异：Chromium 用系统级 move loop 拖窗口，Electron 没有这个 API，
 * 只能"渲染层报点 + `setBounds`"。抗抖按老项目的三条经验来：尺寸在建窗时钉死、
 * 坐标一律取整、位置没变就不下发（三条都在 `moveTo` 里）。
 */
interface DragFollowSession {
  follow: WindowController
  source: WindowController
  tabId: number
  /** 取消时要回到源窗口的原位置。 */
  sourceIndex: number
  /**
   * 摘出去之前它是不是源窗口的活动标签。
   *
   * 回挂不能一律把它选上：Chromium 里拖出的是后台标签时，原位回来的它仍然在后台，
   * 活动标签还是原来那个。`detachTab` 在摘掉活动标签时会顺手选一个邻居，所以这件事
   * 必须在这里记下来，回挂时再还原。
   */
  wasActive: boolean
  /** 指针在跟随窗口里的锚点（贴着它的标签栏，像"手里捏着"）。 */
  offsetX: number
  offsetY: number
}

const DRAG_FOLLOW_OFFSET = { x: 160, y: 20 }

/**
 * 拖动期跟随的诊断日志（`BAO_TEAROFF_TRACE=1`）。
 *
 * 这条链路只有在真机上用**系统级**输入才跑得出来（合成指针事件不会让窗口跟着指针走），
 * 而它出问题时几乎无法从外部观测：窗口在动、标签在换宿主、外壳可能已经重载过一遍。
 * 把相位写出来，事后才能对齐"什么时候摘的、跟随窗口建没建起来、什么时候回的"。
 */
function traceDragFollow(line: string): void {
  if (!process.env.BAO_TEAROFF_TRACE) return
  console.log(`[drag-follow] ${Date.now()} ${line}`)
}

let dragFollow: DragFollowSession | undefined
/**
 * `detach` 正在建窗（`createBrowserWindow` 是异步的），此时松手可能先到。
 *
 * 渲染层一次 `pointermove` 触发 detach、紧接一次 `pointerup` 触发 drop，是真实会发生的
 * 快拖。不接住的话：drop 找不到会话 → 空操作，随后建好的跟随窗口没人收尾，变成
 * 一个"永远跟着光标、无法结束"的孤儿窗口。
 *
 * 记的是**这次手势的归属**而不是一个裸布尔：建窗期间先到的 move/drop/cancel 也必须校验来源，
 * 否则别的窗口一次 `pointercancel` 就能把这次拖出取消掉（2026-11-28 审计 P1）。
 */
let dragFollowStarting: { source: WindowController; tabId: number } | undefined
/** 建窗期间先到的收尾意图：`'cancel'` 或落点分区。 */
let dragFollowPending: TabDropZone | 'cancel' | undefined
/**
 * 建窗期间最后报来的一次指针位置。
 *
 * 建跟随窗口要几百毫秒（外壳文档加载；并发跑冒烟时更久），这段时间渲染层还在不停上报
 * `move`。丢掉它们，窗口就会先出现在"摘出那一刻"的锚点上、等下一次 move 才被拽过去——
 * 一次可见的跳；要是用户恰好停在那儿不动，它就**永远**差着那一截。
 */
let dragFollowPendingMove: { screenX: number; screenY: number } | undefined

/** 取走建窗期间攒下的最后一次指针位置（取走即清空）。 */
function takePendingMove(): { screenX: number; screenY: number } | undefined {
  const pending = dragFollowPendingMove
  dragFollowPendingMove = undefined
  return pending
}

function stopDragFollow(): DragFollowSession | undefined {
  const session = dragFollow
  if (!session) return undefined
  dragFollow = undefined
  session.follow.setTopmost(false)
  return session
}

/**
 * 标签回源窗口原位并关掉跟随窗口（取消 / 拖回标签栏）。
 *
 * 源窗口已经不在（用户拖到一半把它关掉了）时**就地把标签留在跟随窗口**：没有"原位"可回，
 * 而把它当成"没人要"清掉等于替用户删标签。
 */
function revertDragFollow(session: DragFollowSession): void {
  traceDragFollow(`revert tab=${session.tabId} sourceAlive=${session.source.isAlive()}`)
  // 源窗口已经没了：没有"原位"可回，就地把标签留在跟随窗口里。
  if (!session.source.isAlive()) return
  const detached = session.follow.isAlive() ? session.follow.detachTab(session.tabId) : undefined
  if (detached) {
    // 按源窗口**当前**的分组落位：拖动期间可能有别的标签被固定/关闭。
    session.source.adoptTab(detached.tab, session.sourceIndex, { activate: session.wasActive })
  }
  session.follow.closeWindow()
}

/**
 * 结束跟随：`'cancel'` 或落在标签栏带/壳层上 → 标签回源窗口原位；
 * 其余 → 窗口就地落定（只关掉置顶）。
 *
 * 落定时若源窗口已经被摘空（拖出的是它的最后一个标签），按合同把源窗口关掉：Chromium
 * 的浏览器窗口不会以"零标签"的形态留在桌面上（见
 * `docs/reports/2026-11-22-m1-shell-increment.md` §3「拖出最后一个标签时原窗口关闭」）。
 * **松手之前不关**——否则"拖出去又拖回来"就没有原位可回了（`tearOffTab` 那条同步路径
 * 没有回挂的可能，所以它可以立刻关）。
 */
function finishDragFollow(cancel: 'cancel' | undefined, zone: TabDropZone | undefined): void {
  dragFollowPendingMove = undefined
  const session = stopDragFollow()
  if (!session) {
    traceDragFollow(`finish without session cancel=${cancel ?? '-'} zone=${zone ?? '-'}`)
    return
  }
  traceDragFollow(`finish tab=${session.tabId} cancel=${cancel ?? '-'} zone=${zone ?? '-'}`)
  if (cancel === 'cancel' || zone === 'tabs' || zone === 'chrome') {
    revertDragFollow(session)
    return
  }
  // 拖出的是源窗口的最后一个标签：窗口不留"零标签"形态，就地关掉。
  if (session.source.isAlive() && session.source.isEmpty()) {
    traceDragFollow(`close empty source of tab=${session.tabId}`)
    session.source.closeWindow()
  }
}

async function runDragFollow(
  source: WindowController,
  command: {
    phase: 'detach' | 'move' | 'drop' | 'cancel'
    id: number
    screenX: number
    screenY: number
    zone?: TabDropZone
  }
): Promise<BrowserResult> {
  /**
   * 所有相位都回**发起窗口**的状态。
   *
   * 手势发生在源窗口的外壳上，它拿到返回值就会当成自己的投影套用（外壳 `store.run`）；
   * 回跟随窗口的快照等于把另一个窗口的标签表塞进源窗口的标签栏（两个窗口各有一份独立
   * 的 `revision`，谁大谁生效）。
   */
  const reply = (): BrowserResult => ({ ok: true, state: source.snapshot() })
  if (command.phase === 'detach') {
    // 只允许一个会话：重复 detach 说明渲染层状态机坏了，直接拒绝而不是再建一个窗口。
    if (dragFollow || dragFollowStarting) {
      traceDragFollow(`detach rejected id=${command.id} (session already ${dragFollow ? 'live' : 'starting'})`)
      return fail('invalid-command')
    }
    // 同一个手势里另一个标签可能刚被关掉：到这一刻窗口只剩它，就不要再摘出去。
    if (source.tabCount() <= 1) {
      traceDragFollow(`detach refused tab=${command.id} (last tab in window)`)
      return fail('tearoff-last-tab')
    }
    dragFollowStarting = { source, tabId: command.id }
    dragFollowPending = undefined
    dragFollowPendingMove = undefined
    const wasActive = source.snapshot().activeId === command.id
    const detached = source.detachTab(command.id)
    if (!detached) {
      dragFollowStarting = undefined
      traceDragFollow(`detach unknown tab=${command.id}`)
      return fail('unknown-tab')
    }
    traceDragFollow(`detach tab=${command.id} at=${command.screenX},${command.screenY} wasActive=${wasActive}`)
    const size = source.transferSize()
    /**
     * 建窗成功没有？catch 必须能区分两种失败（2026-11-28 审计 P1）：
     *
     * - `follow === undefined`：**建窗失败**，标签没地方去 → 按 `tearOffTab` 已有的三分支回挂/清理；
     * - `follow !== undefined`：**建窗成功但收尾失败**（`setTopmost`/`moveTo` 撞上刚被销毁的窗口）。
     *   此时标签**已经在跟随窗口里**（`createBrowserWindow` 的 adopt 已完成），再回挂会让同一个
     *   `Tab` 同时属于两个控制器，而跟随窗口关闭时已经注销过账本 → 源窗口出现僵尸标签。
     */
    let follow: WindowController | undefined
    try {
      follow = await createBrowserWindow({
        shellUrl: source.shellUrl,
        flash: source.flash,
        adopt: detached.tab,
        adoptIndex: 0,
        // 跟随窗口从出现到松手每一帧都在跟手：坐标原样落，只夹尺寸（见 `placeWindow`）。
        anchored: true,
        x: Math.round(command.screenX - DRAG_FOLLOW_OFFSET.x),
        y: Math.round(command.screenY - DRAG_FOLLOW_OFFSET.y),
        width: size.width,
        height: size.height
      })
      // 拖动期间必须压在最上层：源窗口的 focusActive 会把它盖住（老项目的教训）。
      follow.setTopmost(true)
      traceDragFollow(`follow ready tab=${detached.tab.id} bounds=${JSON.stringify(follow.bounds())}`)
      /**
       * 建窗期间源窗口没了：**不装会话**，跟随窗口就地成为这个标签的新家
       * （与 `finishDragFollow` 的落定语义一致）。装会话等于把一个已销毁的源窗口记进
       * 手势归属里，后面的 move/drop 只会白跑，窗口还会一直置顶（2026-11-28 审计 P1）。
       */
      if (!source.isAlive()) {
        dragFollowStarting = undefined
        dragFollowPending = undefined
        dragFollowPendingMove = undefined
        follow.setTopmost(false)
        traceDragFollow(`source gone while starting tab=${detached.tab.id}; follow window keeps the tab`)
        return reply()
      }
      // 建窗期间攒下的指针位置：先让窗口落到"此刻的指针"，再交给主循环跟手。
      const pendingMove = takePendingMove()
      if (pendingMove) {
        follow.moveTo(pendingMove.screenX - DRAG_FOLLOW_OFFSET.x, pendingMove.screenY - DRAG_FOLLOW_OFFSET.y)
      }
      dragFollow = {
        follow,
        source,
        tabId: detached.tab.id,
        sourceIndex: detached.index,
        wasActive,
        offsetX: DRAG_FOLLOW_OFFSET.x,
        offsetY: DRAG_FOLLOW_OFFSET.y
      }
      dragFollowStarting = undefined
      // 建窗期间就松手了：立刻把这次收尾补上，别留一个没人管的窗口。
      if (dragFollowPending !== undefined) {
        const pending = dragFollowPending
        dragFollowPending = undefined
        finishDragFollow(pending === 'cancel' ? 'cancel' : undefined, pending === 'cancel' ? undefined : pending)
      }
      return reply()
    } catch (error) {
      dragFollowStarting = undefined
      dragFollowPending = undefined
      dragFollowPendingMove = undefined
      /**
       * 建窗已成功、只是收尾失败：标签已经在跟随窗口里，就把它**就地留下**（等价于落定）。
       * 此时会话可能还没装上（`dragFollow` 仍为空），`stopDragFollow()` 是空操作也没关系。
       */
      if (follow) {
        stopDragFollow()
        traceDragFollow(`dispose after adopt tab=${detached.tab.id} sourceAlive=${source.isAlive()}`)
        console.error('拖动期收尾失败，标签已留在跟随窗口。', error)
        return reply()
      }
      /**
       * 建窗失败。这里必须和 `tearOffTab`（`tearoff` 同步路径）用**同一套**三分支：
       * 源窗口还能收就回挂；收不了就显式销毁，绝不"跳过回挂"了事——那条路径会同时漏掉
       * WebContents、租约与账本条目，用户看到的是「拖出去，标签没了」。
       */
      if (!source.isAlive()) {
        discardDetachedTab(detached.tab)
        console.error('拖动期建跟随窗口失败，原窗口已关闭，标签已清理。', error)
        return fail('tearoff-source-closed')
      }
      if (detached.tab.discarded && !detached.tab.view) {
        source.adoptTab(detached.tab, detached.index, { wake: false })
        console.error('拖动期建跟随窗口失败，标签处于休眠态，按元数据退回原窗口。', error)
        return fail('tearoff-failed')
      }
      const lostContents = detached.tab.view?.webContents
      if (!lostContents || lostContents.isDestroyed()) {
        discardDetachedTab(detached.tab)
        console.error('拖动期建跟随窗口失败，被移交页面已失效，标签已清理。', error)
        return fail('tearoff-page-lost')
      }
      source.adoptTab(detached.tab, detached.index)
      console.error('拖动期建跟随窗口失败，标签已退回原窗口。', error)
      return fail('tearoff-failed')
    }
  }

  /**
   * 会话归属校验（2026-11-28 审计 P1）。
   *
   * `dragFollow` 是**进程级**状态，而 move/drop/cancel 来自各窗口自己的渲染层。不校验的话，
   * 窗口 B 的一次 `pointermove` 会移动窗口 A 的跟随窗口，一次 `pointercancel` 会把 A 的会话
   * 直接结束掉（还会把标签回挂到 A）。按 `(source, tabId)` 认领，对不上的**静默忽略**：
   * 这不是错误，只是别人的手势。
   */
  const session = dragFollow
  if (session && (session.source !== source || session.tabId !== command.id)) {
    traceDragFollow(`${command.phase} ignored tab=${command.id} (session belongs to tab=${session.tabId})`)
    return reply()
  }
  if (!session) {
    /*
     * 建窗还没完成：把"这一刻的状态"记下来，建好后立刻补上。
     * - `move`：只留最后一次坐标（窗口建好要落在当前指针位置上，见 `dragFollowPendingMove`）；
     * - `drop` / `cancel`：留收尾意图（快拖时松手会先于建窗到达）。
     *
     * 同样要校验手势归属：建窗期间别的窗口的 drop/cancel 不该改动这次拖出。
     */
    if (dragFollowStarting) {
      if (dragFollowStarting.source !== source || dragFollowStarting.tabId !== command.id) {
        traceDragFollow(`${command.phase} ignored while starting tab=${command.id} (starting tab=${dragFollowStarting.tabId})`)
        return reply()
      }
      if (command.phase === 'move') {
        dragFollowPendingMove = { screenX: command.screenX, screenY: command.screenY }
      } else {
        traceDragFollow(`pending ${command.phase} zone=${command.zone ?? '-'} while starting`)
        dragFollowPending = command.phase === 'cancel' ? 'cancel' : (command.zone ?? 'outside')
      }
    } else if (command.phase !== 'move') {
      traceDragFollow(`${command.phase} without session tab=${command.id}`)
    }
    return reply()
  }

  if (command.phase === 'move') {
    session.follow.moveTo(command.screenX - session.offsetX, command.screenY - session.offsetY)
    return reply()
  }

  finishDragFollow(command.phase === 'cancel' ? 'cancel' : undefined, command.zone)
  return reply()
}


/**
 * 冒烟专用故障注入，只作用于**跨窗口接管**（`options.adopt`）：
 *
 * - `BAO_TEAROFF_INIT_DELAY_MS`：把目标窗口初始化拖长，给「等待期间源窗口排序 / 改固定 /
 *   关闭」留出确定的时间窗，避免测试靠猜时序；
 * - `BAO_TEAROFF_INIT_FAIL=1`：初始化直接失败（一次性消费，避免影响后续窗口）。
 *
 * 不用真实故障或超时来碰运气；生产环境不设置这两个变量时行为完全不变。
 */
async function injectAdoptFault(options: BrowserWindowOptions): Promise<void> {
  if (!options.adopt) return
  const delay = Number(process.env.BAO_TEAROFF_INIT_DELAY_MS ?? 0)
  if (Number.isFinite(delay) && delay > 0) await new Promise((done) => setTimeout(done, delay))
  if (process.env.BAO_TEAROFF_INIT_FAIL === '1') {
    delete process.env.BAO_TEAROFF_INIT_FAIL
    throw new Error('注入：目标窗口初始化失败')
  }
}

let registered = false

/** 设置是进程级的：一处改动后所有窗口都要重绘（主题/标题栏 overlay/默认引擎）。 */
function refreshAllWindows(): void {
  for (const controller of controllers.values()) {
    controller.refreshSettings()
    controller.broadcastSettings()
    /**
     * 设置可能改变**外壳高度**（收藏夹横条就是第一例）：每个窗口都要重排页面视图。
     *
     * 不能只靠 `refreshSettings()`——那条路径只推内部页；外壳的投影要等下一次
     * `publish()`，横条就会"画出来了、页面还压在下面"。
     */
    controller.refreshProjection()
  }
}

function controllerFor(event: IpcMainInvokeEvent): WindowController | undefined {
  const shell = controllers.get(event.sender.id)
  if (shell) return shell
  for (const controller of controllers.values()) {
    if (controller.overlays.sender(event)) return controller
    // 内部设置页（WebContentsView）：按"本窗口的标签表"认领，拖出窗口后仍然成立。
    if (controller.ownsContents(event.sender.id)) return controller
  }
}

/** 全局只注册一次命令通道，按发送者窗口路由；窗口关闭不注销该通道。 */
export function registerBrowserIpc(): void {
  if (registered) return
  registered = true
  /**
   * 心跳回执：按**发送者 WebContents** 路由回它所属的窗口。
   *
   * 只有外壳文档带这个 preload（页面视图与共享浮层 guest 都没有），所以不需要额外的来源校验；
   * 序号配对在 `HeartbeatMonitor` 里做，孤儿回执直接丢弃。
   */
  ipcMain.on(heartbeatChannels.pong, (event, seq: unknown) => {
    if (typeof seq !== 'number') return
    controllers.get(event.sender.id)?.heartbeatPong(seq)
  })
  /**
   * 外壳首帧信号（preload 两次 rAF 后发出）。
   *
   * 与 pong 同一条来源假设：只有外壳文档带这个 preload。它只让本窗口的心跳结束冷启动期，
   * 重复到达（崩溃自愈重载）是无害的。
   */
  ipcMain.on(heartbeatChannels.ready, (event) => {
    controllers.get(event.sender.id)?.heartbeatReady()
  })
  ipcMain.handle(browserChannels.command, (event, command: unknown) => {
    const controller = controllerFor(event)
    if (!controller) return fail('forbidden-sender')
    return controller.run(event, command as BrowserCommand)
  })
  ipcMain.handle(overlayChannels.command, (event, command: unknown) =>
    controllerFor(event)?.overlays.command(event, command) ?? false)

  /**
   * 内部设置页的窄通道（架构 §4 数据 + §3 IPC）。
   *
   * 和 `browser:command` 分开注册是刻意的：这个通道**只**接受内部页主帧，
   * 外壳/叠加层/页面都拿不到它；反过来内部页也拿不到 `baoBrowser`。
   */
  ipcMain.handle(settingsChannels.read, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return undefined
    return controller.internalSnapshot()
  })
  ipcMain.handle(settingsChannels.write, (event, payload: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) {
      return { ok: false, code: 'forbidden-sender' }
    }
    const record = (payload ?? {}) as { key?: unknown; value?: unknown }
    const outcome = setSetting(record.key, record.value)
    if (outcome === 'invalid') return { ok: false, code: 'invalid-setting' }
    if (outcome === 'unavailable') return { ok: false, code: 'storage-unavailable' }
    if (outcome === 'save-failed') return { ok: false, code: 'settings-save-failed' }
    refreshAllWindows()
    return { ok: true, snapshot: controller.internalSnapshot() }
  })

  /**
   * 清除已保存的会话（设置页「数据」分区的分类清理）。
   *
   * 与设置写通道同构：只有本窗口的内部设置页主帧能调。返回 `false` 表示存储不可用
   * 或写入失败（页面据此提示），不影响已打开的标签。
   */
  ipcMain.handle(settingsChannels.sessionClear, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    return clearStoredSession()
  })

  /**
   * 清除全部收藏夹内容（分类清理的「收藏」档）。
   *
   * 收藏夹是**进程级**数据：清完要让每个窗口重新投影（星标/横条/面板），
   * 并让每个窗口里的管理页收到一次新快照——否则界面会停在"还有收藏"的那一代数据上。
   */
  ipcMain.handle(settingsChannels.bookmarksClear, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    if (!clearBookmarksData()) return false
    for (const item of controllers.values()) item.refreshBookmarks()
    return true
  })

  ipcMain.handle(settingsChannels.historyClear, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    return clearHistoryData()
  })

  /**
   * 设置页里的「管理收藏夹」入口（外观 → 收藏夹栏那张卡）。
   *
   * `setImmediate`：动作会让**发送方文档**所在的标签被顶掉（单例页切走），
   * 先回 IPC 结果再切，否则回复会打在已经不在前台的帧上（与 NTP 的 `open-settings` 同一手法）。
   */
  ipcMain.handle(settingsChannels.openFavorites, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    setImmediate(() => { if (controller.isAlive()) controller.openFavoritesPage() })
    return true
  })

  ipcMain.handle(settingsChannels.openHistory, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    setImmediate(() => { if (controller.isAlive()) controller.openHistoryPage() })
    return true
  })

  /**
   * 清除全部站点引擎规则（「数据」分区的第二档）。
   *
   * 与会话清理不同，这里不动标签：已打开的标签保持当前引擎，只把"来源"重新算成默认。
   * 清完要让每个窗口重新投影一次，否则引擎胶囊会停在"站点已记住 Ruffle"上。
   */
  ipcMain.handle(settingsChannels.engineRulesClear, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    if (!clearEngineRulesData()) return false
    refreshAllWindows()
    for (const item of controllers.values()) item.refreshProjection()
    return true
  })

  /**
   * 忘记**一个站点**的引擎规则（设置页列表里的单行删除）。
   *
   * 发送者校验与「全部清除」同一条（`internalSender`：本窗口标签表 ∧ 主帧 ∧ `bao://settings`），
   * 页面只能传 host 字符串，不能指定引擎或任意键——非空、长度上限之外一律拒绝。
   * 语义与全部清除一致：只删规则表，已打开的标签不重载。
   */
  ipcMain.handle(settingsChannels.engineRuleForget, (event, host: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    if (typeof host !== 'string' || host.length === 0 || host.length > 253) return false
    if (!engineRules.forget(host)) return false
    refreshAllWindows()
    for (const item of controllers.values()) item.refreshProjection()
    return true
  })

  /**
   * 新标签页的窄通道（`bao://newtab`）。
   *
   * 与设置页同构：只接受本窗口新标签页的主帧；设置页、外壳与网页都拿不到这个通道。
   */
  ipcMain.handle(ntpChannels.read, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.ntpSender(event)) return undefined
    return controller.ntpSnapshot()
  })
  ipcMain.handle(ntpChannels.command, (event, command: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.ntpSender(event)) return { ok: false, code: 'forbidden-sender' }
    return controller.runNtp(event, command as NtpCommand)
  })

  /**
   * 收藏夹管理页的窄通道（`bao://favorites`）。
   *
   * 与设置页/新标签页同构：只接受本窗口管理页的主帧。`read` 不给快照以外的东西，
   * `command` 只认那几种类型；两者的拒绝都是 `forbidden-sender`，页面据此显示一句通用文案。
   */
  ipcMain.handle(favoritesChannels.read, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.favoritesSender(event)) return undefined
    return controller.favoritesSnapshot()
  })
  ipcMain.handle(favoritesChannels.command, (event, command: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.favoritesSender(event)) return { ok: false, code: 'forbidden-sender' }
    return controller.runFavorites(command as FavoritesCommand)
  })

  // 历史记录：外壳飞窗与 `bao://history` 共用同一套受控数据合同。
  ipcMain.handle(historyChannels.query, (event, input: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.historySender(event)) {
      return { entries: [], reachedBeginning: true, storage: 'unavailable' }
    }
    const record = input && typeof input === 'object' ? input as HistoryQuery : {}
    return queryHistoryData({
      search: typeof record.search === 'string' ? record.search : undefined,
      limit: typeof record.limit === 'number' ? record.limit : undefined,
      before: typeof record.before === 'number' ? record.before : undefined,
      beforeId: typeof record.beforeId === 'number' ? record.beforeId : undefined
    })
  })
  ipcMain.handle(historyChannels.remove, (event, input: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.historySender(event) || !Array.isArray(input)) return false
    return removeHistoryVisitsData(input.filter((id): id is number => typeof id === 'number'))
  })
  ipcMain.handle(historyChannels.clear, (event) => {
    const controller = controllerFor(event)
    return Boolean(controller?.historySender(event) && clearHistoryData())
  })
  ipcMain.handle(historyChannels.open, (event, id: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.historySender(event) || typeof id !== 'number') return false
    return controller.openHistoryVisit(id)
  })
  ipcMain.handle(historyChannels.openPage, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.historySender(event)) return false
    setImmediate(() => { if (controller.isAlive()) controller.openHistoryPage() })
    return true
  })

  /**
   * Flash 插件状态 / 导入 / 定位（BYOP）。
   *
   * 只有内部设置页能调；对话框与调用哪个路径都由主进程决定（页面拿不到任意文件路径）。
   * 导入只把文件复制到 `<userData>/flash/`，插件注册发生在下一次启动，所以结果里带
   * `restartRequired`。「打开所在文件夹」只接受主进程自己解析出来的路径。
   */
  // 叠加层耗时度量（临时）：只有外壳能读，用来决定「悬停预热」是否值得。
  ipcMain.handle(overlayChannels.metrics, (event) => {
    const controller = controllerFor(event)
    if (!controller || controller.overlays.sender(event) !== 'shell') return undefined
    return controller.overlays.metrics()
  })
  ipcMain.handle(overlayChannels.metricsReset, (event) => {
    const controller = controllerFor(event)
    if (!controller || controller.overlays.sender(event) !== 'shell') return false
    return controller.overlays.resetMetrics()
  })
  ipcMain.handle(settingsChannels.flashStatus, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return undefined
    return flashStatus()
  })
  ipcMain.handle(settingsChannels.flashReveal, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return false
    // 路径只来自主进程解析结果：页面传什么都不采信。
    const status = flashStatus()
    if (!status.found) return false
    shell.showItemInFolder(status.path)
    return true
  })
  ipcMain.handle(settingsChannels.flashImport, async (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.internalSender(event)) return { ok: false, code: 'forbidden-sender' }
    const owner = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.OpenDialogOptions = {
      title: '选择 Flash 插件',
      properties: ['openFile'],
      filters: process.platform === 'win32'
        ? [{ name: 'Flash 插件', extensions: ['dll'] }]
        : [{ name: 'Flash 插件', extensions: ['so', 'dylib'] }]
    }
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, code: 'cancelled' }
    return importFlashPlugin(picked.filePaths[0], flashLoadedPath())
  })
}

/**
 * 冒烟诊断钩子（仅未打包）：
 * - `__baoActivityLeases`：租约表，验证跨窗口移交/引擎切换清理后不留下租约；
 * - `__baoEngineDiagnostics()`：每个窗口每个标签的真实视图 id、绑定代际和未提交候选，
 *   用来断言两阶段引擎切换的提交/回退/清理，而不是只看 UI 提示。
 *
 * 不经过 IPC、不进入成品构建，也不改变任何产品行为。
 */
if (!app.isPackaged) {
  const globals = globalThis as unknown as Record<string, unknown>
  globals.__baoActivityLeases = activityLeases
  globals.__baoHeartbeatReset = () => {
    for (const controller of controllers.values()) controller.heartbeatReset()
  }
  globals.__baoEngineDiagnostics = () => [...controllers.entries()].map(([shellContentsId, controller]) => ({
    shellContentsId,
    tabs: controller.debugState(),
    heartbeat: controller.heartbeatStats()
  }))
  /** 统一能力层的调用记录（A1-c 的诊断面：断言外壳动作真的过了能力入口）。 */
  globals.__baoCapabilityCalls = () => capabilityCalls.list()
  /**
   * 拖动期跟随会话（拖出 / 实时拖出共用）。没有会话时为 `null`。
   *
   * 断言的是两件从外面看不见的事：**源窗口关闭后会话有没有被清掉**（否则孤儿窗口会一直置顶、
   * 后续拖出被永久拒绝），以及**当前会话属于哪个标签**（别的手势不得操作它）。
   */
  globals.__baoTearoffDiagnostics = () => (dragFollow === undefined
    ? null
    : {
        tabId: dragFollow.tabId,
        sourceAlive: dragFollow.source.isAlive(),
        starting: dragFollowStarting !== undefined
      })
}
