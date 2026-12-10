<script setup lang="ts">
import { t } from './locale'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { TAB_BAR_HEIGHT, TOOLBAR_HEIGHT, BOOKMARK_BAR_HEIGHT } from '../shared/browser'
import type { BrowserCommand, BrowserTab, TabDropZone } from '../shared/browser'
import { TAB_GROUP_COLORS } from '../shared/tab-groups'
import {
  BOOKMARK_BAR_ROOT, bookmarkForAddress, childrenOf, isBookmarkableAddress
} from '../shared/bookmarks'
import type { BookmarkNode } from '../shared/bookmarks'
import { EMPTY_DOWNLOAD_TOOLBAR } from '../shared/downloads'
import type { DownloadToolbarState } from '../shared/downloads'
import type { ExtensionStatus } from '../shared/extensions'
import { engineLabels, engineSourceLabels } from '../shared/engine'
import { OMNIBOX_LIMIT } from '../shared/omnibox'
import type { OmniboxScope, OmniboxSuggestion } from '../shared/omnibox'
import type { OmniboxViewState, OverlayBounds, QuickView } from '../shared/overlay'
import {
  ENGINE_PANEL_INITIAL_HEIGHT, FLYOUT_CARD_WIDTH, OVERLAY_GUTTER_X, TOAST_HEIGHT, TOAST_WIDTH,
  addressDropdownBounds, flyoutBounds, panelBounds as enginePanelBounds
} from '../shared/overlay-geometry'
import type { FlyoutAnchor } from '../shared/overlay-geometry'
import ShellIcon from './ShellIcon.vue'
import { applyShellTheme } from './theme'
import { useBrowserStore } from './stores/browser'
import { dragShift, insertionIndex } from './tab-drag'
import type { TabMetrics } from './tab-drag'

const DRAG_THRESHOLD = 6
const extension = ref<ExtensionStatus>()
let detachExtensions: (() => void) | undefined
// chrome.action 的按标签页状态。图标优先用 setIcon 设的那张，
// 没设过就回退到清单图标。
const extensionActionIcon = computed(() => extension.value?.action?.iconUrl || extension.value?.icon || '')

const extensionActionTitle = computed(() => {
  const custom = extension.value?.action?.title
  return custom && custom.length > 0 ? custom : t('Violentmonkey 脚本管理')
})

const extensionBadgeText = computed(() => extension.value?.action?.badgeText ?? '')

const extensionBadgeColor = computed(() => {
  const color = extension.value?.action?.badgeColor
  if (!color || color.length < 4) return 'var(--accent)'
  const [r, g, b, a] = color
  return `rgba(${r}, ${g}, ${b}, ${a / 255})`
})

async function openViolentmonkey(event: MouseEvent): Promise<void> {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  if (!await window.baoExtensions.open({ right: rect.right, bottom: rect.bottom })) {
    showToast(t('无法打开 Violentmonkey 脚本管理。'))
  }
}
/** 落位动画的 `id`：下次按下时要能找到并收尾（见 `startTabDrag`）。 */
const TAB_SETTLE_ANIMATION = 'tab-settle'

/**
 * 标签位移的时长与缓动：从 `tokens.css` 读，和 `.tab` 的 CSS 过渡共用一份定义
 * （Chromium 的 200ms + `EASE_OUT`，出处见 tokens.css 注释）。
 */
function tabMoveTiming(): { duration: number; easing: string } {
  const style = getComputedStyle(document.documentElement)
  const duration = Number.parseFloat(style.getPropertyValue('--motion-tab-move'))
  const easing = style.getPropertyValue('--ease-tab-move').trim()
  return {
    duration: Number.isFinite(duration) ? duration : 200,
    easing: easing || 'ease-out'
  }
}

/** 系统开了"减少动态"就别滑（Chromium 对应 `RichAnimationDuration` 归零）。 */
function prefersReducedMotion(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches
}

const shellStyle = {
  '--tab-bar-height': `${TAB_BAR_HEIGHT}px`,
  '--toolbar-height': `${TOOLBAR_HEIGHT}px`,
  // 横条高度（横条本身用 `v-if` 整行拿掉；变量供错误页的 `min-height` 计算用）。
  '--bookmark-bar-height': `${BOOKMARK_BAR_HEIGHT}px`
}

const store = useBrowserStore()
const { snapshot: state, message, active } = storeToRefs(store)
const address = ref('')
const addressField = ref<HTMLInputElement>()
const tabStrip = ref<HTMLElement>()
const addTabSlot = ref<HTMLElement>()

interface TabDrag {
  id: number
  /** 按下时的指针 id：真正开始拖动（越过阈值）才拿它在容器上设捕获。 */
  pointerId: number
  startX: number
  startY: number
  /**
   * 按下时指针在标签内的偏移。落点判据用的是**被拖标签的左缘**（指针减偏移），
   * Chromium 同样按矩形算（`GetInsertionIndexForDraggedBounds`），不是指针坐标。
   */
  grabOffset: number
  screenX: number
  screenY: number
  moved: boolean
  /**
   * 越过阈值那一刻量到的**布局**位置（不含 transform）。
   * 只在这一刻量：此后标签带着 transform，`getBoundingClientRect` 量到的是视觉位置。
   */
  metrics: TabMetrics[]
  /**
   * 已经把这个标签摘到"跟随窗口"里了（Chromium 的 detach）。
   *
   * 摘出去之后本窗口里已经没有这个标签：让位、位移、FLIP 全部作废，只剩"把指针位置
   * 报给主进程"和"松手/取消时收尾"。
   */
  detached: boolean
  /**
   * 已经下令回挂源窗口、正在等 DOM 把标签补回来（Chromium 的 reattach）。
   *
   * 回挂是异步的（主进程接管 → 状态广播 → Vue 重排），期间标签不在本窗口的 DOM 里，
   * 量不到布局。**手势不结束**：Chromium 的 reattach 之后仍是同一个 move loop，用户
   * 可以立刻再拖出去；这里必须一样，否则"拖出 → 指回标签栏 → 再拖出"的第二段就哑了。
   */
  reattaching: boolean
}

let tabDrag: TabDrag | undefined
let suppressSelect = false
const draggingId = ref<number>()
/** 被拖标签的位移（跟指针走）；松手后由一次 FLIP 动画把它滑进槽位。 */
const dragDelta = ref(0)
/** 其余标签的让位位移，按标签 id 记账（按序号记账会在重排后错位）。 */
const dragShiftMap = ref<ReadonlyMap<number, number>>(new Map())
/**
 * 提交那一帧禁用位移动画。
 *
 * 松手时两件事必须同帧发生：DOM 按新顺序重排、其余标签的 transform 清零。两者叠加后
 * 视觉位置不变；但只要带上 200ms 过渡，CSS 会先把 transform 从 ±宽度 补到 0，而布局
 * 已经跳过去了 —— 表现出来就是先回弹再前进。Chromium 没有这个问题（它拖动中就把模型
 * 排好了，落定无需补间），我们只有这一帧的机会。
 */
const motionless = ref(false)

/**
 * 地址栏里是否有**用户自己敲的、尚未提交**的草稿。
 *
 * 为什么需要它：外壳启动后的首份状态广播可能晚于用户输入。实测（常驻预热档，
 * `scripts/probe-overlay-navigation*.cjs` + 应用内埋点）：填好地址 → 状态广播到达 →
 * 输入框被重置成 `active.address`（新标签页是空串）→ 回车等于导航到空地址，
 * 标签永远停在新标签页。症状在外壳套件里表现为整片 30 s 超时、现场 `active:''`，
 * 一度被误判为「共享浮层抢焦点」。
 *
 * 判定刻意用"用户是否敲过"而不是"值是否与上次同步不同"：后者分不清"用户输入"与
 * "程序化切标签/导航"，会把切标签后的地址栏也钉在旧值上（实测把 Ctrl+,→设置页那条用例钉死）。
 */
const addressDirty = ref(false)

/** 把输入框同步回当前标签的地址（提交后、离开输入框时用）。 */
function syncAddressFromActive(): void {
  addressDirty.value = false
  address.value = active.value?.address ?? ''
}

watch([() => active.value?.id, () => active.value?.address], () => {
  // 用户有未提交草稿时不覆盖；其余一律跟随标签状态。
  if (!addressDirty.value) address.value = active.value?.address ?? ''
  message.value = ''
})

watch([() => active.value?.id, () => active.value?.internal], ([id]) => {
  tabStrip.value?.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  /**
   * 新标签页：焦点进地址栏（Chrome 的 `ShouldFocusLocationBarByDefault`）。
   * 主进程把焦点交给了外壳（NTP 视图不抢焦点），这里补上「输入框」这一步；
   * `Ctrl+T`、`+`、从网页 Back 回 NTP 因此行为一致。
   */
  const tab = state.value?.tabs.find((item) => item.id === id)
  if (tab?.internal === 'newtab') {
    void nextTick(() => {
      if (document.activeElement !== addressField.value) addressField.value?.focus({ preventScroll: true })
    })
  }
}, { flush: 'post' })

watch(() => state.value?.theme, (theme) => {
  if (theme) applyShellTheme(theme)
})

/** 地址栏回车：提交即视为「草稿已交出去」，之后跟随标签状态。 */
function submitAddress(): void {
  addressDirty.value = false
  // 下拉里有高亮行时回车走那一行（Chromium/Edge 同款）；没有高亮仍按地址栏原文导航——
  // 这一条是有意保留的：我们不像 Chromium 那样把"你输入的内容"画成第一行，
  // 所以不能让"随便敲个网址回车"被历史里的同名条目劫走。
  const picked = omniboxOpen.value && omniboxSelected.value >= 0
    ? omniboxItems.value[omniboxSelected.value]
    : undefined
  closeOmnibox(false)
  if (picked) {
    commitSuggestion(picked)
    return
  }
  void run({ type: 'navigate', address: address.value })
}

function run(command: BrowserCommand): Promise<boolean> {
  return store.run(command)
}

/**
 * 引擎按钮（2026-11-26 重做）：**一个按钮**，点开就是引擎飞窗。
 *
 * 之前是「胶囊（内联开关 Flash ⇄ Ruffle）+ 下箭头（开飞窗）」两块拼起来，跟工具栏其它
 * 图标按钮尺寸/形状都不一样。现在照 Edge 的扩展按钮：统一 32×32、图标表示当前引擎、
 * 点击展开飞窗——切换引擎这件事本来就该在飞窗里做（那里还有「记住当前引擎」和来源说明）。
 *
 * 内部页（`bao://newtab`、`bao://settings`）**禁用而不是隐藏**：隐藏会让工具栏宽度随标签
 * 来回变，视觉上像在跳；置灰 + 点了没反应（也不弹飞窗）语义更清楚。
 */
const engineSwitchable = computed(() => Boolean(active.value && !active.value.internal))
const engineTitle = computed(() => {
  const tab = active.value
  if (!tab) return ''
  if (tab.internal) return t('内部页没有可切换的站点引擎')
  // 候选已在加载（两阶段切换未提交）：这时说「正在切换」比说「当前是 Flash」有用得多。
  if (tab.pendingEngine) return t('正在切换到 {0}…', t(engineLabels[tab.pendingEngine]))
  const current = t('渲染引擎：{0}', t(engineLabels[tab.engine]))
  return tab.pinnedEngine
    ? t('{0} · 站点已记住 {1}', current, t(engineLabels[tab.pinnedEngine]))
    : `${current}（${t(engineSourceLabels[tab.engineSource])}）`
})

const enginePanelOpen = ref(false)
const engineRoot = ref<HTMLButtonElement>()

/**
 * 收藏夹星标（M2 收藏夹第一轮）：**页面级**状态——当前页有没有收藏过。
 *
 * 内部页（`bao://newtab`、`bao://settings`）不是站点，星标**禁用而不是隐藏**：
 * 隐藏会让工具栏宽度随标签来回变（与引擎按钮同一条约定），置灰 + 点了没反应语义更清楚。
 *
 * "有没有收藏"由主进程的收藏夹投影算（`bookmarkForAddress` 按完整地址比对，与 Chromium 一致）：
 * 界面不自己缓存一份，也就不会出现"删了收藏星标还亮着"。
 */
const bookmarkable = computed(() => {
  const tab = active.value
  return Boolean(tab && !tab.internal && isBookmarkableAddress(tab.address))
})
const bookmarked = computed(() => {
  const tab = active.value
  if (!tab || tab.internal) return undefined
  return bookmarkForAddress(state.value?.bookmarks ?? [], tab.address)
})
const bookmarkTitle = computed(() => {
  const tab = active.value
  if (!tab) return ''
  // 内部页（新标签页/设置页）都没有站点：这里说的是"这个页面"，不假定是哪一个。
  if (tab.internal) return t('这个页面没有可收藏的地址')
  if (bookmarked.value) return t('已收藏：{0}', bookmarked.value.title)
  return t('收藏此页面：{0}', tab.title)
})
/**
 * 页面缩放（Chromium 的 page zoom）：地址栏右侧的百分比。
 *
 * 只在**不是默认档**时显示（Chrome 同款）：默认态常驻一个「100%」只会占位置。
 * 默认档来自设置页的「页面缩放」（不是硬编码 100%）；点击复位到默认档，
 * 与 `Ctrl+0` 是同一条能力路径（`tab.zoom` 的 `reset`）。
 */
const defaultZoomFactor = computed(() => state.value?.settings.defaultZoomFactor ?? 1)
const zoomPercent = computed(() => Math.round((active.value?.zoomFactor ?? 1) * 100))
const zoomLabel = computed(() => {
  const tab = active.value
  if (!tab) return ''
  return Math.abs((tab.zoomFactor ?? 1) - defaultZoomFactor.value) > 0.001 ? `${zoomPercent.value}%` : ''
})
const toast = ref('')
let toastTimer: ReturnType<typeof setTimeout> | undefined
let detachOverlay: (() => void) | undefined

/**
 * 齿轮快捷设置飞窗（M2 增量 2 下半）。
 *
 * 定位：顶边压在齿轮按钮下沿（0 缝）、右边缘与按钮对齐；横向与高度都交给主进程按窗口
 * 内容区夹取（`shell-overlays.ts` 的 `clampBounds`），所以飞窗**永远在窗口内**，内容超出
 * 时由面板自己滚动。宽 320 是 Chromium 菜单的常见宽度，外面留 16 px 给投影。
 */
/**
 * 飞窗挂在按钮下方：右边缘与按钮右缘对齐、顶边贴住按钮下沿。
 * 视图尺寸 = 面板尺寸（没有给投影预留的透明留白，否则会看到一条「光影」）。
 *
 * 同一只飞窗有三个内容页（快捷设置 / 收藏夹 / 编辑收藏夹，见 `shared/overlay.ts` 的
 * `QuickView`）：宽度各给一个值，高度只给初始值（打开后第一帧就会被 `resize-quick` 纠正）。
 */
const QUICK_WIDTH = FLYOUT_CARD_WIDTH
// 初始高度给快捷设置的入口留足空间，避免等到首次测量才展开。
const QUICK_INITIAL_HEIGHT = 440
/** 收藏夹（树）与快捷设置同宽：三只飞窗挂在一起，宽度不同会显得像三套东西。 */
const BOOKMARKS_WIDTH = QUICK_WIDTH
const BOOKMARKS_INITIAL_HEIGHT = 300
/** 历史飞窗与其它飞窗统一宽度，内部列表超高时自行滚动。 */
const HISTORY_WIDTH = QUICK_WIDTH
const HISTORY_INITIAL_HEIGHT = 620
/** 编辑收藏夹气泡：与快捷设置同宽（Chromium 的气泡也就 320–380 的量级）。 */
const BUBBLE_WIDTH = 320
const BUBBLE_INITIAL_HEIGHT = 260
/** 完整编辑器（气泡里的「更多」）：更高更宽，但仍然是一只锚在星标下的飞窗。 */
const EDITOR_WIDTH = 400
const EDITOR_INITIAL_HEIGHT = 520
/** 横条文件夹菜单：比面板窄（菜单行只有图标 + 标题），高度按内容收敛。 */
const FOLDER_MENU_WIDTH = 280
const FOLDER_MENU_INITIAL_HEIGHT = 240
const gearRoot = ref<HTMLButtonElement>()
/** 工具栏「收藏夹」按钮（Edge 那颗）：打开收藏夹树，与星标不是一回事。 */
const bookmarksRoot = ref<HTMLButtonElement>()
const downloadsRoot = ref<HTMLButtonElement>()
const tabGroupAnchor = ref<HTMLButtonElement>()
const TAB_GROUP_DRAG_TYPE = 'application/x-bao-tab-group'
const groupSizes = computed(() => {
  const counts = new Map<string, number>()
  for (const tab of state.value?.tabs ?? []) {
    if (tab.group) counts.set(tab.group.id, (counts.get(tab.group.id) ?? 0) + 1)
  }
  return counts
})
const historyRoot = ref<HTMLButtonElement>()
const downloadToolbar = ref<DownloadToolbarState>(EMPTY_DOWNLOAD_TOOLBAR)
const downloadCompletionName = ref('')
let downloadNoticeTimer: ReturnType<typeof setTimeout> | undefined
let receivedDownloadToolbar = false
const downloadToolbarDescription = computed(() => {
  const { active, paused, percent, completed } = downloadToolbar.value
  if (active) {
    const status = paused ? t('下载已暂停') : t('下载中')
    return percent === null ? status : status + ' · ' + percent + '%'
  }
  if (completed) return t('下载已完成')
  return undefined
})
function showDownloadCompletion(name: string): void {
  clearTimeout(downloadNoticeTimer)
  downloadCompletionName.value = name
  downloadNoticeTimer = setTimeout(() => { downloadCompletionName.value = '' }, 6500)
}
const downloadsPinned = computed(() => state.value?.settings.downloadsToolbarPinned === true)
const historyPinned = computed(() => state.value?.settings.historyToolbarPinned === true)
/** 地址栏里的星标：收藏当前页 + 展开编辑气泡。 */
const bookmarkRoot = ref<HTMLButtonElement>()
const quickOpen = ref(false)
/**
 * 飞窗当前画哪一页——同时也是「飞窗挂在哪颗按钮下」：
 * 打开时按它算锚点，关闭后按它把焦点还给那颗按钮。
 */
const quickView = ref<QuickView>('settings')
const openingToolbarView = ref<'history' | 'downloads'>()
const toolbarView = computed(() => openingToolbarView.value ?? (quickOpen.value ? quickView.value : undefined))
const downloadsButtonVisible = computed(() => downloadsPinned.value || toolbarView.value === 'downloads' ||
  downloadToolbar.value.active > 0 || downloadToolbar.value.completed)
const historyButtonVisible = computed(() => historyPinned.value || toolbarView.value === 'history')

/** 每个内容页的锚点按钮（星标在地址栏里，另外两个是工具栏按钮）。 */
function quickAnchorFor(view: QuickView): HTMLElement | undefined {
  // 横条上的文件夹：菜单从**那颗**按钮下面展开（与设置齿轮同一个机制，不是系统菜单）。
  if (view === 'bookmark-folder') return barFolderAnchor.value ?? bookmarksRoot.value
  if (view === 'bookmarks') return bookmarksRoot.value
  if (view === 'history') return historyRoot.value
  if (view === 'downloads') return downloadsRoot.value
  /**
   * 标签搜索自己**没有按钮**了（2026-12-07 用户反馈：那颗按钮挤在标签栏右端太占地方）。
   * 入口改成 `Ctrl+Shift+A`，飞窗的锚点仍留在原位——标签栏右端的 `+` 槽：从那里落下，
   * 视觉上与"标签栏的搜索"这件事对得上，也不会跑到窗口另一头。
   */
  if (view === 'tab-search') return addTabSlot.value
  if (view === 'tab-group') return tabGroupAnchor.value
  if (view === 'bookmark-edit' || view === 'bookmark-editor') return bookmarkRoot.value
  return gearRoot.value
}

function quickGeometry(view: QuickView): { width: number; height: number } {
  if (view === 'bookmark-folder') return { width: FOLDER_MENU_WIDTH, height: FOLDER_MENU_INITIAL_HEIGHT }
  if (view === 'bookmarks') return { width: BOOKMARKS_WIDTH, height: BOOKMARKS_INITIAL_HEIGHT }
  if (view === 'history') return { width: HISTORY_WIDTH, height: HISTORY_INITIAL_HEIGHT }
  if (view === 'downloads') return { width: QUICK_WIDTH, height: 360 }
  if (view === 'tab-search') return { width: QUICK_WIDTH, height: 400 }
  if (view === 'tab-group') return { width: 236, height: 152 }
  if (view === 'bookmark-edit') return { width: BUBBLE_WIDTH, height: BUBBLE_INITIAL_HEIGHT }
  if (view === 'bookmark-editor') return { width: EDITOR_WIDTH, height: EDITOR_INITIAL_HEIGHT }
  return { width: QUICK_WIDTH, height: QUICK_INITIAL_HEIGHT }
}

function quickBounds(view: QuickView): OverlayBounds | null {
  const rect = quickAnchorFor(view)?.getBoundingClientRect()
  if (!rect) return null
  const { width, height } = quickGeometry(view)
  return flyoutBounds(anchorOf(rect), width, height)
}

/** 锚点：按钮右缘 + 按钮下缘——飞窗紧贴按钮展开（顶边不再落到工具栏下沿）。 */
function anchorOf(rect: { right: number; bottom: number; left?: number }): FlyoutAnchor {
  return {
    anchorRight: rect.right,
    anchorBottom: rect.bottom,
    viewportWidth: window.innerWidth,
    // 右边放不下时飞窗改成左对齐（横条上的文件夹按钮就属于这种位置）。
    anchorLeft: rect.left
  }
}

/* ------------------------------------------------------------------ *
 * 地址栏下拉（omnibox）：历史 + 收藏夹 + 标签页
 *
 * 为什么要单独一套（而不是复用飞窗的 `openQuick`）：两者的**焦点合同相反**。
 * 飞窗打开就把焦点交给叠加层（里面的输入框/按钮要用键盘）；地址栏下拉必须让焦点
 * **留在地址栏**，否则用户打的字直接丢掉。所以这里下发的是"内容 + 位置"，
 * 键盘（↑↓ / Enter / Esc）全在外壳处理，叠加层只负责画和回报"点了第几行"。
 *
 * 数据由主进程算（它才有 SQLite 与收藏夹快照），排序规则在 `shared/omnibox.ts`。
 * ------------------------------------------------------------------ */

/** 下拉里一行的高度：与 `OmniboxPanel.vue` 的 `.omnibox-row` 必须一致（高度由这里算给视图）。 */
const OMNIBOX_ROW_HEIGHT = 40
/** 底栏（「筛选搜索」+ 三颗 chip）那一行。 */
const OMNIBOX_FOOTER_HEIGHT = 34
/** 卡片上下内距 4×2 + 分隔线 1 + 分隔线上下外边距 5×2（与 `OmniboxPanel.vue` 的排版逐项对应）。 */
const OMNIBOX_CHROME_HEIGHT = 19
/** 一行候选都没有时的空态高度。 */
const OMNIBOX_EMPTY_HEIGHT = 34

/** 地址栏那块底板（下拉的锚点：左右缘与宽度都对齐它，不是对齐输入框）。 */
const addressBar = ref<HTMLDivElement>()
const omniboxOpen = ref(false)
/**
 * 下拉当前的建议。
 *
 * 用 `shallowRef` 而不是 `ref`：这份数组只整体替换、从不原地改，而深响应式会让每个元素变成
 * Proxy——那东西不能直接走结构化克隆（见 `omniboxState()` 的注释）。
 */
const omniboxItems = shallowRef<OmniboxSuggestion[]>([])
/** 高亮第几行；`-1` = 没有高亮（此时回车按地址栏原文导航，见 `submitAddress`）。 */
const omniboxSelected = ref(-1)
/**
 * 底栏「清除搜索记录」是否在等第二次确认。
 *
 * 放在外壳而不是面板里：面板是纯渲染层，浮层视图重新挂载会丢组件内状态（实测第二次点击
 * 变成了"重新进入确认态"，看起来像按钮失灵）。它属于这次交互会话，与选中行、筛选档位同级。
 */
const omniboxConfirmingClear = ref(false)
/** 取建议的序号：输入快时 IPC 不保证先后，迟到的旧结果必须丢掉。 */
let omniboxToken = 0
let omniboxTimer: ReturnType<typeof setTimeout> | undefined

/**
 * 筛选档位：来自设置（上次点的 chip 会记住，Edge 同款）。
 *
 * 用本地 ref 而不是 `computed`：写设置之后主进程要广播一圈才回来，而 chip 必须**立刻**生效
 * （用户点了它，下拉就该马上换成那个来源）。广播到达时 `watch` 再对齐一次。
 */
const omniboxScope = ref<OmniboxScope>('all')
watch(() => state.value?.settings.omniboxScope, (value) => {
  if (value) omniboxScope.value = value
}, { immediate: true })

function omniboxCardHeight(count: number): number {
  const body = count > 0 ? count * OMNIBOX_ROW_HEIGHT : OMNIBOX_EMPTY_HEIGHT
  return OMNIBOX_CHROME_HEIGHT + body + OMNIBOX_FOOTER_HEIGHT
}

function omniboxBounds(count: number): OverlayBounds | null {
  const rect = addressBar.value?.getBoundingClientRect()
  if (!rect) return null
  return addressDropdownBounds(rect, omniboxCardHeight(count))
}

/**
 * 下发给叠加层的内容。
 *
 * **必须摊成纯对象**：`omniboxItems` 是 Vue 的响应式代理，直接把 `ref` 里的值塞进
 * `ipcRenderer.invoke` 会在结构化克隆那一步抛 "An object could not be cloned"，
 * 表现是下拉永远不出现（而外壳还认为自己开着）。2026-12-07 实测踩到。
 */
function omniboxState(): OmniboxViewState {
  return {
    items: omniboxItems.value.map((item) => ({
      source: item.source,
      url: item.url,
      title: item.title,
      ...(item.favicon ? { favicon: item.favicon } : {}),
      ...(item.tabId !== undefined ? { tabId: item.tabId } : {}),
      // 同上：漏一个字段 = 功能静默失效（✕ 不出现 / 不能删）。
      ...(item.deletable ? { deletable: true } : {})
    })),
    selected: omniboxSelected.value,
    scope: omniboxScope.value,
    confirmingClear: omniboxConfirmingClear.value
  }
}

/**
 * 内容或高亮变了就推一次（下拉高度跟着行数走，所以每次都连 bounds 一起给）。
 *
 * 失败时把本地状态收回 `false`：留着一个"外壳以为开着的下拉"会让下一次按键走进
 * 静默的分支，用户看到的就是"点了没反应"。
 */
async function pushOmnibox(): Promise<void> {
  const bounds = omniboxBounds(omniboxItems.value.length)
  if (!bounds) return
  let shown = false
  try {
    shown = await window.baoOverlay.setOmnibox(bounds, omniboxState())
    if (!shown) {
      /**
       * 共享进程模式下叠加层文档是外壳刚 `window.open` 出来的：主进程的接管与这条命令
       * 可能撞在同一刻，视图还没就绪就返回 false。让一帧再试一次就够
       * （与 `openSessionBubble` 的同一处理）。
       */
      await new Promise((done) => setTimeout(done, 120))
      if (omniboxOpen.value) shown = await window.baoOverlay.setOmnibox(bounds, omniboxState())
    }
  } catch (error) {
    console.error('[omnibox] 下拉下发失败', error)
  }
  if (!shown) omniboxOpen.value = false
}

/** 取一份建议；只有仍然开着、且序号仍是最新的结果才落地。 */
async function refreshOmnibox(): Promise<void> {
  const token = ++omniboxToken
  /**
   * 只有用户**改过**输入框时才按文字过滤。
   *
   * 点地址栏打开的那一下，输入框里是当前页的完整地址——拿它当关键词等于"只建议这一页"，
   * 而用户点进来几乎总是想找**别的**页面。所以这时按空输入取"常去/最近"那一列
   * （Chromium 点地址栏会把下拉切到常用站点，Edge 截图里那 8 行历史也是这个形态）。
   */
  const items = await window.baoOmnibox.suggest({
    text: addressDirty.value ? address.value : '',
    scope: omniboxScope.value,
    limit: OMNIBOX_LIMIT
  })
  if (token !== omniboxToken || !omniboxOpen.value) return
  omniboxItems.value = items
  if (omniboxSelected.value >= items.length) omniboxSelected.value = items.length - 1
  await pushOmnibox()
}

/** 打字时防抖：120 ms 足够合并连续按键，又不至于让人感到"卡了一下"。 */
function scheduleOmnibox(): void {
  clearTimeout(omniboxTimer)
  omniboxTimer = setTimeout(() => { void refreshOmnibox() }, 120)
}

/**
 * 打开下拉。
 *
 * 只由**用户动作**触发（点击地址栏 / 开始输入 / ↓），不在 `focus` 上开：
 * 新标签页会程序化把焦点送进地址栏（`ShouldFocusLocationBarByDefault`），
 * 挂 `focus` 的话每开一个 NTP 都自动弹一层列表，很吵。
 */
async function openOmnibox(): Promise<void> {
  if (omniboxOpen.value) return
  // 先占位再 await：`click` 与第一次 `input` 可能在同一帧里连发，不占位会开两次、各取一次建议。
  omniboxOpen.value = true
  omniboxSelected.value = -1
  closeEnginePanel()
  closeQuick(false)
  // 共享进程模式下浮层文档要现开：先确保它在，再下发内容（否则第一条 set-omnibox 会失败）。
  await ensureSharedOverlay()
  if (!omniboxOpen.value) return
  await refreshOmnibox()
}

/**
 * 收起下拉。
 *
 * `restoreAddress` = 用户按 Esc 放弃：把地址栏还原成当前标签的地址（与 Chromium 一致）；
 * 点外部/提交后收起的路径不还原——那时地址栏的值要么已经交出去，要么用户还要接着改。
 */
function closeOmnibox(restoreAddress = false): void {
  clearTimeout(omniboxTimer)
  // 让在途的 suggest 结果作废：关掉之后到达的结果不能把下拉又画出来。
  omniboxToken += 1
  if (!omniboxOpen.value) return
  omniboxOpen.value = false
  omniboxItems.value = []
  omniboxSelected.value = -1
  // 确认态不跨会话保留：下次打开应该是干净的"清除搜索记录"，而不是一个等着被点的"确认？"。
  omniboxConfirmingClear.value = false
  if (restoreAddress) {
    // 还原 = 用户放弃这次输入：草稿标记一起清掉，否则下次打开下拉会被"旧草稿"当成关键词过滤。
    addressDirty.value = false
    address.value = active.value?.address ?? ''
  }
  void window.baoOverlay.setOmnibox(null)
}

/** 采纳一条建议：已经开着的标签就切过去，否则按地址导航（主进程统一解析地址/搜索）。 */
function commitSuggestion(item: OmniboxSuggestion): void {
  addressDirty.value = false
  if (item.tabId !== undefined) void run({ type: 'select', id: item.tabId })
  else void run({ type: 'navigate', address: item.url })
}

/** 叠加层里点了第 `index` 行（索引只有外壳持有，两边不各存一份）。 */
function pickOmnibox(index: number): void {
  const item = omniboxItems.value[index]
  if (!item) return
  closeOmnibox(false)
  commitSuggestion(item)
}

/**
 * 删掉下拉里某一条（✕ / `Shift+Delete`）。
 *
 * 只有历史行可删（`deletable`）：书签行删了会删掉用户真正想留的东西——Chromium 的
 * `AutocompleteMatch` 对书签同样不给删除（源码注释写的是"那只能靠删掉底层书签"）。
 * 删完立刻重取：列表要当场少一行，而不是等下一次按键。
 */
async function forgetOmnibox(index: number): Promise<void> {
  const item = omniboxItems.value[index]
  if (!item?.deletable) return
  if (!await window.baoOmnibox.forget(item.url)) return
  // 被删的那行之后的行整体上移：高亮跟着走，避免指到别的条目上。
  if (omniboxSelected.value > index) omniboxSelected.value -= 1
  else if (omniboxSelected.value === index) omniboxSelected.value = -1
  await refreshOmnibox()
}

/**
 * 底栏「清除搜索记录」：第一次点进确认态，第二次才真的清。
 *
 * 为什么要点两次：它清的是下拉的全部建议来源（浏览历史，搜索页地址也在里面），
 * 与历史页的「清除全部历史记录」是同一条数据——一次误点就让所有历史没了，代价太大。
 * Chromium 没有这个按钮（只有逐条删除 + 设置里的"清除浏览数据"对话框），所以这里得自己负责。
 */
async function requestOmniboxClear(): Promise<void> {
  if (!omniboxConfirmingClear.value) {
    omniboxConfirmingClear.value = true
    await pushOmnibox()
    return
  }
  omniboxConfirmingClear.value = false
  if (!await window.baoOmnibox.clear()) {
    // 清失败就把按钮摆回确认态之前的样子，别让它停在"确认？"上假装等着。
    await pushOmnibox()
    return
  }
  omniboxSelected.value = -1
  await refreshOmnibox()
}

async function cancelOmniboxClear(): Promise<void> {
  if (!omniboxConfirmingClear.value) return
  omniboxConfirmingClear.value = false
  await pushOmnibox()
}

function onAddressInput(): void {
  addressDirty.value = true
  if (omniboxOpen.value) scheduleOmnibox()
  else void openOmnibox()
}

function onAddressKeydown(event: KeyboardEvent): void {
  if (event.isComposing) return
  const count = omniboxItems.value.length
  /**
   * `Shift+Delete`：删掉当前高亮的那条（Chromium 的同款手势）。
   *
   * 放在方向键之前：它是"对当前选中项的动作"，与"移动选中项"是两条互斥的路。
   */
  if (event.key === 'Delete' && event.shiftKey && omniboxOpen.value) {
    if (omniboxSelected.value < 0) return
    event.preventDefault()
    void forgetOmnibox(omniboxSelected.value)
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    // 单行输入框里上下键本来没有语义：Chromium 用它打开下拉/移动高亮，这里照抄。
    if (!count) return
    event.preventDefault()
    if (!omniboxOpen.value) {
      void openOmnibox()
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : -1
    // 允许走到 -1（"不要任何候选"）：这样 ↑ 能退回"按原文导航"那一档，而不是卡在第 0 行。
    const next = Math.max(-1, Math.min(count - 1, omniboxSelected.value + step))
    if (next === omniboxSelected.value) return
    omniboxSelected.value = next
    void pushOmnibox()
    return
  }
  if (event.key === 'Escape' && omniboxOpen.value) {
    event.preventDefault()
    closeOmnibox(true)
  }
}

/**
 * 失焦：下拉开着时**不清空**地址栏。
 *
 * 下拉里的行在叠加层视图里，点它会让外壳失焦；此时清空等于把用户刚打的字抹掉，
 * 而随后到达的 `omnibox-picked` 还要用那份输入。收起由「点外部 / Esc / 提交」负责。
 */
function onAddressBlur(): void {
  if (omniboxOpen.value) return
  syncAddressFromActive()
}

/** 底栏 chip：先写设置（稳定偏好），成功再换档并重新取建议；写失败保持原档，不假装成功。 */
async function chooseOmniboxScope(scope: OmniboxScope): Promise<void> {
  if (scope === omniboxScope.value) return
  if (!await run({ type: 'set-setting', key: 'omnibox.scope', value: scope })) return
  omniboxScope.value = scope
  if (!omniboxOpen.value) return
  omniboxSelected.value = -1
  // 换筛选档位 = 换了一份列表：还挂着"确认清除？"会让人以为清的是这个档位。
  omniboxConfirmingClear.value = false
  await refreshOmnibox()
}

/**
 * 打开飞窗的指定页（不管当前开没开）。
 *
 * 换页（齿轮里点「收藏夹」、列表开着时点星标）= **同一个视图换内容并重新锚定**，
 * 不销毁文档、不重新预热——这正是"一个视图多个内容页"换来的收益。
 */
async function openQuick(view: QuickView, target?: string): Promise<void> {
  const bounds = quickBounds(view)
  if (!bounds) return
  // 地址栏下拉与飞窗是同一只叠加层视图：先把它收掉，否则会留下"外壳以为下拉还开着"的假状态。
  closeOmnibox(false)
  if (!quickOpen.value) closeEnginePanel()
  await ensureSharedOverlay()
  quickView.value = view
  quickOpen.value = true
  if (!await window.baoOverlay.setQuick(bounds, view, target)) quickOpen.value = false
}

function editTabGroup(groupId: string, event: Event): void {
  if (!(event.currentTarget instanceof HTMLButtonElement)) return
  tabGroupAnchor.value = event.currentTarget
  void openQuick('tab-group', groupId)
}

function startGroupDrag(groupId: string, event: DragEvent): void {
  if (!event.dataTransfer) return
  event.dataTransfer.setData(TAB_GROUP_DRAG_TYPE, groupId)
  event.dataTransfer.effectAllowed = 'move'
}

function allowGroupDrop(event: DragEvent): void {
  if (!event.dataTransfer?.types.includes(TAB_GROUP_DRAG_TYPE)) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
}

function dropGroup(event: DragEvent): void {
  const groupId = event.dataTransfer?.getData(TAB_GROUP_DRAG_TYPE)
  const strip = tabStrip.value
  if (!groupId || !strip) return
  event.preventDefault()
  const before = [...strip.querySelectorAll<HTMLElement>('[data-drop-tab-id]')].find((element) => {
    const box = element.getBoundingClientRect()
    return event.clientX < box.left + box.width / 2
  })
  void run({ type: 'drop-tab-group', groupId, beforeTabId: before ? Number(before.dataset.dropTabId) : undefined })
}

async function openToolbarFlyout(view: 'history' | 'downloads'): Promise<void> {
  openingToolbarView.value = view
  try {
    await nextTick()
    if (openingToolbarView.value === view) await openQuick(view)
  } finally {
    if (openingToolbarView.value === view) openingToolbarView.value = undefined
  }
}

// 另一窗口固定或取消固定时，可能改变本窗口已打开飞窗的锚点位置。
watch([historyButtonVisible, downloadsButtonVisible], () => {
  const view = quickView.value
  if (openingToolbarView.value || !quickOpen.value || (view !== 'history' && view !== 'downloads')) return
  const bounds = quickBounds(view)
  if (bounds) void window.baoOverlay.setQuick(bounds, view)
}, { flush: 'post' })

/** 按钮式开关：同页再点一次 = 关。 */
async function toggleQuick(view: QuickView): Promise<void> {
  if (quickOpen.value && quickView.value === view) {
    closeQuick(true)
    return
  }
  await openQuick(view)
}

/**
 * 收藏夹横条（M2 收藏夹第二轮）：工具栏下面那第三行。
 *
 * 内容只平铺「收藏夹栏」根下的**一层**（Chromium 的横条也是这一层）：
 * - 网址项：点一下就在当前标签打开（`open-bookmark` 按 id 取地址，界面拿不到任意导航）；
 * - 文件夹：弹出它的内容菜单（**原生菜单**，见 `openBarFolderMenu()`）——HTML 下拉伸进
 *   页面区会被页面视图压住，所以这里交给系统菜单；Chromium 也是原生菜单
 *   （`bookmark_bar_view.cc` 的 `ShowFolderMenu`）。整理仍然在 `bao://favorites` 里做。
 *
 * **显示与否由主进程给**（`state.bookmarkBarShown`）：规则本体是 `showsBookmarkBar()`，
 * 但还带时序（导航途中按住，见 `Tab.barHold`）——外壳自己拿 `settings` 算会把横条画早收早。
 */
const barEl = ref<HTMLElement>()
/**
 * 横条上被点开的那颗文件夹按钮：文件夹菜单的**临时**锚点。
 *
 * 与星标/齿轮按钮不同，它每次点击都可能不同，所以不能写死成某个 ref；
 * 关闭时清掉（否则下次开收藏夹面板会锚到一条已经不存在的按钮上）。
 */
const barFolderAnchor = ref<HTMLButtonElement>()

const barVisible = computed(() => state.value?.bookmarkBarShown === true)
const barItems = computed<BookmarkNode[]>(() => childrenOf(state.value?.bookmarks ?? [], BOOKMARK_BAR_ROOT))

/**
 * 站点图标（按 origin 查主进程抓好的那张表）。
 *
 * 书签存的是完整地址、图标是站点级的；查不到就是查不到——画通用页形，不画占位方块。
 * `URL` 解析失败（手写的怪地址）同样返回 `undefined`。
 */
function faviconOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return state.value?.favicons?.[new URL(url).origin]
  } catch {
    return undefined
  }
}

/**
 * 放不下的项从第几个开始隐藏（Chromium 的 `first_hidden_node_idx_`）。
 *
 * 为什么用 `visibility` 而不是 `v-if`：**隐藏的项必须继续占布局**，否则"先全部排出来量一次、
 * 再藏掉放不下的"这套测量会在第二次收敛时把已被藏起来的项当成"宽度为 0、能放下"。
 * 布局稳定 + 一次测量即可收敛，不会有来回抖动的正反馈。
 */
const barClippedFrom = ref(Number.POSITIVE_INFINITY)
/**
 * 右侧给「更多」预留的宽度：24px 按钮 + 6px 右边距（`inset-inline-end`）+ 2px 与最后一项的间隙。
 *
 * 必须**无条件预留**再量：不预留的话，"刚好放满"时会多出一个按钮、把最后一项挤出去，
 * 而按钮出现与否又会改变量到的宽度 —— 那就是一个来回抖动的正反馈。
 */
const BAR_OVERFLOW_RESERVE = 32

function measureBar(): void {
  const element = barEl.value
  if (!element || barItems.value.length === 0) {
    barClippedFrom.value = Number.POSITIVE_INFINITY
    return
  }
  const limit = element.clientWidth - BAR_OVERFLOW_RESERVE
  let count = 0
  for (const child of element.querySelectorAll<HTMLElement>('.bar-item:not(.bar-overflow)')) {
    // `offsetLeft` 相对横条（它是 position: relative 的定位祖先）且含自身左内边距。
    if (child.offsetLeft + child.offsetWidth > limit) break
    count += 1
  }
  barClippedFrom.value = count
}

/**
 * 网址项：在当前标签打开（地址由主进程按 id 从库里取）。
 *
 * 失败不用自己提示：`store.run()` 会把稳定错误码的文案写进 `message`，那条 watch 已经
 * 负责弹提示条——这里再弹一次就是两条。
 */
async function openBarItem(node: BookmarkNode): Promise<void> {
  if (node.kind !== 'url') return
  await run({ type: 'open-bookmark', id: node.id })
}

/**
 * 文件夹项：弹出它的内容菜单（**同一只飞窗**，锚在这颗按钮下）。
 *
 * 为什么不用系统菜单（`Menu.popup`）：本机实测它会浮在别的应用之上（独立顶层窗口，
 * 失去激活也不收），而飞窗这套本来就是为"下拉伸进页面区会被页面视图压住"准备的
 * （2026-11-27 反馈：这里应该和设置齿轮一个实现方式）。
 *
 * 同一条横条项再点一次 = 收起。
 */
async function openBarFolderMenu(node: BookmarkNode, event: MouseEvent): Promise<void> {
  const button = event.currentTarget as HTMLButtonElement
  if (quickOpen.value && quickView.value === 'bookmark-folder' && barFolderAnchor.value === button) {
    closeQuick(true)
    return
  }
  barFolderAnchor.value = button
  await openQuick('bookmark-folder', node.id)
}

/**
 * 地址栏星标（Chromium 的 `BookmarkCurrentTab`）：**先落库，再弹气泡**。
 *
 * 源码依据 `chrome/browser/ui/browser_commands.cc:1634`：命令里先
 * `AddIfNotBookmarked(model, url, title)`，紧接着 `ShowBookmarkBubble(url, was_bookmarked)`；
 * 所以**第一次点击也会弹气泡**（标题「已添加收藏夹」），再点才是「编辑收藏夹」。
 * 气泡只负责改名字/换文件夹/删除，不负责"创建"——创建在点下去那一刻就完成了。
 */
async function toggleBookmarkBubble(): Promise<void> {
  if (!bookmarkable.value) return
  if (quickOpen.value && quickView.value === 'bookmark-edit') {
    closeQuick(true)
    return
  }
  if (!bookmarked.value && !await run({ type: 'bookmark-page' })) return
  await openQuick('bookmark-edit')
}

/** 共享进程模式探测结果（只问一次）。 */
let sharedOverlayMode: boolean | undefined
/** 已经打开的浮层窗口句柄；窗口被关掉（closed）才重新开。 */
let sharedOverlayWindow: Window | null = null
/** 正在进行的开窗动作（单飞）：预热事件与点击兜底可能几乎同时调用它。 */
let sharedOverlayOpening: Promise<void> | undefined

/**
 * 共享进程模式（proto）：浮层由外壳自己 `window.open` 产生，复用外壳的渲染进程。
 *
 * 注意**不能**每次都 `window.open(url, name)`：同名窗口会被复用，但会`navigate`到该 URL，
 * 也就是把浮层文档整个重新加载（实测：预热先开窗、点击再来一次 → 文档重载 → 已订阅的
 * 监听器、DOM 状态全丢，飞窗打开后既收不到 `quick-opened` 也没有焦点）。
 * 因此这里缓存 WindowProxy，窗口还活着就直接返回，只做幂等的「保证存在」
 * （主进程把文档关掉后 `.closed` 变 true，自然会重新开一份）。
 *
 * 而且必须**单飞**：预热事件与紧随其后的点击间隔十几毫秒，
 * 两个调用会同时看到 `sharedOverlayWindow === null` → 连开两次同名窗口（第二次把第一次
 * 导航掉）→ 飞窗文档刚好在 `setQuick` 那一刻被重载，视图亮着但内容/订阅全空。
 * 见 docs/discussions/2026-11-25-overlay-shared-process-demo.md
 */
function ensureSharedOverlay(): Promise<void> {
  sharedOverlayOpening ??= openSharedOverlay().finally(() => { sharedOverlayOpening = undefined })
  return sharedOverlayOpening
}

async function openSharedOverlay(): Promise<void> {
  if (sharedOverlayMode === undefined) sharedOverlayMode = await window.baoOverlay.sharedMode()
  if (!sharedOverlayMode) return
  if (sharedOverlayWindow && !sharedOverlayWindow.closed) return
  try {
    const url = new URL(location.href)
    url.search = '?baoOverlay=overlay'
    sharedOverlayWindow = window.open(url.href, 'bao-overlay', 'width=600,height=520')
  } catch (error) {
    sharedOverlayWindow = null
  }
}
/**
 * 预热（设置项 `overlay.prewarm` 打开时，默认开）：文档建好后就一直在，**第一次点开也是热的**。
 *
 * 触发权在主进程（`overlay-prewarm` 事件）：共享模式下建文档要由外壳 `window.open` 完成，
 * 而"该不该建"取决于主进程独占的信息（设置项、自动化/后台模式、策略覆盖）。
 *
 * 时机是**立刻**，不等空闲：主进程在 `window.show()` **之前**推这个事件，那时窗口还不可见，
 * 用户不可能正在输入，因此"建文档"与"用户打字"不可能重叠。这一条是被实测逼出来的——
 * 放在空闲时刻建时，开窗恰好落在"用户填好地址、还没敲回车"的窗口里，回车被吞（见 §7.4）。
 * 价格实测每窗口 5–9 MB（共享进程），代价是启动期多付一次开窗（~40 ms 量级）。
 */
function prewarmSharedOverlay(): void {
  void ensureSharedOverlay()
}

function closeQuick(restoreFocus = false): void {
  if (!quickOpen.value) return
  quickOpen.value = false
  // 外壳侧关闭走 `set-quick(null)`：`close-quick` 是飞窗自己（quick 角色）用来关闭并
  // 请求焦点归还的命令，外壳调用会被发送者校验拒绝。
  void window.baoOverlay.setQuick(null)
  // 焦点要先还给**打开它的那颗**按钮，再清掉横条文件夹的临时锚点。
  if (restoreFocus) focusQuickAnchor()
  barFolderAnchor.value = undefined
}

/** 焦点归还目标：飞窗挂在哪颗按钮下就还给谁（星标 ↔ 收藏夹 ↔ 齿轮）。 */
function focusQuickAnchor(): void {
  const view = quickView.value
  // 地址栏下拉的"锚点"就是地址栏自己：焦点回到输入框，用户可以直接接着改。
  if (view === 'omnibox') {
    addressField.value?.focus({ preventScroll: true })
    return
  }
  // 标签搜索没有自己的按钮了：焦点还给锚点槽里的那颗 `+`（`addTabSlot` 只是个布局槽）。
  if (view === 'tab-search') {
    addTabSlot.value?.querySelector<HTMLButtonElement>('.add-tab')?.focus()
    return
  }
  const ephemeral = view === 'history' && !historyPinned.value || view === 'downloads' && !downloadsPinned.value
  const target = ephemeral ? gearRoot.value : quickAnchorFor(view)
  target?.focus()
}

/**
 * 崩溃恢复气泡（M2 会话恢复第二轮，2026-11-26）：Chromium 的 `SessionCrashedBubbleView`。
 *
 * 与 11-24 那版的区别只有一个：**载体从外壳 DOM 的提示条换成叠加层气泡**。理由有两条：
 * - 与 Chrome / Edge 一致（源码 `chrome/browser/ui/views/session_crashed_bubble_view.cc`：
 *   警示对话框锚在工具栏最右那颗按钮下，失焦不关，一个「恢复」+ 右上角 ×）；
 * - 提示条要占 36px 布局高度、把页面整体下推，回答完再跳回去；气泡浮在页面上，不动布局。
 *
 * 为什么不能画在外壳 DOM 里：页面是独立的 WebContentsView，压在外壳视图之上，
 * 气泡往页面区一伸就被截掉。所以走飞窗那套叠加层视图（同一个渲染进程，不新增进程）。
 */
const SESSION_BUBBLE_WIDTH = 340
const SESSION_BUBBLE_INITIAL_HEIGHT = 120
const sessionBubbleOpen = ref(false)
/** 气泡文案里的标签数：投影里 `sessionPrompt.tabs`，回答后随投影一起消失。 */
const sessionBubbleTabs = computed(() => state.value?.sessionPrompt?.tabs ?? 0)

/**
 * 锚点 = 工具栏**最右那颗**按钮（Chromium 用应用菜单 `GetAppMenuButton()`，我们最右是齿轮）。
 *
 * 拿不到按钮矩形时（极端窄窗/首帧）退回"窗口右缘、工具栏下沿"，宁可位置略糙也不要不显示：
 * 这是"上次崩溃了，要不要恢复"的唯一入口。
 */
function sessionBubbleBounds(): OverlayBounds {
  const rect = gearRoot.value?.getBoundingClientRect()
  if (rect) return flyoutBounds(anchorOf(rect), SESSION_BUBBLE_WIDTH, SESSION_BUBBLE_INITIAL_HEIGHT)
  return {
    x: Math.max(0, window.innerWidth - SESSION_BUBBLE_WIDTH - OVERLAY_GUTTER_X),
    y: TAB_BAR_HEIGHT + TOOLBAR_HEIGHT,
    width: SESSION_BUBBLE_WIDTH,
    height: SESSION_BUBBLE_INITIAL_HEIGHT
  }
}

async function openSessionBubble(): Promise<void> {
  await ensureSharedOverlay()
  sessionBubbleOpen.value = true
  const bounds = sessionBubbleBounds()
  if (await window.baoOverlay.setBubble(bounds, { kind: 'session', tabs: sessionBubbleTabs.value })) return
  /**
   * 共享进程模式下，叠加层文档是外壳刚 `window.open` 出来的：主进程接管与这条
   * `set-bubble` 可能撞在同一刻，视图还没就绪就会返回 false。接管是同步完成的，
   * 让一帧再试一次就够——不留重试的话，气泡要等到下一次投影变化才出现（可能就是永远不出现）。
   */
  await new Promise((done) => setTimeout(done, 120))
  if (!await window.baoOverlay.setBubble(sessionBubbleBounds(), { kind: 'session', tabs: sessionBubbleTabs.value })) {
    sessionBubbleOpen.value = false
  }
}

/** 提示消失了（已回答/被清除）：收起气泡。**收起不等于回答**，回答走 `close-bubble`。 */
function closeSessionBubble(): void {
  if (!sessionBubbleOpen.value) return
  sessionBubbleOpen.value = false
  void window.baoOverlay.setBubble(null, { kind: 'session', tabs: 0 })
}

/**
 * 气泡是投影的一部分：`sessionPrompt` 在，气泡就该在（外壳重载后也会自己回来）。
 *
 * 盯的是**标签数**而不是整个 `sessionPrompt` 对象：主进程每次广播都会新建投影对象，
 * 盯对象会让每次状态变化都重发一遍 `set-bubble`。
 */
watch(() => state.value?.sessionPrompt?.tabs, (tabs) => {
  if (tabs === undefined) {
    closeSessionBubble()
    return
  }
  if (sessionBubbleOpen.value) {
    // 已经在显示：只把标签数与锚点刷新一遍（窗口缩放、多窗口会话并回后重开提示）。
    void window.baoOverlay.setBubble(sessionBubbleBounds(), { kind: 'session', tabs })
    return
  }
  void openSessionBubble()
}, { immediate: true })

/* ------------------------------------------------------------------ *
 * 保存密码气泡（P2-UI Phase B）
 * ------------------------------------------------------------------ */

/**
 * 与崩溃恢复气泡同一套载体（叠加层气泡），但**内容与回答走不同的命令**：
 * - 恢复会话：`baoOverlay.closeBubble(restore)`；
 * - 保存密码：`baoOverlay.closePasswordBubble(id, save)`（带 id 供主进程判迟到回答）。
 *
 * ⚠️ **这段接线曾经漏掉过**（2026-12-07 用户实测「7k7k 能看到捕获日志但没有弹窗」）：
 * 当时 `passwordPrompt` 已经进了 `BrowserState`、命令也通了、单测与探针全绿，
 * 但**外壳从来没调用过 `setBubble`**，所以气泡永远不会被创建。
 *
 * 教训：探针只验了"状态里有投影"和"命令能执行"，**没有验"气泡渲染出来"**。
 * 现在 `probe-capture-submit-forms` 里加了 DOM 断言（见该文件）。
 */
const PASSWORD_BUBBLE_WIDTH = 340
const PASSWORD_BUBBLE_INITIAL_HEIGHT = 150
const passwordBubbleOpen = ref(false)

const passwordPrompt = computed(() => state.value?.passwordPrompt)

/** 「保存」还是「更新」：保险库里已有同账号时是后者。 */
const passwordBubbleAction = computed<'save' | 'update'>(
  () => (passwordPrompt.value?.action === 'update' ? 'update' : 'save')
)

function passwordBubbleBounds(): OverlayBounds {
  const rect = gearRoot.value?.getBoundingClientRect()
  if (rect) return flyoutBounds(anchorOf(rect), PASSWORD_BUBBLE_WIDTH, PASSWORD_BUBBLE_INITIAL_HEIGHT)
  return {
    x: Math.max(0, window.innerWidth - PASSWORD_BUBBLE_WIDTH - OVERLAY_GUTTER_X),
    y: TAB_BAR_HEIGHT + TOOLBAR_HEIGHT,
    width: PASSWORD_BUBBLE_WIDTH,
    height: PASSWORD_BUBBLE_INITIAL_HEIGHT
  }
}

async function openPasswordBubble(): Promise<void> {
  const prompt = passwordPrompt.value
  if (!prompt) return
  await ensureSharedOverlay()
  passwordBubbleOpen.value = true
  const payload = {
    kind: 'password' as const,
    id: prompt.id,
    host: prompt.host,
    username: prompt.username,
    action: passwordBubbleAction.value
  }
  if (await window.baoOverlay.setBubble(passwordBubbleBounds(), payload)) return
  // 与 session 气泡同样的原因：叠加层文档可能刚被 window.open 出来，让一帧再试
  await new Promise((done) => setTimeout(done, 120))
  if (!await window.baoOverlay.setBubble(passwordBubbleBounds(), payload)) {
    passwordBubbleOpen.value = false
  }
}

function closePasswordBubble(): void {
  if (!passwordBubbleOpen.value) return
  passwordBubbleOpen.value = false
  void window.baoOverlay.setBubble(null, { kind: 'session', tabs: 0 })
}

/**
 * 投影在，气泡就在（外壳重载后也会自己回来）。
 *
 * 盯 `id` 而不是整个对象：主进程每次广播都会新建投影对象，
 * 盯对象会让每次状态变化都重发一遍 `set-bubble`。
 */
watch(() => passwordPrompt.value?.id, (id) => {
  if (id === undefined) {
    closePasswordBubble()
    return
  }
  if (passwordBubbleOpen.value) {
    // 已在显示：只刷新内容与锚点（新候选替换旧提示、窗口缩放）
    const prompt = passwordPrompt.value
    if (!prompt) return
    void window.baoOverlay.setBubble(passwordBubbleBounds(), {
      kind: 'password',
      id: prompt.id,
      host: prompt.host,
      username: prompt.username,
      action: passwordBubbleAction.value
    })
    return
  }
  void openPasswordBubble()
}, { immediate: true })

function panelBounds(): OverlayBounds | null {
  const rect = engineRoot.value?.getBoundingClientRect()
  if (!rect) return null
  return enginePanelBounds(anchorOf(rect), ENGINE_PANEL_INITIAL_HEIGHT)
}

async function toggleEnginePanel(): Promise<void> {
  // 内部页没有站点可切：按钮是禁用态，点了也不该弹飞窗（2026-11-26）。
  if (!engineSwitchable.value) return
  if (enginePanelOpen.value) {
    closeEnginePanel()
    return
  }
  closeQuick(false)
  // 引擎面板也是同一只叠加层视图：下拉还开着的话先收掉，别让两个内容抢一个视图。
  closeOmnibox(false)
  const bounds = panelBounds()
  if (!bounds) return
  await ensureSharedOverlay()
  enginePanelOpen.value = true
  if (!await window.baoOverlay.setPanel(bounds)) enginePanelOpen.value = false
}

function closeEnginePanel(): void {
  if (!enginePanelOpen.value) return
  enginePanelOpen.value = false
  void window.baoOverlay.setPanel(null)
}

/** 网页与浮层有独立 WebContents；这里只处理外壳范围内的点击。 */
function onShellPointerDown(event: PointerEvent): void {
  if (!(event.target instanceof Node)) return
  // 四颗入口（星标/收藏夹/引擎/齿轮）自己的点击由它们的 handler 负责开关：
  // 在这里先关一次会让「点星标」变成"先关再开"，多一次往返还会闪一下。
  // 横条上的文件夹按钮同理——它是**当时**那条飞窗的锚点。
  const anchor = [bookmarkRoot.value, bookmarksRoot.value, historyRoot.value, downloadsRoot.value, engineRoot.value, gearRoot.value,
    barFolderAnchor.value, tabGroupAnchor.value]
    .some((element) => element?.contains(event.target as Node))
  if (anchor) return
  closeEnginePanel()
  closeQuick(false)
  // 地址栏自己（含输入框）的点击不收起下拉：它就是下拉的开关与输入区。
  // 注意只有**下拉**享受这条豁免：其它飞窗点地址栏照样收（既有用例就压在这一点上）。
  if (!addressBar.value?.contains(event.target)) closeOmnibox(false)
}

function clearToast(): void {
  clearTimeout(toastTimer)
  toast.value = ''
}

/**
 * 显示一条提示条。
 *
 * `durationMs` 默认 6500（失败提示的既有行为）；轻提示传更短的值——
 * 「已自动填充」这类信息扫一眼就够，长时间挡在页面上下沿反而碍事。
 */
function showToast(text: string, durationMs = 6500): void {
  clearTimeout(toastTimer)
  toast.value = text
  const bounds = {
    x: 0,
    // 提示条贴住页面区域上沿：横条显示时它跟着下移，否则会压在横条上。
    y: TAB_BAR_HEIGHT + TOOLBAR_HEIGHT + (barVisible.value ? BOOKMARK_BAR_HEIGHT : 0),
    width: TOAST_WIDTH,
    height: TOAST_HEIGHT
  }
  // 共享模式：提示条也可能在没有任何预热的情况下出现（关掉预热时），先确保浮层文档存在。
  void ensureSharedOverlay().then(() => window.baoOverlay.setToast({ bounds, text }))
  toastTimer = setTimeout(() => {
    clearToast()
    void window.baoOverlay.setToast(null)
  }, durationMs)
}

watch(message, (text) => { if (text) showToast(text) })

/**
 * 一次性轻提示（自动填充完成）。
 *
 * 盯 `seq` 而不是整个对象：连续两次填充同一个站点时文案相同，
 * 但必须各闪一次——盯对象会因为内容相等而漏掉第二次。
 */
watch(() => store.hint?.seq, () => {
  const current = store.hint
  if (!current) return
  showToast(current.text, current.durationMs)
})
let lastNoticeId = 0
watch(() => active.value?.notice, (notice) => {
  if (notice && notice.id > lastNoticeId) {
    lastNoticeId = notice.id
    showToast(notice.message)
  }
})
watch(() => active.value?.id, closeEnginePanel)
watch(() => active.value?.id, () => {
  closeQuick(false)
  /**
   * 切标签 = 换页面：地址栏跟随新标签，**草稿作废**。
   *
   * 这条以前由 `blur → syncAddressFromActive()` 顺带完成；下拉把 blur 的还原让开了
   * （否则点下拉里的行会被清空），所以这里要显式补上，否则 A 标签里敲了一半的地址
   * 会跟着你跑到 B 标签的地址栏上。
   */
  addressDirty.value = false
  address.value = active.value?.address ?? ''
  // 切标签后下拉里的候选也过期了；重开一次比"留着旧结果"更符合直觉。
  closeOmnibox(false)
})

function onShellResize(): void {
  // Close anchored settings rather than leave them detached from the trigger.
  closeEnginePanel()
  closeQuick(false)
  // 下拉的宽度跟着地址栏走，窗口一变就得重算；收起比"算一次新宽度"更简单，也符合"锚点没了就收"。
  closeOmnibox(false)
  // 气泡跟着锚点按钮走（Chromium 的 bubble 会随窗口重锚），不关——它还在等回答。
  if (sessionBubbleOpen.value) void openSessionBubble()
}

onMounted(() => {
  // 共享模式探测提前问一次（点击路径里不要再等一次 IPC）。这里**不**顺手开窗：
  // 开窗时机只由主进程的 `overlay-prewarm` 事件决定（窗口 show 之前那一刻，用户不可能正在输入）。
  // 见 docs/discussions 2026-11-25 飞窗共享进程。
  void window.baoOverlay.sharedMode().then((mode) => { sharedOverlayMode = mode })
  detachOverlay = window.baoOverlay.subscribe((event) => {
    if (event.type === 'panel-closed') {
      enginePanelOpen.value = false
      if (event.restoreFocus) engineRoot.value?.focus()
    } else if (event.type === 'quick-closed') {
      const wasOmnibox = omniboxOpen.value
      quickOpen.value = false
      // 主进程已经收起叠加层（Esc、点页面、失焦）：本地状态跟着清，**不再**回一条 set-omnibox(null)
      // ——那会把随后可能刚打开的另一个飞窗一起收掉。
      omniboxOpen.value = false
      omniboxItems.value = []
      omniboxSelected.value = -1
      /**
       * 主进程主动收起下拉 = 用户"去别处了"（点了页面 / 切了窗口 / 在浮层里按了 Esc）。
       * 这时地址栏要还原成当前标签的地址——否则刚打的半截字会留在那里假装是个地址
       * （Chromium 的地址栏失焦还原就是这个语义）。
       */
      if (wasOmnibox) {
        addressDirty.value = false
        syncAddressFromActive()
      }
      if (event.restoreFocus) focusQuickAnchor()
    } else if (event.type === 'omnibox-picked') {
      pickOmnibox(event.index)
    } else if (event.type === 'omnibox-scope') {
      void chooseOmniboxScope(event.scope)
    } else if (event.type === 'omnibox-forget') {
      void forgetOmnibox(event.index)
    } else if (event.type === 'omnibox-clear-request') {
      void requestOmniboxClear()
    } else if (event.type === 'omnibox-clear-cancel') {
      void cancelOmniboxClear()
    } else if (event.type === 'bubble-closed') {
      // 气泡已经收起（用户回答、被别的浮层顶掉、或提示被清除）。不还焦点：
      // 回答完该落到恢复出来的页面/标签上，由主进程的 `select()` 决定焦点。
      sessionBubbleOpen.value = false
    } else if (event.type === 'bookmarks-requested') {
      // 飞窗里的「收藏夹」入口：锚点与开关都在外壳这边。
      void toggleQuick('bookmarks')
    } else if (event.type === 'history-requested') {
      void openToolbarFlyout('history')
    } else if (event.type === 'tab-search-requested') {
      // `Ctrl+Shift+A`：标签栏上那颗按钮已经去掉（见 `quickAnchorFor` 的注释），
      // 键盘手势由主进程翻译过来，开合与锚点仍在外壳这边。
      void toggleQuick('tab-search')
    } else if (event.type === 'downloads-requested') {
      void openToolbarFlyout('downloads')
    } else if (event.type === 'download-started') {
      if (toolbarView.value !== 'downloads') void openToolbarFlyout('downloads')
    } else if (event.type === 'download-toolbar') {
      receivedDownloadToolbar = true
      downloadToolbar.value = event.state
    } else if (event.type === 'download-completed') {
      showDownloadCompletion(event.name)
    } else if (event.type === 'bookmark-editor-requested') {
      // 气泡里的「更多」：换到完整编辑器（锚点仍是星标）。
      void openQuick('bookmark-editor')
    } else if (event.type === 'toast-closed') clearToast()
    else if (event.type === 'overlay-prewarm') prewarmSharedOverlay()
    else if (event.type === 'failure') showToast(event.text)
  })
  void window.baoDownloads.toolbar().then((state) => {
    if (!receivedDownloadToolbar) downloadToolbar.value = state
  }).catch(() => {})
  detachExtensions = window.baoExtensions.subscribe((status) => { extension.value = status })
  void window.baoExtensions.status().then((status) => { extension.value ??= status }).catch(() => {})
  document.addEventListener('pointerdown', onShellPointerDown, true)
  window.addEventListener('resize', onShellResize)
})
onBeforeUnmount(() => {
  detachOverlay?.()
  detachExtensions?.()
  clearTimeout(downloadNoticeTimer)
  clearToast()
  barObserver?.disconnect()
  document.removeEventListener('pointerdown', onShellPointerDown, true)
  window.removeEventListener('resize', onShellResize)
})

/**
 * 横条放不下的项由「排一次、藏掉超出的」收口（见 `measureBar`）。
 *
 * 三个触发源：横条出现/消失、项数变化、横条宽度变化（窗口缩放）。
 * `flush: 'post'` 保证测量时 DOM 已经按新的项数排好——不然量到的是上一帧的布局。
 */
let barObserver: ResizeObserver | undefined
watch([barVisible, barItems], () => { void nextTick(measureBar) }, { flush: 'post' })
watch(barEl, (element) => {
  barObserver?.disconnect()
  barObserver ??= new ResizeObserver(() => measureBar())
  if (element) barObserver.observe(element)
}, { flush: 'post' })

/** 标签栏内各标签的布局位置（`translateX` 已扣除，量到的是布局而不是视觉位置）。 */
function measureTabs(strip: HTMLElement, shiftOf: (id: number) => number): TabMetrics[] {
  return [...strip.querySelectorAll<HTMLElement>('.tab')].map((element) => {
    const box = element.getBoundingClientRect()
    const id = Number(element.dataset.tabId)
    return { id, left: box.left - shiftOf(id), width: box.width }
  })
}

/**
 * 拖拽区：标签栏可用宽度，**到 `+` 号左缘为止**（`+` 在 `.tabs` 外面，是兄弟节点）。
 *
 * Chromium 的拖拽区是 `max(标签容器可用宽度, 标签栏宽度)`（`tab_strip.cc:491-504`），
 * 不是"最后一个标签的右缘"。用 `.tabs` 盒子的 `max-content` 宽度当拖拽区，会让指针
 * 一越过最后一个标签就被判成"出栏"——邻居当场弹回、拖拽标签被滚动容器裁掉。
 */
function dragArea(): { left: number; right: number } | undefined {
  const strip = tabStrip.value
  if (!strip) return undefined
  const rect = strip.getBoundingClientRect()
  const addTab = addTabSlot.value?.getBoundingClientRect()
  return { left: rect.left, right: addTab ? addTab.left : rect.right }
}

/** 被拖标签夹在拖拽区里之后的左缘：Chromium `GetAttachedDragPoint` 的 `std::clamp`。 */
function clampDraggedLeft(area: { left: number; right: number }, width: number, left: number): number {
  const max = Math.max(area.left, area.right - width)
  return Math.min(Math.max(left, area.left), max)
}

/** 标签当前挂着的 transform 位移：量布局位置时要减掉它。 */
function tabShiftOf(id: number, draggingId: number | undefined): number {
  if (id === draggingId) return dragDelta.value
  return dragShiftMap.value.get(id) ?? 0
}

/**
 * 拖动反馈的内联样式：被拖项跟指针，其余项按插点让位。
 *
 * 判定用 `draggingId` 而不是 `tabDrag`：松手后 `tabDrag` 立刻作废，但位移要一直挂到
 * 提交那两帧渲染走完 —— 否则会先闪回原位再重排。
 */
function tabDragStyle(tab: BrowserTab): Record<string, string> | undefined {
  if (draggingId.value === undefined) return undefined
  const shift = tabShiftOf(tab.id, draggingId.value)
  return shift ? { transform: `translateX(${shift}px)` } : undefined
}

/**
 * 单标签时的**整窗拖动**（Chromium：窗口里只剩一个标签时，按住它拖的是整扇窗口）。
 *
 * 与标签拖动共用同一套指针事件（document 上的 move/up/cancel），但完全不碰标签：
 * 不设 `draggingId`、不做让位/位移 —— 用户手上拖的是窗口，标签在标题栏里不该动。
 *
 * 坐标由"按下时的窗口原点 + 指针位移"算绝对位置：窗口自己一动 `window.screenX` 就变了，
 * 用增量累加会漂。真正的移动与抗抖在主进程（`main/window-control.ts`）。
 */
interface WindowDrag {
  pointerId: number
  startScreenX: number
  startScreenY: number
  originX: number
  originY: number
  /** 越过阈值才算拖动：单击（选中标签）不该把窗口挪一像素。 */
  moved: boolean
}

let windowDrag: WindowDrag | undefined

/**
 * 开始整窗拖动。
 *
 * **必须同步拿到原点**：`pointerdown` 之后紧跟的 `pointermove` 会立刻查 `windowDrag`，
 * 且测试/快速拖动会在同一帧里连发多个 move。异步（`invoke`）要等一个 IPC 往返，
 * 那段时间里的 move 全部落空——实测窗口纹丝不动。
 *
 * 原点也不能用 `window.screenX`：142 上它等于 `getBounds().x`，**156 起不等**
 * （无边框窗口的 `screenX` 报客户区原点，本机 150% 下差 7 px）。
 * 用 screenX 当原点会让每帧下发的目标位置整体偏 7 px，用户体感是"窗口跟不上指针"。
 * 所以走同步 IPC 问主进程要 `getBounds()` 原点。
 */
function startWindowDrag(event: PointerEvent): void {
  const origin = window.baoWindowControl.dragStartSync()
  if (!origin) return // 最大化/全屏：不接管
  windowDrag = {
    pointerId: event.pointerId,
    startScreenX: event.screenX,
    startScreenY: event.screenY,
    // 起点之后每帧都用「主进程给的原点 + 指针位移」（窗口一动 screenX 就变了）。
    originX: origin.x,
    originY: origin.y,
    moved: false
  }
}

/** 整窗拖动的一帧；没有会话时返回 false，把事件让给标签拖动。 */
function moveWindowDrag(event: PointerEvent): boolean {
  const drag = windowDrag
  if (!drag) return false
  if (!drag.moved) {
    if (Math.hypot(event.screenX - drag.startScreenX, event.screenY - drag.startScreenY) < DRAG_THRESHOLD) {
      return true
    }
    drag.moved = true
  }
  void window.baoWindowControl.dragTo({
    x: drag.originX + (event.screenX - drag.startScreenX),
    y: drag.originY + (event.screenY - drag.startScreenY)
  })
  return true
}

/** 结束整窗拖动（松手/取消）。返回 false 表示这一手不是整窗拖动。 */
function endWindowDrag(): boolean {
  const drag = windowDrag
  if (!drag) return false
  windowDrag = undefined
  // 拖过就不算"点标签"：松手后补的那个 click 不该再触发一次选中。
  suppressSelect = drag.moved
  void window.baoWindowControl.dragEnd()
  return true
}

/**
 * 鼠标按下标签时**不让它抢焦点**（2026-12-06，用户报告的"打开 DevTools 后标签页多两条浅紫竖条"）。
 *
 * 为什么必须这么做：标签标题是一颗真 `<button>`（为了键盘可达与 a11y），而按钮在鼠标按下时
 * 会被浏览器聚焦。Chromium 的标签**根本不接受鼠标聚焦**——`Tab` 的
 * `SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY)`（`tab.cc:295`）只在无障碍模式下可聚焦，
 * 鼠标点标签从不给它焦点，焦点始终留在页面或地址栏。
 *
 * 一旦焦点落进标签按钮，`:focus-visible` 就变成"看最近一次输入"：
 * - 鼠标点完马上按 F12 → 主进程在**页面视图**上处理按键并打开 DevTools，外壳文档收不到任何
 *   键盘事件，所以外壳仍停在"鼠标模态"，这一刻没有环；
 * - 关闭 DevTools 时焦点被交回外壳（`refreshPageSurface` 的还焦点、停靠切换等），外壳文档
 *   收到一次 `focus` + 键盘模态判定重置，`:focus-visible` 变真，环就**冒出来了**
 *   （2026-12-06 真实按键实测：`focusout`/`focusin` 各一次 → `fv=true`）。
 * 环画在 `.tab-title` 上、`outline-offset: 1px` 超出按钮盒，而标签栏是
 * `overflow-x: auto` 的滚动口、`.tab-title` 又撑满整个标签高度，于是左右两条竖边被裁掉，
 * 只剩首尾两截——正是用户截图里那两道「浅紫色竖条」（色值 = `--stroke-focus-ring`
 * `62% × #5940ac` 压在白底上 = `rgb(152,137,204)`，逐像素量过）。
 *
 * 做法与 Chrome 一致、代价最小：按下时 `preventDefault()` 掉"按下即聚焦"这一步，
 * 并把已经落上去的焦点还回去（点在已聚焦的标签上时浏览器不会换焦点，需要显式 blur）。
 * `click` 照常派发（实测 `preventDefault` 只影响聚焦，不影响 click），所以切换标签不受影响；
 * 键盘用户走 Tab 到标签时仍然是普通聚焦，环照旧——a11y 不退化。
 */
function keepFocusOffTabs(event: PointerEvent): void {
  if (event.button !== 0) return
  // 关闭按钮与音量按钮是标签内**真正要接住点击**的控件：既不能 preventDefault（会吃掉
  // 按下态与键盘焦点），也不能让按下顺带选中标签。
  if ((event.target as HTMLElement | null)?.closest('.close-tab, .tab-audio')) return
  event.preventDefault()
  const focused = document.activeElement
  // 只收自己这一处：地址栏/飞窗里的焦点不该被这一次按下顺手清掉。
  if (focused instanceof HTMLElement && focused.closest('.tab')) focused.blur()
}

/** 拖出窗口（架构 §3「拖出窗口」）：指针捕获保证移出窗口后仍能拿到释放点。 */
function startTabDrag(tab: BrowserTab, event: PointerEvent): void {
  suppressSelect = false
  if (event.button !== 0) return
  // 音量按钮与关闭按钮一样不参与拖动：否则点它会被记成一次拖拽起点，
  // 指针一越过阈值就把标签摘出去（`drag-detach`），用户只是想静音。
  if ((event.target as HTMLElement | null)?.closest('.close-tab, .tab-audio')) return
  keepFocusOffTabs(event)
  // 上一段"落位"动画还在跑就先把它们收尾：拖动中量布局（`getBoundingClientRect`）
  // 会把动画中间态一起量进去，落点会偏一个尾巴。
  finishSettleAnimations()
  /*
   * 只有一个标签：这一手拖的是**整扇窗口**，标签不动。
   * 放在"排除关闭按钮"之后：点关闭按钮仍然是关标签。
   */
  if (isLastTab()) {
    startWindowDrag(event)
    return
  }
  const element = event.currentTarget as HTMLElement
  tabDrag = {
    id: tab.id,
    pointerId: event.pointerId,
    startX: event.screenX,
    startY: event.screenY,
    grabOffset: (event.screenX - window.screenX) - element.getBoundingClientRect().left,
    screenX: event.screenX,
    screenY: event.screenY,
    moved: false,
    metrics: [],
    detached: false,
    reattaching: false
  }
  draggingId.value = tab.id
  dragDelta.value = 0
  dragShiftMap.value = new Map()
  /*
   * 捕获**延迟到真正开始拖动**（`moveTabDrag` 越过阈值的那一刻）才设，而且设在
   * `.tabs` 容器上：detach 之后被拖标签会从 DOM 消失，捕获放在它身上会丢；但
   * `pointerdown` 就设容器捕获会把 `click` 这类兼容鼠标事件一并重定向到容器，
   * 标签的 `@click="selectTab"` 就再也收不到 —— 单击切换标签会直接失效。
   * 单击没有越过阈值的 `pointermove`，因此不设捕获，click 正常落在标签上。
   */
}

/** 本窗口标签栏里这个标签的元素；detach 期间不存在。 */
function tabElementOf(id: number): HTMLElement | undefined {
  return tabStrip.value?.querySelector<HTMLElement>(`.tab[data-tab-id="${id}"]`) ?? undefined
}

/**
 * 拖动期的 move / up / cancel 一律挂在 **document** 上，不挂在标签栏容器上。
 *
 * 为什么：拖出这个手势天生要让指针离开标签栏。真机实测（2026-11-28，OS 级输入）：把手势
 * 挂在 `.tabs` 上时，越过阈值那一帧之后**一个事件都收不到**，直到指针又碰巧回到标签栏里
 * ——落点分区永远算不到 `content`，于是"拖出去了却没有跟随窗口"，同一个手势第二次拖出去
 * 才生效。根因是元素级监听只在指针命中它时才有事件，而指针一旦压到页面视图上，连壳层文档
 * 的命中都不再有（那是另一个 RenderWidget）。
 *
 * 挂 document 之后，壳层自己的整块区域（标签栏、工具栏、横条、空白）都收得到事件；
 * 压在页面视图上那一段由 `setPointerCapture`（`moveTabDrag` 里设）补上。两个都要，
 * 因为它们覆盖的区间不重叠。
 */
function onDocumentPointerMove(event: PointerEvent): void {
  if (moveWindowDrag(event)) return
  moveTabDrag(event)
}

function onDocumentPointerUp(event: PointerEvent): void {
  if (endWindowDrag()) return
  void endTabDrag(event)
}

/**
 * 释放拖动期设的指针捕获。
 *
 * 捕获设在标签栏容器上（不是 `event.currentTarget`）—— 事件现在挂在 document 上，
 * 那里的 currentTarget 不是捕获元素。
 */
function releaseDragCapture(pointerId: number): void {
  const strip = tabStrip.value
  if (!strip) return
  try {
    strip.releasePointerCapture(pointerId)
  } catch {
    // 捕获已释放
  }
}

/** 收尾还在跑的落位动画（量布局之前必须做，理由见 `startTabDrag`）。 */
function finishSettleAnimations(): void {
  for (const animation of tabStrip.value?.getAnimations({ subtree: true }) ?? []) {
    if (animation.id === TAB_SETTLE_ANIMATION) animation.finish()
  }
}

/**
 * 回挂（Chromium 的 reattach）：按住左键把指针指回标签栏带就立刻执行，**不等松手**。
 *
 * 只做"把归属改回去"：标签回到源窗口原位、跟随窗口收掉。手势本身留着（`reattaching`），
 * 等标签回到 DOM 之后继续算落点 —— Chromium 的 detach/reattach 都在同一个 move loop 里，
 * 用户随时可以再拖出去。早先在这里直接 `tabDrag = undefined` 把手势结束掉，于是
 * "拖出 → 指回标签栏 → 不松手继续往下拖"永远拖不出第二次。
 */
function beginReattach(drag: TabDrag): void {
  drag.detached = false
  drag.reattaching = true
  draggingId.value = undefined
  dragDelta.value = 0
  dragShiftMap.value = new Map()
  // 回挂后指针多半还压在标签上，松手会补一个 click：那不是"点标签"，别再选一次。
  suppressSelect = true
  void run({ type: 'drag-cancel', id: drag.id })
}

/**
 * 回挂完成没有：标签回到本窗口的标签栏之后重新量一次布局，手势继续。
 *
 * 只认 DOM 事实（元素回来了），不认计时器：回挂链路上任何一环慢一点都不能让落点算在
 * "标签还不在"的布局上。
 */
function resumeAfterReattach(drag: TabDrag): boolean {
  const strip = tabStrip.value
  if (!strip || !tabElementOf(drag.id)) return false
  finishSettleAnimations()
  drag.metrics = measureTabs(strip, () => 0)
  drag.detached = false
  drag.reattaching = false
  return true
}

/**
 * 拖动反馈：被拖项跟指针，其余项按插点让位（Chromium 的 `LayoutDraggedViewsAt`
 * + `AnimateToIdealBounds` 在渲染层的等价物）。
 *
 * 位置全部走 `transform`，不碰 `left`/`width` —— 布局属性每帧重排会掉帧，而且标签是
 * `flex: 0 1` 的连续布局，改一个宽度会连锁改所有标签。
 *
 * 这个函数挂在 **document** 上（见 `onDocumentPointerMove`），不挂在标签栏容器上。
 */
function moveTabDrag(event: PointerEvent): void {
  const drag = tabDrag
  if (!drag) return
  drag.screenX = event.screenX
  drag.screenY = event.screenY
  const clientX = event.screenX - window.screenX
  const clientY = event.screenY - window.screenY
  if (!drag.moved) {
    if (Math.hypot(event.screenX - drag.startX, event.screenY - drag.startY) < DRAG_THRESHOLD) return
    drag.moved = true
    const strip = tabStrip.value
    // 这一刻所有标签都还没有 transform，量到的就是布局位置。
    drag.metrics = strip ? measureTabs(strip, () => 0) : []
    /*
     * 捕获是**补充**，不是主线（主线见 `onDocumentPointerMove` 的注释）：指针压到页面视图
     * （另一个 RenderWidget）上时，只有设了捕获系统才会把事件送回外壳。
     * 捕获放在 `.tabs` 容器上：detach 之后被拖标签会从 DOM 消失，捕获放在它身上会丢。
     */
    try {
      strip?.setPointerCapture(drag.pointerId)
    } catch {
      // 合成事件或指针已释放：document 上的监听照样能收到事件，不阻断拖动逻辑
    }
  }
  // 回挂在飞：标签还没回到 DOM，落点没有可信的布局可用，等它回来再接着判。
  if (drag.reattaching && !resumeAfterReattach(drag)) return
  if (drag.detached) {
    const zone = dropZone(clientX, clientY)
    // 指回标签栏带（或壳层）：立刻回挂，不等松手。
    if (zone === 'tabs' || zone === 'chrome') {
      beginReattach(drag)
      return
    }
    // 标签已经在跟随窗口里：只把指针位置报过去（不进 store，避免每帧一次全量投影）。
    void window.baoBrowser.run({ type: 'drag-move', id: drag.id, screenX: drag.screenX, screenY: drag.screenY })
    return
  }
  applyDragFeedback(drag, clientX, clientY)
}

/**
 * 窗口里是不是只剩这一个标签。
 *
 * 单标签没有"可重排 / 可摘出"的对象，所以它的按住手势交给**整窗拖动**（Chromium 的
 * `TabStrip` 语义，见 `startWindowDrag`）。
 */
function isLastTab(): boolean {
  return (state.value?.tabs.length ?? 0) <= 1
}

/**
 * 能不能把这个标签拖出窗口：**窗口里至少还要留一个标签**。
 *
 * 产品决定（2026-11-28）：Chromium 允许拖出唯一标签（源窗口随之关掉），但那等于"一次误拖
 * 搬走整扇窗口"。所以单标签时落点分区里的 `content`/`outside` 一律按"取消"处理 ——
 * 而且单标签的按住手势根本不会进入标签拖动（见 `isLastTab()` / `startWindowDrag`）。
 *
 * 主进程有同一道守卫（`tearOffTab` / `drag-follow detach` 回 `tearoff-last-tab`）：
 * 这边的判定只负责**反馈与不发起**，最终裁决权在那边（拖动期间另一个标签被关掉时，
 * 只有主进程那一刻的标签数算数）。
 */
function canTearOff(): boolean {
  return !isLastTab()
}

/**
 * 释放点的落点分区：`tabs`（标签栏带）/ `chrome`（工具栏、横条）/ `content`（页面区）/
 * `outside`（窗口外）。判据全是布局矩形 —— 指针压在 `WebContentsView` 上时外壳文档拿不到
 * 命中（`elementFromPoint` 只会返回壳层自己的元素），老项目靠 `.workspace-main` 占位判的
 * 那条路在我们这儿不成立。
 *
 * 三条语义与 Chrome 一致：落在标签栏带 → 排序；落在壳层其它地方 → 取消；落在页面区或
 * 窗口外 → 拖出。主进程按同一个分区裁决（`tearOffTab` 只接受 `content`/`outside`）。
 */
function dropZone(clientX: number, clientY: number): TabDropZone {
  if (clientX < 0 || clientX > window.innerWidth ||
      clientY < 0 || clientY > window.innerHeight) return 'outside'
  // 标签栏那一条横带：包含右侧空白与 `+` 号（`+` 是 `.tabs` 的兄弟节点，同属这条带）。
  if (clientY <= TAB_BAR_HEIGHT) return 'tabs'
  const chromeHeight = TAB_BAR_HEIGHT + TOOLBAR_HEIGHT +
    (barVisible.value ? BOOKMARK_BAR_HEIGHT : 0)
  return clientY <= chromeHeight ? 'chrome' : 'content'
}

/**
 * 按指针重算拖动反馈：被拖标签位移 + 其余标签让位 + 当前插入位。
 *
 * 三条与 Chromium 对齐的规则：
 * 1. 被拖标签的左缘 = 指针 − 抓点偏移（不是指针本身），夹在拖拽区里
 *    （`GetAttachedDragPoint` 的 `std::clamp`），所以它顶到 `+` 号前就停住；
 * 2. 插入位由**被拖标签矩形**决定（`GetInsertionIndexForDraggedBounds`），
 *    等宽时即"与目标槽重叠一半就换"；
 * 3. 指针还在窗口里就一律按排序处理（横向越界只是夹取，落在 `+` 号、工具栏或页面空白处都算排序）。
 */
function applyDragFeedback(drag: TabDrag, clientX: number, clientY: number): void {
  const zone = dropZone(clientX, clientY)
  /*
   * 离开标签栏带（页面区 / 窗口外）= 立刻摘到跟随窗口（Chromium 在离开标签栏带的那一刻
   * 就 `DetachIntoNewBrowserAndRunMoveLoop`）。窗口从这一刻起跟着指针走，松手才定位置；
   * 中途拖回标签栏带则回挂源窗口。
   *
   * 单标签不摘（`canTearOff()`）：落到下面按"取消"处理，标签仍跟手、松手滑回原位。
   */
  if ((zone === 'content' || zone === 'outside') && canTearOff()) {
    drag.detached = true
    dragDelta.value = 0
    dragShiftMap.value = new Map()
    draggingId.value = undefined
    void run({ type: 'drag-detach', id: drag.id, screenX: drag.screenX, screenY: drag.screenY })
      .then((detached) => {
        /*
         * 主进程拒绝了这次摘出：拖动期间另一个标签被关掉，窗口只剩它一个（`canTearOff()`
         * 那一刻还是 true）。把反馈退回"还在标签栏里"，松手就是取消 —— 绝不能让手势停在
         * "自认为已经摘出去"的状态：那样松手会发一条没有会话的 `drag-drop`，界面像卡住。
         */
        if (detached || tabDrag !== drag) return
        drag.detached = false
        draggingId.value = drag.id
      })
    return
  }
  const area = dragArea()
  const source = drag.metrics.find((metric) => metric.id === drag.id)
  if (!area || !source) return
  const left = clampDraggedLeft(area, source.width, clientX - drag.grabOffset)
  dragDelta.value = left - source.left
  // 离开标签栏带就不再显示让位（被拖项仍跟手）：与"拖出/取消"的语义一致。
  dragShiftMap.value = zone === 'tabs'
    ? dragShift(drag.metrics, drag.id, insertionIndex(drag.metrics, drag.id, left))
    : new Map()
}

/** 被拖标签的落位：布局挪到新槽后，先把位移扣回去让它视觉上原地不动，再归零滑进去。 */
async function endTabDrag(event: PointerEvent): Promise<void> {
  const drag = tabDrag
  tabDrag = undefined
  releaseDragCapture(event.pointerId)
  if (!drag?.moved) {
    draggingId.value = undefined
    dragDelta.value = 0
    dragShiftMap.value = new Map()
    return
  }
  suppressSelect = true
  const screenX = event.screenX || drag.screenX
  const screenY = event.screenY || drag.screenY
  const clientX = screenX - window.screenX
  const clientY = screenY - window.screenY
  /*
   * 回挂在飞：归属已经交给主进程（`drag-cancel`），松手只结束手势。
   *
   * 这一刻标签还不在本窗口的 DOM 里，既不能提交落点也不能做落位动画；回挂自己会把标签
   * 放回原位。`reattaching` 之后紧接着又拖出去（`detached`）时仍有 `drag-drop` 要发。
   */
  if (drag.reattaching) {
    dragDelta.value = 0
    dragShiftMap.value = new Map()
    draggingId.value = undefined
    return
  }
  /*
   * 已经摘到跟随窗口：松手只决定那个窗口的去留 —— 落在标签栏带/壳层上就回挂源窗口
   * （拖动中指回标签栏带已在 `beginReattach()` 里提前回挂，这里主要接住"最后一帧直接跳到
   * 标签栏"的落点），其余就地落定。本窗口这边没有任何可提交的状态，也不做落位动画。
   */
  if (drag.detached) {
    const zone = dropZone(clientX, clientY)
    void run({ type: 'drag-drop', id: drag.id, screenX, screenY, zone })
    dragDelta.value = 0
    dragShiftMap.value = new Map()
    draggingId.value = undefined
    return
  }
  // 落点先算：此后 `tabDrag` 已经作废，落点只能靠拖动开始时那份布局快照。
  const index = dropIndex(screenX, screenY, drag)
  const element = tabElementOf(drag.id)
  const delta = dragDelta.value
  // 松手瞬间的**视觉**左边界 = 布局左边界（快照那份）+ 指针位移。
  // 不用 `getBoundingClientRect`：合成指针事件连发时渲染还没跑，量到的会是不带 transform 的布局值。
  const before = (drag.metrics.find((metric) => metric.id === drag.id)?.left ?? 0) + delta
  /*
   * 提交分两步渲染，都不带过渡：
   *   ① 新顺序落地（此刻旧位移还挂着，视觉不变）；
   *   ② 位移全部清零（布局已经就位，视觉仍不变）。
   * 然后才用 FLIP 把被拖项从"松手时的视觉位置"滑进槽里 —— 显式给定起止值，
   * 不依赖"上一帧已经画出 transform"这种前提（隐藏窗口里 rAF/过渡都可能不跑）。
   */
  const zone = dropZone(clientX, clientY)
  motionless.value = true
  if (index !== undefined) await run({ type: 'move', id: drag.id, index })
  else if ((zone === 'content' || zone === 'outside') && canTearOff()) {
    await run({ type: 'tearoff', id: drag.id, screenX, screenY, zone })
  }
  // `chrome`：取消 —— 什么都不发，标签按下面的 FLIP 滑回原位（Chrome 同款）。
  await nextTick()
  const settles = element?.isConnected === true
  dragShiftMap.value = new Map()
  dragDelta.value = 0
  draggingId.value = undefined
  await nextTick()
  motionless.value = false
  if (settles && element) {
    // 隐藏/最小化窗口里动画帧不推进，动画会冻在起始关键帧上：既看不到，又会让下一次
    // 拖动量到"动画中间位置"。没有可见收益，直接跳过（同 `prefers-reduced-motion`）。
    const visible = document.visibilityState === 'visible'
    const from = before - element.getBoundingClientRect().left
    if (visible && Math.abs(from) >= 1 && !prefersReducedMotion()) {
      const timing = tabMoveTiming()
      element.animate(
        [{ transform: `translateX(${from}px)` }, { transform: 'translateX(0)' }],
        { duration: timing.duration, easing: timing.easing, id: TAB_SETTLE_ANIMATION }
      )
    }
  }
}

function selectTab(tab: BrowserTab, event: MouseEvent): void {
  // 点音量按钮**不切标签**（模板上另有 `@click.stop`，这里是纵向的兜底守卫）。
  if ((event.target as HTMLElement | null)?.closest('.close-tab, .tab-audio')) return
  if (suppressSelect) {
    suppressSelect = false
    return
  }
  void run({ type: 'select', id: tab.id })
}

/** 中键关闭（Chrome 式目标，架构 §3 商标交互）。 */
function onTabAuxClick(tab: BrowserTab, event: MouseEvent): void {
  if (event.button !== 1) return
  event.preventDefault()
  void run({ type: 'close', id: tab.id })
}

/** 双击标签栏空白处新建标签。 */
function onStripDoubleClick(event: MouseEvent): void {
  if ((event.target as HTMLElement | null)?.closest('.tab, .tab-group-label')) return
  // 标签栏空白双击在 Chrome 里是新建标签页，这里保持；窗口最大化只走标题栏其余空白处。
  event.stopPropagation()
  void addTab()
}

/** 方向键切换标签：切完把焦点留在标签栏，才能连续用方向键浏览（审计 P2）。 */
async function cycleTab(step: number): Promise<void> {
  const list = state.value?.tabs ?? []
  if (list.length < 2) return
  const current = list.findIndex((tab) => tab.id === active.value?.id)
  const next = (current + step + list.length) % list.length
  await run({ type: 'select', id: list[next].id })
  await nextTick()
  const strip = tabStrip.value
  const selected = strip?.querySelector<HTMLElement>('.tab.selected .tab-title')
  selected?.focus()
}

/** 双击标题栏最大化/还原：系统按钮只管点击，双击语义要自己转发（A5）。 */
function onTitlebarDoubleClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  // 标签、按钮上双击有自己的语义，不触发窗口最大化。
  if (target?.closest('.tab, button, input')) return
  void window.baoWindowControl.toggleMaximize()
}

function onTabStripKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault()
  void cycleTab(event.key === 'ArrowRight' ? 1 : -1)
}

/** 指针被系统取消（触摸被抢走、手势中断等）：丢弃这次拖动，不提交排序或拖出。 */
function cancelTabDrag(event: PointerEvent): void {
  if (endWindowDrag()) return
  const drag = tabDrag
  if (!drag) return
  tabDrag = undefined
  // 已经摘出去：让主进程把标签回挂到源窗口原位，别把跟随窗口留成"孤儿"。
  // `reattaching` 不需要再发：回挂指令已经在路上，再发一次只会多一轮接管。
  if (drag.detached) {
    void run({ type: 'drag-cancel', id: drag.id })
  }
  draggingId.value = undefined
  dragDelta.value = 0
  dragShiftMap.value = new Map()
  suppressSelect = true
  releaseDragCapture(event.pointerId)
}

/**
 * 释放点落在**标签栏带**里时给出 `move` 的目标索引；其余分区返回 `undefined`（`chrome`
 * 由调用方按取消处理，`content`/`outside` 交给 tearoff）。
 *
 * 分区见 `dropZone()`，必须与主进程 `tearOffTab` 的守卫一致：那边只接受 `content`/`outside`，
 * 收到 `tabs`/`chrome` 会回 `tearoff-zone`。两边不一致时表现为"拖了没反应"——旧实现按
 * "释放点在不在窗口矩形内"判，最大化窗口下把"拖到页面上"全判成"还在本窗口"，就是这个死区。
 *
 * 一律用拖动开始时量到的**布局**（`drag.metrics`）来算，不重新 `getBoundingClientRect`：
 * 那些元素此刻挂着 `translateX`，transform 是否已经落到 DOM 取决于渲染跑没跑过
 * （合成指针事件在同一个任务里连发时就没有），量到的是视觉位置还是布局位置并不确定。
 */
function dropIndex(screenX: number, screenY: number, drag: TabDrag): number | undefined {
  const area = dragArea()
  const source = drag.metrics.find((metric) => metric.id === drag.id)
  if (!area || !source) return undefined
  const clientX = screenX - window.screenX
  const clientY = screenY - window.screenY
  if (dropZone(clientX, clientY) !== 'tabs') return undefined
  const visibleIndex = insertionIndex(drag.metrics, drag.id, clampDraggedLeft(area, source.width, clientX - drag.grabOffset))
  const tabs = state.value?.tabs.filter((tab) => tab.id !== drag.id) ?? []
  const next = drag.metrics.filter((metric) => metric.id !== drag.id)[visibleIndex]
  const index = next ? tabs.findIndex((tab) => tab.id === next.id) : tabs.length
  return index < 0 ? undefined : index
}

async function addTab(): Promise<void> {
  await run({ type: 'add' })
  await nextTick()
  addressField.value?.focus()
}

applyShellTheme(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')

onMounted(() => {
  store.connect()
  // 拖动期的指针事件挂 document：理由见 `onDocumentPointerMove`。
  document.addEventListener('pointermove', onDocumentPointerMove)
  document.addEventListener('pointerup', onDocumentPointerUp)
  document.addEventListener('pointercancel', cancelTabDrag)
})
onBeforeUnmount(() => {
  store.disconnect()
  document.removeEventListener('pointermove', onDocumentPointerMove)
  document.removeEventListener('pointerup', onDocumentPointerUp)
  document.removeEventListener('pointercancel', cancelTabDrag)
})
</script>

<template>
  <header class="shell" :style="shellStyle" :data-bookmark-bar="String(barVisible)">
    <div class="titlebar" @dblclick="onTitlebarDoubleClick" @dragover="allowGroupDrop" @drop="dropGroup">

      <div
        ref="tabStrip"
        class="tabs"
        :class="{ 'is-motionless': motionless }"
        :aria-label="t('标签页')"
        @dblclick="onStripDoubleClick"
        @keydown="onTabStripKeydown"
      >
        <template v-for="(tab, index) in state?.tabs" :key="tab.id">
        <button
          v-if="tab.group && tab.group.id !== state?.tabs[index - 1]?.group?.id"
          type="button" class="tab-group-label"
          :class="{ 'active-group': tab.group.collapsed && active?.group?.id === tab.group.id }"
          :style="{ '--group-color': TAB_GROUP_COLORS[tab.group.color].value }"
          :data-group-id="tab.group.id" :data-drop-tab-id="tab.id"
          :aria-expanded="!tab.group.collapsed" :aria-label="tab.group.name || t('未命名组')"
          :title="(tab.group.name || t('未命名组')) + t(' · 右键编辑')"
          draggable="true"
          @click="run({ type: 'toggle-tab-group', groupId: tab.group.id })"
          @contextmenu.prevent="editTabGroup(tab.group.id, $event)"
          @keydown.shift.f10.prevent="editTabGroup(tab.group.id, $event)"
          @dragstart="startGroupDrag(tab.group.id, $event)"
        >
          <ShellIcon name="chevron" :class="{ expanded: !tab.group.collapsed }" />
          <span class="tab-group-name">{{ tab.group.name || t('未命名组') }}</span>
          <span v-if="tab.group.collapsed" class="tab-group-count">{{ groupSizes.get(tab.group.id) }}</span>
        </button>
        <div
          v-if="!tab.group?.collapsed"
          class="tab"
          :class="{ selected: tab.id === active?.id, crashed: tab.crashed, dragging: tab.id === draggingId, pinned: tab.pinned, muted: tab.muted, sleeping: tab.discarded, awake: tab.keepAwake }"
          :data-tab-id="tab.id"
          :data-drop-tab-id="tab.id"
          :style="[tabDragStyle(tab), tab.group && { '--group-color': TAB_GROUP_COLORS[tab.group.color].value }]"
          @pointerdown="startTabDrag(tab, $event)"
          @click="selectTab(tab, $event)"
          @auxclick="onTabAuxClick(tab, $event)"
          @contextmenu.prevent="run({ type: 'tab-menu', id: tab.id })"
        >
          <span v-if="tab.group" class="tab-group-line" aria-hidden="true"></span>
          <span v-if="index > 0" class="tab-separator" aria-hidden="true"></span>
          <!--
            图标槽（Chromium 的"标签图标"，16px）。抽成独立元素而不是留在标题按钮里，
            是为了让音量按钮能作为**兄弟**插在它右边：
            - HTML 不允许 `<button>` 嵌 `<button>`，而 `.tab-title` 本身就是按钮；
            - `.tab` 是 flex 容器，图标/音量/标题/× 四件平级排列，
              "图标 → 标题"的 8px 间距由 `.tab-lead` 的 margin 承担（等价于 Chromium 的
              `TAB_PRE_TITLE_PADDING`），音量按钮只是插进这一格，不改变其它元素的顺序。
          -->
          <span class="tab-lead" aria-hidden="true">
            <!--
              加载中：Chromium 的转圈（throbber）**顶替**图标——加载完再把图标放回来。
              数值照抄 `ui/gfx/paint_throbber.cc`：弧最大 270°、伸长期 667ms、整圈 1568ms、
              2dp 描边、缓动 cubic-bezier(.4, 0, .2, 1)（滚动约定见下方 CSS）。
            -->
            <svg v-if="tab.loading" class="site-icon throbber" viewBox="0 0 50 50">
              <circle class="throbber-arc" cx="25" cy="25" r="20" />
            </svg>
            <span v-else-if="tab.internal === 'settings'" class="site-icon settings-icon"><ShellIcon name="gear" /></span>
            <!-- 收藏夹管理页也是内部页：给它的图标（与工具栏那颗「收藏夹」同一个图形）。 -->
            <span v-else-if="tab.internal === 'favorites'" class="site-icon settings-icon"><ShellIcon name="bookmarks" /></span>
            <!--
              站点图标：有就画（Chromium 的 tab favicon，16px），没有才退回通用页形。
            -->
            <img
              v-else-if="tab.favicon"
              class="site-icon favicon"
              :src="tab.favicon"
              alt=""
            >
            <span v-else class="glyph page site-icon"></span>
          </span>
          <!--
            音量按钮：标签在出声、或用户手动静音过时出现（两者都无声就整个不存在，
            与 Chromium 的 `TabAlertIndicatorButton` 一致）。
            位置：在 favicon **右边**，Chromium 在这里放的是"标签提示指示器"那一格。
            点它只发 `tab.mute`，**不切标签**（后台标签被吵到，一点就该静音而不是把人拽走），
            所以按下/点击都要 `stop`，主进程那三处 `.close-tab` 守卫也把它算进去。
          -->
          <button
            v-if="tab.muted || tab.audible"
            type="button"
            class="tab-audio"
            :class="{ off: tab.muted }"
            :aria-pressed="tab.muted"
            :aria-label="tab.muted ? t('取消静音：{0}', tab.title) : t('静音标签页：{0}', tab.title)"
            :title="tab.muted ? t('取消静音') : t('静音标签页')"
            @pointerdown.stop
            @click.stop="run({ type: 'mute', id: tab.id })"
          >
            <!-- 静音：喇叭 + 小 ×；出声：喇叭 + 声波。两段常驻，靠 CSS 切换，避免重建节点。 -->
            <svg class="audio-on" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8.4 2.6v10.8L5.1 10.5H2.4V5.5h2.7L8.4 2.6Z" fill="currentColor" stroke="none" />
              <path d="M10.5 5.6a3.9 3.9 0 0 1 0 4.8M12.4 3.9a6.4 6.4 0 0 1 0 8.2" />
            </svg>
            <svg class="audio-off" viewBox="0 0 16 16" fill="none" stroke="currentColor"
              stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8.4 2.6v10.8L5.1 10.5H2.4V5.5h2.7L8.4 2.6Z" fill="currentColor" stroke="none" />
              <path d="m10.7 6.4 2.9 3.2m0-3.2-2.9 3.2" />
            </svg>
          </button>
          <button
            type="button"
            class="tab-title"
            :aria-pressed="tab.id === active?.id"
            :aria-busy="tab.loading"
            :title="tab.title"
          >
            <span v-if="!tab.pinned" class="tab-label">{{ tab.title }}</span>
            <span v-if="tab.keepAwake" class="awake-mark" aria-hidden="true" :title="t('保持活跃（不自动休眠）')"></span>
          </button>
          <button
            v-if="!tab.pinned"
            type="button"
            class="icon-button close-tab"
            :aria-label="t('关闭标签页：{0}', tab.title)"
            @click="run({ type: 'close', id: tab.id })"
          ><span class="close-glyph" aria-hidden="true"></span></button>
        </div>
        </template>
      </div>
      <div ref="addTabSlot" class="add-tab-slot">
        <button type="button" class="icon-button add-tab" :aria-label="t('新建标签页')" @click="addTab"><span class="glyph plus" aria-hidden="true"></span></button>
      </div>
    </div>

    <form class="toolbar" :aria-label="t('导航工具栏')" @submit.prevent="submitAddress">
      <button
        type="button"
        class="icon-button"
        :title="t('后退')"
        :aria-label="t('后退')"
        :disabled="!active?.canGoBack"
        @click="run({ type: 'back' })"
      ><span class="glyph arrow" aria-hidden="true"></span></button>
      <button
        type="button"
        class="icon-button"
        :title="t('前进')"
        :aria-label="t('前进')"
        :disabled="!active?.canGoForward"
        @click="run({ type: 'forward' })"
      ><span class="glyph arrow forward" aria-hidden="true"></span></button>
      <button
        type="button"
        class="icon-button"
        :title="t('重新加载')"
        :aria-label="t('重新加载')"
        :disabled="!active"
        @click="run({ type: 'reload' })"
      ><span class="glyph refresh" aria-hidden="true"></span></button>
      <div ref="addressBar" class="address-bar">
        <input
          ref="addressField"
          v-model="address"
          :aria-label="t('地址栏')"
          :placeholder="t('输入网址或搜索')"
          autocomplete="off"
          spellcheck="false"
          aria-haspopup="listbox"
          :aria-expanded="omniboxOpen"
          @input="onAddressInput"
          @click="openOmnibox"
          @keydown="onAddressKeydown"
          @blur="onAddressBlur"
        >
        <!-- 星标在**地址栏内部右端**（Chromium 的 StarView 是 location bar 的 page action）：
             内部页不显示它（Chromium 对 chrome:// 页同样不显示；地址栏是弹性的，隐藏不会改工具栏宽度）。 -->
        <button
          v-if="bookmarkable"
          ref="bookmarkRoot"
          type="button"
          class="bookmark-star"
          :class="{ bookmarked: Boolean(bookmarked) }"
          :aria-expanded="quickOpen && quickView === 'bookmark-edit'"
          aria-haspopup="dialog"
          :aria-label="bookmarked ? t('编辑收藏夹') : t('收藏此页面')"
          :title="bookmarkTitle"
          @click="toggleBookmarkBubble"
        ><ShellIcon :name="bookmarked ? 'star-filled' : 'star'" /></button>
        <!--
          页面缩放（Chromium 的 page zoom）：地址栏内右端的百分比。
          只在非 100% 时出现——100% 是默认态，常驻只会挤占地址栏；点击复位到 100%。
        -->
        <button
          v-if="zoomLabel"
          type="button"
          class="zoom-chip"
          :aria-label="t('缩放：{0}', zoomLabel)"
          :title="t('重置缩放 (Ctrl+0)')"
          @click="run({ type: 'zoom', direction: 'reset' })"
        >{{ zoomLabel }}</button>
      </div>
      <!-- 收藏夹（Edge 那颗独立的按钮）：打开收藏夹树。它和星标是两件事——
           星标是"这一页收藏了没有"，这颗按钮是"我的收藏都在哪"。 -->
      <button
        ref="bookmarksRoot"
        type="button"
        class="icon-button bookmarks-button"
        :aria-expanded="quickOpen && quickView === 'bookmarks'"
        aria-haspopup="dialog"
        :aria-label="t('收藏夹')"
        :title="t('收藏夹')"
        @click="toggleQuick('bookmarks')"
      ><ShellIcon name="bookmarks" /></button>
      <span
        v-if="downloadCompletionName"
        class="download-completion-notice"
        role="status"
        :title="downloadCompletionName"
      ><ShellIcon name="check" /><span>{{ t('下载已完成 ·') }} {{ downloadCompletionName }}</span></span>
      <button
        v-if="historyButtonVisible"
        ref="historyRoot"
        type="button"
        class="icon-button history-button"
        :aria-expanded="quickOpen && quickView === 'history'"
        aria-haspopup="dialog"
        :aria-label="t('历史记录')"
        :title="t('历史记录 (Ctrl+H)')"
        @click="toggleQuick('history')"
      ><ShellIcon name="history" /></button>
      <button
        v-if="downloadsButtonVisible"
        ref="downloadsRoot"
        type="button"
        class="icon-button downloads-button"
        :aria-expanded="quickOpen && quickView === 'downloads'"
        aria-haspopup="dialog"
        :aria-label="t('下载')"
        :aria-description="downloadToolbarDescription"
        :title="downloadToolbarDescription ?? t('下载')"
        @click="toggleQuick('downloads')"
      >
        <ShellIcon name="download" />
        <span
          v-if="downloadToolbar.active"
          class="download-progress-ring"
          :class="{ 'is-indeterminate': downloadToolbar.percent === null && !downloadToolbar.paused }"
          :style="{ '--download-percent': String(downloadToolbar.percent ?? 24) + '%' }"
          aria-hidden="true"
        />
        <span v-if="downloadToolbar.completed" class="download-complete-badge" aria-hidden="true">
          <ShellIcon name="check" />
        </span>
      </button>
      <button v-if="extension?.enabled" type="button" class="icon-button extension-action-button"
        :aria-label="t('Violentmonkey 脚本管理')" :title="extensionActionTitle"
        :class="{ 'is-action-disabled': extension.action && !extension.action.isEnabled }"
        @click="openViolentmonkey">
        <img v-if="extensionActionIcon" :src="extensionActionIcon" alt="" width="18" height="18" />
        <ShellIcon v-else name="puzzle" />
        <!-- chrome.action 的徽标：脚本计数，或「本页被排除」之类的短标记。
             背景色与文字都来自扩展，不要在这里写死。 -->
        <span
          v-if="extensionBadgeText"
          class="extension-action-badge"
          :style="{ backgroundColor: extensionBadgeColor }"
          aria-hidden="true"
        >{{ extensionBadgeText }}</span>
      </button>
      <!-- 引擎按钮：与齿轮同一尺寸/同一套 hover，图标表示当前引擎，点击展开飞窗。
           内部页禁用（灰）而不是隐藏——隐藏会让工具栏宽度随标签来回变。 -->
      <button
        ref="engineRoot"
        type="button"
        class="icon-button engine-button"
        :class="[active ? `engine-${active.engine}` : '', { 'engine-switching': Boolean(active?.pendingEngine) }]"
        :disabled="!engineSwitchable"
        :aria-expanded="enginePanelOpen"
        aria-haspopup="dialog"
        :aria-busy="Boolean(active?.pendingEngine)"
        :aria-label="engineSwitchable ? t('引擎设置') : t('新标签页没有可切换的站点引擎')"
        :title="engineTitle"
        @click="toggleEnginePanel"
      >
        <span class="engine-mark" :class="active?.pinnedEngine && active.pinnedEngine !== active.engine ? 'overridden' : (active?.engine ?? 'ppapi')" aria-hidden="true">
          <ShellIcon :name="active?.engine === 'ruffle' ? 'ruffle' : 'flash'" />
        </span>
      </button>
      <button
        ref="gearRoot"
        type="button"
        class="icon-button gear-button"
        :aria-expanded="quickOpen && quickView === 'settings'"
        aria-haspopup="dialog"
        :aria-label="t('快捷设置')"
        :title="t('快捷设置')"
        @click="toggleQuick('settings')"
      ><ShellIcon name="gear" /></button>
    </form>
    <!--
      收藏夹横条（工具栏下面那第三行）：内容 = 「收藏夹栏」根下的一层。
      右键是原生菜单（`bookmark-bar-menu`）：横条自己的显示开关必须有除了设置页之外的入口。
      空的时候照 Edge 留一行提示条，而不是像 Chrome 那样整条消失（产品裁决见
      docs/reports/2026-11-26-bookmarks-store.md §1）。
    -->
    <div
      v-if="barVisible"
      ref="barEl"
      class="bookmark-bar"
      role="toolbar"
      :aria-label="t('收藏夹栏')"
      @contextmenu.prevent="run({ type: 'bookmark-bar-menu' })"
    >
      <template v-if="barItems.length > 0">
        <button
          v-for="(item, index) in barItems"
          :key="item.id"
          type="button"
          class="bar-item"
          :class="{ folder: item.kind === 'folder', clipped: index >= barClippedFrom }"
          :title="item.kind === 'folder' ? t('打开文件夹：{0}', item.title) : (item.url ?? item.title)"
          :aria-hidden="index >= barClippedFrom"
          :tabindex="index >= barClippedFrom ? -1 : 0"
          @click="item.kind === 'folder' ? openBarFolderMenu(item, $event) : openBarItem(item)"
        >
          <span class="bar-icon" aria-hidden="true">
            <img v-if="faviconOf(item.url)" class="favicon" :src="faviconOf(item.url)" alt="">
            <ShellIcon v-else :name="item.kind === 'folder' ? 'folder' : 'page'" />
          </span>
          <span class="bar-label">{{ item.title }}</span>
        </button>
        <!-- 放不下的项：这里不自己画菜单，直接打开收藏夹面板（那里是完整的树）。 -->
        <button
          v-if="barClippedFrom < barItems.length"
          type="button"
          class="bar-item bar-overflow"
          :title="t('其余收藏夹')"
          :aria-label="t('其余收藏夹')"
          @click="openQuick('bookmarks')"
        ><span class="bar-more" aria-hidden="true">»</span></button>
      </template>
      <p v-else class="bar-hint">
        <span>{{ t('把常用网址收藏到这里，随时一键打开。') }}</span>
        <button type="button" class="bar-hint-action" @click="run({ type: 'open-favorites' })">{{ t('立即管理收藏夹') }}</button>
      </p>
    </div>
    <!--
      崩溃恢复气泡（Chrome 的「恢复页面」警示对话框）不在这里画：它由叠加层视图显示，
      锚在工具栏最右那颗按钮下方——外壳 DOM 会被页面 WebContentsView 压住，气泡伸进页面区
      就看不见。见 docs/reports/2026-11-26-session-bubble.md。
    -->
  </header>  <p class="sr-only" role="status">{{ toast }}</p>
  <main v-if="active?.error" class="page-error" aria-labelledby="page-error-title">
    <div>
      <ShellIcon name="error" />
      <h1 id="page-error-title">{{ t(active.error) }}</h1>
      <button type="button" class="page-retry" @click="run({ type: 'reload' })">{{ t('重试') }}</button>
    </div>
  </main>
</template>

<style>
:root {
  font: var(--size-body)/1.4 var(--shell-font);
  color: var(--text-primary);
  background: var(--surface-page);
}

* { box-sizing: border-box; }
body { margin: 0; }
button, input { font: inherit; color: inherit; }
button { border: 0; background: transparent; }
button:not(:disabled) { cursor: pointer; }
/*
 * 外壳 chrome 里的按钮用**默认箭头**，不用手型（2026-11-26 反馈）。
 *
 * 理由：这些控件悬停时已经有底色变化，"可点"这件事由样式承担；手型是网页链接的约定，
 * 出现在标签页的 + / × 和横条项上反而像网页元素。Chromium 的 Views 控件同样不用手型。
 */
.shell button { cursor: default; }
button:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: 1px; }

.titlebar {
  display: flex;
  /*
   * 标签栏**不再留底部内距**：标签的底脚要一直连到工具栏，中间不能断开。
   *
   * 2026-12-06 第一版给了 `padding-block-end: 5px` 想把标签顶到留白 4 的位置，
   * 副作用是标签在 y=35 就结束、工具栏从 40 开始，中间那 5px 露出标签栏底色 ——
   * 选中标签的白色因此被切断，看上去像"下方开了个口"。
   *
   * 正确做法（Edge 实测）：标签栏整条 0..40 都归标签，标签本体 4..35、**底脚 35..40**
   * 接着白色一路铺到工具栏。所以底部不留内距，改由 `.tab` 自己在下方多画 5px 的脚。
   */
  align-items: center;
  height: var(--tab-bar-height);
  padding-inline: 0 calc(100vw - env(titlebar-area-width, calc(100vw - 144px)) + 36px);
  /*
   * 底色取**标签栏专用**的那一档（2026-12-06），不用 `--surface-window`：
   * Edge 的标签栏底比窗口外框亮一档，标签（纯白）与它差 11，那圈窄留白才读得出
   * "嵌在条里"。窗口外框底色另有用途（标题栏右侧窗口按钮区），不跟着变。
   */
  background: var(--surface-tab-strip, var(--surface-window));
  -webkit-app-region: drag;
  user-select: none;
}

/*
 * 标签条容器**不留左右内距**。
 *
 * 出处：Chromium 里 `+` 是 `tab_strip_view` 的**直接兄弟节点**，两者装在同一个
 * `FlexLayout` 里、不设任何间隙（`horizontal_tab_strip_region_view.cc:773,800`），
 * 所以 `+` 的盒子左缘就是最后一个标签的盒子右缘；第一个标签的盒子 x = 0
 * （`unpinned_tab_container_view_layout.cc:183` 的 `int x = collection.leading_padding`）。
 *
 * 原来这里写 `padding-inline: var(--tab-foot)`（12），那是给"选中态轮廓外扩 12"留的位置。
 * 2026-12-06 把轮廓收回盒内之后（Chromium 的 `tab_left = left + extension` 本来就画在盒内），
 * 这 12 就变成了纯空白：左边多一截、`+` 也离标签远了一截。
 */
.tabs {
  display: flex;
  /*
   * 撑满标签栏整条高度（40），让标签**贴底**对齐、并把自己向下延伸到底边。
   *
   * 为什么不是 `align-self: end` + 固定高：那样 `.tabs` 只有标签本体那么高（31），
   * 下面 5px 会露标题栏底色，选中标签的白色被切断（2026-12-06 用户反馈
   * "下方开口非常奇怪，根本没开到工具栏那里"）。Edge 的标签白色是一路铺到工具栏的。
   */
  align-self: stretch;
  align-items: flex-end;
  min-width: 0;
  width: max-content;
  overflow-x: auto;
  scrollbar-width: none;
  -webkit-app-region: no-drag;
}

.tab {
  position: relative;
  isolation: isolate;
  display: flex;
  align-items: center;
  flex: 0 1 var(--tab-width);
  min-width: var(--tab-min-width);
  width: var(--tab-width);
  /*
   * 高度 = 本体 31 + 底脚 5 = 36，再由 `.tabs` 的 `align-items: flex-end` 贴到标签栏
   * 底边。上沿因此落在 40 − 36 = **4**，与 Edge 的"顶边留白 4"一致。
   *
   * 底脚这 5 是标签自己的（不是标签栏底色）：`.tab.selected::after` 的 clip-path 从
   * 100% 处收弧，那段弧正好落在这里，白色因此**连续不断**地接到工具栏。
   */
  height: calc(var(--tab-height) + var(--tab-strip-pad-bottom));
  /*
   * 左右内距 = Chromium 的 `GetContentsInsets()` 水平值 20（底角 12 + `TAB_HORIZONTAL_PADDING` 8）。
   *
   * 这个值必须 > 压盖 18，否则标签自己的内容（关闭按钮）会钻到右邻身下被盖住。
   * 原来写的是 `padding-inline-end: var(--space-xs)`（4），压盖一加就实测被盖 13.33 px。
   * 现在改成左右各 20，关闭按钮贴 `padding box` 右缘，距离盒子右缘还有 20 > 18 的余量。
   */
  padding-inline: var(--tab-inset);
  border: var(--shell-stroke) solid transparent;
  border-bottom: 0;
  border-radius: var(--tab-radius) var(--tab-radius) 0 0;
  color: var(--text-secondary);
  font-size: var(--size-caption);
}

/*
 * 压盖：把每个标签（第一个除外）左移 18，于是相邻标签的**步进** = 256 − 18 = 238。
 *
 * 盒子宽度一点没变 —— 变的是间距。两个 12 宽的底脚在 6 宽的缺口里咬合（见
 * `tokens.css` 的 `--tab-overlap`），底边因此连成一条线，选中态的外扩轮廓也正好
 * 盖住左右各 6。
 *
 * 为什么不改 `--tab-width` 而是加负外边距：`--tab-width` 同时是**盒宽**，画脚的
 * `--tab-foot`（12）与 `calc(100% - …)` 都按盒子算；改窄会让脚缩、顶部圆弧错位。
 * Chromium 也是分开的：`GetStandardWidth()` 给盒宽、`GetTabOverlap()` 给步进。
 */
.tab + .tab { margin-inline-start: calc(-1 * var(--tab-overlap)); }

/*
 * 标签之间的小竖线：选中/悬停时让位（Edge、Chrome 同款处理）。
 *
 * 位置跟压盖走：这条线是**本标签的 leading separator**，Chromium 把它画在标签框
 * 内、x = 底角(12) − 右留白(2) − 线宽(2) = 8（`horizontal_tab_style_views.cc:492`
 * 的 `GetSeparatorBounds`）。压盖之后本标签的左缘正好压在左邻的右底脚上，所以
 * 8 这个内缩值把线送进两个底脚咬合的那 6 宽缺口中央 —— 视觉上就是"分界"，而不是
 * 贴在某个盒子的边上。
 *
 * 不能再用 `left: -0.5px`：那是"两盒相切"时代的写法，压盖之后它会跑到左邻身上去。
 */
.tab-separator {
  position: absolute;
  left: var(--tab-separator-inset);
  top: 50%;
  translate: 0 -50%;
  width: 1px;
  height: 16px;
  /* 比 --stroke-divider（Fluent stroke2）深一档：直接用它几乎看不见 */
  background: color-mix(in srgb, var(--text-primary) 30%, transparent);
  pointer-events: none;
}
.tab.selected .tab-separator,
.tab:hover .tab-separator,
.tab.selected + .tab .tab-separator,
.tab:hover + .tab .tab-separator { opacity: 0; }
/*
 * 拖动中的标签：浮在其他标签之上（选中态是 z-index 1），并且**不参与位移过渡**——
 * 它的 transform 每帧跟着指针改，带过渡就会拖尾。
 */
.tab.dragging {
  z-index: 3;
  opacity: .95;
  transition: none;
  box-shadow: 0 2px 8px rgb(0 0 0 / 18%);
}
/* 被拖项两侧的分隔线让位（Chrome 同款）。 */
.tab.dragging .tab-separator,
.tab.dragging + .tab .tab-separator { opacity: 0; }
/*
 * 松手那一帧的提交：DOM 重排与 transform 清零必须同帧且无过渡。
 * 有过渡会先把 transform 从 ±标签宽补到 0，而布局已经跳过去了 —— 视觉上是先回弹再前进。
 */
.tabs.is-motionless .tab { transition: none; }
.tab.selected {
  z-index: 1;
  color: inherit;
  background: transparent;
}

/* 底部曲线在工具栏上沿水平收尾。两层共用端点，描边沿底角渐隐。 */
.tab.selected::before,
.tab.selected::after,
.tab:hover::after {
  --inset: 0px;
  --side: calc(var(--tab-foot) + var(--inset));
  --foot-start: calc(100% - var(--tab-foot));
  /* 用三次贝塞尔曲线近似四分之一圆。 */
  --foot-control: calc(var(--tab-foot) * .5523);
  --top-radius: calc(var(--tab-radius) - var(--inset));
  --top-join: calc(var(--tab-foot) + var(--tab-radius));

  position: absolute;
  z-index: -1;
  inset: 0;
  pointer-events: none;
  background: var(--tab-outline, var(--stroke-divider));
  content: "";
  clip-path: shape(
    from 0 100%,
    curve to var(--side) var(--foot-start) with
      var(--foot-control) 100% / var(--side) calc(var(--foot-start) + var(--foot-control)),
    line to var(--side) var(--tab-radius),
    arc to var(--top-join) var(--inset) of var(--top-radius) cw,
    hline to calc(100% - var(--top-join)),
    arc to calc(100% - var(--side)) var(--tab-radius) of var(--top-radius) cw,
    line to calc(100% - var(--side)) var(--foot-start),
    curve to 100% 100% with
      calc(100% - var(--side)) calc(var(--foot-start) + var(--foot-control)) / calc(100% - var(--foot-control)) 100%,
    close
  );
}

/*
 * 未选中标签的悬停面：与 `+` / 标签搜索同一条道理 —— 它坐在**标签栏**上，
 * 所以用标签栏那一族的 hover（`Background3Hover`），不是工具栏那一族的 `--surface-hover`。
 *
 * 修复前这里是 `--surface-hover`，浅色下恰好等于标签栏底色 `#f5f5f5`：鼠标扫过未选中标签
 * 什么都不会发生（2026-12-06 用户反馈 `+` 那次一并查出来的第三处）。
 */
.tab:not(.selected):hover::after { background: var(--surface-tab-strip-hover, var(--surface-hover)); }

.tab.selected::after {
  /* 非整数缩放时保留约一个物理像素的描边。 */
  --inset: var(--shell-stroke);
  background: var(--surface-toolbar);
}

/* 1.25x（125% 缩放）：1 CSS px = 1.25 物理像素 → 取 0.8px = 1 物理像素 */
@media (min-resolution: 1.25dppx) and (max-resolution: 1.4999dppx) {
  .tab.selected::after { --inset: 0.8px; }
}
/* 1.5x（150% 缩放，最常见）：1 CSS px = 1.5 物理像素 → 取 0.6667px = 1 物理像素 */
@media (min-resolution: 1.5dppx) and (max-resolution: 1.7499dppx) {
  .tab.selected::after { --inset: 0.6667px; }
}
/* 1.75x（175% 缩放）：1 CSS px = 1.75 物理像素 → 取 0.5714px = 1 物理像素 */
@media (min-resolution: 1.75dppx) and (max-resolution: 1.9999dppx) {
  .tab.selected::after { --inset: 0.5714px; }
}

/*
 * 标签的键盘焦点环：**画在标签上、向内收**，不画在里面的 `.tab-title` 按钮上。
 *
 * 为什么（2026-12-06，用户报告"打开 DevTools 后标签页多两条浅紫色竖条"）：
 * `.tab-title` 撑满整个标签高度（`height: 100%`），而它的父级 `.tabs` 是
 * `overflow-x: auto` 的滚动口——环只向上外扩 1px，纵向被滚动口裁掉，左右两条竖边就只剩
 * 上下各一小截，看着像凭空多出两道紫竖条。全站的 `button:focus-visible`
 * （`outline-offset: 1px`，画在控件外侧）对"贴着裁剪边界的高按钮"本来就不成立。
 *
 * 改成 Chrome 对标签的表达（`Tab::SetFocusBehavior(ACCESSIBLE_ONLY)` + FocusRing 按
 * `TabStyle::kHighlight` 路径画）：环跟随标签自身的圆角轮廓、向内 2px，天然落在滚动口内。
 * 这也让环的形状和选中态轮廓（`.tab.selected::before`）保持同一套轮廓。
 *
 * 只改焦点环的形状，不动"鼠标不该出环"这条：`pointerdown` 不抢焦点见 `keepFocusOffTabs()`，
 * 所以鼠标点标签仍然没有环，Tab 到标签仍然有环（a11y 不退化）。
 */
.tab-title:focus-visible { outline: none; }
.tab:has(.tab-title:focus-visible) {
  outline: 2px solid var(--stroke-focus-ring);
  outline-offset: -2px;
}

.tab-title {
  display: flex;
  align-items: center;
  /*
   * 图标与标题的间距**不再挂在这里**：favicon 已经搬到 `.tab-lead`（`.tab-title` 的兄弟），
   * 所以 `.tab-title` 里现在只有标题文字和「保持活跃」小圆点。间距由 `.tab-lead` 的
   * `margin-inline-end` 承担，视觉结果与 Chromium 的 `TAB_PRE_TITLE_PADDING` = 8
   * （「图标右缘 → 标题左缘」，`tab.cc:612` 的 `after_favicon`）相同 ——
   * 但**必须落在 `.tab-lead` 上**：音量按钮要插在图标右边，它得继承这份间距。
   */
  gap: var(--space-s);
  flex: 1;
  min-width: 0;
  height: 100%;
  text-align: start;
  /*
   * 水平内距不再在这里给：左右各 20 的外框内距已经由 `.tab` 的 `padding-inline` 提供，
   * 也就是 Chromium 的 `GetContentsInsets()`（底角 12 + 8）。这里再加一层会让内容
   * 右移，关闭按钮离盒子边缘超过 20 —— 那就跟压盖 18 的对齐关系脱节了。
   */
  padding: 0;
  border-radius: var(--tab-radius) 0 0 0;
}

/*
 * 图标槽：16px 的站点图标 + 右侧 8px 间距（Chromium 的 `TAB_PRE_TITLE_PADDING`）。
 *
 * 为什么要单独一层、而不是让 `.tab` 直接用 `gap`：`.tab` 的内距是**精确对齐**
 * `GetContentsInsets()` 的结果（20），且 20 必须 > 压盖 18，否则关闭按钮会被右邻盖住
 * （见 `tokens.css` 的 `--tab-inset`）。给 `.tab` 加 `gap` 会让关闭按钮整体左移 8，
 * 把这套对齐关系全部带偏；而把间距挂在图标槽上，"图标 → 音量 → 标题"三段各按需取用，
 * 关闭按钮的位置一点不动。
 */
.tab-lead {
  display: flex;
  align-items: center;
  flex: none;
  width: 16px;
  height: 16px;
  margin-inline-end: var(--space-s);
}

/*
 * 选中态**不加粗**：Chrome/Edge 的标签只靠文字颜色与描边区分选中，字重一律 regular。
 * 这里原来写了 `font-weight: 600`，但 Windows 的微软雅黑没有 Semibold 字面
 * （本机只有 msyh.ttc/Light、msyh.ttc/Regular、msyhbd.ttc/Bold），CSS 对 600 会向上取到
 * Bold 700，12px 中文直接糊成一片——"标签栏不如 Chrome 清晰"的主因就在这一行。
 */
.tab-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.site-icon { color: var(--text-secondary); }
/* 站点图标：Chromium 的标签图标是 16px、2px 圆角（站点自己就是方形的位图也收个角）。 */
.favicon { flex: none; width: 16px; height: 16px; border-radius: 2px; object-fit: contain; }
/*
 * 加载转圈（Chromium 的 MD spinner 端口，`ui/gfx/paint_throbber.cc`）：
 * - 弧长在 667ms 内从 0 伸到 **270°**，再缩回去（两次关键帧 = 1333ms 一轮）；
 * - 同时整体 1568ms 转一圈；
 * - 描边 2dp（`kLoadingAnimationStrokeWidthDp`，在 50 的 viewBox 里是 6.25）；
 * - 缓动 `cubic-bezier(.4, 0, .2, 1)`（Chromium 的 `FAST_OUT_SLOW_IN`）。
 * 周长 2πr = 125.7，270° ≈ 94。
 */
.throbber { flex: none; width: 16px; height: 16px; }
.throbber-arc {
  fill: none;
  stroke: currentColor;
  stroke-width: 6.25;
  stroke-linecap: round;
  stroke-dasharray: 1 155;
  transform-origin: 50% 50%;
  animation: throbber-rotate 1568ms linear infinite, throbber-dash 1333ms cubic-bezier(.4, 0, .2, 1) infinite;
}
@keyframes throbber-rotate { to { transform: rotate(360deg); } }
@keyframes throbber-dash {
  0% { stroke-dasharray: 1 155; stroke-dashoffset: 0; }
  50% { stroke-dasharray: 94 155; stroke-dashoffset: -33; }
  100% { stroke-dasharray: 94 155; stroke-dashoffset: -125; }
}
/* 减少动态：静止的 3/4 弧（不留一个转个不停的圈）。 */
@media (prefers-reduced-motion: reduce) {
  .throbber-arc { animation: none; stroke-dasharray: 94 32; }
  .engine-button.engine-switching .engine-mark { animation: none; opacity: 0.6; }
}
.settings-icon { display: inline-flex; align-items: center; }
.settings-icon .shell-icon { width: 14px; height: 14px; }
.tab.selected .site-icon { color: var(--brand-stroke); }
.tab.crashed .site-icon { color: var(--text-error); }

@media (prefers-reduced-motion: no-preference) {
  /* 位移过渡只给 `transform`：拖动让位与松手归位都走它（Chromium 的 200ms + EASE_OUT）。 */
  .tab {
    transition:
      background-color var(--motion-fast) ease,
      transform var(--motion-tab-move) var(--ease-tab-move);
  }
  .icon-button { transition: background-color var(--motion-fast) ease; }
  .address-bar { transition: border-color var(--motion-normal) ease; }
}

.icon-button {
  display: grid;
  place-items: center;
  flex: none;
  /* Chromium 的 `TOOLBAR_BUTTON_HEIGHT` = 34（触摸 48）。原来 32，看着比 Chrome 小一号。 */
  width: var(--toolbar-button-size);
  height: var(--toolbar-button-size);
  padding: 0;
  border-radius: var(--button-radius);
  color: var(--text-secondary);
  -webkit-app-region: no-drag;
}

.icon-button:hover:not(:disabled) { color: inherit; background: var(--surface-hover); }
/*
 * 标签栏上的图标按钮（`+`）**换一档悬停面**，不能用 `--surface-hover`。
 *
 * 2026-12-06 用户反馈「新建标签页的 + 号，悬浮没有悬浮样式」。不是没有 `:hover` 规则，
 * 是那条规则画的底色**与它身后的标签栏同色**：`--surface-hover`（`Background1Hover`）
 * 浅色 `#f5f5f5`，标签栏底 `--surface-tab-strip`（`Background3`）也是 `#f5f5f5`
 * —— 悬停时确实画了一层底，但那层底与背景完全同色。深色下两者是 `#3d3d3d` / `#141414`，
 * 差得出来，所以这是**浅色独有的**缺陷，只截深色图看不出来。
 *
 * 修法不是"随便调深一档"，而是把底面关系写对：悬停面取**它所在底面那一族的** hover，
 * 即 `Background3Hover`（浅色 `#ebebeb` 比 `#f5f5f5` 深，深色 `#292929` 比 `#141414` 亮）。
 *
 * 为什么只写这两颗、不写 `.titlebar .icon-button`：标签**里面**的 × 与音量按钮虽然也在
 * `.titlebar` 下，但它们坐在**标签自己**的面上（选中是白、未选中悬停是 `#ebebeb`），
 * 该用 `Background1Hover` 那一族。用后代选择器会连它们一起改错。
 *
 * 判据是像素的，不是计算样式的（修复前 `getComputedStyle` 同样返回 `#f5f5f5`，
 * 看上去"有样式"）。见 `docs/reports/2026-12-06-tab-strip-hover.md`。
 */
.add-tab:hover:not(:disabled) { background: var(--surface-tab-strip-hover, var(--surface-hover)); }
.icon-button:disabled { color: var(--text-disabled); }
/* 齿轮：打开时保持按下色，与飞窗形成「同一块」的视觉延续。 */
.gear-button { margin-inline-start: 2px; }
.gear-button[aria-expanded='true'] { color: var(--text-primary); background: var(--surface-pressed); }
.downloads-button { position: relative; }
.downloads-button[aria-expanded='true'] { color: var(--text-primary); background: var(--surface-pressed); }
.download-progress-ring {
  position: absolute;
  inset: 4px;
  border-radius: 50%;
  pointer-events: none;
  background: conic-gradient(var(--accent-strong) var(--download-percent), var(--stroke-divider) 0);
  mask: radial-gradient(farthest-side, transparent calc(100% - 2px), #000 0);
}
@media (prefers-reduced-motion: no-preference) {
  .download-progress-ring.is-indeterminate { animation: download-ring-turn 1s linear infinite; }
}
@keyframes download-ring-turn {
  to { transform: rotate(1turn); }
}
.extension-action-button {
  position: relative;
}

.extension-action-badge {
  position: absolute;
  top: 1px;
  right: 1px;
  min-width: 11px;
  height: 11px;
  padding: 0 2px;
  border-radius: 6px;
  /* 角标可能压在深色图标上，用描边保证可读性。 */
  box-shadow: 0 0 0 1px var(--toolbar-bg, rgb(0 0 0 / 12%));
  color: #fff;
  font-size: 8px;
  font-weight: 600;
  line-height: 11px;
  text-align: center;
  pointer-events: none;
}

.extension-action-button.is-action-disabled {
  /* chrome.action.disable() 的语义是「本页不可用」，用降透明表达，不隐藏。 */
  opacity: 0.45;
}

.download-complete-badge {
  position: absolute;
  inset-inline-end: 2px;
  inset-block-end: 2px;
  display: grid;
  place-items: center;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--surface-success-solid);
  color: var(--text-on-success-solid);
  pointer-events: none;
}
.download-complete-badge svg { width: 9px; height: 9px; }
.download-completion-notice {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: min(28vw, 180px);
  padding: 3px 7px;
  border-radius: var(--button-radius);
  background: var(--surface-hover);
  color: var(--text-primary);
  font-size: 12px;
}
.download-completion-notice svg { flex: none; width: 13px; height: 13px; }
.download-completion-notice span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 关闭按钮常驻：不做 hover/选中才淡入，位置在布局里本来就占着，视觉上不再让位。 */
.close-tab { width: var(--close-button-size); height: var(--close-button-size); }

/*
 * 固定标签（架构 §3「标签操作」）：只留站点图标，排在最左，没有关闭按钮。
 *
 * 图标要落在**可见主体**的正中，不能落在内容盒里：固定标签盒宽 44，左右内距各 20
 * （`--tab-inset`，那是给标题和关闭按钮留的，固定标签两者都没有），内容盒只剩 2 宽；
 * 16 宽的图标槽从内容盒左缘往右溢。2026-12-07 真实应用实测：图标占
 * 20.67..36.67 —— 中心 28.67 比盒中心 22 偏右 6.67，右缘越过可见主体 4.67
 * （可见主体 = 盒子两侧各收掉 12 的底脚，12..32，见 `.tab.selected::after` 的 clip-path），
 * 还压进右邻标签的盒子（压盖 18 → 右邻左缘 26）10.67。用户看到的就是
 * 「favicon 偏右、跑出了标签页」。
 *
 * 所以固定标签把左右内距清零，改由 `justify-content: center` 在盒内居中：图标落在
 * 14..30，中心 22，两侧各留 2。Chromium 的固定标签同样没有文字内距，图标按
 * `TabStyle::GetPinnedWidth()` 的窄盒居中。根因与量到的数字见
 * `docs/reports/2026-12-07-pinned-tab-icon.md`。
 */
.tab.pinned {
  flex: 0 0 auto;
  min-width: 0;
  width: 44px;
  padding-inline: 0;
  justify-content: center;
}
/* 图标槽的「图标 → 标题」8px 在这里没有意义（固定标签没有标题），留着会把居中带偏 4。 */
.tab.pinned .tab-lead { margin-inline-end: 0; }
/*
 * 标题按钮**留在流里**（它是固定标签唯一的键盘焦点目标，不能 `display: none`），
 * 但宽度归零：`flex: 1` 会吃掉居中剩下的空间，把图标又顶回左边去。
 */
.tab.pinned .tab-title {
  flex: none;
  width: 0;
  padding: 0;
  justify-content: center;
  border-radius: calc(var(--tab-radius) - var(--inset));
}
/*
 * 固定标签只有 44 宽、右侧还要被右邻压掉 18（`--tab-overlap`），
 * 实际可交互宽度只剩 26 —— 塞不下「favicon + 音量」两件 16px 的东西
 * （2026-12-06 真实应用实测：第二个图标的中心点会被右邻标签接住）。
 * 所以这里改成**顶替**：有音频活动时 favicon 让位，同一时刻只画一个图标。
 * 这也是 Chromium 在窄标签上的做法（`TabAlertIndicatorButton` 覆盖图标区域）。
 *
 * 对齐（2026-12-07 复核）：顶替态只剩音量按钮一个在流里的元素，`.tab` 已经
 * `justify-content: center`，它自然落在 14..30、与图标同位，不需要再单独居中。
 */
.tab.pinned .tab-audio { margin-inline-end: 0; }
.tab.pinned:has(.tab-audio) .tab-lead { display: none; }
.tab.pinned:has(.tab-audio) .tab-title { display: none; }
/*
 * 「保持活跃」小圆点在固定标签上改挂图标右下角：标题已被压成 0 宽，留在流里它会
 * 画到标题的左缘（30..36），大半个圆点在可见主体（12..32）之外。
 * 绝对定位相对 `.tab` 解析（`.tab-title` 不是定位祖先），`inset-inline-end: 12px` +
 * `inset-block-end: 10px` 把它放到可见主体的右下角（实测 25.33..31.33 × 20..26），
 * 正好压在图标的右下角上，像一枚角标。
 */
.tab.pinned .awake-mark { position: absolute; inset-inline-end: 12px; inset-block-end: 10px; }

/* 保持活跃标记：一个小圆点，不抢标题长度。 */
.awake-mark { width: 6px; height: 6px; border-radius: 50%; background: var(--engine-accent); opacity: .75; flex: none; }
/* 已休眠：标题弱化，点击即唤醒。 */
.tab.sleeping .tab-label { opacity: .55; }

/*
 * 音量按钮：16px 的图形 + 命中区靠 20×20 的外扩补足（16px 的点击目标太小）。
 *
 * 位置在 `.tab-lead` 之后、`.tab-title` 之前，`margin-inline-end` 8 让「音量 → 标题」
 * 与「favicon → 标题」同为 `TAB_PRE_TITLE_PADDING`。
 *
 * 不用全局 `button:focus-visible`（`outline-offset: 1px`，画在控件外侧）：`.tabs` 是
 * `overflow-x: auto` 的滚动口，外扩的环会越过上下边界被裁成两截 —— 与 2026-12-06
 * 标签焦点环那次的坑同源。所以这里向内收。
 */
.tab-audio {
  display: grid;
  place-items: center;
  flex: none;
  width: 16px;
  height: 16px;
  margin-inline-end: var(--space-s);
  padding: 0;
  border-radius: 3px;
  color: var(--text-secondary);
  /* 命中区外扩 2px：视觉仍是 16，可点范围 20。 */
  outline-offset: -2px;
}
.tab-audio:hover { color: var(--text-primary); background: var(--surface-hover); }
.tab-audio:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: -2px; }
.tab-audio svg { width: 16px; height: 16px; }
/* 两段图标常驻、只切显示：避免状态翻转时重建节点导致闪一下。 */
.tab-audio .audio-off { display: none; }
.tab-audio.off .audio-on { display: none; }
.tab-audio.off .audio-off { display: block; }
.tab.selected .tab-audio { color: var(--brand-stroke); }
/* 出声但没静音时悬停 → 预览「点了会静音」（Chrome/Edge 同款暗示）。 */
.tab-audio:not(.off):hover .audio-on { display: none; }
.tab-audio:not(.off):hover .audio-off { display: block; }

.tab:not(.selected) .close-tab:hover {
  color: var(--text-primary);
  background: var(--surface-pressed);
}

.add-tab-slot {
  display: grid;
  align-items: center;
  /*
   * 与标签一样贴标签栏底边（`.tabs` 现在是 `align-self: stretch` + `flex-end`），
   * 槽位高度取标签的完整高度（本体 + 底脚），图标垂直居中后才与关闭按钮同一条线。
   */
  align-self: end;
  margin-block-end: var(--tab-strip-pad-bottom);
  flex: none;
  height: var(--tab-height);
  /*
   * 压进最后一个标签的**右底脚区域**半个脚宽，让可见空隙只有 6。
   *
   * 盒子关系先摆清楚：标签盒宽 256，其中左右各 12 是"底脚"区域（`--tab-foot`）。
   * 底脚在上半截是**空的**（形状在这里向内收成圆弧，见 `.tab.selected::after` 的
   * clip-path），所以把 `+` 的左缘放到盒子右缘 − 6，视觉上不会碰到标签内容。
   *
   * 为什么要压这一下：`.tabs` 右缘 == 最后一个标签的**盒子**右缘，而用户看到的是
   * 标签的**可见主体**右缘（盒子右缘 − 12）。不压的话 + 离主体有 12，看着"不够近"。
   *
   * 实测对照（都以"可见主体右缘"为基准，100% 缩放）：
   *
   * | 项 | Edge 158 | Chrome 158 | 我们（压之前） |
   * | --- | --- | --- | --- |
   * | `+` 字形左缘 → 主体右缘 | 14 | 16 | 18 |
   * | `+` 按钮盒左缘 → 主体右缘 | ~6.5 | ~6.5 | 12 |
   *
   * Edge/Chrome 都是 6.5 左右 —— 也就是两家都从标签盒右缘往里让了约 5.5，和我们
   * "半个脚宽（6）"是同一个量级。所以取 `-6px`。
   *
   * 垂直方向不用管：`.add-tab-slot` 与 `.tab` 都是 `height: var(--tab-height)` +
   * `align-items: center`，实测两侧按钮中心都在 23.83，天然对齐。
   */
  margin-inline-start: calc(-1 * var(--tab-foot) / 2);
  border-block-start: var(--shell-stroke) solid transparent;
}
.add-tab { width: var(--new-tab-button-size); height: var(--new-tab-button-size); }
/* 标签搜索已经没有常驻按钮（见 `quickAnchorFor('tab-search')` 的注释），原来那条
   `margin-inline-start: auto` 是给它在右端让位的，一并删掉，`+` 回到"紧跟最后一个标签"。 */
.tab-group-label {
  display: flex;
  align-items: center;
  flex: none;
  gap: 4px;
  max-width: 148px;
  padding: 0 6px;
  margin: 0 3px 7px;
  height: 24px;
  background: color-mix(in srgb, var(--group-color) 18%, var(--surface-window));
  border: 1px solid var(--group-color);
  border-radius: var(--radius-control);
  color: var(--text-primary);
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.tab-group-label:hover, .tab-group-label.active-group { background: color-mix(in srgb, var(--group-color) 35%, var(--surface-window)); }
.tab-group-label svg { flex: none; width: 12px; height: 12px; transform: rotate(-90deg); }
.tab-group-label svg.expanded { transform: none; }
.tab-group-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tab-group-count { font-variant-numeric: tabular-nums; color: var(--text-secondary); }
.tab-group-line {
  position: absolute; z-index: 2; pointer-events: none;
  inset-inline: 1px; inset-block-end: 0; height: 2px; background: var(--group-color);
}

.glyph {
  position: relative;
  display: inline-block;
  flex: none;
  width: 16px;
  height: 16px;
}
.glyph::before, .glyph::after { position: absolute; content: ""; }
.glyph.plus::before { inset: 7px 2px; background: currentColor; }
.glyph.plus::after { inset: 2px 7px; background: currentColor; }
.glyph.arrow::before { top: 7px; left: 2px; width: 12px; border-top: 1.5px solid; }
.glyph.arrow::after {
  top: 4px;
  left: 2px;
  width: 7px;
  height: 7px;
  border-top: 1.5px solid;
  border-left: 1.5px solid;
  transform: rotate(-45deg);
}
.glyph.forward { transform: rotate(180deg); }
.glyph.page::before { inset: 2px 3px; border: 1.5px solid; border-radius: 2px; }
.glyph.page::after { inset: 6px 5px auto; border-top: 1px solid; }
.glyph.refresh::before { inset: 2px; border: 1.5px solid; border-right-color: transparent; border-radius: 50%; }
.glyph.refresh::after { top: 2px; right: 1px; width: 5px; height: 5px; border-right: 1.5px solid; border-bottom: 1.5px solid; }

.toolbar {
  display: flex;
  align-items: center;
  gap: var(--nav-gap);
  height: var(--toolbar-height);
  /*
   * 水平内距 5（Chromium 的 `TOOLBAR_INTERIOR_MARGIN` 水平值）。
   * 垂直方向不再给 padding：地址栏 / 按钮都是 32、工具栏 40，上下各 4 由居中自然得到
   * （2026-12-06 向 Edge 看齐，Chromium 原来是 34 控件 + 6×2 内距 = 46）。
   */
  padding: 0 5px;
  background: var(--surface-toolbar);
  border-bottom: var(--shell-stroke) solid var(--stroke-divider);
}

/*
 * 收藏夹横条（工具栏下面那第三行）。高度由 `--bookmark-bar-height` 统一，
 * 主进程按同一个常量（`BOOKMARK_BAR_HEIGHT`）让页面视图下移。
 *
 * 放不下的项用 `visibility: hidden` 藏：**布局必须保留**，否则"排出来量一次、藏掉超出的"
 * 那套测量会在第二次收敛时把已藏的项当成宽度 0（见 `measureBar`）。
 */
.bookmark-bar {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  height: var(--bookmark-bar-height);
  padding: 0 var(--space-s);
  background: var(--surface-toolbar);
  border-bottom: var(--shell-stroke) solid var(--stroke-divider);
  overflow: hidden;
}
/*
 * 横条上的收藏项：数值照抄 Chromium 142 的 `BookmarkButtonBase`
 * （`bookmark_button_util.cc` / `chrome_layout_provider.cc`，非触摸档）：
 * - 高度 **28**（`BOOKMARK_BAR_BUTTON_HEIGHT`；横条 34 = 28 + 上下各 3，正好居中）
 * - 左右内距 **6**（`INSETS_BOOKMARKS_BAR_BUTTON` = 全 6）
 * - 图标与文字间距 **6**（`BOOKMARK_BAR_BUTTON_IMAGE_LABEL_PADDING`）
 * - 最大宽度 **150**（`bookmark_button_util.h` 的 `kMaxButtonWidth`，超了标签省略）
 * - 宽度是**内容驱动**的（没有固定值），放不下的项由 overflow 收进「»」
 */
.bar-item {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  max-width: 150px;
  height: 28px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--text-primary);
  -webkit-app-region: no-drag;
}
.bar-item:hover { background: var(--surface-hover); }
.bar-item:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: -1px; }
.bar-item.clipped { visibility: hidden; }
.bar-icon { display: grid; place-items: center; flex: none; color: var(--text-secondary); }
/* 横条上的图标 16px（Chromium 的横条图标列就是 16）。 */
.bar-icon .shell-icon { width: 16px; height: 16px; }
.bar-icon .favicon { width: 16px; height: 16px; }
.bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 「其余收藏」：绝对定位到右端，不参与 flex 排布——它的宽度由测量预留（`BAR_OVERFLOW_RESERVE`）。 */
.bar-overflow {
  position: absolute;
  inset-inline-end: var(--space-xs);
  top: 4px;
  justify-content: center;
  width: 24px;
  padding: 0;
  color: var(--text-secondary);
}
.bar-more { font-size: 14px; line-height: 1; }
/* 空态（Edge 的提示条）：一行灰字 + 一个动作，不占额外高度。 */
.bar-hint {
  display: flex;
  align-items: center;
  gap: var(--space-s);
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
}
.bar-hint-action { padding: 0 4px; border-radius: 4px; font-size: 12px; color: var(--accent); }
.bar-hint-action:hover { text-decoration: underline; }
/*
 * 横条出现时工具栏**不再画自己的下边框**：只有整条 chrome 的最下面一道线，否则
 * 工具栏与横条之间会多出一条分隔线（Edge 实测只有横条底部那条）。宽度保留 1px，
 * 工具栏高度不受影响。
 */
.shell[data-bookmark-bar='true'] .toolbar { border-bottom-color: transparent; }

.address-bar {
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
  /* Chromium 的 `LOCATION_BAR_HEIGHT` = 34（与工具栏按钮同高，垂直居中后上下各 6）。 */
  height: var(--address-height);
  margin-inline-start: var(--space-xs);
  padding: 0 var(--space-m);
  border: var(--shell-stroke) solid var(--stroke-control);
  border-radius: var(--address-radius);
  background: var(--surface-toolbar);
}
.address-bar:focus-within {
  background: var(--surface-toolbar);
  border-color: var(--brand-stroke);
  box-shadow: inset 0 0 0 1px var(--brand-stroke);
}
.address-bar input { flex: 1; width: 0; padding: 0; border: 0; outline: none; background: transparent; }
.address-bar input::placeholder { color: var(--text-secondary); opacity: 1; }
/* 收藏夹星标（地址栏内部右端）：24×24，不做成工具栏图标按钮——它在圆角地址栏里面，
   尺寸与内边距跟着输入框走（Chromium 的 StarView 同样在 location bar 内）。 */
.bookmark-star {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  margin-inline-end: -6px;
  padding: 0;
  border-radius: 5px;
  color: var(--text-secondary);
  -webkit-app-region: no-drag;
}
.bookmark-star:hover { color: var(--text-primary); background: var(--surface-hover); }
.bookmark-star[aria-expanded='true'] { color: var(--text-primary); background: var(--surface-pressed); }
/* 已收藏：实心 + 强调色（Chromium 的 kStarActiveChromeRefreshIcon 同一语义）。 */
.bookmark-star.bookmarked, .bookmark-star.bookmarked:hover { color: var(--accent); }
.bookmark-star:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: -1px; }
.bookmark-star .shell-icon { width: 15px; height: 15px; }
/* 页面缩放百分比（Chromium 的 zoom chip）：与星标同一套内联尺寸，只在非 100% 时出现。
   等宽数字（tabular-nums）避免 110% → 125% 时地址栏内容左右跳。 */
.zoom-chip {
  display: grid;
  place-items: center;
  flex: none;
  height: 24px;
  padding: 0 6px;
  border-radius: 5px;
  color: var(--text-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  -webkit-app-region: no-drag;
}
.zoom-chip:hover { color: var(--text-primary); background: var(--surface-hover); }
.zoom-chip:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: -1px; }
/* 收藏夹按钮：与引擎/齿轮同一套 32×32 图标按钮，排在地址栏右侧第一个。 */
.bookmarks-button { margin-inline-start: 2px; }
.bookmarks-button[aria-expanded='true'] { color: var(--text-primary); background: var(--surface-pressed); }
.history-button[aria-expanded='true'] {
  color: var(--accent-strong);
  background: var(--surface-selected);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 16%, transparent);
}
/* 引擎按钮：与齿轮同一个 `.icon-button` 尺寸（32×32），图标表示当前引擎。
   之前是"胶囊（内联开关）+ 下箭头"两块拼起来的，跟其它图标按钮不同尺寸/不同形状。 */
.engine-button { margin-inline-start: 2px; }
.engine-button[aria-expanded='true'] { color: var(--text-primary); background: var(--surface-pressed); }
.engine-button:disabled { color: var(--text-disabled); cursor: default; }
.engine-mark { width: 16px; height: 16px; flex: none; display: grid; place-items: center; }
.engine-mark .shell-icon { width: 16px; height: 16px; }
.engine-mark.ppapi { color: var(--engine-flash); }
.engine-mark.ruffle { color: var(--engine-ruffle); }
.engine-mark.overridden { color: var(--engine-override); }
/* 禁用态整颗变灰：图标颜色必须一起压掉，否则"灰按钮 + 彩色图标"看起来还能点。 */
.engine-button:disabled .engine-mark { color: var(--text-disabled); }
/* 切换中：候选页已经在窗口里加载，这颗按钮只负责"我收到了"——呼吸而不是转圈，
   工具栏里塞 spinner 会和页面自己的加载指示打架。 */
.engine-button.engine-switching .engine-mark { animation: engine-switching-pulse 1.2s ease-in-out infinite; }
@keyframes engine-switching-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.sr-only { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); }
.page-error { min-height: calc(100vh - var(--tab-bar-height) - var(--toolbar-height)); display: grid; place-items: center; text-align: center; padding: 24px; }
/* 横条也占高度：错误页要让开那一行，否则内容会被顶得偏下（页面视图由主进程同样让位）。 */
.shell[data-bookmark-bar='true'] ~ .page-error {
  min-height: calc(100vh - var(--tab-bar-height) - var(--toolbar-height) - var(--bookmark-bar-height));
}
.page-error .shell-icon { width: 24px; height: 24px; color: var(--text-error); }
.page-error h1 { margin: 6px 0 10px; font-size: 16px; }
.page-retry { padding: 4px 12px; border: 1px solid var(--stroke-control); border-radius: 7px; color: var(--engine-accent); background: var(--engine-selection); }
.page-retry:hover { background: var(--surface-hover); }

@media (forced-colors: active) {
  .tab.selected { --tab-outline: Highlight; }
  .tab.selected::before, .tab.selected::after { forced-color-adjust: none; }
  .tab.selected::after { background: Canvas; }
  .address-bar:focus-within { outline: 2px solid Highlight; outline-offset: -2px; }
}
</style>
