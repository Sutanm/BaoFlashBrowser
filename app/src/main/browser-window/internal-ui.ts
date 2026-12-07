import { app, BrowserWindow, dialog } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { readFileSync } from 'node:fs'
import { resolveNavigation, sameDocument } from '../address'
import type { BrowserResult } from '../../shared/browser'
import type { BrowserFailureCode } from '../../shared/browser'
import * as engineRules from '../engine-rules'
import { bookmarkNodes, bookmarksExpanded, createBookmarkFolderData, historyUrlData, importBookmarksData, moveBookmarkData, removeBookmarkData, setBookmarksExpanded, setSetting, settings as currentSettings, storageStatus, updateBookmarkData } from '../storage'
import type { BookmarkUpdateResult } from '../storage'
import { BOOKMARK_BAR_ROOT, expandedIds } from '../../shared/bookmarks'
import { decodeBookmarkFile } from '../../shared/bookmark-import'
import { internalKindOf, isFavoritesUrl, isHistoryUrl, isNewTabUrl, isSettingsUrl } from '../internal-pages'
import { downloadDirectory } from '../download-location'
import { settingsChannels } from '../../shared/settings'
import { localizeBookmarkRoots, translate } from '../../shared/i18n'
import type { SettingsSnapshot } from '../../shared/settings'
import { ntpChannels } from '../../shared/ntp'
import type { NtpCommand, NtpCommandResult, NtpSnapshot } from '../../shared/ntp'
import { favoritesChannels } from '../../shared/favorites'
import type { FavoritesCommand, FavoritesCommandResult, FavoritesSnapshot } from '../../shared/favorites'
import type { createShellOverlays } from '../shell-overlays'
import { refreshAllWindows } from './controllers'
import { faviconProjection } from './favicons'
import { currentTheme, safe } from './helpers'
import type { Tab } from './types'

/**
 * 展开状态的投影：只留库里真实存在的**文件夹** id。
 *
 * 过滤放在投影这一层（而不是每次写入时清理）：文件夹被删掉以后残留的 id 不会再被任何界面
 * 用到，读到的人也不会因为它去展开一个不存在的节点。
 */
export function expandedProjection(): string[] | undefined {
  const stored = bookmarksExpanded()
  if (!stored) return undefined
  const folders = bookmarkNodes().filter((node) => node.kind === 'folder')
  return expandedIds(new Set(stored), folders)
}

/**
 * 收藏更新失败原因 → 稳定错误码。
 *
 * 命令通道（外壳/编辑气泡）与管理页（`bao://favorites`）**必须用同一套映射**：两处各写一份
 * 就会有一处把失败报成成功——2026-12-05 审计 P2 抓到的正是管理页那条还按布尔判。
 */
export function bookmarkUpdateFailure(outcome: BookmarkUpdateResult): BrowserFailureCode {
  if (outcome === 'placement') return 'bookmark-placement'
  if (outcome === 'invalid-url') return 'bookmark-url-kind'
  if (outcome === 'invalid-title') return 'invalid-command'
  if (outcome === 'unavailable') return 'storage-unavailable'
  return 'bookmark-save-failed'
}

interface InternalUiHost {
  window: BrowserWindow
  shellUrl: string
  overlays: Pick<ReturnType<typeof createShellOverlays>, 'sender'>
  tabs: readonly Tab[]
  plugins: boolean
  flashHint?: string
  isClosing(): boolean
  publishBookmarks(): void
  openUrlInNewTab(url: string): void
  openSettingsTab(): Tab
  navigateTab(tab: Tab, raw: unknown, options?: { typed?: boolean }): BrowserResult
}

export function createInternalUi({
  window, shellUrl, overlays, tabs, plugins, flashHint, isClosing, publishBookmarks,
  openUrlInNewTab, openSettingsTab, navigateTab
}: InternalUiHost) {

  /** 内部页读到的快照：设置 + **解析后**的亮/暗 + 存储状态 + 插件可用性 + 版本信息。 */
  function internalSnapshot(): SettingsSnapshot {
    return {
      settings: currentSettings(),
      downloadDirectory: downloadDirectory(),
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
      bookmarks: localizeBookmarkRoots(currentSettings().locale, bookmarkNodes()),
      favicons: faviconProjection(),
      theme: currentTheme(),
      storage: storageStatus(),
      expanded: expandedProjection()
    }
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
      if (tab.internal) contents.send(settingsChannels.localeChanged, settingsSnapshot.settings.locale)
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
    if (isClosing()) return false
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
    if (isClosing()) return false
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
    if (isClosing()) return false
    const tab = tabs.find((item) => item.internal === 'favorites' && item.view?.webContents.id === event.sender.id)
    if (!tab) return false
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    return isFavoritesUrl(frame.url)
  }

  function historySender(event: IpcMainInvokeEvent): boolean {
    if (isClosing()) return false
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    if (event.sender.id === window.webContents.id) return sameDocument(frame.url, shellUrl)
    if (overlays.sender(event) === 'quick') return true
    const tab = tabs.find((item) => item.internal === 'history' && item.view?.webContents.id === event.sender.id)
    return Boolean(tab && isHistoryUrl(frame.url))
  }

  function downloadsSender(event: IpcMainInvokeEvent): boolean {
    if (isClosing()) return false
    const frame = event.senderFrame
    return Boolean(frame && frame === event.sender.mainFrame && internalKindOf(frame.url) === 'downloads' &&
      tabs.some((tab) => tab.internal === 'downloads' && tab.view?.webContents.id === event.sender.id))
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
        /**
         * **按字符串状态判**（2026-12-05 审计 P2）：`updateBookmarkData()` 早先返回布尔，
         * 审计之后收敛成 `'ok' | 'placement' | 'invalid-url' | 'invalid-title' | 'unavailable'`。
         * 这里还留在 `if (!updateBookmarkData(...))`，而**任何非空字符串都是真值**——
         * `'unavailable'`、`'invalid-title'` 也会被当成成功，回 `{ ok: true }` 给界面。
         * 现在把失败原因原样翻译成稳定错误码（与命令通道那一份逐条对应）。
         */
        const outcome = updateBookmarkData(id, { title })
        if (outcome !== 'ok') return { ok: false, code: bookmarkUpdateFailure(outcome) }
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
          title: translate(currentSettings().locale, '导入收藏夹'),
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
      flashHint: plugins ? undefined : flashHint,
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
      setImmediate(() => { if (!isClosing()) openSettingsTab() })
      return { ok: true }
    }
    if (command.type === 'navigate') {
      const url = resolveNavigation(
        typeof command.address === 'string' ? command.address : '',
        currentSettings().searchEngine
      )
      if (!url) return { ok: false, code: 'invalid-address' }
      // realbox 里敲的地址同样是「用户自己输入的」：计入历史建议的 `typed_count`。
      setImmediate(() => { if (!isClosing() && tabs.includes(tab)) navigateTab(tab, url, { typed: true }) })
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

  return {
    internalSnapshot, favoritesSnapshot, broadcastSettings, ownsContents, internalSender,
    ntpSender, favoritesSender, historySender, downloadsSender, openHistoryVisit, runFavorites, ntpState, runNtp
  }
}
