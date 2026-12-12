import { app, BrowserWindow, Menu, nativeTheme, screen, WebContentsView, webContents } from 'electron'
import { backgroundSmoke as background, hiddenSmoke as hidden } from './automation'
import type { Input, IpcMainInvokeEvent, MenuItemConstructorOptions, NavigationEntry, Rectangle, WebContents } from 'electron'
import { join } from 'node:path'
import { localizeBookmarkRoots, translate } from '../shared/i18n'
import { randomUUID } from 'node:crypto'
import { isWebAddress, placeholderTitle, resolveNavigation, sameDocument } from './address'
import { decideWindowOpen } from './popup-policy'
import { consumeUserGesture, hasUserGesture, trackUserGestures } from './popup-gesture'
import { FlashPresenceCache, detectFlashContent } from './flash-probe'
import { browserChannels, browserFailureText, BOOKMARK_BAR_HEIGHT, TAB_BAR_HEIGHT, TOOLBAR_HEIGHT } from '../shared/browser'
import type { BrowserCommand, BrowserHint, BrowserResult, BrowserSessionPrompt, BrowserState, BrowserTab } from '../shared/browser'
import { hostOf } from '../shared/engine'
import type { BrowserEngine, EngineSource } from '../shared/engine'
import { HeartbeatMonitor } from './heartbeat'
import { heartbeatChannels } from '../shared/heartbeat'
import { getInternalSession, getPageSession, getShellSession } from './sessions'
import { closeViolentmonkeyPopup, createViolentmonkeyView, isViolentmonkeyPage,
  registerExtensionBrowserWindow, syncExtensionActiveTab, toggleViolentmonkeyPopup } from './violentmonkey'
import { bindRuffleProtocol } from './ruffle'
import { chooseResumableDownload } from './downloads'
import { publicDownloadUrl } from './resumable-download'
import { registerPageView } from './page-views'
import { trace } from './password-trace'
import * as engineRules from './engine-rules'
import { addBookmarkData, bookmarkNodes, clearHistoryData, createBookmarkFolderData, queryHistorySuggestionsData, recordHistoryVisitData, removeBookmarkData, removeHistoryUrlData, setBookmarksExpanded, setSetting, settings as currentSettings, updateBookmarkData, updateHistoryTitleData } from './storage'
import { applyDefaultZoomSetting } from './default-zoom'
import { BOOKMARK_BAR_MODES, BOOKMARK_BAR_ROOT, isBookmarkableAddress, showsBookmarkBar } from '../shared/bookmarks'
import type { BookmarkBarMode } from '../shared/bookmarks'
import {
  OMNIBOX_MAX_LIMIT, cleanOmniboxText, isOmniboxScope, omniboxLimit, omniboxUrlKey, rankOmnibox
} from '../shared/omnibox'
import type { OmniboxCandidate, OmniboxQuery, OmniboxSuggestion } from '../shared/omnibox'
import { bindInternalProtocol, HISTORY_URL, internalKindOf, internalTitles, internalUrls, isInternalUrl, isNewTabUrl, parseInternalAddress } from './internal-pages'
import type { InternalKind } from './internal-pages'
import { SETTINGS_DOWNLOADS_HASH, bookmarkBarModeLabels } from '../shared/settings'
import type { PrewarmMode } from '../shared/settings'
import { favoritesChannels } from '../shared/favorites'
import { HISTORY_CONFIRM_CLEAR_HASH } from '../shared/history'
import { shellThemes, windowPalette } from '../shared/shell-theme'
import { createShellOverlays } from './shell-overlays'
import type { PageFrame } from './shell-overlays'
import { attachPopupChrome } from './popup-chrome'
import { activityLeases } from './activity-lease'
import { bindDevToolsSupport, togglePageDevTools } from './devtools'
import { tabRegistry } from './tab-registry'
import type { TabLifecycleKind } from './tab-registry'
import { CapabilityCallLog, validateCapabilityCall } from './capability-contract'
import type { CapabilityTabSnapshot, CapabilityWorld } from './capability-contract'
import { browserCodeFor, isShellRef } from '../shared/capability'
import type { CapabilityAction, CapabilityInvocation } from '../shared/capability'
import { sessionTabCount } from '../shared/session'
import type { SessionSnapshot, SessionTab, SessionWindow } from '../shared/session'
import { isTabGroupColor, tabGroupName } from '../shared/tab-groups'
import type { TabGroup } from '../shared/tab-groups'
import { nextZoomLevel, zoomLevelOfFactor } from '../shared/zoom'
import type { ZoomDirection } from '../shared/zoom'
import { describeActions } from './capability-descriptors'
import { pageAddressWorld } from './browser-window/controllers'
import { captureTabPage, controllers, invalidatePageObservations, invokePageObservation, observeTabPageMap, openTabCdpSession, performPageAction, readTabFrameTree, recheckObservedTarget, refreshAllWindows, resolveDurablePageTarget, validateObservedTarget } from './browser-window/controllers'
import { CdpHubError } from './cdp-hub'
import { createEngineSwitch } from './browser-window/engine-switch'
import { createWindowFavicons, faviconForUrl, faviconProjection } from './browser-window/favicons'
import { currentTheme, fail, nextNoticeId, safe } from './browser-window/helpers'
import { bookmarkUpdateFailure, createInternalUi, expandedProjection } from './browser-window/internal-ui'
import { recordClosedSessionWindow, releaseSessionHold, scheduleSessionSave, sessionIsQuitting, setSessionRestorePending } from './browser-window/session'
import { authorizeShellCommand, toCapabilityInvocation, uiContext } from './browser-window/shell-commands'
import { createTabTransfer, injectAdoptFault } from './browser-window/tearoff'
import type { BrowserWindowOptions, Tab, WindowCapabilityResult, WindowController } from './browser-window/types'

export { registerBrowserIpc } from './browser-window/ipc'
export { clearStoredSession, flushSession, holdSession, sessionRestorePending } from './browser-window/session'
export type { BrowserWindowOptions } from './browser-window/types'

const windowIcon = process.platform === 'win32'
  ? join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'assets', 'next-icon.ico')
  : undefined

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

const TAB_LOAD_FAILED = '页面加载失败'
const TAB_CRASHED = '页面已停止响应，点击重新加载恢复'
/** 撤销关闭的保留条目数（架构 §3「撤销关闭」；只留导航栈，不留进程）。 */
const CLOSED_TAB_LIMIT = 10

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

/**
 * 统一能力层的调用记录（A1-c）。进程级单例：审计要看的是"整个浏览器发生过什么"，
 * 不是"某个窗口发生过什么"。A5 的审计导出会在这里接。
 */
const capabilityCalls = new CapabilityCallLog()
/** 全局标签 ID 序列：跨窗口唯一（架构 §3「每个标签有稳定业务 ID」）。 */
let nextTabId = 1

/**
 * DevTools 摘挂自愈的监听登记：**进程级**一张表，键是 `webContents.id`。
 *
 * 为什么不能放在窗口自己的闭包里（2026-12-05 审计 P2）：监听器挂在 WebContents 上，
 * 标签跨窗口移交时跟着走，但解绑函数记在**建窗时的那个窗口**的表里。`adoptTab()` 去新
 * 窗口的表里查，什么也查不到，于是源窗口那份监听永远不被摘掉：同一次 `devtools-opened`
 * 有两个窗口各自跑一遍，源窗口那个还会在校验归属前一拍重置自己的定时器。
 * 进程级单例让"后绑定的一方摘掉前一份"这件事与窗口无关。
 *
 * `owner` 是**最后**装这条监听的那个窗口：关窗时只摘自己装的，别去摘已经移交出去的那份。
 */
const devToolsSurfaceDisposers = new Map<number, { owner: WindowController; dispose: () => void }>()

const { tearOffTab, runDragFollow, onWindowClosed, traceDragFollow, diagnostics } = createTabTransfer(createBrowserWindow)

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
    locale: currentSettings().locale,
    snapshot: kind === 'settings'
      ? internalSnapshot()
      : kind === 'favorites' ? favoritesSnapshot() : kind === 'history' ? {} : ntpState()
  }))
  const plugins = options.flash === true
  const uiText = (message: string): string => translate(currentSettings().locale, message)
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
  /**
   * 密码气泡的回答入口。
   *
   * 与外壳命令 `answer-password` **落在同一段逻辑**上（`passwordSavePrompt.answer`），
   * 这样"叠加层点按钮"和"外壳发命令"不会有第二套语义。
   */
  async function runPasswordAnswer(id: string, decision: 'save' | 'dismiss'): Promise<void> {
    const service = options.passwordSavePrompt
    if (!service) return
    if (service.answer(id, decision)) publish()
  }

  const overlays = createShellOverlays(window, shellUrl, sameDocument, (input) => (active ? handleShortcut(active, input) : false), currentTheme, () => !hidden && !background, overlayPrewarmPolicy, sharedOverlayMode, pageFrame,
    // 气泡的回答（恢复 / 忽略）走与命令通道**同一对函数**：两条入口一套语义，不另写一份。
    (restore) => { if (restore) restoreCrashSession(); else dismissCrashSession() },
    /*
     * 密码气泡的回答**不在这里直接写库**：它必须经过提示服务做迟到回答判定，
     * 而那条判定只在外壳命令 `answer-password` 里有。所以这里把回答塞回命令处理，
     * 让两条入口最终落在同一个函数上。
     */
    (id, save) => { void runPasswordAnswer(id, save ? 'save' : 'dismiss') })
  const tabs: Tab[] = []
  const recentlyClosed: ClosedTab[] = []
  let active: Tab | undefined
  let revision = 0
  let closing = false
  /** 已经收到 `close`（窗口正在关闭）：此时不能再把标签回挂进来。 */
  let closeRequested = false
  /** 崩溃会话：用户点「恢复」之前一直挂着，不自动建标签。 */
  let crashSession = options.crashSession
  if (crashSession) setSessionRestorePending(true)

  const { switchEngine, cancelEngineSwitch, syncAttemptMount } = createEngineSwitch({
    window, overlays, tabs, activeTab: () => active, state, publish, pageBounds, layout,
    createPageView, navigationOf, bind, focusContents, applyMuted, revive
  })

  const {
    internalSnapshot, favoritesSnapshot, broadcastSettings, ownsContents, internalSender,
    ntpSender, favoritesSender, historySender, downloadsSender, openHistoryVisit, runFavorites, ntpState, runNtp
  } = createInternalUi({
    window, shellUrl, overlays, tabs, plugins, flashHint: options.flashHint, isClosing: () => closing,
    publishBookmarks, openUrlInNewTab, openSettingsTab, navigateTab
  })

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
    if (tab.internal === 'newtab') return ''
    if (tab.internal) return liveUrl || internalUrls[tab.internal]
    const requested = tab.requestedUrl && tab.requestedUrl !== liveUrl ? tab.requestedUrl : ''
    return requested || liveUrl || tab.lastUrl || ''
  }

  function describe(tab: Tab): BrowserTab {
    // 休眠标签没有视图：用缓存字段展示（标题/地址），其它能力一律为假。
    if (!tab.view) {
      const address = displayAddress(tab, tab.lastUrl ?? '')
      return {
        id: tab.id,
        ...(tab.group ? { group: { ...tab.group } } : {}),
        title: tab.internal ? uiText(internalTitles[tab.internal]) : tab.lastTitle || tab.initialTitle,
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
        // 休眠标签没有 WebContents 可问：用丢视图前的缓存值（内核按 host 保存在 session 里，
        // 唤醒后会由 `HostZoomMap` 恢复成同一个缩放）。
        zoomFactor: tab.zoomFactor ?? 1,
        // 休眠标签没有 WebContents，不可能在出声。
        audible: false,
        internal: tab.internal,
        keepAwake: keptAwake(tab),
        discarded: true,
        favicon: tab.favicon
      }
    }
    const contents = tab.view.webContents
    const destroyed = contents.isDestroyed()
    const crashed = !destroyed && contents.isCrashed()
    /**
     * 页面缩放倍率：**向 WebContents 现问**，不在标签上另存一份权威值。
     *
     * 内核的缩放是按 host 共享的（同站其它标签/窗口会一起变），所以"这个标签现在多大"
     * 只有 WebContents 知道；`tab.zoomFactor` 只是给休眠标签用的缓存。
     * 视图销毁/崩溃时回落到缓存，**不要用 1 覆盖**——那会让"崩溃恢复后百分比跳回 100%"
     * 变成一次假的状态变化。
     */
    const zoomFactor = destroyed || crashed
      ? (tab.zoomFactor ?? 1)
      : safe(() => contents.getZoomFactor(), tab.zoomFactor ?? 1)
    if (!destroyed && !crashed) tab.zoomFactor = zoomFactor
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
      ...(tab.group ? { group: { ...tab.group } } : {}),
      // 文档还没给出 <title> 时，Chromium 会把标题当成 URL——直接透出去会让标签栏
      // 闪一下 `bao://settings/`。所以「标题等于地址（忽略结尾斜杠）」或「标题本身就是
      // 内部地址」时回落到建标签时给的初始标题。2026-11-24 实测：内部设置页在页面加载
      // 完成前约 60–200 ms 处于这个状态，且 Chromium 给的占位标题不带结尾斜杠。
      title: tab.internal ? uiText(internalTitles[tab.internal])
        : committed ? (placeholderTitle(title, committed) ? tab.initialTitle : title) : tab.initialTitle,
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
      zoomFactor,
      /**
       * 出声状态与休眠判定共用同一个取值（`discardVerdict()` 的 `'audible'` 那一行）：
       * 同一份事实只能有一个来源，否则会出现「界面显示在出声、休眠判定却当成静默」。
       *
       * 静音**不影响**这一项（ADR-0004 的源码事实：`SetAudioMuted` 只调输出端，
       * 不动 `is_currently_audible_`），所以「已静音且仍有音频活动」是正常组合。
       */
      audible: !destroyed && !crashed && safe(() => contents.isCurrentlyAudible(), false),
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
      // 保存密码提示（P2-UI Phase B）。投影**不含明文**，明文只在主进程的待确认槽里。
      passwordPrompt: options.passwordSavePrompt?.current(),
      bookmarks: localizeBookmarkRoots(currentSettings().locale, bookmarkNodes()),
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
    if (!sessionIsQuitting()) scheduleSessionSave(shellContentsId, sessionWindowSnapshot())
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
        /**
         * 默认缩放（设置页的「页面缩放」）。
         *
         * **权威来源是会话级默认档**（`main/default-zoom.ts` → 内核补丁 0016 的
         * `session.setDefaultZoomLevel()`）；这里同时给 `webPreferences.zoomFactor`
         * 是为了在旧运行时（无 0016）上仍能按默认档打开页面。两者值相同时，
         * Electron 的 `SetZoomFactorOnNavigationIfNeeded` 会提前返回，不会写 per-host 覆盖。
         *
         * 语义与 Chrome 的「页面缩放」一致：只在**站点没有单独缩放**时生效
         * （`pref store < kZoomFactor < setZoomLevel`），所以用户对某个站点按过
         * `Ctrl+±` 之后，那个站点按自己的档位走。
         */
        zoomFactor: currentSettings().defaultZoomFactor,
        /**
         * PPAPI 视图原先**没有** preload（Ruffle 才需要 page.js）。
         * P1-d 起给它挂 `page-capture.js`：JSONP 形态的登录（7k7k 的
         * `Post_pay.php?username=&password=`）只在页面侧看得到，引擎层零事件。
         * 两者引擎不同、preload 不同，所以这里是三选一而不是叠加。
         */
        /**
         * PPAPI 视图原先**没有** preload（只有 Ruffle 需要 page.js）。
         * P1-d 起给它挂 `page-capture.js`：JSONP 形态的登录（7k7k 的
         * `Post_pay.php?username=&password=`）只在页面侧看得到，引擎层零事件。
         *
         * 注意 `page-capture.js` 的入口是 `page-capture-entry.ts`（薄入口），
         * 不是 `page-capture.ts`——后者必须保持零顶层副作用，否则会把
         * XHR 包装带进 Ruffle 视图、拖垮 wasm 加载（2026-12-06 实战教训）。
         */
        preload: ruffle
          ? join(__dirname, '../preload/page.js')
          : join(__dirname, '../preload/page-capture.js'),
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
         * preload 必须进**每个子帧**，两个引擎都需要：
         * - Ruffle：站点的客户端 SWF 常挂在跨源 iframe 里（2026-11-22 淘米对照：
         *   `Couldn't load Ruffle into IFRAME[]: SecurityError`），父帧的注入被同源
         *   策略挡住；让 preload 进子帧后，每个帧各自实例化 Ruffle。
         * - PPAPI：跨站子帧的 Cookie 兼容层（`preload/chips-cookie.ts`）要在每个帧里
         *   改写 `document.cookie`，否则 4399/100bt 这类「频道页 + 跨站游戏帧」会盖出
         *   "浏览器限制"遮罩。实测（2026-12-07）：`sandbox: true` 与
         *   `nodeIntegrationInSubFrames: true` 可以共存，跨站帧里 `webFrame.executeJavaScript`
         *   正常工作（`__wfExec=1`）。
         * `nodeIntegration` 仍为 false，preload 只在隔离世界运行。
         */
        nodeIntegrationInSubFrames: true
      }
    })
    // 登记页面视图：Ruffle 运行时只发给页面视图（架构 §3 IPC 校验发送者）。
    registerPageView(view.webContents.id)
    /**
     * 密码捕获接线（P 系列 P1-b）。
     *
     * 挂在这里而不是各个 `createPageView()` 调用点：三个调用点（新建标签、恢复会话、
     * 引擎切换）都要接，分散写必然漏一个。内部页走 `createInternalView()`，
     * 天然不会进这条路径——内部页的密码框不该被捕获。
     */
    options.passwordCapture?.attach(view.webContents)
    /**
     * 自动填充接线（P 系列 P2-UI 填充接线）。
     *
     * 与捕获**同一处**挂：三个页面视图创建点都要接，分散写必然漏一个。
     *
     * 填充在每次文档提交后重新排阶梯（`scheduleFill` 内部会取消上一轮）：
     * 单页应用换路由、iframe 内导航后表单可能才出现。
     */
    if (options.passwordFill) {
      const fill = options.passwordFill
      view.webContents.on('did-navigate', () => fill.scheduleFill(view.webContents))
      view.webContents.on('did-frame-navigate', () => fill.scheduleFill(view.webContents))
      // 内容加载完成后再排一次：`did-navigate` 时 DOM 往往还没就绪
      view.webContents.on('did-finish-load', () => fill.scheduleFill(view.webContents))
      view.webContents.on('destroyed', () => fill.cancel(view.webContents))
      /*
       * 「页面上出现密码框」→ 立刻补填。
       *
       * **这条是必需的**：登录框常常是点击后才由脚本插入的（4399 / 7k7k），
       * 而上面三个事件只在**文档导航**时触发。缺了这条，
       * 「保存了密码但再次点开弹窗不会填」——2026-12-07 用户实测。
       *
       * 老项目对应的入口是 `notifyPasswordFormDetected()`（2026-11-10 真机同款问题）。
       */
      view.webContents.on('ipc-message', (_event, channel, ...args) => {
        if (channel !== 'password:form-detected') return
        /*
         * 用户**正在打字**时只重新武装捕获，**不填充**。
         *
         * 老项目 2026-11-10 真机：自动填充会把用户刚输入/清空的账号密码又写回去，
         * 让"改登新账号"变成不可能（点一次输入框就被填回旧账号）。
         */
        const payload = args[0] as { editing?: unknown; installed?: unknown; frameUrl?: unknown } | undefined
        trace('fill.form-signal', {
          installed: payload?.installed === true,
          editing: payload?.editing === true,
          frameUrl: typeof payload?.frameUrl === 'string' ? payload.frameUrl : ''
        })
        if (payload?.editing === true) return
        fill.fillOnFormDetected(view.webContents)
      })
    }
    view.webContents.on('context-menu', (_event, params) => {
      if (closing || active?.view !== view) return
      const template: Electron.MenuItemConstructorOptions[] = []
      if (isWebAddress(params.frameURL || params.pageURL)) {
        const url = publicDownloadUrl(params.linkURL)
        if (url) {
          template.push({
            label: uiText('可续传下载'),
            click: () => {
              if (closing || active?.view !== view) return
              void chooseResumableDownload(window, url, params.pageURL)
                .catch((error: unknown) => console.error('[downloads] 无法打开保存对话框。', error))
            }
          })
        }
      }
      // chrome.contextMenus 注册的项接在内置项之后（见 buildExtensionMenuItems）。
      template.push(...buildExtensionMenuItems(pageSession, view.webContents.id))
      if (template.length === 0) return
      Menu.buildFromTemplate(template).popup({ window })
    })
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
   * 弹窗判据：**用户手势 + 站点级开关**，判定表在 `main/popup-policy.ts`
   * （2026-12-07 裁决，见 `docs/discussions/2026-12-07-popup-policy-plan.md` §3.1）。
   * 三段：
   * 1. 非 http(s)（`file:`/`about:blank`/自定义协议/内联凭据）→ 拒绝；
   * 2. 站点「阻止」→ 拒绝；站点「始终允许」→ 放行（连无手势也放）；
   * 3. 其余按手势：有手势 + 带 features（或 POST）→ 真窗口（保留 `window.opener` 与返回值，
   *    Flash 大厅→游戏、银行→支付网关都是这条）；有手势 + 无 features → 当前窗口开新标签；
   *    无手势 → 拒绝。
   *
   * 「同站」**不参与判定**（它只是 M1 的替代判据；实测 4399 频道页 → 100bt 游戏、银行 → 支付
   * 网关都是跨站且必须放行）。
   *
   * **递归**：真实子窗口自己再开窗、再导航时，装的是同一套策略（2026-11-23 审计 P1-3：
   * 子窗口原先只登记 WebContents，完全没有策略）。子窗口继承 opener 的引擎偏好——
   * PPAPI 需要 `plugins: true`，Ruffle 需要页面 preload 与子帧注入。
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
    // 手势兜底：本视图的「最近一次真实输入」（内核补丁 0014 到位前是唯一来源）。
    trackUserGestures(contents)
    contents.setWindowOpenHandler((details) => {
      const { url } = details
      if (!context.live() || !context.allow(url)) return { action: 'deny' }
      const decision = decideWindowOpen({
        url,
        features: details.features ?? '',
        disposition: details.disposition,
        hasPostBody: Boolean(details.postBody),
        // 内核补丁 0014 起 `details.userGesture` 是 Chromium 在**发起帧**上算好的
        // transient activation（跨站 iframe 也有值）；`popup-gesture` 在没有它时才退回
        // `input-event` 时间窗（那条路看不到 OOPIF 里的输入）。
        userGesture: hasUserGesture(contents, details.userGesture),
        // B2 会把站点设置接进来；B1 一律走默认（无例外）。
        siteSetting: null
      })
      if (decision.action === 'tab') {
        // 与 2026-11-24 的行为一致：`deny` 掉原生创建后由宿主开标签（`window.open` 因此返回 null）。
        context.openTab(url)
        return { action: 'deny' }
      }
      if (decision.action === 'block') {
        // B1 只记日志；B2 会把这里换成「进已拦截队列 + 地址栏气泡」。
        console.info(`[popup] 已拦截（${decision.reason}）：${url}`)
        return { action: 'deny' }
      }
      const engine = context.engine()
      const ruffle = engine === 'ruffle' || !plugins
      console.info(`[popup] 允许（${decision.reason}）：${url}（引擎 ${engine}）`)
      // 一次手势只放行一个窗口请求（对齐 Chromium 的 ConsumeTransientUserActivation）。
      consumeUserGesture(contents, details.userGesture)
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
            /**
         * PPAPI 视图原先**没有** preload（只有 Ruffle 需要 page.js）。
         * P1-d 起给它挂 `page-capture.js`：JSONP 形态的登录（7k7k 的
         * `Post_pay.php?username=&password=`）只在页面侧看得到，引擎层零事件。
         *
         * 注意 `page-capture.js` 的入口是 `page-capture-entry.ts`（薄入口），
         * 不是 `page-capture.ts`——后者必须保持零顶层副作用，否则会把
         * XHR 包装带进 Ruffle 视图、拖垮 wasm 加载（2026-12-06 实战教训）。
         */
        preload: ruffle
          ? join(__dirname, '../preload/page.js')
          : join(__dirname, '../preload/page-capture.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            plugins: !ruffle,
            /** 弹窗与标签页共用「默认缩放」：新窗口不继承 opener 的手动缩放，按站点/默认档走。 */
            zoomFactor: currentSettings().defaultZoomFactor,
            /**
             * Ruffle 与 PPAPI 都需要 preload 进子帧：
             * - Ruffle：SWF 可能挂在 iframe 里，引导必须在每个帧执行；
             * - PPAPI：跨站子帧的 Cookie 兼容层（`preload/chips-cookie.ts`）要
             *   在每个帧里改写 `document.cookie`，否则 4399/100bt 这类
             *   「频道页 + 跨站游戏帧」会盖出"浏览器限制"遮罩。
             *
             * 实测（2026-12-07）：`sandbox: true` 与 `nodeIntegrationInSubFrames: true`
             * **可以共存**，跨站 iframe 里 preload 正常执行（`isSub: true`）。
             */
            nodeIntegrationInSubFrames: true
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
      // 弹窗同样可缩放（滚轮 + Ctrl+±/0）：挂在子窗口自己的 WebContents 上。
      bindPopupZoom(childContents)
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

  const { applyFavicon, restoreAfterNavigate, ensureBookmarkFavicons } =
    createWindowFavicons(pageSession, publish, bindingOf, navigationOf)
  /** 本窗口给视图装过的 DevTools 摘挂绑定（只记本窗口装的，解绑走进程级表）。 */
  const devToolsSurfaceBindings = new Set<number>()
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
    /**
     * 同一视图可能被绑定多次（`bind` 之后又跨窗口 `adoptTab`）：先摘掉旧的一对监听器。
     *
     * 检索走**进程级**表（`devToolsSurfaceDisposers`），所以"旧的那一对"哪怕是别的窗口
     * 装的也能摘掉——这正是跨窗移交后旧监听仍在跑的那个缺陷（2026-12-05 审计 P2）。
     */
    devToolsSurfaceDisposers.get(contents.id)?.dispose()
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
      /**
       * **先判归属再动定时器**（2026-12-05 审计 P2）。
       *
       * 旧实现在这里无条件清掉本窗口的 `refreshTimer`：一个已经不属于本窗口的标签（摘除
       * 待接管 / 已移交）只要触发一次 `devtools-opened`，就会把**本窗口另一个合法标签**
       * 排好的那一拍撤掉。归属不对时连定时器都不该碰。
       */
      if (!owns()) return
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
      devToolsSurfaceBindings.delete(contents.id)
      if (devToolsSurfaceDisposers.get(contents.id)?.dispose === dispose) devToolsSurfaceDisposers.delete(contents.id)
    }
    devToolsSurfaceBindings.add(contents.id)
    devToolsSurfaceDisposers.set(contents.id, { owner: controller, dispose })
    // 视图销毁（关标签、引擎切换取消、窗口关闭）时把登记摘掉，避免 map 随会话无限增长。
    contents.once('destroyed', dispose)
    contents.on('devtools-opened', onOpened)
    contents.on('devtools-closed', onClosed)
  }
  /**
   * 给视图装事件。`generation` 缺省时取**当前**代际。
   *
   * 注意顺序：先 `ensureRegistered` 再读代际。写成参数默认值 `binding = bindingOf(tab)`
   * 会在登记之前求值（未登记 → 0），之后 `live()` 永远为假——又是一次静默丢事件。
   */
  function bind(tab: Tab, view: WebContentsView, generation?: number): void {
    ensureRegistered(tab)
    const binding = generation ?? bindingOf(tab)
    const contents = view.webContents
    const live = () => tab.view === view && bindingOf(tab) === binding && !contents.isDestroyed()

    contents.on('before-input-event', (event, input) => {
      if (!live() || event.defaultPrevented) return
    if (tab.host?.shortcut(tab, input)) event.preventDefault()
    })
    /**
     * Ctrl+滚轮 → 页面缩放（Chromium 的 page zoom）。
     *
     * 为什么必须监听 `zoom-changed`、而不是在 `before-input-event` 里处理：滚轮不是键盘事件。
     * 内核把 Ctrl+滚轮识别成"缩放请求"（content 层的 `ContentsZoomChange`）后**只发这个事件**，
     * 不会自动应用缩放——不接就是"页面既不缩放也不滚"（实测：页面收到 `ctrl+wheel`、
     * `scrollY` 不变、`getZoomFactor()` 恒 1）。方向由内核给出（`in`/`out`），
     * 档位与两端夹取交给 `shared/zoom.ts`（与 Chrome 同一张表）。
     */
    contents.on('zoom-changed', (_event, direction) => {
      if (!live()) return
      applyZoom(tab, direction === 'in' ? 'in' : 'out')
    })
    // F12 / Ctrl+Shift+I 关 DevTools、语言播种（见 devtools.ts 的文件头：为什么必须在这里做）。
    bindDevToolsSupport(contents)
    // DevTools 停靠尺寸变化后摘挂一次页面视图（见 `bindDevToolsSurface` 的说明）。
    bindDevToolsSurface(tab, view)
    // Extension views already route external window.open requests to normal tabs.
    // Applying the webpage opener policy here would replace that handler.
    if (!tab.extensionPage) guardContents(contents, {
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
     * 出声 / 停止出声：标签栏的音量按钮靠它实时切换「喇叭」与「喇叭+×」。
     *
     * 为什么必须有这条事件、不能靠投影轮询：`publish()` 只在其它状态变化时才跑，
     * 一个纯播放音乐的标签不会有任何导航/标题事件，于是「开始出声」永远不投影出去。
     *
     * 代价可控：Chromium 只在**翻转**时发这条（`audio_stream_monitor.cc` 的状态机），
     * 不是每帧一次，所以直接走 `notify()` 重投影即可，不必另开一条窄通道。
     */
    contents.on('audio-state-changed', () => {
      if (!live()) return
      tab.host?.notify(tab)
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
      if (!live()) return
      if (!details.isMainFrame) {
        invalidatePageObservations(tab.id, contents)
        return
      }
      advanceNavigation(tab)
    })
    contents.on('did-frame-navigate', (_event, _url, _status, _text, isMainFrame) => {
      if (!isMainFrame && live()) invalidatePageObservations(tab.id, contents)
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
      // `typed` 表示这次是用户自己敲进来的（地址栏/realbox），供地址栏建议排序使用；
      // 读一次就清掉：同一个标记不能被后续的同标签导航（链接点击、重定向）继承。
      if (!tab.internal && /^https?:\/\//i.test(url)) {
        recordHistoryVisitData(url, '', Date.now(), tab.typedNavigation === true)
      }
      tab.typedNavigation = false
      tab.failedUrl = undefined
      /**
       * 新文档提交：图标先清掉，等这个页面自己上报。
       *
       * 不清的话，从"有图标"的页面走到"没有图标"的页面（同站点，例如 `/with-icon` →
       * `/no-icon`）会一直挂着**上一个页面**的图标——那正是 Chrome 里"首页的图标跟着你
       * 到处跑"的 bug 形态。清空后同站点的图标会在下一次 `page-favicon-updated` 里
       * 从缓存瞬间补上，所以只有"新页面确实没有图标"时才会看到通用页形。
       *
       * **但"等它自己上报"这条假设不成立**（2026-12-07 排查 7k7k 图标丢失）：Electron 内核
       * 把 `page-favicon-updated` 按 `last_favicon_urls_` 去重了，且那个集合挂在 WebContents
       * 上、不随文档重置——同一标签里图标 URL 没变（刷新、同站点换页、前进/后退）就**再也
       * 不发**，于是这里清掉之后永远补不回来。所以清完必须自己补一次兜底
       * （`restoreAfterNavigate()`：只回退到 `<origin>/favicon.ico`，与内核的默认图标同源）。
       */
      if (tab.favicon) tab.favicon = undefined
      void restoreAfterNavigate(tab)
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

  /**
   * 发起一次加载。
   *
   * `typed` 只对"用户在地址栏里敲进去的"导航为真（见 `Tab.typedNavigation`）：它一路等到
   * `did-navigate` 提交成功时才写进历史的 `typed_count`，重定向与失败都不会留下错误的记录。
   * 其余调用方（恢复会话、撤销关闭、内部页重建）不传，等价于"不是用户敲的"。
   */
  function load(tab: Tab, url: string, typed = false): void {
    // 先把"要去的地址"记下来：文档提交前 `getURL()` 是空串，地址栏与会话投影都要用它顶替。
    tab.requestedUrl = url
    tab.typedNavigation = typed
    if (!tab.view) return
    void tab.view.webContents.loadURL(url).catch(() => {})
  }

  /** `url === null` 表示不自动导航：撤销关闭与引擎切换要先把导航栈 restore 上去。 */
  function addTab(
    initialTitle: string,
    url: string | null,
    engine: BrowserEngine,
    source: EngineSource,
    typed = false
  ): Tab {
    const view = createPageView(engine)
    const tab: Tab = {
      id: nextTabId++, view, error: '', initialTitle, engine, manualOverride: source === 'manual', pinned: false, muted: false, host: controller
    }
    tabs.push(tab)
    registerTab(tab)
    bind(tab, view)
    if (url !== null) load(tab, url, typed)
    return tab
  }

  /**
   * 开一个内部页标签（`bao://newtab` / `bao://settings`）。
   *
   * 引擎字段只是占位：内部页没有引擎，也不参与站点规则；`describe()` 会把 `internal`
   * 带给渲染层，工具栏据此隐藏引擎胶囊。
   */
  function openInternalTab(kind: InternalKind, url = internalUrls[kind]): Tab {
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
    load(tab, url)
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

  function openExtensionTab(url: string): void {
    if (!isViolentmonkeyPage(url)) { openUrlInNewTab(url); return }
    if (closing || window.isDestroyed()) return
    const existing = tabs.find(tab => tab.extensionPage &&
      (tab.view?.webContents.getURL() === url || tab.requestedUrl === url))
    if (existing) { select(existing); return }
    const tab: Tab = {
      id: nextTabId++, extensionPage: true, error: '', initialTitle: 'Violentmonkey',
      engine: engineFor(undefined).engine, manualOverride: false, pinned: false, muted: false, host: controller
    }
    tab.view = createExtensionTabView(tab)
    tabs.push(tab)
    registerTab(tab)
    bind(tab, tab.view)
    load(tab, url)
    select(tab)
  }

  function createExtensionTabView(tab: Tab): WebContentsView {
    return createViolentmonkeyView({
      popup: false,
      openTab: (url) => (tab.host as WindowController | undefined)?.openExtensionTab(url),
      close: () => (tab.host as WindowController | undefined)?.closeExtensionTab(tab)
    })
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
      group: entry.group,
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
    if (chosen) select(chosen, true, false)
    if (blank && blank !== chosen) closeTab(blank)
  }

  /** 用户点了气泡的「恢复」：建出崩溃会话的标签，并解除写盘挂起。 */
  function restoreCrashSession(): void {
    const session = crashSession
    if (!session) return
    crashSession = undefined
    setSessionRestorePending(false)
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
    setSessionRestorePending(false)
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
    setSessionRestorePending(false)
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
      if (tab.internal && tab.internal !== 'newtab') continue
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
        ...(tab.group ? { group: tab.group } : {}),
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
  function openSingletonInternal(kind: InternalKind, destination?: string): Tab {
    const existing = tabs.find((item) => item.internal === kind)
    if (existing) {
      select(existing, true)
      if (destination && existing.view?.webContents.getURL() !== destination) load(existing, destination)
      return existing
    }
    const current = active
    if (current && current.internal === 'newtab') {
      controlInternal(current, { kind, url: destination ?? internalUrls[kind] })
      select(current, true)
      return current
    }
    const opened = openInternalTab(kind, destination)
    select(opened, true)
    return opened
  }

  function openSettingsTab(): Tab {
    return openSingletonInternal('settings')
  }

  function openFavoritesTab(): Tab {
    return openSingletonInternal('favorites')
  }

  function openHistoryTab(confirmClear = false): Tab {
    if (!confirmClear) return openSingletonInternal('history')
    const tab = openInternalTab('history', HISTORY_URL + HISTORY_CONFIRM_CLEAR_HASH)
    select(tab, true)
    return tab
  }

  /**
   * 导航（外壳地址栏、设置页地址栏，以及后续 NTP realbox 共用）。
   *
   * 内部页的规则对齐 Chrome：
   * - `bao://newtab` / `bao://settings` → 就地切换，历史项追加；
   * - 新标签页里输入 http(s) → **同一个标签**换成页面视图（内部会话永不承载网页）；
   * - 设置页里输入 http(s) → 新开普通标签（既有 P2 决策：设置页原地不动）。
   */
  function navigateTab(tab: Tab | undefined, raw: unknown, options: { typed?: boolean } = {}): BrowserResult {
    if (!tab) return fail('unknown-tab')
    /**
     * `typed`：这次导航是不是用户在地址栏/realbox 里敲的。
     *
     * 只有 `human-ui` 的 `tab.navigate` 会把它置真（见 `runCapability`）；自动化与内部页之间
     * 的就地跳转都不算——`typed_count` 的语义是"这个人亲手打过这个地址"，不是"这个地址被打开过"。
     */
    const typed = options.typed === true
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
      if (tab.internal !== 'newtab') {
        const resolved = engineFor(opened)
        select(addTab('新标签页', opened, resolved.engine, resolved.source, typed), true)
      } else {
        leaveNewTab(tab, opened, typed)
      }
      return { ok: true, state: state() }
    }
    const url = resolveNavigation(address, engine)
    if (!url) return fail('invalid-address')
    if (tab.extensionPage) {
      openUrlInNewTab(url)
      return { ok: true, state: state() }
    }
    // 站点规则只决定「初始」引擎：用户在这个标签上手动切换过，就沿用他的选择。
    const resolved = tab.manualOverride
      ? { engine: tab.engine, source: 'manual' as EngineSource }
      : engineFor(url)
    if (resolved.engine !== tab.engine) {
      swapView(tab, resolved.engine, resolved.source)
      load(tab, url, typed)
      return { ok: true, state: state() }
    }
    const contents = tab.view?.webContents
    if (!contents) {
      // 休眠标签：唤醒后再导航。
      revive(tab)
      load(tab, url, typed)
      return { ok: true, state: state() }
    }
    if (contents.isDestroyed() || contents.isCrashed()) {
      rebuild(tab, url)
      return { ok: true, state: state() }
    }
    load(tab, url, typed)
    focusContents(contents)
    return { ok: true, state: state() }
  }

  /**
   * 地址栏建议（omnibox）：历史 + 收藏夹 + 已打开标签 → 统一排序。
   *
   * 为什么排序不在 SQL 里做完：三个来源的权重不是同一把尺子（只有历史有 `typed_count` /
   * 访问次数，收藏夹与标签没有），最终次序必须在一处算——见 `shared/omnibox.ts` 的
   * `rankOmnibox()`。这里只负责把三份候选凑齐，并把"这个网址已经开着"翻译成 `tabId`。
   *
   * 高频路径（每次按键一次）因此刻意不经过能力层：它没有副作用、也不产生审计价值，
   * 与 `drag-move` 同一个理由（见 `run()` 里那条注释）。
   */
  function suggestOmnibox(input: OmniboxQuery = {}): OmniboxSuggestion[] {
    const text = cleanOmniboxText(input.text)
    const scope = isOmniboxScope(input.scope) ? input.scope : currentSettings().omniboxScope
    const limit = omniboxLimit(input.limit)
    /**
     * 已打开的网址 → 标签 id。
     *
     * 与筛选范围**无关**地建这张表：选了「历史记录」时，命中的那条历史如果正好开在别的标签里，
     * 回车仍然应该是"切过去"而不是再开一个（Edge 的下拉也是这个语义）。
     */
    const open = new Map<string, number>()
    /**
     * 当前标签**不参与**：你已经在那一页上了，再给一行"切换到该标签页"只会让列表顶部多一条
     * 点不动的噪音（Chromium 的 omnibox 同样排除当前标签）。
     */
    const currentId = active?.id
    for (const tab of tabs) {
      if (tab.id === currentId) continue
      const address = displayAddress(tab, safe(() => tab.view?.webContents.getURL() ?? '', ''))
      if (!/^https?:\/\//i.test(address)) continue
      const key = omniboxUrlKey(address)
      if (!open.has(key)) open.set(key, tab.id)
    }
    const candidates: OmniboxCandidate[] = []
    if (scope === 'all' || scope === 'history') {
      // 多要几倍的行：SQL 只按"敲过 > 来过 > 最近"粗排，命中标题的候选要靠 JS 的评分翻上来。
      for (const row of queryHistorySuggestionsData({ text, limit: OMNIBOX_MAX_LIMIT * 3 })) {
        const tabId = open.get(omniboxUrlKey(row.url))
        /**
         * 图标兜底：历史行自带的那份是"页面自己上报过图标"时才有的，老页面/懒加载站点经常没有；
         * 这时用站点缓存里那份（收藏夹兜底抓 `/favicon.ico` 也写在这里），
         * 免得同一个网址从收藏进来有图标、从历史进来是空槽。
         */
        const favicon = row.favicon ?? faviconForUrl(row.url)
        candidates.push({
          source: 'history',
          url: row.url,
          title: row.title,
          ...(favicon ? { favicon } : {}),
          ...(tabId !== undefined ? { tabId } : {}),
          typedCount: row.typedCount,
          visitCount: row.visitCount,
          lastVisitedAt: row.lastVisitedAt
        })
      }
    }
    if (scope === 'all' || scope === 'bookmarks') {
      for (const node of bookmarkNodes()) {
        if (node.kind !== 'url' || !node.url || !isBookmarkableAddress(node.url)) continue
        const tabId = open.get(omniboxUrlKey(node.url))
        /**
         * 图标：书签表里**不存**图标，站点级那份在 `originFavicons`（`faviconProjection()` 的源）。
         *
         * 2026-12-07 用户反馈「收藏夹搜索怎么没有 favicon」：历史行自带 `history_urls.favicon`，
         * 书签行当时什么都没带，于是同一条网址从历史进来有图标、从收藏进来就是个空图标槽。
         * 这里按 origin 现查一次——那个站点只要在本进程被打开过（或收藏夹兜底抓过
         * `/favicon.ico`），这里就查得到；查不到仍然画通用页形，不画占位方块。
         */
        const favicon = faviconForUrl(node.url)
        candidates.push({
          source: 'bookmark',
          url: node.url,
          title: node.title || node.url,
          ...(favicon ? { favicon } : {}),
          ...(tabId !== undefined ? { tabId } : {})
        })
      }
    }
    if (scope === 'all' || scope === 'tabs') {
      for (const tab of tabs) {
        if (tab.id === currentId) continue
        // 标题/地址取投影：与标签栏上看到的那一行完全一致（内部页由地址前缀挡掉）。
        const view = describe(tab)
        if (!/^https?:\/\//i.test(view.address)) continue
        candidates.push({
          source: 'tab',
          url: view.address,
          title: view.title || view.address,
          tabId: tab.id,
          ...(view.favicon ? { favicon: view.favicon } : {})
        })
      }
    }
    return rankOmnibox(candidates, { text, scope, limit })
  }

  /**
   * 地址栏建议通道的可信判定：只认**外壳主帧**。
   *
   * 用 `overlays.sender()` 而不是自己比 URL：叠加层文档与外壳同源同路径（只差 `?baoOverlay=`），
   * 只比文档地址会把浮层也放进来。
   */
  function omniboxSender(event: IpcMainInvokeEvent): boolean {
    return !closing && overlays.sender(event) === 'shell'
  }

  /**
   * 删掉地址栏下拉里某一条的**来源数据**（目前只有历史）。
   *
   * 与 `suggestOmnibox()` 一样不进能力层：它只删"建议数据"，不动标签、不动导航，
   * 删除对象也只能是历史表里已有的 URL（渲染层传字符串，主进程按库里的精确 URL 匹配）。
   */
  function forgetOmniboxSuggestion(url: string): boolean {
    if (!removeHistoryUrlData(url)) return false
    // 其它窗口的下拉同样不该再看到这条：删库是一次进程级动作，广播出去让所有人重取。
    publish()
    for (const other of controllers.values()) {
      if (other !== controller) other.refreshProjection()
    }
    return true
  }

  /**
   * 清空下拉的全部建议来源（底栏「清除搜索记录」）。
   *
   * 语义与历史页的「清除全部历史记录」是同一条数据（浏览历史里也存着搜索页地址，
   * 所以它同时清掉搜索记录）——只是入口在这里更顺手。带二次确认，见 `OmniboxPanel.vue`。
   */
  function clearOmniboxSuggestions(): boolean {
    if (!clearHistoryData()) return false
    publish()
    for (const other of controllers.values()) {
      if (other !== controller) other.refreshProjection()
    }
    return true
  }

  /**
   * 新标签页 → 网页：同一个标签换成页面视图。
   *
   * 内部会话永远不承载 http(s)（否则网页能 `fetch('bao://settings/…')`），所以这里没有
   * 「原地导航」这个选项；NTP 也不在这条新历史里——由 `fromNewTab` + `returnToNewTab`
   * 补出「Back 回 NTP」（`docs/discussions/2026-11-24-new-tab-page-alignment.md` §7 D1）。
   */
  function leaveNewTab(tab: Tab, url: string, typed = false): void {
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
    load(tab, url, typed)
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
    const probe = detectFlashContent({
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
    /**
     * 冒烟专用旁路：把跨帧探测的结果**延后**交付。
     *
     * 这条竞态的时间窗（摘除标签 → 目标窗口接管）在真机上只有几十毫秒，而探测本身是
     * `executeJavaScript` 的往返——用例不可能稳定地"正好卡在中间"。用
     * `BAO_DISCARD_PROBE_DELAY_MS` 把结果按住，就能确定性地在窗口内做跨窗移交、
     * 再放行那次探测。默认不设，生产行为完全不变。
     */
    const delay = Number(process.env.BAO_DISCARD_PROBE_DELAY_MS ?? 0)
    if (!Number.isFinite(delay) || delay <= 0) return probe
    return probe.then((hit) => new Promise<boolean>((done) => setTimeout(() => done(hit), delay)))
  }

  /** 让标签进入休眠：销毁它的视图（省掉一整个渲染进程），只保留元数据。 */
  function discardTab(tab: Tab): void {
    /**
     * 第二道闸：**销毁是不可逆的**，所以在这里再核一次归属（2026-12-05 审计 P1）。
     *
     * `discardVerdict()` 已经挡住"探测期间被摘除/移交"的那一路，但这条函数的破坏性太强，
     * 不能只靠调用方纪律——只要标签已经不属于本窗口（摘除待接管、已移交、已被移除），
     * 就绝不能把它的视图关掉。
     */
    if (tab.host !== controller || !tabs.includes(tab)) {
      traceDiscard(`tab=${tab.id} 跳过休眠：标签不属于本窗口`)
      return
    }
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
    /** 标签已经不属于本窗口了（摘除待接管 / 已移交别处）。 */
    | 'detached'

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
    /**
     * **归属判定必须在这里，不能只比视图**（2026-12-05 审计 P1）。
     *
     * `detachTab()` 先把标签从 `tabs` 摘掉、`tab.host` 置空，**保留** `view` 与
     * `WebContents`，然后目标窗口在异步间隙里 `adoptTab()`。跨窗移交**不递增 binding**
     * （身份与代际都不变），所以仅凭 `tab.view?.webContents === contents` 判不出这段窗口：
     * 源窗口在探测返回后仍会走 `discardTab()`，把「已经属于另一个窗口」的页面销毁，
     * 用户看到的是拖出去之后页面被重载（Flash 游戏进度直接丢失）。
     *
     * 判据用**现解析**的宿主与成员关系：标签必须仍在本窗口的 `tabs` 里、`host` 仍是本窗口。
     */
    if (tab.host !== controller || !tabs.includes(tab)) return 'detached'
    // 视图被重建/移交（`tab.view` 换人）时，手上这个 contents 已经不是该睡的那个。
    if (!contents || tab.view?.webContents !== contents) return 'replaced'
    if (tab === active) return 'active'
    if (tab.internal || tab.extensionPage) return 'internal'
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
        //
        // 这一行是**时序证据**（`BAO_DISCARD_TRACE`）：探测是异步的，探针在飞的那段时间里
        // 标签可能被摘除/移交，跨窗休眠竞态的用例靠它判断"现在正在探谁"。
        traceDiscard(`tab=${tab.id} 开始 Flash 探测`)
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

  function select(tab: Tab, focus = true, expandGroup = true): void {
    if (active !== tab) closeViolentmonkeyPopup(window)
    // 休眠标签先唤醒：重建视图 + 重新加载，再走正常的切换流程。
    if (!tab.view) revive(tab)
    const view = tab.view
    if (!view) return
    if (expandGroup && tab.group) tab.group.collapsed = false
    if (active !== tab) {
      const previous = active
      if (previous && previous.view && window.contentView.children.includes(previous.view)) {
        window.contentView.removeChildView(previous.view)
      }
      active = tab
      if (window.isFocused()) syncExtensionActiveTab(view.webContents)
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
    if (tab.extensionPage) {
      closeTab(tab)
      openExtensionTab(url)
      return
    }
    swapView(tab, tab.engine, tab.manualOverride ? 'manual' : 'default')
    load(tab, url)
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
      tab.notice = { id: nextNoticeId(), message: failure }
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
    if (tab.extensionPage) {
      const url = tab.view?.webContents.getURL()
      if (url) openExtensionTab(url)
      return
    }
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
      tab.group = undefined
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
   * 应用一次页面缩放（Chromium 的 `page zoom`，不是 pinch）。
   *
   * 缩放状态在**内核按 host 共享**（`HostZoomMap`）：`setZoomLevel` 会让同站所有标签/窗口
   * 一起变，并自动落盘到 `Partitions/bao-next-pages/Preferences` 的 `per_host_zoom_levels`。
   * 因此改完本窗口后必须让**其它窗口重新投影**，否则它们的地址栏百分比会停在旧值
   * （内核不会为"别的 WebContents 被同源缩放影响"再发一次 JS 事件）。
   */
  function applyZoom(tab: Tab, direction: ZoomDirection): void {
    const contents = tab.view?.webContents
    if (!contents || contents.isDestroyed()) return
    applyZoomToContents(contents, direction)
    tab.zoomFactor = contents.getZoomFactor()
  }

  /**
   * 对任意页面 WebContents 应用一次缩放（标签页与弹窗共用）。
   *
   * `reset` 回到**设置里的默认档**（不是硬编码 100%），与 Chrome 的「页面缩放」语义一致。
   */
  function applyZoomToContents(contents: WebContents, direction: ZoomDirection): void {
    if (contents.isDestroyed()) return
    const level = direction === 'reset'
      ? zoomLevelOfFactor(currentSettings().defaultZoomFactor)
      : nextZoomLevel(contents.getZoomLevel(), direction)
    // 档位表与两端夹取都在 `shared/zoom.ts`：Chromium 的档位是整数百分比（100/110/125/…），
    // 不是 `level ± 1`（那会得到 120/144/172.8）。
    contents.setZoomLevel(level)
    // 缩放是内核按 host 共享的：同站其它标签/窗口会一起变，但内核不会为它们再发一次 JS 事件，
    // 所以这里必须让所有窗口重新投影，否则地址栏百分比会停在旧值。
    for (const other of controllers.values()) {
      if (!other.isAlive()) continue
      if (other === controller) publish()
      else other.refreshProjection()
    }
  }

  /**
   * 弹窗（`window.open` 的独立窗口）同样要能缩放：滚轮 + `Ctrl+±/0`。
   *
   * 弹窗没有标签、没有地址栏，所以只接这两条输入；挂的是**子窗口自己的 WebContents**
   * （不是 opener 的），与标签页的 `bind()` 共用同一个 `applyZoomToContents()`。
   */
  function bindPopupZoom(contents: WebContents): void {
    contents.on('zoom-changed', (_event, direction) => {
      applyZoomToContents(contents, direction === 'in' ? 'in' : 'out')
    })
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return
      const zoom = zoomShortcut(input)
      if (!zoom) return
      event.preventDefault()
      applyZoomToContents(contents, zoom)
    })
  }

  /**
   * 默认缩放改了：把"停在旧默认档"的页面一起挪到新默认档。
   *
   * 只挪**与旧默认档相同**的标签——单独缩放过的站点保持不动，与 Chrome 的「页面缩放」语义一致。
   * 由 `applyDefaultZoomSetting()`（设置页写入 / 恢复默认设置 / 外壳命令共用）对每个窗口各调一次。
   *
   * 为什么还要这一步：会话默认档（内核补丁 0016）只更新**没有** per-host 覆盖的页面；
   * 旧实现把默认档写成了覆盖，那些页面看起来"停在旧默认档"。这里 `setZoomLevel(新默认档)`
   * 的值等于 map 默认档，Chromium 会**删掉**这条覆盖而不是重写，所以不会制造新的站点覆盖。
   */
  function applyDefaultZoom(previous: number): void {
    const next = zoomLevelOfFactor(currentSettings().defaultZoomFactor)
    for (const tab of tabs) {
      const contents = tab.view?.webContents
      if (!contents || contents.isDestroyed()) continue
      if (Math.abs(contents.getZoomFactor() - previous) > 0.001) continue
      contents.setZoomLevel(next)
      tab.zoomFactor = contents.getZoomFactor()
    }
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

  function groupMembers(id: string): Tab[] {
    return tabs.filter((tab) => tab.group?.id === id)
  }

  function lastGroupIndex(group: TabGroup): number {
    for (let index = tabs.length - 1; index >= 0; index--) {
      if (tabs[index].group === group) return index
    }
    return -1
  }

  /** 组外标签只落在组的两侧，避免把连续的成员拆开。 */
  function groupBoundary(index: number, memberGroup?: TabGroup): number {
    const group = tabs[index]?.group
    if (!group || group === memberGroup || tabs[index - 1]?.group !== group) return index
    return lastGroupIndex(group) + 1
  }

  function assignTabGroup(tab: Tab, group?: TabGroup): void {
    const index = tabs.indexOf(tab)
    if (index < 0 || tab.pinned || tab.group === group) return
    tabs.splice(index, 1)
    const last = group ? lastGroupIndex(group) : -1
    tab.group = group
    tabs.splice(last < 0 ? groupBoundary(index) : last + 1, 0, tab)
    if (group && tab === active) group.collapsed = false
    publish()
  }

  function groupMenuItems(tab: Tab): MenuItemConstructorOptions[] {
    if (tab.pinned) return []
    const groups = new Set(tabs.flatMap((member) => member.group ? [member.group] : []))
    if (tab.group) groups.delete(tab.group)
    return [
      {
        label: uiText('添加到新组'),
        click: () => assignTabGroup(tab, { id: randomUUID(), name: '', color: 'purple', collapsed: false })
      },
      ...(groups.size ? [{
        label: uiText('移到已有组'),
        submenu: Array.from(groups, (group) => ({
          label: group.name || uiText('未命名组'),
          click: () => {
            if (groupMembers(group.id).length) assignTabGroup(tab, group)
          }
        }))
      }] : []),
      ...(tab.group ? [{ label: uiText('移出分组'), click: () => assignTabGroup(tab) }] : []),
      { type: 'separator' }
    ]
  }

  function dropTabGroup(id: string, beforeTabId?: number): boolean {
    if (typeof id !== 'string' || (beforeTabId !== undefined && !tabs.some((tab) => tab.id === beforeTabId))) return false
    const before = tabs.find((tab) => tab.id === beforeTabId)
    if (before?.group?.id === id) return true
    const local = groupMembers(id)
    if (local.length) {
      for (const member of local) tabs.splice(tabs.indexOf(member), 1)
      const index = groupBoundary(Math.max(tabs.filter((tab) => tab.pinned).length, before ? tabs.indexOf(before) : tabs.length))
      tabs.splice(index, 0, ...local)
      publish()
      return true
    }

    for (const other of controllers.values()) {
      if (other === controller || !other.isAlive()) continue
      const snapshot = other.snapshot()
      const members = snapshot.tabs.filter((tab) => tab.group?.id === id)
      if (!members.length) continue
      const activateId = members.some((tab) => tab.id === snapshot.activeId) ? snapshot.activeId : members[0].id
      let index = groupBoundary(Math.max(tabs.filter((tab) => tab.pinned).length, before ? tabs.indexOf(before) : tabs.length))
      for (const member of members) {
        const detached = other.detachTab(member.id)
        if (!detached) continue
        adoptTab(detached.tab, index++, { activate: false, preserveGroup: true })
      }
      const next = tabs.find((tab) => tab.id === activateId)
      if (next) select(next, true, false)
      if (other.isEmpty()) other.closeWindow()
      return true
    }
    return false
  }

  /** 标签右键菜单：原生菜单，光标位置弹出（比自绘菜单更贴合系统习惯）。 */
  function showTabMenu(tab: Tab): void {
    // 三个开关都是**勾选项**，协作约定只有一条（2026-12-06）：
    //   文案 = 状态名（恒定不翻转），勾 = 该状态此刻开着。
    // 之前「保持活跃」是唯一的勾选项，且文案会翻成对偶动作（勾着却写「允许自动休眠」）：
    // 同一行里既有"对钩表示状态"又有"文案表示点击后会发生什么"，读者只能二选一。
    // 现在「固定」「静音」「保持活跃」一律按这条约定画，点一下 = 把勾取反。
    //
    // `checked` 与 click 里的取值都来自**弹出这一刻**的快照：菜单是模态的，用户看到的就是
    // 这份快照，按下的结果必须与看到的勾一致（真被外部改了状态，关掉重开即可）。
    //
    // 静音读标签的**逻辑**值而不是当前 WebContents：休眠标签根本没有 WebContents，
    // 按实际值取会把「已静音」显示成未勾选，点下去反而取消静音。
    const pinned = tab.pinned
    const muted = tab.muted
    const awake = keptAwake(tab)
    // 内部页没有引擎/静音/复制语义：只留重载、关闭与撤销。
    const template: MenuItemConstructorOptions[] = tab.internal
      ? [
          { label: uiText('重新加载'), click: () => dispatchTabAction(tab, { name: 'tab.reload' }) },
          { type: 'separator' },
          ...groupMenuItems(tab),
          { label: uiText('关闭标签页'), click: () => dispatchTabAction(tab, { name: 'tab.close' }) },
          { label: uiText('撤销关闭的标签页'), enabled: recentlyClosed.length > 0, click: () => void undoClose() }
        ]
      : [
          { label: uiText('重新加载'), click: () => dispatchTabAction(tab, { name: 'tab.reload' }) },
          { label: uiText('复制标签页'), click: () => dispatchTabAction(tab, { name: 'tab.duplicate' }) },
          { type: 'separator' },
          {
            label: uiText('固定标签页'),
            type: 'checkbox',
            checked: pinned,
            click: () => dispatchTabAction(tab, { name: 'tab.pin', value: !pinned })
          },
          {
            label: uiText('静音标签页'),
            type: 'checkbox',
            checked: muted,
            click: () => dispatchTabAction(tab, { name: 'tab.mute', value: !muted })
          },
          {
            // 文案只说状态、不说动作（Chrome 也是 `Pin tab` / `Mute site` 这种名词式状态名）。
            label: uiText('保持活跃'),
            type: 'checkbox',
            checked: awake,
            click: () => dispatchTabAction(tab, { name: 'tab.keepAwake', value: !awake })
          },
          { type: 'separator' },
          ...groupMenuItems(tab),
          { label: uiText('关闭标签页'), click: () => dispatchTabAction(tab, { name: 'tab.close' }) },
          { label: uiText('撤销关闭的标签页'), enabled: recentlyClosed.length > 0, click: () => void undoClose() }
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
        label: uiText('显示收藏夹栏'),
        submenu: BOOKMARK_BAR_MODES.map((value) => ({
          label: uiText(bookmarkBarModeLabels[value]),
          type: 'radio' as const,
          checked: mode === value,
          click: () => choose(value)
        }))
      },
      { type: 'separator' },
      { label: uiText('打开收藏夹'), click: () => overlays.requestBookmarks() },
      /**
       * 管理页入口：Chromium 的横条右键菜单里同样有 `Manage bookmarks…`
       * （`bookmark_bar_view.cc` 的组织菜单），只是它放在「书签管理器」那一条上。
       */
      { label: uiText('管理收藏夹…'), click: () => openFavoritesTab() }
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
    if (tab.extensionPage) return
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
    if (tab.group) {
      const first = tabs.findIndex((member) => member.group === tab.group)
      const last = lastGroupIndex(tab.group)
      if (first >= 0 && (to < first || to > last + 1)) tab.group = undefined
    }
    tabs.splice(groupBoundary(to, tab.group), 0, tab)
    publish()
  }

  function cycleTab(step: number): void {
    if (!active || tabs.length < 2) return
    const index = tabs.indexOf(active)
    select(tabs[(index + step + tabs.length) % tabs.length])
  }

  /**
   * 缩放快捷键的键位判定（Chromium `accelerator_table.cc` 的那六条：
   * `OEM_MINUS` / `SUBTRACT` / `0` / `NUMPAD0` / `OEM_PLUS` / `ADD`）。
   *
   * 同时看 `code` 与 `key`：`code` 是物理键位（小键盘、非 US 布局靠它），
   * 但合成事件（测试/自动化）常常只给 `key`，所以两者都要认。
   */
  function zoomShortcut(input: Input): ZoomDirection | undefined {
    switch (input.code) {
      case 'Equal':
      case 'NumpadAdd':
        return 'in'
      case 'Minus':
      case 'NumpadSubtract':
        return 'out'
      case 'Digit0':
      case 'Numpad0':
        return 'reset'
    }
    switch (input.key) {
      case '=':
      case '+':
        return 'in'
      case '-':
      case '_':
        return 'out'
      case '0':
        return 'reset'
    }
    return undefined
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
    /*
     * Ctrl+± / Ctrl+0：页面缩放（Chrome 的 `IDC_ZOOM_PLUS/MINUS/NORMAL`）。
     *
     * 为什么必须在这里做：应用菜单已被 `Menu.setApplicationMenu(null)` 移除，
     * 那套 `zoomIn/zoomOut/resetZoom` 的 accelerator 就不存在了；而内核也**不会**把键盘
     * 事件转成 `zoom-changed`（实测：真实 Ctrl+= 不产生任何事件）。只有 `before-input-event`
     * 能覆盖"焦点在网页里"的情况，与标签快捷键同一条路。
     */
    const zoom = zoomShortcut(input)
    if (zoom) {
      applyZoom(tab, zoom)
      return true
    }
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
    /**
     * Ctrl+Shift+A：标签搜索（Chrome 同款快捷键）。
     *
     * 标签栏上那颗按钮 2026-12-07 去掉了（用户反馈"太占地方"）：标签栏是唯一
     * "每多开一个标签就变挤"的一行，入口要么不占位、要么搬到别处。鼠标路径交给地址栏下拉的
     * 「标签页」筛选，键盘路径留在这里——与 Ctrl+H / Ctrl+J 同一处，且能覆盖"焦点在网页里"。
     */
    if (key === 'a' && input.shift) {
      overlays.requestTabSearch()
      return true
    }
    if (key === 'j' && !input.shift) {
      openSingletonInternal('downloads')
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
      if (next) select(next, false, false)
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
  function adoptTab(tab: Tab, index = 0, options: { wake?: boolean; activate?: boolean; preserveGroup?: boolean } = {}): void {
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
    if (!options.preserveGroup) tab.group = undefined
    const first = tab.group ? tabs.findIndex((member) => member.group === tab.group) : -1
    const last = tab.group ? lastGroupIndex(tab.group) : -1
    tabs.splice(first < 0 ? groupBoundary(at, tab.group) : Math.max(first, Math.min(at, last + 1)), 0, tab)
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
    select(tab, true, !options.preserveGroup)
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
    window,
    runCapability,
    resolveCdpPage(tabId) {
      const tab = tabs.find((entry) => entry.id === tabId)
      if (tab?.host !== controller || tab.internal) return undefined
      return tab.view?.webContents
    },
    /**
     * 推一条轻提示给外壳。
     *
     * 只在窗口还没关时发：`webContents.send` 对已销毁的窗口会抛。
     */
    showHint(hint: BrowserHint): void {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return
      window.webContents.send(browserChannels.hint, hint)
    },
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
    openExtensionTab,
    closeExtensionTab: closeTab,
    toggleExtensionPopup: (anchor) =>
      toggleViolentmonkeyPopup(window, anchor, active?.view?.webContents, openExtensionTab),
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
    openHistoryPage: (confirmClear) => { openHistoryTab(confirmClear) },
    openDownloadsPage: () => { openSingletonInternal('downloads') },
    openDownloadSettings: () => { openSingletonInternal('settings', internalUrls.settings + SETTINGS_DOWNLOADS_HASH) },
    // chrome.commands：快捷键的权威来源是内核侧的 CommandsRegistry，
    // 这里只是把它转给设置页；不做任何缓存，避免和实际绑定漂移。
    listExtensionCommands: async () => {
      const api = (pageSession as unknown as { extensions?: { getExtensionCommands?: () => unknown[] } }).extensions
      return api?.getExtensionCommands?.() ?? []
    },
    setExtensionCommandShortcut: async (extensionId: string, commandName: string, accelerator: string) => {
      const api = (pageSession as unknown as {
        extensions?: { setCommandShortcut?: (id: string, name: string, accel: string) => boolean }
      }).extensions
      return api?.setCommandShortcut?.(extensionId, commandName, accelerator) ?? false
    },
    ntpSender,
    ntpSnapshot: ntpState,
    runNtp,
    favoritesSender,
    historySender,
    downloadsSender,
    omniboxSender,
    suggestOmnibox,
    forgetOmniboxSuggestion,
    clearOmniboxSuggestions,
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
    applyDefaultZoom,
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
      shellElement: () => false,
      // 页面短引用的有效性（A3）：缺了这三个钩子，所有 TargetRef 都会被判 observation-stale。
      ...pageAddressWorld()
    }
  }

  /**
   * 统一能力入口（A1-c）：**校验 → 记录 → 分发**。
   *
   * 执行仍然走本控制器已有的函数（`setKeepAwake` / `closeTab` / `navigateTab` …）：动作实现
   * 依赖闭包状态（标签表、视图、窗口），搬出去等于重写；这一片先把「谁能做什么」的判定与审计
   * 接上。UI 不再直接改状态，而是走这里——这就是架构 §5 规则 6「人类与自动化共用同一条执行
   * 路径」的落点。
   */
  async function runCapability(invocation: CapabilityInvocation): Promise<WindowCapabilityResult> {
    if (closing) return fail('window-closed')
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
      case 'page.observe': {
        try {
          const observation = await observeTabPageMap(tab.id, {
            ...invocation.action, producedBy: invocation.context.actor
          }, world.tab(tab.id))
          return { ok: true, state: state(), observation }
        } catch (error) {
          if (!(error instanceof CdpHubError)) throw error
          return { ok: false, code: 'capability-denied', message: `页面观察失败（${error.code}）` }
        }
      }
      /*
       * 页面动作（A4 第一刀）。
       *
       * 目标已经过 `validateTargetRef`（策略 `target: 'target-ref'`），
       * 所以这里直接把短引用交给执行器；回执如实返回，**不把失败改成 ok:false**——
       * "动作没生效"是业务结果，不是调用被拒。调用被拒才是 `ok: false`。
       */
      case 'page.click':
      case 'page.type':
      case 'page.key':
      case 'page.scroll': {
        try {
          const receipt = await performPageAction(
            tab.id,
            invocation.action as { name: typeof invocation.action.name } & Record<string, unknown>,
            invocation.target && typeof invocation.target === 'object' && 'targetId' in invocation.target
              ? {
                  targetId: String((invocation.target as { targetId?: unknown }).targetId ?? ''),
                  // 子帧目标要带上 frameId：坐标换算与"该帧能不能动作"都靠它。
                  ...(typeof (invocation.target as { frameId?: unknown }).frameId === 'string'
                    ? { frameId: (invocation.target as { frameId: string }).frameId }
                    : {})
                }
              : undefined
          )
          return { ok: true, state: state(), receipt }
        } catch (error) {
          if (!(error instanceof CdpHubError)) throw error
          return { ok: false, code: 'capability-denied', message: `页面动作失败（${error.code}）` }
        }
      }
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
      case 'tab.zoom':
        applyZoom(tab, invocation.action.direction)
        return { ok: true, state: state() }
      case 'tab.navigate':
        // 只有人（`human-ui`）在地址栏里敲的导航才计入 `typed_count`：自动化调用同一个能力时
        // 不该把"机器打开过的地址"伪装成用户亲手输入的（那是排序信号，不是审计字段）。
        return navigateTab(tab, invocation.action.address, { typed: invocation.context.actor === 'human-ui' })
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
    const rejection = authorizeShellCommand(overlays.sender(event), command, overlays)
    if (rejection) return fail(rejection)
    const invocation = toCapabilityInvocation(command, {
      findTab: (id) => tabs.find((tab) => tab.id === id),
      activeTab, bindingOf, navigationOf, plugins
    })
    if (typeof invocation === 'string') return fail(invocation)
    if (invocation) return runCapability(invocation)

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
      case 'tab-menu': {
        const tab = tabs.find(({ id }) => id === command.id)
        if (!tab) return fail('unknown-tab')
        // 弹出菜单是外壳交互，菜单项由 showTabMenu() 经 dispatchTabAction() 进入能力层。
        showTabMenu(tab)
        break
      }
      case 'toggle-tab-group':
      case 'edit-tab-group':
      case 'ungroup-tabs': {
        const members = groupMembers(command.groupId)
        const group = members[0]?.group
        if (!group) return fail('invalid-command')
        if (command.type === 'toggle-tab-group') group.collapsed = !group.collapsed
        else if (command.type === 'ungroup-tabs') {
          for (const tab of members) tab.group = undefined
        } else if (command.type === 'edit-tab-group') {
          if (!isTabGroupColor(command.color) || typeof command.name !== 'string') return fail('invalid-command')
          group.name = tabGroupName(command.name)
          group.color = command.color
        }
        publish()
        break
      }
      case 'drop-tab-group':
        if (!dropTabGroup(command.groupId, command.beforeTabId)) return fail('invalid-command')
        break
      // 崩溃恢复的两个回答（只有外壳能发，sender 校验在前面已经收窄）。
      case 'restore-session':
        if (!crashSession) return fail('no-session')
        restoreCrashSession()
        break
      case 'dismiss-session':
        if (!crashSession) return fail('no-session')
        dismissCrashSession()
        break
      /**
       * 保存密码提示的回答（P2-UI Phase B）。
       *
       * `id` 不匹配 = 迟到回答（提示已被新候选替换），按 `stale-prompt` 拒绝——
       * 若照做，会把"用户以为在保存 A"变成"实际保存了 B"。
       */
      case 'answer-password':
        if (!options.passwordSavePrompt) return fail('no-prompt')
        if (!options.passwordSavePrompt.answer(command.id, command.decision)) return fail('stale-prompt')
        publish()
        break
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
      case 'undo-close':
        return undoClose()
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
        // 默认缩放改档：写成功后才把"停在旧默认档"的页面挪到新档（写失败时不能动页面，
        // 否则界面与库不一致）。单独缩放过的站点由 `applyDefaultZoom` 自己跳过。
        const previousDefaultZoom = currentSettings().defaultZoomFactor
        const outcome = setSetting(command.key, command.value)
        if (outcome === 'invalid') return fail('invalid-setting')
        if (outcome === 'unavailable') return fail('storage-unavailable')
        if (outcome === 'save-failed') return fail('settings-save-failed')
        if (command.key === 'zoom.default') applyDefaultZoomSetting(previousDefaultZoom)
        refreshAllWindows()
        break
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
          // 映射函数与管理页共用一处（`bookmarkUpdateFailure`），避免两边各写一份后走偏。
          return fail(bookmarkUpdateFailure(outcome))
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
    onWindowClosed(controller)
    controllers.delete(shellContentsId)
    overlays.dispose()
    nativeTheme.off('updated', onNativeThemeUpdated)
    /**
     * DevTools 自愈的监听解绑：本窗口装过的那些必须显式摘掉。
     *
     * 它们挂在 WebContents 上，窗口关了但 WebContents 的 `destroyed` 未必立刻到（拖出中的
     * 标签还会活到新窗口里）——不摘就会留下"闭包持有已销毁窗口"的监听，`owns()` 只能挡行为、
     * 挡不住泄漏（2026-12-05 审计 P2）。
     */
    for (const contentsId of devToolsSurfaceBindings) {
      // 只摘**本窗口装的**那一条：移交出去的已经被新窗口重新绑定，那份登记归新窗口。
      const entry = devToolsSurfaceDisposers.get(contentsId)
      if (entry?.owner === controller) entry.dispose()
    }
    devToolsSurfaceBindings.clear()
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
    recordClosedSessionWindow(shellContentsId, finalSession)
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
    registerExtensionBrowserWindow(window)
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
/** `chrome.contextMenus` 条目在内核侧的表示（见 `GetContextMenuItemsForPage`）。 */
interface ExtensionContextMenuItem {
  id: string | number
  parentId?: string | number
  title: string
  type: 'normal' | 'checkbox' | 'radio' | 'separator'
  checked: boolean
  enabled: boolean
  visible: boolean
}

/**
 * 把扩展注册的 `chrome.contextMenus` 条目转成 Electron 菜单模板。
 *
 * 内核在每次 `context-menu` 请求时缓存权威的 `content::ContextMenuParams`，
 * 这里只按 WebContents 取回已按 contexts / documentUrlPatterns / targetUrlPatterns
 * 过滤好的项；点击时再回调内核执行 `contextMenus.onClicked`。
 *
 * 出现任何异常都退化成「没有扩展项」——右键菜单弹不出来比少一项严重得多。
 */
function buildExtensionMenuItems(
  session: Electron.Session,
  webContentsId: number
): Electron.MenuItemConstructorOptions[] {
  const bridge = (session as unknown as {
    extensions?: {
      getContextMenuItems?: (id: number) => ExtensionContextMenuItem[]
      executeContextMenuCommand?: (id: number, itemId: string) => void
    }
  }).extensions
  if (!bridge?.getContextMenuItems || !bridge.executeContextMenuCommand) return []

  let items: ExtensionContextMenuItem[]
  try {
    items = bridge.getContextMenuItems(webContentsId) ?? []
  } catch (error) {
    console.error('[extensions] 无法读取右键菜单项。', error)
    return []
  }
  if (items.length === 0) return []

  // 内核返回的是带 parentId 的扁平列表，这里还原成树（根项的 parentId 缺省）。
  const childrenOf = new Map<string, ExtensionContextMenuItem[]>()
  for (const item of items) {
    const parentKey = item.parentId === undefined || item.parentId === null ? '' : String(item.parentId)
    const siblings = childrenOf.get(parentKey)
    if (siblings) siblings.push(item)
    else childrenOf.set(parentKey, [item])
  }

  const build = (parentKey: string): Electron.MenuItemConstructorOptions[] =>
    (childrenOf.get(parentKey) ?? []).map((item) => {
      if (item.type === 'separator') return { type: 'separator' as const }

      const id = String(item.id)
      const entry: Electron.MenuItemConstructorOptions = {
        label: item.title,
        enabled: item.enabled !== false,
        visible: item.visible !== false,
        click: () => {
          try {
            bridge.executeContextMenuCommand?.(webContentsId, id)
          } catch (error) {
            console.error('[extensions] 右键菜单项执行失败。', error)
          }
        }
      }
      if (item.type === 'checkbox' || item.type === 'radio') {
        entry.type = item.type
        entry.checked = item.checked === true
      }
      const children = build(id)
      if (children.length > 0) entry.submenu = children
      return entry
    })

  return build('')
}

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
/** 页面动作走**真实能力链路**（策略 + 调用记录 + 执行器），供 CLI 探针与 smoke 使用。 */
globals.__baoDescribeActions = () => describeActions()
globals.__baoPageAction = (invocation: Parameters<WindowController['runCapability']>[0]) => {
  const controller = [...controllers.values()][0]
  if (!controller) throw new Error('没有可用窗口')
  return controller.runCapability(invocation)
}
  globals.__baoOpenCdpSession = openTabCdpSession
  globals.__baoReadTabFrameTree = readTabFrameTree
  globals.__baoCaptureTabPage = captureTabPage
  /** A3：在真页面上跑一次完整观察，产出 Page Map（端到端验证用）。 */
  globals.__baoObservePageMap = invokePageObservation
  globals.__baoValidateObservedTarget = validateObservedTarget
  globals.__baoRecheckObservedTarget = recheckObservedTarget
  globals.__baoResolveDurablePageTarget = resolveDurablePageTarget
  /**
   * 拖动期跟随会话（拖出 / 实时拖出共用）。没有会话时为 `null`。
   *
   * 断言的是两件从外面看不见的事：**源窗口关闭后会话有没有被清掉**（否则孤儿窗口会一直置顶、
   * 后续拖出被永久拒绝），以及**当前会话属于哪个标签**（别的手势不得操作它）。
   */
  globals.__baoTearoffDiagnostics = diagnostics
}





