import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { browserChannels } from '../../shared/browser'
import type { BrowserCommand } from '../../shared/browser'
import { heartbeatChannels } from '../../shared/heartbeat'
import * as engineRules from '../engine-rules'
import { clearBookmarksData, clearEngineRulesData, clearHistoryData, queryHistoryData, removeHistoryVisitsData, resetSettingsData, setSetting, settings } from '../storage'
import { clearPageCaches, getPageSession } from '../sessions'
import { acceptJsonpCandidate } from '../password-capture'
import { isPageView } from '../page-views'

/** 与 `preload/page-capture.ts` 的 `CAPTURE_CHANNEL` 逐字一致。 */
const passwordJsonpChannel = 'password:jsonp-candidate'
import { translate } from '../../shared/i18n'
import { settingsChannels } from '../../shared/settings'
import { extensionChannels } from '../../shared/extensions'
import { extensionStatus, registerViolentmonkeyViewIpc, setViolentmonkeyEnabled } from '../violentmonkey'
import { ntpChannels } from '../../shared/ntp'
import type { NtpCommand } from '../../shared/ntp'
import { favoritesChannels } from '../../shared/favorites'
import type { FavoritesCommand } from '../../shared/favorites'
import { historyChannels } from '../../shared/history'
import type { HistoryQuery } from '../../shared/history'
import { omniboxChannels } from '../../shared/omnibox'
import type { OmniboxQuery } from '../../shared/omnibox'
import { downloadChannels, EMPTY_DOWNLOAD_TOOLBAR } from '../../shared/downloads'
import {
  chooseResumableDownload, controlDownload, downloadSourcePage, downloadToolbarState, listDownloads,
  removeDownloadRecords, restartDownload, revealDownload, trashDownloadedFile
} from '../downloads'
import { downloadDirectory } from '../download-location'
import { publicDownloadUrl } from '../resumable-download'
import { importFlashPlugin } from '../flash-plugin'
import { flashLoadedPath, flashStatus } from '../plugins'
import { overlayChannels } from '../../shared/overlay'
import { controllers, refreshAllWindows } from './controllers'
import { applyDefaultZoomSessions, applyDefaultZoomSetting } from '../default-zoom'
import { fail } from './helpers'
import { clearStoredSession } from './session'
import type { WindowController } from './types'

let registered = false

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
  const shellSender = (event: IpcMainInvokeEvent) =>
    controllers.has(event.sender.id) && event.senderFrame === event.sender.mainFrame
  ipcMain.handle(extensionChannels.status, (event) => {
    if (shellSender(event) || controllerFor(event)?.internalSender(event)) return extensionStatus()
  })
  registerViolentmonkeyViewIpc()
  ipcMain.handle(extensionChannels.open, (event, anchor: unknown) => {
    if (!shellSender(event) || !anchor || typeof anchor !== 'object' ||
        !('right' in anchor) || !('bottom' in anchor) ||
        typeof anchor.right !== 'number' || typeof anchor.bottom !== 'number' ||
        !Number.isFinite(anchor.right) || !Number.isFinite(anchor.bottom)) return false
    return controllers.get(event.sender.id)?.toggleExtensionPopup({ right: anchor.right, bottom: anchor.bottom }) ?? false
  })
  ipcMain.handle(extensionChannels.setEnabled, async (event, enabled: unknown) => {
    const controller = controllerFor(event)
    if (typeof enabled !== 'boolean' || !controller?.internalSender(event)) return 'unavailable'
    const result = await setViolentmonkeyEnabled(enabled, () =>
      !event.sender.isDestroyed() && controller.internalSender(event))
    if (result === 'changed') {
      const status = extensionStatus()
      for (const entry of controllers.values()) {
        if (entry.isAlive()) entry.window.webContents.send(extensionChannels.changed, status)
      }
    }
    return result
  })
  // chrome.commands：设置页需要列出所有扩展命令并改绑。
  ipcMain.handle(extensionChannels.commands, (event) => {
    const controller = controllerFor(event)
    if (!controller?.internalSender(event)) return []
    return controller.listExtensionCommands()
  })
  ipcMain.handle(extensionChannels.setCommandShortcut, (event, extensionId: unknown, commandName: unknown, accelerator: unknown) => {
    const controller = controllerFor(event)
    if (typeof extensionId !== 'string' || typeof commandName !== 'string' ||
        typeof accelerator !== 'string') return false
    if (!controller?.internalSender(event)) return false
    return controller.setExtensionCommandShortcut(extensionId, commandName, accelerator)
  })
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
   * P1-d：页面侧 JSONP 捕获上报。
   *
   * 来源校验走 `isPageView(sender.id)`——与 Ruffle 运行时、网络 broker 同一套判据：
   * **只认页面视图**，外壳与内部页一律不参与密码捕获。
   *
   * 为什么用 `ipcMain.on` 而不是 `handle`：捕获不需要回执，页面侧也不该挂一个
   * 悬着的 Promise（见 `preload/page-capture.ts` 的 `send()`）。
   */
  ipcMain.on(passwordJsonpChannel, (event, payload: unknown) => {
    if (!isPageView(event.sender.id)) return
    let mainFrameUrl = ''
    try { mainFrameUrl = event.sender.getURL() } catch { return }
    acceptJsonpCandidate(payload, mainFrameUrl, {
      onCandidate(host, credential) {
        // P1-d 只记**不含凭据**的诊断行；去重与提示 UI 要等 P2 有存储。
        console.info('[password] JSONP 候选 host=' + host + ' user=' +
          (credential.username ? 'yes' : 'no') + ' pass=' + (credential.password ? 'yes' : 'no'))
      }
    })
  })

  // 共享飞窗借外壳的桥发 IPC；独立进程的飞窗走 quick 角色。两条都校验主帧和文档来源。
  function downloadsController(event: IpcMainInvokeEvent): WindowController | undefined {
    const controller = controllerFor(event)
    const role = controller?.overlays.sender(event)
    if (role === 'shell' || role === 'quick' || controller?.downloadsSender(event)) return controller
  }
  ipcMain.handle(downloadChannels.list, (event) => downloadsController(event) ? listDownloads() : { entries: [], storageFailed: false })
  ipcMain.handle(downloadChannels.toolbar, (event) => downloadsController(event) ? downloadToolbarState() : EMPTY_DOWNLOAD_TOOLBAR)
  ipcMain.handle(downloadChannels.control, (event, id: unknown, action: unknown) =>
    Boolean(downloadsController(event) && controlDownload(id, action)))
  ipcMain.handle(downloadChannels.reveal, (event, id: unknown) =>
    downloadsController(event) ? revealDownload(id) : 'unavailable')
  ipcMain.handle(downloadChannels.trash, (event, id: unknown) =>
    downloadsController(event) ? trashDownloadedFile(id) : 'unavailable')
  ipcMain.handle(downloadChannels.openSource, (event, id: unknown) => {
    const controller = downloadsController(event)
    if (!controller?.isAlive()) return false
    const url = downloadSourcePage(id)
    if (!url) return false
    setImmediate(() => { if (controller.isAlive()) controller.openTab(url) })
    return true
  })
  ipcMain.handle(downloadChannels.openPage, (event) => {
    const controller = downloadsController(event)
    if (!controller?.isAlive()) return false
    setImmediate(() => { if (controller.isAlive()) controller.openDownloadsPage() })
    return true
  })
  ipcMain.handle(downloadChannels.openSettings, (event) => {
    const controller = controllerFor(event)
    if (!controller?.isAlive() || !controller.downloadsSender(event)) return false
    setImmediate(() => { if (controller.isAlive()) controller.openDownloadSettings() })
    return true
  })
  ipcMain.handle(downloadChannels.remove, (event, id: unknown) =>
    Boolean(typeof id === 'number' && downloadsController(event) && removeDownloadRecords(id)))
  ipcMain.handle(downloadChannels.clear, (event) =>
    Boolean(controllerFor(event)?.downloadsSender(event) && removeDownloadRecords()))
  ipcMain.handle(downloadChannels.add, (event, address: unknown) => {
    const controller = controllerFor(event)
    if (!controller?.downloadsSender(event)) return 'unavailable'
    const url = typeof address === 'string' && address.length <= 4096 ? publicDownloadUrl(address.trim()) : undefined
    return url ? chooseResumableDownload(controller.window, url) : 'invalid'
  })
  ipcMain.handle(downloadChannels.restart, (event, id: unknown) => {
    const controller = downloadsController(event)
    return controller?.isAlive() ? restartDownload(controller.window, id) : 'unavailable'
  })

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
    if (record.key === 'download.directory' && record.value !== '') return { ok: false, code: 'invalid-setting' }
    // 默认缩放改档要先知道旧档，写成功后才更新已打开的页面（写失败不能动页面）。
    const previousDefaultZoom = settings().defaultZoomFactor
    const outcome = setSetting(record.key, record.value)
    if (outcome === 'invalid') return { ok: false, code: 'invalid-setting' }
    if (outcome === 'unavailable') return { ok: false, code: 'storage-unavailable' }
    if (outcome === 'save-failed') return { ok: false, code: 'settings-save-failed' }
    if (record.key === 'zoom.default') applyDefaultZoomSetting(previousDefaultZoom)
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
   * 清除**所有站点**的页面缩放（设置页「页面缩放 → 恢复所有站点缩放」）。
   *
   * 走内核补丁 0015 的 `session.clearZoomLevels()`：它清的是**分区 Preferences 里的 per-host
   * 档位**，逐标签 `setZoomLevel(0)` 做不到——关掉的站点会残留，下次访问又缩回去。
   *
   * **清完不再逐页 `setZoomLevel`**（2026-12-08 审计 P2）：那会把当时的默认档写回每个
   * 打开中的站点，清除等于白做。会话默认档由 `applyDefaultZoomSessions()` 保证（内核补丁
   * 0016），没有 per-host 覆盖的页面会自动落回默认档，站点覆盖表保持为空。
   */
  ipcMain.handle(settingsChannels.zoomClear, (event) => {
    const controller = controllerFor(event)
    if (!controller?.internalSender(event)) return false
    try {
      getPageSession().clearZoomLevels()
      // 默认档是会话级的：页面落回它即可，不需要（也不能）逐页 setZoomLevel。
      applyDefaultZoomSessions()
    } catch (error) {
      console.error('[zoom] 清除站点缩放失败。', error)
      return false
    }
    refreshAllWindows()
    return true
  })

  ipcMain.handle(settingsChannels.cacheClear, (event) =>
    controllerFor(event)?.internalSender(event) ? clearPageCaches() : false)

  ipcMain.handle(settingsChannels.reset, (event) => {
    const controller = controllerFor(event)
    if (!controller?.internalSender(event)) return { ok: false, code: 'forbidden-sender' }
    // 恢复默认设置也会改默认缩放：与设置页写入、外壳命令走同一条更新路径。
    const previousDefaultZoom = settings().defaultZoomFactor
    const outcome = resetSettingsData()
    if (outcome === 'unavailable') return { ok: false, code: 'storage-unavailable' }
    if (outcome === 'save-failed') return { ok: false, code: 'settings-save-failed' }
    applyDefaultZoomSetting(previousDefaultZoom)
    refreshAllWindows()
    return { ok: true, snapshot: controller.internalSnapshot() }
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
  ipcMain.handle(settingsChannels.openDownloads, (event) => {
    const controller = controllerFor(event)
    if (!controller?.internalSender(event)) return false
    setImmediate(() => { if (controller.isAlive()) controller.openDownloadsPage() })
    return true
  })
  ipcMain.handle(settingsChannels.chooseDownloadDirectory, async (event) => {
    const controller = controllerFor(event)
    if (!controller?.internalSender(event)) return { ok: false, code: 'forbidden-sender' }
    try {
      const chosen = await dialog.showOpenDialog(controller.window, {
        title: translate(settings().locale, '选择下载目录'), defaultPath: downloadDirectory(),
        properties: ['openDirectory', 'createDirectory']
      })
      if (chosen.canceled || !chosen.filePaths[0] || !controller.isAlive()) return undefined
      const outcome = setSetting('download.directory', chosen.filePaths[0])
      if (outcome === 'invalid') return { ok: false, code: 'invalid-setting' }
      if (outcome === 'unavailable') return { ok: false, code: 'storage-unavailable' }
      if (outcome === 'save-failed') return { ok: false, code: 'settings-save-failed' }
      refreshAllWindows()
      return { ok: true, snapshot: controller.internalSnapshot() }
    } catch {
      return { ok: false, code: 'settings-save-failed' }
    }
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
  ipcMain.handle(historyChannels.openPage, (event, confirmClear: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.historySender(event)) return false
    if (confirmClear !== undefined && typeof confirmClear !== 'boolean') return false
    setImmediate(() => { if (controller.isAlive()) controller.openHistoryPage(confirmClear) })
    return true
  })

  /**
   * 地址栏建议（omnibox）：外壳每次按键一次，**不进能力层**。
   *
   * 只读、无副作用、也不产生审计价值；拒绝时回空数组而不是报错——下拉空着能继续打字，
   * 报错反而会打断输入。发送者身份由 `omniboxSender()` 判定（外壳主帧，不含叠加层文档）。
   */
  ipcMain.handle(omniboxChannels.suggest, (event, input: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.omniboxSender(event)) return []
    const record = input && typeof input === 'object' ? input as OmniboxQuery : {}
    return controller.suggestOmnibox({
      text: typeof record.text === 'string' ? record.text : '',
      scope: record.scope,
      limit: typeof record.limit === 'number' ? record.limit : undefined
    })
  })

  /**
   * 删掉下拉里某一条（✕ / `Shift+Delete`），以及底栏的「清除搜索记录」。
   *
   * 与 `suggest` 同一条通道、同一个发送者校验：这两个动作只碰**建议数据**（历史表），
   * 不动标签、不动导航。渲染层只能传一个 URL 字符串，主进程按库里的精确 URL 匹配，
   * 不认"任意 URL"（同 `history:open` 的口径）。
   */
  ipcMain.handle(omniboxChannels.forget, (event, url: unknown) => {
    const controller = controllerFor(event)
    if (!controller || !controller.omniboxSender(event)) return false
    if (typeof url !== 'string' || url.length === 0 || url.length > 8_192) return false
    return controller.forgetOmniboxSuggestion(url)
  })
  ipcMain.handle(omniboxChannels.clear, (event) => {
    const controller = controllerFor(event)
    if (!controller || !controller.omniboxSender(event)) return false
    return controller.clearOmniboxSuggestions()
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
      title: translate(settings().locale, '选择 Flash 插件'),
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
