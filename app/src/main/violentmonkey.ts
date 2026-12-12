import { app, ipcMain, nativeImage, WebContentsView } from 'electron'
import type { BrowserWindow, Event, Extension, IpcMainEvent, IpcMainInvokeEvent, MouseInputEvent, WebContents } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { ExtensionActionState, ExtensionChange, ExtensionStatus } from '../shared/extensions'
import {
  adaptExtensionManifest, isPlainObject, serializeManifest, unadaptedPermissions
} from '../shared/extension-manifest'
import { getPageSession } from './sessions'
import { settings } from './storage'
import { isWebAddress } from './address'

const releaseHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'
const releaseSize = 720927
const releaseFolder = 'violentmonkey-2.50.0'
const exec = promisify(execFile)
let enabledExtension: Extension | undefined
let icon: string | undefined
let changing = false
type ViewHost = {
  popup: boolean
  tabId?: number
  openTab: (url: string) => void
  close: () => void
  resize?: (width: number, height: number) => void
}
const hosts = new Map<WebContents, ViewHost>()
const popups = new Map<BrowserWindow, () => void>()
let translations: Record<string, unknown> = {}

function storage() {
  const base = join(app.getPath('userData'), 'extensions')
  return { base, installed: join(base, releaseFolder), enabled: join(base, 'violentmonkey-enabled') }
}

function extensions() {
  const native = getPageSession().extensions
  return native as typeof native & {
    setUserScriptsAllowed?(id: string, allowed: boolean): boolean
    registerBrowserWindow?(id: number): boolean
    setActiveBrowserTab?(id: number): boolean
  }
}

/**
 * 读取扩展在某个标签页上的 chrome.action 状态。
 *
 * 工具栏据此画徽标（脚本计数）与动态图标（已启用/已禁用/本页被排除）。
 * tab_id 传 -1 表示「非标签页专属的全局状态」。
 */
export function actionState(tabId: number): ExtensionActionState | undefined {
  const api = extensions() as unknown as {
    getExtensionActionState?: (id: string, tabId: number) => unknown
  } | undefined
  if (!api?.getExtensionActionState) return undefined
  const id = enabledExtension?.id
  if (!id) return undefined
  return api.getExtensionActionState(id, tabId) as ExtensionActionState | undefined
}

export function registerExtensionBrowserWindow(window: BrowserWindow): void {
  if (!window.isDestroyed()) extensions().registerBrowserWindow?.(window.id)
}

export function syncExtensionActiveTab(contents: WebContents | undefined): void {
  const page = contents && !contents.isDestroyed() && contents.session === getPageSession() ? contents : undefined
  lastActiveTabId = page?.id ?? -1
  extensions().setActiveBrowserTab?.(lastActiveTabId)
}

let lastActiveTabId = -1

/** 最近一次同步过来的活动标签页 id（-1 表示没有）。 */
function activeBrowserTabId(): number {
  return lastActiveTabId
}

export function extensionStatus(): ExtensionStatus {
  const status: ExtensionStatus = {
    supported: typeof extensions().setUserScriptsAllowed === 'function',
    enabled: Boolean(enabledExtension),
    icon
  }
  // 当前标签页的 action 状态。取不到就缺省，渲染层回退到清单图标。
  if (enabledExtension) {
    try {
      status.action = actionState(activeBrowserTabId())
    } catch {
      // 扩展或标签页正在销毁，忽略——工具栏回退到静态图标。
    }
  }
  return status
}

async function install(recoverManifest = false): Promise<boolean> {
  const archive = join(app.getAppPath(), 'vendor', 'violentmonkey', 'Violentmonkey-mv3-v2.50.0.zip')
  const file = await stat(archive)
  if (!file.isFile() || file.size !== releaseSize) return false
  const bytes = await readFile(archive)
  if (createHash('sha256').update(bytes).digest('hex') !== releaseHash) return false

  const { base, installed } = storage()
  await mkdir(base, { recursive: true })
  const staging = await mkdtemp(join(base, 'violentmonkey-install-'))
  try {
    const zip = join(staging, 'release.zip')
    const unpacked = join(staging, 'unpacked')
    await writeFile(zip, bytes)
    await mkdir(unpacked)
    await exec('tar.exe', ['-xf', zip, '-C', unpacked], { windowsHide: true })
    // 哈希校验的是**内置官方 ZIP**（`releaseHash`）；适配发生在解包后的暂存目录，
    // 因此官方原件与它的 SHA-256 都不受影响。
    await adaptInstalledManifest(unpacked)
    if (recoverManifest) {
      await rename(join(unpacked, 'manifest.json'), join(installed, 'manifest.json'))
    } else {
      await rename(unpacked, installed)
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return true
}

/**
 * 把解包目录里的清单适配成「只声明内核真实提供的能力」。
 *
 * 只改 `permissions` / `optional_permissions` 里那几个内核没有实现的名字，
 * 其余字节原样保留。扩展 ID 由**安装路径**派生（Chromium 的
 * `crx_file::id_util` 对 unpacked 扩展用路径生成），所以就地改写不会改变 ID——
 * 用户脚本与 GM 数据都挂在同一个 ID 下（`probe-extension-id-stability.cjs` 实测）。
 *
 * 清单先写到同卷的暂存目录并同步到磁盘，再原子替换。
 */
async function adaptInstalledManifest(directory: string): Promise<void> {
  const file = join(directory, 'manifest.json')
  const manifest: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!isPlainObject(manifest) || manifest.manifest_version !== 3 || typeof manifest.version !== 'string' ||
      typeof manifest.name !== 'string') throw new SyntaxError('Invalid Violentmonkey manifest')
  const removed = unadaptedPermissions(manifest)
  if (removed.length === 0) return
  const { manifest: adapted } = adaptExtensionManifest(manifest)
  const staging = await mkdtemp(join(dirname(directory), 'violentmonkey-manifest-'))
  try {
    const next = join(staging, 'manifest.json')
    const handle = await open(next, 'wx')
    try {
      await handle.writeFile(serializeManifest(adapted), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(next, file)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  console.info(`[extensions] Violentmonkey 清单已适配：移除未实现的权限 ${removed.join(', ')}`)
}

/**
 * 迁移已安装的扩展目录（升级路径）。
 *
 * 已启用的用户配置里躺着上一版装进去的**原始**清单，它每次启用 / 启动恢复都会再报一次
 * `ExtensionLoadWarning`。这里在加载前就地适配，保留：扩展 ID（路径派生）、
 * 该 ID 下的用户脚本与 GM 数据（分区存储），以及启用状态（`violentmonkey-enabled` 标记）。
 */
async function migrateInstalled(): Promise<void> {
  const { installed } = storage()
  try {
    await adaptInstalledManifest(installed)
  } catch (error) {
    const missing = !existsSync(join(installed, 'manifest.json'))
    if (!(error instanceof SyntaxError) && !missing) throw error
    if (!await install(true)) throw error
    console.info('[extensions] 已使用经过校验的内置发行包恢复 Violentmonkey 清单。')
  }
}

async function enable(canContinue: () => boolean): Promise<boolean> {
  const paths = storage()
  if (existsSync(paths.installed)) await migrateInstalled()
  else if (!await install()) return false
  if (!canContinue()) return false
  const [en, zh] = await Promise.all(['en', 'zh_CN'].map(locale =>
    readFile(join(paths.installed, '_locales', locale, 'messages.json'), 'utf8').then(text => JSON.parse(text))))
  translations = { en, zh }
  const native = extensions()
  const extension = await native.loadExtension(paths.installed)
  try {
    if (!canContinue() || !native.setUserScriptsAllowed?.(extension.id, true)) return false
    await writeFile(paths.enabled, '')
    const image = nativeImage.createFromPath(join(paths.installed, 'public', 'images', 'icon32b.png'))
    icon = image.isEmpty() ? undefined : image.toDataURL()
    enabledExtension = extension
    return true
  } finally {
    if (enabledExtension !== extension) {
      native.setUserScriptsAllowed?.(extension.id, false)
      native.removeExtension(extension.id)
    }
  }
}

export async function restoreViolentmonkey(): Promise<void> {
  if (!extensionStatus().supported || !existsSync(storage().enabled)) return
  try {
    await enable(() => true)
  } catch (error) {
    console.warn('[extensions] Violentmonkey could not be restored', error)
  }
}

export async function setViolentmonkeyEnabled(
  enabled: boolean,
  canContinue: () => boolean
): Promise<ExtensionChange> {
  if (changing || !extensionStatus().supported) return 'unavailable'
  if (enabled === Boolean(enabledExtension)) return 'changed'
  changing = true
  try {
    if (!enabled) {
      const extension = enabledExtension
      if (!extension) return 'unavailable'
      await rm(storage().enabled, { force: true })
      extensions().setUserScriptsAllowed?.(extension.id, false)
      for (const host of hosts.values()) host.close()
      extensions().removeExtension(extension.id)
      enabledExtension = undefined
      icon = undefined
      return 'changed'
    }
    if (!canContinue()) return 'unavailable'
    return await enable(canContinue) ? 'changed' : 'unavailable'
  } catch (error) {
    console.warn('[extensions] Violentmonkey state change failed', error)
    return 'unavailable'
  } finally {
    changing = false
  }
}

export function isViolentmonkeyPage(url: string): boolean {
  const parsed = URL.parse(url)
  return Boolean(enabledExtension && parsed?.protocol === 'chrome-extension:' &&
    parsed.host === enabledExtension.id && parsed.pathname === '/options/index.html')
}

export function createViolentmonkeyView(host: ViewHost): WebContentsView {
  const view = new WebContentsView({ webPreferences: {
    session: getPageSession(), nodeIntegration: false, contextIsolation: true, sandbox: true,
    preload: join(__dirname, '../preload/extension-view.js')
  } })
  const contents = view.webContents
  hosts.set(contents, host)
  contents.once('destroyed', () => hosts.delete(contents))
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebAddress(url) || isViolentmonkeyPage(url)) host.openTab(url)
    return { action: 'deny' }
  })
  const guardNavigation = (event: Event<{ url: string; isMainFrame: boolean }>) => {
    if (event.isMainFrame && (host.popup || !isViolentmonkeyPage(event.url))) event.preventDefault()
  }
  contents.on('will-frame-navigate', guardNavigation)
  contents.on('will-redirect', guardNavigation)
  return view
}

function viewHost(event: IpcMainEvent | IpcMainInvokeEvent): ViewHost | undefined {
  const host = hosts.get(event.sender)
  if (!host || !enabledExtension || event.senderFrame !== event.sender.mainFrame) return
  const url = URL.parse(event.senderFrame.url)
  if (url?.protocol === 'chrome-extension:' && url.host === enabledExtension.id &&
      url.pathname === (host.popup ? '/popup/index.html' : '/options/index.html')) return host
}

export function registerViolentmonkeyViewIpc(): void {
  ipcMain.on('extensions:view-config', event => {
    const host = viewHost(event)
    if (!host) { event.returnValue = null; return }
    const locale = settings().locale
    event.returnValue = {
      popup: host.popup, locale,
      messages: locale === 'zh-CN' ? translations.zh : translations.en
    }
  })
  ipcMain.on('extensions:view-close', event => {
    const host = viewHost(event)
    if (host?.popup) host.close()
  })
  ipcMain.on('extensions:view-size', (event, width: unknown, height: unknown) => {
    if (typeof width === 'number' && Number.isFinite(width) &&
        typeof height === 'number' && Number.isFinite(height)) {
      viewHost(event)?.resize?.(width, height)
    }
  })
  ipcMain.handle('extensions:view-open', (event, command: unknown, data: unknown) => {
    const host = viewHost(event)
    if (!host || !enabledExtension) return
    const dashboard = `chrome-extension://${enabledExtension.id}/options/index.html`
    let candidate: unknown
    if (command === 'OpenDashboard' && host.popup) candidate = dashboard + '#settings'
    if (command === 'OpenEditor' && host.popup) {
      const scriptId = typeof data === 'number' && Number.isSafeInteger(data) && data > 0 ? data : undefined
      candidate = dashboard + '#scripts/' + (scriptId ?? `_new/${host.tabId ?? ''}`)
    }
    if (command === 'TabOpen' && data && typeof data === 'object' && 'url' in data) candidate = data.url
    if (typeof candidate !== 'string' || (!isViolentmonkeyPage(candidate) && !isWebAddress(candidate))) return
    host.openTab(candidate)
    if (host.popup) setImmediate(host.close)
    return true
  })
}

export function closeViolentmonkeyPopup(window: BrowserWindow): void {
  popups.get(window)?.()
}

export async function toggleViolentmonkeyPopup(
  window: BrowserWindow,
  anchor: { right: number; bottom: number },
  active: WebContents | undefined,
  openTab: (url: string) => void
): Promise<boolean> {
  if (!enabledExtension || changing || window.isDestroyed()) return false
  if (popups.has(window)) { closeViolentmonkeyPopup(window); return true }
  const { width, height } = window.getContentBounds()
  const y = Math.max(0, Math.min(Math.round(anchor.bottom) + 4, height - 100))
  if (width <= 12 || height <= 100) return false
  const shell = window.webContents
  const close = () => {
    if (popups.get(window) !== close) return
    popups.delete(window)
    if (!window.isDestroyed()) {
      window.off('blur', close)
      window.off('resize', close)
      window.off('closed', close)
      window.contentView.removeChildView(view)
    }
    if (!shell.isDestroyed()) shell.off('before-mouse-event', onShellMouse)
    if (active && !active.isDestroyed()) active.off('before-mouse-event', onPageMouse)
    if (!contents.isDestroyed()) contents.close()
  }
  const onShellMouse = (_event: Event, input: MouseInputEvent) => {
    if (input.type === 'mouseDown' && (input.x < anchor.right - 42 || input.x > anchor.right ||
        input.y < anchor.bottom - 42 || input.y > anchor.bottom)) close()
  }
  const onPageMouse = (_event: Event, input: MouseInputEvent) => {
    if (input.type === 'mouseDown') close()
  }
  const resize = (requestedWidth: number, requestedHeight: number) => {
    const w = Math.min(width - 12, Math.max(240, Math.ceil(requestedWidth)))
    const x = Math.max(6, Math.min(Math.round(anchor.right) - w, width - w - 6))
    view.setBounds({ x, y, width: w, height: Math.min(height - y - 6, Math.max(80, Math.ceil(requestedHeight))) })
  }
  const view = createViolentmonkeyView({ popup: true, tabId: active?.id, openTab, close, resize })
  view.setBorderRadius(8)
  const contents = view.webContents
  popups.set(window, close)
  window.on('blur', close)
  window.on('resize', close)
  window.on('closed', close)
  shell.on('before-mouse-event', onShellMouse)
  active?.on('before-mouse-event', onPageMouse)
  contents.on('before-input-event', (event, input) => {
    if (input.key === 'Escape') { event.preventDefault(); close() }
  })
  window.contentView.addChildView(view)
  resize(320, 120)
  syncExtensionActiveTab(active)
  try {
    await contents.loadURL(`chrome-extension://${enabledExtension.id}/popup/index.html`)
    return true
  } catch {
    const dismissed = !popups.has(window)
    close()
    return dismissed
  }
}
