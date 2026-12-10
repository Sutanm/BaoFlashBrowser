import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { passwordChannels } from '../shared/password-ui'
import type { GateBridge, PasswordBridge } from '../shared/password-ui'
import { settingsChannels } from '../shared/settings'
import type { Locale, SettingsBridge, SettingsSnapshot, SettingsWriteResult } from '../shared/settings'
import { ntpChannels } from '../shared/ntp'
import type { NtpBridge, NtpCommandResult, NtpSnapshot } from '../shared/ntp'
import { favoritesChannels } from '../shared/favorites'
import type { FavoritesBridge, FavoritesCommandResult, FavoritesSnapshot } from '../shared/favorites'
import type { HistoryBridge } from '../shared/history'
import type { DownloadsBridge } from '../shared/downloads'
import type {
  ExtensionCommandsBridge,
  ExtensionSettingsBridge,
  extensionChannels
} from '../shared/extensions'

// 与外壳 preload 一样保持单文件（sandboxed preload 不能 require Rollup 相对 chunk）。
const historyChannels = {
  query: 'history:query', remove: 'history:remove', clear: 'history:clear',
  open: 'history:open', openPage: 'history:open-page'
} as const

/**
 * 内部页（`bao://settings` / `bao://newtab` / `bao://favorites`）的 preload
 * （架构 §3 IPC：页面不获得外壳 IPC 桥）。
 *
 * 三种内部页**共用这一个 preload**：同一个 WebContents 会在不同内部文档之间就地导航
 * （设置覆盖新标签页、管理页覆盖设置页），而 preload 是按文档执行的，按 kind 换文件会让就地
 * 导航后的文档拿不到桥。安全边界不在这里，而在主进程：每个通道都按「本窗口标签表 ∧ 主帧 ∧
 * 文档 URL」判定发送者，NTP 只获得主题这一项的写权限，设置页拿不到新标签页的导航/主题入口。
 *
 * 这里没有 `baoBrowser`、没有 `baoOverlay`、没有 `baoWindowControl`、没有任意 URL 读写。
 */
/**
 * 密码桥（P2-UI）。
 *
 * 与 `baoSettings` 分开暴露：密码有自己的密钥与鉴权边界，
 * 混进设置桥会让「设置页能做什么」不可枚举。
 *
 * 主进程侧按**三条件**校验发送者（内部会话 + 主帧 + `bao://settings`），
 * 见 `main/password-ipc.ts`。
 */
/**
 * 查看门禁桥（P3）。
 *
 * 与 `baoPasswords` 分开：门禁是**另一个安全边界**（它管"能不能看"），
 * 混进密码桥会让"哪条通道能拿到明文"变得不清晰——而明文的唯一入口
 * 必须是 `reveal(id, password)`。
 */
const passwordsGate: GateBridge = {
  gateStatus: (id) => ipcRenderer.invoke(passwordChannels.gateStage, id),
  setViewPassword: (password) => ipcRenderer.invoke(passwordChannels.gateSetPassword, password),
  reveal: (id, password) => ipcRenderer.invoke(passwordChannels.reveal, { id, password }),
  // A 档：不带 HWND——对话框附着哪个窗口由主进程从 IPC 发送者推断。
  revealWithHello: (id) => ipcRenderer.invoke(passwordChannels.revealHello, id)
}

const passwords: PasswordBridge = {
  status: () => ipcRenderer.invoke(passwordChannels.status),
  enable: () => ipcRenderer.invoke(passwordChannels.enable),
  list: () => ipcRenderer.invoke(passwordChannels.list),
  remove: (id) => ipcRenderer.invoke(passwordChannels.remove, id),
  clear: () => ipcRenderer.invoke(passwordChannels.clear)
}

const settings: SettingsBridge = {
  read: () => ipcRenderer.invoke(settingsChannels.read),
  write: (key, value) => ipcRenderer.invoke(settingsChannels.write, { key, value }),
  clearSession: () => ipcRenderer.invoke(settingsChannels.sessionClear),
  clearEngineRules: () => ipcRenderer.invoke(settingsChannels.engineRulesClear),
  clearBookmarks: () => ipcRenderer.invoke(settingsChannels.bookmarksClear),
  clearHistory: () => ipcRenderer.invoke(settingsChannels.historyClear),
  clearZoomLevels: () => ipcRenderer.invoke(settingsChannels.zoomClear),
  clearCache: () => ipcRenderer.invoke(settingsChannels.cacheClear),
  reset: () => ipcRenderer.invoke(settingsChannels.reset),
  openFavorites: () => ipcRenderer.invoke(settingsChannels.openFavorites),
  openHistory: () => ipcRenderer.invoke(settingsChannels.openHistory),
  chooseDownloadDirectory: () => ipcRenderer.invoke(settingsChannels.chooseDownloadDirectory),
  openDownloads: () => ipcRenderer.invoke(settingsChannels.openDownloads),
  forgetEngineRule: (host) => ipcRenderer.invoke(settingsChannels.engineRuleForget, host),
  flashStatus: () => ipcRenderer.invoke(settingsChannels.flashStatus),
  flashImport: () => ipcRenderer.invoke(settingsChannels.flashImport),
  flashReveal: () => ipcRenderer.invoke(settingsChannels.flashReveal),
  subscribe(listener) {
    const relay = (_event: IpcRendererEvent, snapshot: SettingsSnapshot) => listener(snapshot)
    ipcRenderer.on(settingsChannels.changed, relay)
    return () => ipcRenderer.removeListener(settingsChannels.changed, relay)
  }
}

const ntp: NtpBridge = {
  read: () => ipcRenderer.invoke(ntpChannels.read),
  run: (command) => ipcRenderer.invoke(ntpChannels.command, command),
  subscribe(listener) {
    const relay = (_event: IpcRendererEvent, snapshot: NtpSnapshot) => listener(snapshot)
    ipcRenderer.on(ntpChannels.changed, relay)
    return () => ipcRenderer.removeListener(ntpChannels.changed, relay)
  }
}

const favorites: FavoritesBridge = {
  read: () => ipcRenderer.invoke(favoritesChannels.read),
  run: (command) => ipcRenderer.invoke(favoritesChannels.command, command),
  subscribe(listener) {
    const relay = (_event: IpcRendererEvent, snapshot: FavoritesSnapshot) => listener(snapshot)
    ipcRenderer.on(favoritesChannels.changed, relay)
    return () => ipcRenderer.removeListener(favoritesChannels.changed, relay)
  }
}

const history: HistoryBridge = {
  query: (input) => ipcRenderer.invoke(historyChannels.query, input),
  remove: (visitIds) => ipcRenderer.invoke(historyChannels.remove, visitIds),
  clear: () => ipcRenderer.invoke(historyChannels.clear),
  open: (id) => ipcRenderer.invoke(historyChannels.open, id),
  openPage: (confirmClear) => ipcRenderer.invoke(historyChannels.openPage, confirmClear)
}

contextBridge.exposeInMainWorld('baoSettings', settings)
// Keep the sandboxed preload self-contained.
const settingsExtensionChannels = {
  status: 'extensions:status', setEnabled: 'extensions:violentmonkey-enabled'
} satisfies Pick<typeof extensionChannels, 'status' | 'setEnabled'>
const extensions: ExtensionSettingsBridge = {
  status: () => ipcRenderer.invoke(settingsExtensionChannels.status),
  setEnabled: (enabled) => ipcRenderer.invoke(settingsExtensionChannels.setEnabled, enabled)
}
contextBridge.exposeInMainWorld('baoExtensionSettings', extensions)
const settingsCommandChannels = {
  commands: 'extensions:commands', setCommandShortcut: 'extensions:command-shortcut'
} satisfies Pick<typeof extensionChannels, 'commands' | 'setCommandShortcut'>
const extensionCommands: ExtensionCommandsBridge = {
  list: () => ipcRenderer.invoke(settingsCommandChannels.commands),
  setShortcut: (extensionId, commandName, accelerator) =>
    ipcRenderer.invoke(settingsCommandChannels.setCommandShortcut, extensionId, commandName, accelerator)
}
contextBridge.exposeInMainWorld('baoExtensionCommands', extensionCommands)
contextBridge.exposeInMainWorld('baoPasswords', passwords)
contextBridge.exposeInMainWorld('baoPasswordsGate', passwordsGate)
contextBridge.exposeInMainWorld('baoLocale', {
  subscribe(listener: (locale: Locale) => void): () => void {
    const relay = (_event: IpcRendererEvent, locale: Locale) => listener(locale)
    ipcRenderer.on(settingsChannels.localeChanged, relay)
    return () => ipcRenderer.removeListener(settingsChannels.localeChanged, relay)
  }
})
contextBridge.exposeInMainWorld('baoNtp', ntp)
contextBridge.exposeInMainWorld('baoFavorites', favorites)
contextBridge.exposeInMainWorld('baoHistory', history)

// preload 必须保持单文件。管理页的操作仍由主进程验证文档和宿主标签。
if (location.protocol === 'bao:' && location.hostname === 'downloads') {
  const downloads: DownloadsBridge = {
    toolbar: () => ipcRenderer.invoke('downloads:toolbar'),
    list: () => ipcRenderer.invoke('downloads:list'),
    control: (id, action) => ipcRenderer.invoke('downloads:control', id, action),
    reveal: (id) => ipcRenderer.invoke('downloads:reveal', id),
    trash: (id) => ipcRenderer.invoke('downloads:trash', id),
    openSource: (id) => ipcRenderer.invoke('downloads:open-source', id),
    openPage: () => ipcRenderer.invoke('downloads:open-page'),
    openSettings: () => ipcRenderer.invoke('downloads:open-settings'),
    remove: (id) => ipcRenderer.invoke('downloads:remove', id),
    clear: () => ipcRenderer.invoke('downloads:clear'),
    add: (url) => ipcRenderer.invoke('downloads:add', url),
    restart: (id) => ipcRenderer.invoke('downloads:restart', id)
  }
  contextBridge.exposeInMainWorld('baoDownloads', downloads)
}

// 便于测试断言"内部页拿不到外壳桥"：这里不导出任何其它东西。
export type { FavoritesCommandResult, NtpCommandResult, SettingsWriteResult }
