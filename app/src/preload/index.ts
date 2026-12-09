import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { browserChannels } from '../shared/browser'
import type { BrowserBridge, BrowserHint, BrowserState, WindowControlBridge } from '../shared/browser'
import { overlayChannels } from '../shared/overlay'
import type { OverlayBridge, OverlayCommand, OverlayEvent } from '../shared/overlay'
import { heartbeatChannels } from '../shared/heartbeat'
import type { RuntimeVersions } from '../shared/runtime'
import type { HistoryBridge } from '../shared/history'
import type { OmniboxBridge } from '../shared/omnibox'
import { downloadChannels } from '../shared/downloads'
import type { DownloadsBridge } from '../shared/downloads'

// Sandboxed preload 必须保持单文件；只为这 5 个稳定通道引入共享值会让 Rollup 拆公共 chunk，
// Chromium 的受限 preload `require` 不能加载相对 chunk，结果是整个外壳桥都不执行。
const historyChannels = {
  query: 'history:query', remove: 'history:remove', clear: 'history:clear',
  open: 'history:open', openPage: 'history:open-page'
} as const

/**
 * 地址栏建议通道（下一个键一次）。
 *
 * 与 `historyChannels` 同样**手抄**字面量而不是 import 共享值：见上面那条，preload 是
 * sandbox 单文件，任何跨模块引用都会让 Rollup 拆 chunk 从而整条桥失效。
 */
const omniboxSuggestChannel = 'omnibox:suggest'
/** 下拉里删一条 / 清空全部：与 `suggest` 同一条桥，理由同上（单文件、字面量）。 */
const omniboxForgetChannel = 'omnibox:forget'
const omniboxClearChannel = 'omnibox:clear'

/**
 * 心跳回执：**必须在渲染线程上同步发回**。
 *
 * 这里不 `await`、不做任何计算——回执的延迟就是渲染线程被占住的时间，任何额外工作都会把
 * 测量结果弄脏。见 `shared/heartbeat.ts` 与 `main/heartbeat.ts`。
 */
ipcRenderer.on(heartbeatChannels.ping, (_event: IpcRendererEvent, seq: unknown) => {
  if (typeof seq === 'number') ipcRenderer.send(heartbeatChannels.pong, seq)
})

/**
 * 首帧信号：告诉主进程「外壳已经画出第一帧了」。
 *
 * 为什么必须要它（2026-11-26 实测）：心跳从窗口创建就开始发，而外壳是新渲染进程——
 * 进程启动 + 文档解析 + 首帧这段时间里 ping 只能排队，第一次往返必然被抬到 200–350 ms。
 * Chromium 启动 tracing 显示这段时间里**没有**超过 54 ms 的单个任务（解析尾部 54 ms、
 * 首次 style/layout 34 ms），也就是说它不是"线程被占住"，而是"线程还没起来 + 首帧还没画"。
 * 主进程拿到这个信号之后才按卡顿判据统计，冷启动单独报一行 info。
 *
 * 用两次 rAF 而不是 `load`：`load` 只代表资源加载完，离"真的提交了一帧"还差渲染步骤。
 */
let shellReadySent = false
function reportShellReady(): void {
  if (shellReadySent) return
  shellReadySent = true
  requestAnimationFrame(() => {
    requestAnimationFrame(() => ipcRenderer.send(heartbeatChannels.ready))
  })
}

if (document.readyState === 'complete') reportShellReady()
else window.addEventListener('load', reportShellReady, { once: true })

const versions: RuntimeVersions = {
  electron: process.versions.electron,
  chromium: process.versions.chrome
}

// 窗口 chrome（A5）：系统画按钮，双击标题栏最大化由我们显式转发。
const windowControl: WindowControlBridge = {
  toggleMaximize: () => ipcRenderer.invoke('bao:window-control', 'toggle-maximize'),
  // 单标签时按住标签 = 拖整扇窗口（Chromium 的 TabStrip 语义），由主进程逐帧 setBounds。
  //
  // `dragStartSync` 走**同步** IPC：`pointerdown` 之后紧跟的 `pointermove` 立刻要用原点，
  // 异步 `invoke` 的一个往返会让这段时间的 move 全部落空（实测窗口不动）。
  // 开销可忽略——每次整窗拖动只调用一次。
  dragStartSync: () => ipcRenderer.sendSync('bao:window-control-sync', 'drag-start'),
  dragTo: (point) => ipcRenderer.invoke('bao:window-control', 'drag-to', point),
  dragEnd: () => ipcRenderer.invoke('bao:window-control', 'drag-end')
}

const browser: BrowserBridge = {
  run: (command) => ipcRenderer.invoke(browserChannels.command, command),
  subscribe(listener) {
    const relay = (_event: IpcRendererEvent, state: BrowserState) => listener(state)
    ipcRenderer.on(browserChannels.changed, relay)
    return () => ipcRenderer.removeListener(browserChannels.changed, relay)
  },
  /**
   * 订阅一次性轻提示（自动填充完成等）。
   *
   * 与 `subscribe` 分开：那条是**状态**流（每次变化都来一遍），
   * 这条是**事件**流（发生一次来一次）。
   */
  onHint(listener) {
    const relay = (_event: IpcRendererEvent, hint: BrowserHint) => listener(hint)
    ipcRenderer.on(browserChannels.hint, relay)
    return () => ipcRenderer.removeListener(browserChannels.hint, relay)
  }
}

function runOverlay(command: OverlayCommand): Promise<boolean> {
  return ipcRenderer.invoke(overlayChannels.command, command)
}

// A first-load toast or panel-opened event may arrive before the UI subscribes.
const overlayListeners = new Set<(event: OverlayEvent) => void>()
let pendingOverlayEvent: OverlayEvent | undefined
ipcRenderer.on(overlayChannels.event, (_event: IpcRendererEvent, message: OverlayEvent) => {
  if (overlayListeners.size === 0 &&
      (message.type === 'toast' || message.type === 'panel-opened' || message.type === 'overlay-prewarm')) {
    pendingOverlayEvent = message
  }
  for (const listener of overlayListeners) listener(message)
})

const overlay: OverlayBridge = {
  setPanel: (bounds) => runOverlay({ type: 'set-panel', bounds }),
  setToast: (toast) => runOverlay({ type: 'set-toast', toast }),
  resizePanel: (height) => runOverlay({ type: 'resize-panel', height }),
  closePanel: (restoreFocus = true) => runOverlay({ type: 'close-panel', restoreFocus }),
  setQuick: (bounds, view, target) => runOverlay({ type: 'set-quick', bounds, view, target }),
  setOmnibox: (bounds, state) => runOverlay({ type: 'set-omnibox', bounds, state }),
  pickOmnibox: (index) => runOverlay({ type: 'omnibox-pick', index }),
  chooseOmniboxScope: (scope) => runOverlay({ type: 'omnibox-scope', scope }),
  forgetOmnibox: (index) => runOverlay({ type: 'omnibox-forget', index }),
  requestOmniboxClear: () => runOverlay({ type: 'omnibox-clear-request' }),
  cancelOmniboxClear: () => runOverlay({ type: 'omnibox-clear-cancel' }),
  resizeQuick: (height, view) => runOverlay({ type: 'resize-quick', height, view }),
  openBookmarks: () => runOverlay({ type: 'open-bookmarks' }),
  openHistory: () => runOverlay({ type: 'open-history' }),
  openDownloads: () => runOverlay({ type: 'open-downloads' }),
  openBookmarkEditor: () => runOverlay({ type: 'open-bookmark-editor' }),
  closeQuick: (restoreFocus = true) => runOverlay({ type: 'close-quick', restoreFocus }),
  /**
   * `payload` 承载气泡内容：`{ kind: 'session', tabs }` 或
   * `{ kind: 'password', id, host, username, action }`。
   *
   * 用载荷而不是散参数：两种气泡共用同一个叠加层视图，散参数会让
   * "这个字段对这种气泡有没有意义"变得不可检查。
   */
  setBubble: (bounds, payload) => runOverlay({ type: 'set-bubble', bounds, ...payload }),
  resizeBubble: (height) => runOverlay({ type: 'resize-bubble', height }),
  closeBubble: (restore) => runOverlay({ type: 'close-bubble', kind: 'session', restore }),
  /** 密码气泡的回答（带 id：主进程据此判迟到回答）。 */
  closePasswordBubble: (id, save) => runOverlay({ type: 'close-bubble', kind: 'password', id, save }),
  dismissToast: () => runOverlay({ type: 'dismiss-toast' }),
  reportFailure: (text) => runOverlay({ type: 'report-failure', text }),
  reportReady: () => runOverlay({ type: 'report-ready' }),
  sharedMode: () => runOverlay({ type: 'shared-mode' }),
  pullOverlay: () => runOverlay({ type: 'pull-overlay' }),
  reportLongTask: (duration, source) => runOverlay({ type: 'report-longtask', duration, source }),
  readMetrics: () => ipcRenderer.invoke(overlayChannels.metrics),
  resetMetrics: () => ipcRenderer.invoke(overlayChannels.metricsReset),
  subscribe(listener) {
    overlayListeners.add(listener)
    const pending = pendingOverlayEvent
    pendingOverlayEvent = undefined
    if (pending) listener(pending)
    return () => { overlayListeners.delete(listener) }
  }
}

const history: HistoryBridge = {
  query: (input) => ipcRenderer.invoke(historyChannels.query, input),
  remove: (visitIds) => ipcRenderer.invoke(historyChannels.remove, visitIds),
  clear: () => ipcRenderer.invoke(historyChannels.clear),
  open: (id) => ipcRenderer.invoke(historyChannels.open, id),
  openPage: (confirmClear) => ipcRenderer.invoke(historyChannels.openPage, confirmClear)
}

const omnibox: OmniboxBridge = {
  suggest: (query) => ipcRenderer.invoke(omniboxSuggestChannel, query),
  forget: (url) => ipcRenderer.invoke(omniboxForgetChannel, url),
  clear: () => ipcRenderer.invoke(omniboxClearChannel)
}

const downloads: DownloadsBridge = {
  toolbar: () => ipcRenderer.invoke(downloadChannels.toolbar),
  list: () => ipcRenderer.invoke(downloadChannels.list),
  control: (id, action) => ipcRenderer.invoke(downloadChannels.control, id, action),
  reveal: (id) => ipcRenderer.invoke(downloadChannels.reveal, id),
  trash: (id) => ipcRenderer.invoke(downloadChannels.trash, id),
  openSource: (id) => ipcRenderer.invoke(downloadChannels.openSource, id),
  openPage: () => ipcRenderer.invoke(downloadChannels.openPage),
  openSettings: () => ipcRenderer.invoke(downloadChannels.openSettings),
  remove: (id) => ipcRenderer.invoke(downloadChannels.remove, id),
  clear: () => ipcRenderer.invoke(downloadChannels.clear),
  add: (url) => ipcRenderer.invoke(downloadChannels.add, url),
  restart: (id) => ipcRenderer.invoke(downloadChannels.restart, id)
}

contextBridge.exposeInMainWorld('baoRuntime', versions)
contextBridge.exposeInMainWorld('baoWindowControl', windowControl)
contextBridge.exposeInMainWorld('baoBrowser', browser)
contextBridge.exposeInMainWorld('baoOverlay', overlay)
contextBridge.exposeInMainWorld('baoHistory', history)
contextBridge.exposeInMainWorld('baoOmnibox', omnibox)
contextBridge.exposeInMainWorld('baoDownloads', downloads)
import type { ExtensionToolbarBridge, extensionChannels } from '../shared/extensions'
// Keep the sandboxed preload self-contained.
const shellExtensionChannels = {
  status: 'extensions:status', open: 'extensions:violentmonkey-open', changed: 'extensions:changed'
} satisfies Pick<typeof extensionChannels, 'status' | 'open' | 'changed'>
const extensions: ExtensionToolbarBridge = {
  status: () => ipcRenderer.invoke(shellExtensionChannels.status),
  open: (anchor) => ipcRenderer.invoke(shellExtensionChannels.open, anchor),
  subscribe(listener) {
    const relay: Parameters<typeof ipcRenderer.on>[1] = (_event, status) => listener(status)
    ipcRenderer.on(shellExtensionChannels.changed, relay)
    return () => ipcRenderer.removeListener(shellExtensionChannels.changed, relay)
  }
}
contextBridge.exposeInMainWorld('baoExtensions', extensions)
