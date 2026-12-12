import type { BrowserWindow, Input, IpcMainInvokeEvent, Rectangle, WebContents, WebContentsView } from 'electron'
import type { BrowserCommand, BrowserResult, BrowserState, BrowserTab } from '../../shared/browser'
import type { BrowserEngine, EngineSource } from '../../shared/engine'
import type { HeartbeatStats } from '../heartbeat'
import type { InternalKind } from '../internal-pages'
import type { SettingsSnapshot } from '../../shared/settings'
import type { NtpCommand, NtpCommandResult, NtpSnapshot } from '../../shared/ntp'
import type { OmniboxQuery, OmniboxSuggestion } from '../../shared/omnibox'
import type { FavoritesCommand, FavoritesCommandResult, FavoritesSnapshot } from '../../shared/favorites'
import type { SessionSnapshot } from '../../shared/session'
import type { TabGroup } from '../../shared/tab-groups'
import type { createShellOverlays } from '../shell-overlays'
import type { BrowserHint } from '../../shared/browser'
import type { PasswordCaptureService } from '../password-capture'
import type { PasswordSavePromptService } from '../password-save-prompt'
import type { FillScheduler } from '../password-fill'
import type { CapabilityInvocation } from '../../shared/capability'
import type { PageObservation } from './controllers'
import type { ActionReceipt } from '../capability-actions'

export type WindowCapabilityResult = BrowserResult & {
  observation?: PageObservation
  /** 页面动作的回执（A4 第一刀）；只有动作类返回。 */
  receipt?: ActionReceipt
}

/**
 * 一次两阶段引擎切换的候选状态。
 *
 * 准备期间 `tab.view` / `tab.engine` 与账本里的绑定代际全部保持旧值；候选视图先按
 * `binding`（旧代际 + 1）绑定，事件在提交前因账本代际未变而全部作废。
 * 只有 `prepare` 成功且 token 仍是当前尝试时才允许提交；其余情况一律只清理候选。
 */
export interface EngineAttempt {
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

/**
 * `id` 是跨窗口稳定的全局标签 ID。
 * `host` 指向当前拥有该标签的窗口，事件回调在执行时读取它。
 */
export interface Tab {
  id: number
  group?: TabGroup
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
  /**
   * 页面缩放倍率的**缓存**（1 = 100%）。
   *
   * 有视图时以 WebContents 的 `getZoomFactor()` 为准（缩放是内核按 host 共享的状态）；
   * 这个字段只服务于休眠标签（没有 WebContents 可问）与"丢视图前的最后一帧"。
   */
  zoomFactor?: number
  /** 两阶段引擎切换：正在准备的候选视图（提交前 `view`/`engine`/`binding` 仍是旧值）。 */
  engineSwitch?: EngineAttempt
  /**
   * 内部页标记（架构 §3 外壳）：`newtab`（`bao://newtab`）或 `settings`（`bao://settings`）。
   * 两种内部页同会话、不同 origin，因此「设置覆盖新标签页」可以就地导航。
   * 内部页不参与引擎切换/站点规则/下载，也没有页面权限。
   */
  internal?: InternalKind
  extensionPage?: true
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
  /**
   * 这次加载的导航是**用户在地址栏/realbox 里自己敲的**（Chromium 的 typed navigation）。
   *
   * 为什么挂在标签上而不是直接写历史：历史是在 `did-navigate`（提交成功）之后才写的，
   * 而"是不是用户敲的"只有发起导航的那一刻知道。中间还隔着重定向与失败，
   * 所以标记从 `load()` 带下去、到 `did-navigate` 消费一次就清掉。
   */
  typedNavigation?: boolean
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

export interface WindowController extends TabHost {
  readonly window: BrowserWindow
  readonly shellUrl: string
  readonly flash: boolean
  toggleExtensionPopup(anchor: { right: number; bottom: number }): Promise<boolean>
  openExtensionTab(url: string): void
  closeExtensionTab(tab: Tab): void
  snapshot(): BrowserState
  run(event: IpcMainInvokeEvent, command: BrowserCommand): BrowserResult | Promise<BrowserResult>
  readonly overlays: ReturnType<typeof createShellOverlays>
  detachTab(id: number): { tab: Tab; index: number } | undefined
  adoptTab(tab: Tab, index?: number, options?: { wake?: boolean; activate?: boolean; preserveGroup?: boolean }): void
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
  openHistoryPage(confirmClear?: boolean): void
  openDownloadsPage(): void
  openDownloadSettings(): void
  /** chrome.commands：所有已启用扩展声明的命令，供设置页列出。 */
  listExtensionCommands(): Promise<unknown[]>
  /** chrome.commands：给某条命令改绑；空串清除覆盖。 */
  setExtensionCommandShortcut(
    extensionId: string,
    commandName: string,
    accelerator: string
  ): Promise<boolean>
  downloadsSender(event: IpcMainInvokeEvent): boolean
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
  /** 地址栏建议桥只接受外壳主帧（每次按键一次，因此不进能力层）。 */
  omniboxSender(event: IpcMainInvokeEvent): boolean
  /** 地址栏建议：历史 + 收藏夹 + 已打开标签，排序在 `shared/omnibox.ts`。 */
  suggestOmnibox(query: OmniboxQuery): OmniboxSuggestion[]
  /** 删掉下拉里某一条的来源数据（只有历史行可删）；返回是否真的删掉了。 */
  forgetOmniboxSuggestion(url: string): boolean
  /** 清空下拉的全部建议来源（底栏「清除搜索记录」）。 */
  clearOmniboxSuggestions(): boolean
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
  /**
   * 默认缩放档位改了：把停在旧默认档的页面挪到新默认档。
   *
   * 设置是进程级的，但每个窗口都有自己的标签表，所以由 `set-setting` 遍历所有窗口各调一次。
   */
  applyDefaultZoom(previousFactor: number): void
  /**
   * 推一条一次性轻提示给外壳（自动填充完成等）。
   *
   * 不走投影：轻提示是**事件**，投影是**状态**。放进投影会让外壳
   * 每次广播都要判"这条是不是新的"。
   */
  showHint(hint: BrowserHint): void
  /** 收藏夹被整体清除后刷新：外壳投影 + 本窗口管理页的新快照。 */
  refreshBookmarks(): void
  /** Resolve only the committed external page view owned by this window. */
  resolveCdpPage(tabId: number): WebContents | undefined
  runCapability(invocation: CapabilityInvocation): Promise<WindowCapabilityResult>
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
  /**
   * 密码捕获服务（P 系列 P1-b）。
   *
   * 由 `index.ts` 构造一次、**整个进程共用**（捕获状态按 `webContents.id` 存，
   * 跨窗口天然隔离）。窗口只负责在页面视图创建时把 webContents 交给它，
   * 以及在标签销毁/引擎切换时 `detach`。
   *
   * 不传就完全不接线——这让既有 smoke 用例与工具栏/设置页等场景不受影响。
   */
  passwordCapture?: PasswordCaptureService
  /**
   * 保存密码提示（P2-UI Phase B）。
   *
   * 不传就完全不接线：状态投影里没有 `passwordPrompt`，命令也返回 `no-prompt`。
   * 与 `passwordCapture` 同一套"可选接线"约定，既有 smoke 用例不受影响。
   */
  passwordSavePrompt?: PasswordSavePromptService
  /**
   * 自动填充调度器（P 系列 P2-UI 填充接线）。
   *
   * 与 `passwordCapture` 同一处挂载：**三个页面视图创建点都要接**
   * （新建标签、恢复会话、引擎切换），分散写必然漏一个。
   * 不传就完全不接线。
   */
  passwordFill?: FillScheduler
}

