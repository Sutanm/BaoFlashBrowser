import type { DownloadToolbarState } from './downloads'

/** Names the isolated renderer mode of the shell document. */
export const OVERLAY_QUERY = 'baoOverlay'
/**
 * 叠加层视图当前画什么（同一个视图、同一个文档，靠事件切换内容）。
 *
 * - `panel`：引擎面板（锚在引擎按钮下）；
 * - `quick`：飞窗（快捷设置 / 收藏夹 / 编辑气泡，锚在触发它的那颗按钮下）；
 * - `toast`：失败提示条（贴页面区上沿，自由定位）；
 * - `bubble`：启动时的「恢复页面」警示气泡（Chromium 的 `SessionCrashedBubbleView`）。
 *
 * `bubble` 单独成一种而不是塞进 `quick`：它是**警示对话框**（失焦不关、必须回答一个决定），
 * 飞窗是用户主动打开、点外部就收的面板。两者共用的是载体（一个视图、一个渲染进程），
 * 不是语义——详情见 `docs/reports/2026-11-26-session-bubble.md`。
 */
export type OverlayKind = 'panel' | 'toast' | 'quick' | 'bubble'

/** 气泡有哪几种。共用同一个叠加层视图，靠它区分内容与语义。 */
export type BubbleKind = 'session' | 'password'

/**
 * 气泡打开时要带给叠加层的载荷。
 *
 * 判别联合：`session` 带标签数，`password` 带站点/账号/动作。
 * 用联合而不是"全字段可选"，是为了让叠加层**必须**处理每种气泡——
 * 加一种新气泡时编译器会逼着补分支，不会静默渲染成空白。
 */
/** 气泡收起事件（带 id 时表示这是哪一条密码提示）。 */
export type BubbleClosedEvent =
  | { type: 'bubble-closed'; kind: 'session' }
  | { type: 'bubble-closed'; kind: 'password'; id: string }

export type BubblePayload =
  | { kind: 'session'; tabs: number }
  | {
      kind: 'password'
      id: string
      host: string
      username: string
      action: 'save' | 'update'
    }

/**
 * 飞窗（`quick`）里的内容页。
 *
 * 为什么不把收藏夹做成第三种 `OverlayKind`：飞窗的全部价值就是「一个视图、一个渲染进程、
 * 一份常驻文档」（见 `main/shell-overlays.ts` 文件头）。再加一种 kind 就要重复一整套
 * 打开/关闭/resize/角色判定，而这几页在尺寸、锚定、关闭语义上完全一致，
 * 差别只是**画哪一页**。所以它们共用 quick，用一个 `view` 区分。
 *
 * - `settings`：齿轮快捷设置；
 * - `bookmarks`：收藏夹（工具栏那颗按钮 / 齿轮里的入口）；
 * - `bookmark-edit`：地址栏星标下的「编辑收藏夹」气泡（Chromium 的 `BookmarkBubbleView`）；
 * - `bookmark-editor`：气泡里的「更多」打开的完整编辑器；
 * - `bookmark-folder`：横条上某个**文件夹**的下拉菜单（Chromium 的 `ShowFolderMenu`）。
 *
 * 最后那个为什么不用系统菜单（`Menu.popup`）：本机实测它会**浮在别的应用之上**（系统菜单是
 * 独立顶层窗口，失去激活也不收），而且主题、动画、点击外部收起都得另说一套。飞窗本来就是
 * 为解决"下拉伸进页面区会被页面视图压住"而存在的机制，横条下拉用它才是同一套做法
 * （2026-11-27 反馈）。
 */
export const QUICK_VIEWS = ['settings', 'history', 'downloads', 'bookmarks', 'bookmark-edit', 'bookmark-editor', 'bookmark-folder', 'tab-search', 'tab-group', 'omnibox'] as const
export type QuickView = (typeof QUICK_VIEWS)[number]

export function isQuickView(value: unknown): value is QuickView {
  return typeof value === 'string' && (QUICK_VIEWS as readonly string[]).includes(value)
}

/**
 * 地址栏下拉要画什么（`quick` 的 `omnibox` 页）。
 *
 * 数据由**外壳**推过来，浮层只负责画：输入焦点必须留在外壳的地址栏里（否则用户打的字会丢），
 * 所以"取建议、算高亮、决定回车去哪"都在外壳；浮层只回两条"用户点了什么"。
 */
export interface OmniboxViewState {
  items: OmniboxSuggestion[]
  /** 高亮第几行；`-1` = 没有高亮（此时回车 = 按地址栏里的原文导航）。 */
  selected: number
  scope: OmniboxScope
  /**
   * 底栏「清除搜索记录」是否处于**确认态**。
   *
   * 为什么这个状态在外壳而不在面板：面板是"只画"的纯渲染层，浮层视图重新挂载（换内容页、
   * 隐藏后再显示）会丢掉组件内状态——实测第二次点击因此变成了"重新进入确认态"，
   * 看起来像按钮失灵。确认态属于这次交互会话，和选中行、筛选档位一样归外壳。
   */
  confirmingClear: boolean
}

export const overlayChannels = {
  command: 'overlay:command',
  event: 'overlay:event',
  /** 度量（临时）：读取/清空叠加层打开耗时。 */
  metrics: 'overlay:metrics',
  metricsReset: 'overlay:metrics-reset'
} as const

/** Bounds in window client coordinates (device-independent pixels). */
import type { OverlayBounds } from './overlay-geometry'
import type { OmniboxScope, OmniboxSuggestion } from './omnibox'

export type { OverlayBounds }

export interface OverlayToast {
  bounds: OverlayBounds
  text: string
}

export type OverlayEvent =
  | { type: 'panel-opened'; theme: 'light' | 'dark' }
  | { type: 'panel-closed'; restoreFocus: boolean }
  /**
   * `view` 决定飞窗画哪一页（快捷设置 / 收藏夹 / …）；宿主要靠它切换，不能自己猜。
   * `target` 是这一页要画**哪一个**（目前只有 `bookmark-folder` 用：横条上被点开的文件夹 id）。
   */
  | { type: 'quick-opened'; theme: 'light' | 'dark'; view: QuickView; target?: string }
  /**
   * 气泡打开。
   *
   * 两种气泡共用同一个叠加层视图，靠 `kind` 区分——**必须有这个判别字段**：
   * 叠加层是独立文档，它没有 `BrowserState`，不知道主进程此刻在想什么。
   */
  | ({ type: 'bubble-opened'; theme: 'light' | 'dark' } & BubblePayload)
  /** 气泡已收起（不论是用户回答、被别的浮层顶掉，还是提示被清除）。 */
  | { type: 'bubble-closed'; kind: BubbleKind; id?: string }
  // 飞窗里的「收藏夹」入口：外壳负责算锚点、开飞窗（它才知道星标按钮在哪）。
  | { type: 'bookmarks-requested' }
  // 快捷设置里的「历史记录」入口：外壳先显示临时工具栏按钮，再把飞窗锚到它下面。
  | { type: 'history-requested' }
  /**
   * 打开标签搜索（`Ctrl+Shift+A`）。
   *
   * 标签栏上那颗按钮 2026-12-07 去掉了（挤在标签栏右端太占地方），键盘入口留在主进程，
   * 飞窗的锚点与开关仍在外壳那边，所以这里只转一句话。
   */
  | { type: 'tab-search-requested' }
  | { type: 'downloads-requested' }
  | { type: 'download-started' }
  | { type: 'download-toolbar'; state: DownloadToolbarState }
  | { type: 'download-completed'; name: string }
  // 气泡里的「更多」：外壳把同一只飞窗换到完整编辑器那一页（锚点仍是星标）。
  | { type: 'bookmark-editor-requested' }
  /**
   * 地址栏下拉的数据（`quick` 的 `omnibox` 页）。
   *
   * 推送而不是让浮层自己问：输入焦点在外壳，浮层不知道用户打了什么；而 `pull-overlay`
   * 那条兜底只在文档刚挂载时有用，之后每次按键都得靠这条事件。
   */
  | { type: 'omnibox-state'; state: OmniboxViewState }
  /** 浮层里点了某一行：交给外壳导航或切标签（它才知道当前活动标签）。 */
  | { type: 'omnibox-picked'; index: number }
  /** 浮层里点了底栏那颗 chip：外壳负责持久化档位并重新取建议。 */
  | { type: 'omnibox-scope'; scope: OmniboxScope }
  /** 下拉里点了某行的 ✕（或 `Shift+Delete`）：外壳负责删数据并重新取建议。 */
  | { type: 'omnibox-forget'; index: number }
  /** 底栏「清除搜索记录」：外壳负责在"进入确认态 / 真的清除"之间切换。 */
  | { type: 'omnibox-clear-request' }
  /** 底栏取消确认。 */
  | { type: 'omnibox-clear-cancel' }
  | { type: 'quick-closed'; restoreFocus: boolean }
  | { type: 'toast-closed' }
  /** 飞窗被隐藏（视图 detach）：让它暂停动画/定时器，等下次打开再恢复。 */
  | { type: 'overlay-hidden' }
  /**
   * Shell only. 常驻档（`overlay.prewarm=always`）：主进程要求**现在**就把浮层文档建出来。
   *
   * 为什么是推送而不是让外壳自己读设置：共享模式下建文档要由外壳 `window.open` 完成，
   * 但"该不该建"取决于主进程独占的信息（设置项、自动化/后台模式、策略覆盖）。
   * 两边各读一次就会对不上——`overlay.prewarm=never` 长期被忽略就是这么来的。
   */
  | { type: 'overlay-prewarm' }
  | { type: 'toast'; text: string }
  | { type: 'failure'; text: string }

export type OverlayCommand =
  | { type: 'set-panel'; bounds: OverlayBounds | null }
  | { type: 'set-toast'; toast: OverlayToast | null }
  | { type: 'resize-panel'; height: number }
  | { type: 'close-panel'; restoreFocus: boolean }
  /** 齿轮快捷设置（M2）：飞窗永远在窗口内，主进程按内容区夹取。 */
  | { type: 'set-quick'; bounds: OverlayBounds | null; view?: QuickView; target?: string }
  /**
   * Shell only. 地址栏下拉：非空即显示/更新（`bounds` 一变就重排），null 收起。
   *
   * 为什么不是 `set-quick`：它有一条"同一页重复下发时**保留旧高度**"的规则（防测量自激），
   * 而地址栏下拉的高度必须跟着行数变（0 行和 8 行差一整屏）。所以另开一条命令，
   * 把"内容 + 位置"一次下发，省掉"先开窗再推数据"的时序问题。
   */
  | { type: 'set-omnibox'; bounds: OverlayBounds | null; state?: OmniboxViewState }
  /** Quick(omnibox) only. 点中了第几行。 */
  | { type: 'omnibox-pick'; index: number }
  /** Quick(omnibox) only. 点了底栏 chip。 */
  | { type: 'omnibox-scope'; scope: OmniboxScope }
  /** Quick(omnibox) only. 点了某行的 ✕ / 按了 `Shift+Delete`。 */
  | { type: 'omnibox-forget'; index: number }
  /** Quick(omnibox) only. 底栏「清除搜索记录」被点了（确认态由外壳推进）。 */
  | { type: 'omnibox-clear-request' }
  /** Quick(omnibox) only. 取消确认。 */
  | { type: 'omnibox-clear-cancel' }
  | { type: 'resize-quick'; height: number; view: QuickView }
  | { type: 'close-quick'; restoreFocus: boolean }
  /**
   * Shell only. 显示/更新崩溃恢复气泡（`tabs` 是可恢复的标签数）；`bounds` 为 null 时收起。
   *
   * 由外壳下发而不是主进程自己算：锚点是工具栏最右那颗按钮，只有外壳知道它的实际矩形。
   */
  | ({ type: 'set-bubble'; bounds: OverlayBounds | null } & BubblePayload)
  /** Bubble only. 气泡自己量出内容高度后上报（与 panel/quick 同一套「卡片高度」约定）。 */
  | { type: 'resize-bubble'; height: number }
  /**
   * Bubble only. 用户回答了：`restore=true` 恢复标签，`false` 丢弃这份会话。
   *
   * 回答只走这一条命令（Esc 与右上角 ×、主按钮都归到它）：气泡自己不知道会话在不在内存里，
   * 「建标签 / 清挂起」是主进程的事。
   */
  | { type: 'close-bubble'; kind: 'session'; restore: boolean }
  /**
   * 密码气泡的回答。
   *
   * 带上 `id`：主进程据此判定"迟到回答"（提示已被新候选替换）。
   * 不带 id 就等于让叠加层替主进程猜是哪一条——那正是会存错凭据的做法。
   */
  | { type: 'close-bubble'; kind: 'password'; id: string; save: boolean }
  /** Quick only. 飞窗里的「收藏夹」入口：转给外壳，由它算星标锚点后重新打开。 */
  | { type: 'open-bookmarks' }
  /** Quick only. 请求外壳打开历史记录飞窗。 */
  | { type: 'open-history' }
  | { type: 'open-downloads' }
  /** Quick only. 气泡里的「更多」：转给外壳，由它把飞窗换到完整编辑器。 */
  | { type: 'open-bookmark-editor' }
  | { type: 'dismiss-toast' }
  | { type: 'report-failure'; text: string }
  /** Shell only. 叠加层文档报告「本次内容已渲染」（度量用，非产品行为）。 */
  | { type: 'report-ready' }
  /** Shell only. 是否处于共享进程模式（浮层由外壳 window.open 产生）。 */
  | { type: 'shared-mode' }
  /**
   * 叠加层专属。浮层文档里出现的长任务（`longtask` / LoAF 上报）。
   *
   * 归因只能在这里做：LoAF 的 `windowAttribution` 按**帧树**关系分档（self/descendant/
   * ancestor/same-page/other），而浮层是另一个顶层窗口，外壳侧 observer 永远拿不到它的脚本。
   * 观测必须装在浮层自己的 realm 里（2026-11-26 审计）。
   */
  | { type: 'report-longtask'; duration: number; source: string }
  /**
   * 叠加层专属。文档挂载完、订阅已注册后**拉一次**当前该显示的内容。
   *
   * 事件是推送：共享模式下浮层文档可能在「点击那一刻」才被 `window.open` 出来，`*-opened`
   * 早于订阅就丢了（实测视图亮着、内容还是默认的 panel）。推送漏了，就让它自己来拿。
   */
  | { type: 'pull-overlay' }

export interface OverlayBridge {
  /** Shell only. Non-null opens/repositions, null closes without notification. */
  setPanel(bounds: OverlayBounds | null): Promise<boolean>
  /** Shell only. Non-null shows/updates, null hides without notification. */
  setToast(toast: OverlayToast | null): Promise<boolean>
  /** Panel only. Update measured height while preserving the shell anchor. */
  resizePanel(height: number): Promise<boolean>
  /** Panel only. Native notifies shell; optionally focus the shell/trigger. */
  closePanel(restoreFocus?: boolean): Promise<boolean>
  /** Shell only. 齿轮飞窗的开/合与尺寸（复用同一套 WCV 机制）。`view` 换内容页不换视图。 */
  setQuick(bounds: OverlayBounds | null, view?: QuickView, target?: string): Promise<boolean>
  /** Shell only. 地址栏下拉（内容 + 位置一次下发）；`bounds=null` 收起。 */
  setOmnibox(bounds: OverlayBounds | null, state?: OmniboxViewState): Promise<boolean>
  /** Quick(omnibox) only. 点中第 `index` 行（外壳负责导航/切标签）。 */
  pickOmnibox(index: number): Promise<boolean>
  /** Quick(omnibox) only. 切底栏筛选档位（外壳负责持久化并重新取建议）。 */
  chooseOmniboxScope(scope: OmniboxScope): Promise<boolean>
  /** Quick(omnibox) only. 删掉第 `index` 行的来源数据（只有历史行可删）。 */
  forgetOmnibox(index: number): Promise<boolean>
  /** Quick(omnibox) only. 底栏「清除搜索记录」：外壳决定这是"进入确认"还是"真的清空"。 */
  requestOmniboxClear(): Promise<boolean>
  /** Quick(omnibox) only. 取消清除确认。 */
  cancelOmniboxClear(): Promise<boolean>
  /** Quick only. 飞窗里点了「收藏夹」：请外壳在星标下重新展开。 */
  openBookmarks(): Promise<boolean>
  /** Quick only. 请求外壳显示临时历史按钮并打开历史飞窗。 */
  openHistory(): Promise<boolean>
  /** Quick only. 请求外壳显示下载图标并打开下载飞窗。 */
  openDownloads(): Promise<boolean>
  /** Quick only. 气泡里点了「更多」：请外壳换到完整编辑器那一页。 */
  openBookmarkEditor(): Promise<boolean>
  /** Quick only. 内容变高（例如插件缺失提示行）后更新高度，仍按窗口夹取。 */
  resizeQuick(height: number, view: QuickView): Promise<boolean>
  /** Quick only. 关闭并把焦点还给齿轮。 */
  closeQuick(restoreFocus?: boolean): Promise<boolean>
  /** Shell only. 显示/更新崩溃恢复气泡；null 收起（用户还没回答时不代表回答）。 */
  setBubble(bounds: OverlayBounds | null, payload: BubblePayload): Promise<boolean>
  /** Bubble only. 上报卡片高度（主进程加投影边距后设视图高度）。 */
  resizeBubble(height: number): Promise<boolean>
  /** Bubble only. 用户回答：`restore=true` 恢复标签，`false` 丢弃会话。 */
  closeBubble(restore: boolean): Promise<boolean>
  /**
   * 密码气泡的回答。
   *
   * **必须带 `id`**：主进程据此判定迟到回答（提示已被新候选替换）。
   * 不带 id 就等于让叠加层替主进程猜是哪一条——那正是会存错凭据的做法。
   */
  closePasswordBubble(id: string, save: boolean): Promise<boolean>
  /** Toast only. Native notifies shell to clear its message. */
  dismissToast(): Promise<boolean>
  /** Panel only. Relay a command failure to the shell, which owns toast text. */
  reportFailure(text: string): Promise<boolean>
  /** 叠加层报告内容已渲染（度量用）。 */
  reportReady(): Promise<boolean>
  /** Shell only. 共享进程模式探测。 */
  sharedMode(): Promise<boolean>
  /** 叠加层专用。订阅注册完成后拉取当前内容（补发漏掉的 `*-opened`）。 */
  pullOverlay(): Promise<boolean>
  /** 叠加层专用。上报一次长任务（开发期门槛 + 诊断落盘）。 */
  reportLongTask(duration: number, source: string): Promise<boolean>
  /** 读取/清空打开耗时样本（shell 侧度量用）。 */
  readMetrics(): Promise<{ samples: unknown[]; summary: Record<string, { n: number; p50: number; p95: number; p99: number }> }>
  resetMetrics(): Promise<boolean>
  subscribe(listener: (event: OverlayEvent) => void): () => void
}
