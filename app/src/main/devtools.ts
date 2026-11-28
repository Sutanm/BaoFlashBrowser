import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Session, WebContents } from 'electron'
import { sessionPartition } from './sessions'

/**
 * 页面视图的 DevTools 支撑（2026-11-28）。
 *
 * 为什么需要这一层：Electron **没有**「DevTools 偏好」的公开 API，但它在内部把 DevTools 自己
 * 写的偏好持久化在**分区**（StoragePartition，即我们的三个 Session）的 `Preferences` 里：
 *
 * ```json
 * { "electron": { "devtools": { "preferences": {
 *     "currentDockState": "\"right\"", "language": "\"browserLanguage\"", ... } } } }
 * ```
 *
 * 这解释了三件在真机上看得见、但在代码里找不到原因的事：
 *
 * 1. **停靠侧每次都被改回下部**：我们自己传了 `{ mode: 'bottom' }`，每次打开都把分区的
 *    `currentDockState` 覆盖成 `bottom`。不传 `mode` 时 Electron 走"上次停靠侧"，
 *    读的正是这个偏好。
 * 2. **换个标签页 DevTools 又变英文**：语言偏好也是**分区级**的。`bao://` 内部页在
 *    `bao-next-internal` 分区、网页在 `bao-next-pages` 分区——用户在新标签页上点过一次
 *    "Switch DevTools to Chinese"，只写了内部页那一个分区，网页分区仍是默认英文。
 *    （Chromium 142 对中文用户的 DevTools 默认就是英文 + 一条提示条。）
 * 3. **焦点进 DevTools 后 F12 关不掉**：按键落在 DevTools 自己的 WebContents 上，而 Electron
 *    **不为这个特殊 WebContents 发** `before-input-event`（实测：监听数 1、真实按键进了前端 DOM、
 *    回调 0 次）。只能在前端文档里装 keydown 捕获，再桥回主进程关闭。
 *
 * 于是这里的策略：
 * - 停靠侧：**每次都显式传 `mode`**（不带 mode 会落到独立窗口，见 `dockModeOf()`）。
 *   取值照抄分区里的 `currentDockState`，首次给下部；`right` 因本内核的例外（会变成独立窗口）
 *   退回下部停靠。偏好每次现读，用户刚改过就立刻生效。
 * - 语言：分区里从没处理过语言时，写入 `language = browserLanguage`
 *   （= 跟随 Chromium 的界面语言，而不是写死某个语言），并让前端重载一次生效。
 *   用户自己点过提示条（`language` 或 `disable-locale-info-bar` 已存在）就一律尊重，不再插手。
 * - 按键：在 DevTools 前端里捕获 F12 / `Ctrl+Shift+I` 并桥回主进程关闭（Chrome 就是这个行为）。
 *
 * 读的是 Electron 的内部偏好文件而不是公开 API：失败**一律降级**成"没记录"，
 * 最坏情况是首次开 DevTools 又用一次下部停靠，不会崩、也不会写坏别人的偏好。
 */

/** 停靠侧的首次默认值：与 2026-11-22 起的既有手感一致（下部）。 */
const FIRST_RUN_DOCK_MODE: DockMode = 'bottom'

interface StoredPrefs {
  /** 分区里记下的停靠侧（`bottom` / `left` / `right` / `undocked` …），没有则为 `undefined`。 */
  dockState: string | undefined
  /** 分区里是否已经对语言做过决定（`language` 或 `disable-locale-info-bar`）。 */
  languageDecided: boolean
}

const NO_PREFS: StoredPrefs = { dockState: undefined, languageDecided: false }

/** `persist:bao-next-pages` → `<userData>/Partitions/bao-next-pages/Preferences`。 */
function preferencesFile(session: Session): string | undefined {
  const partition = sessionPartition(session)
  if (!partition) return undefined
  return join(app.getPath('userData'), 'Partitions', partition.replace(/^persist:/, ''), 'Preferences')
}

/** Chromium 把偏好值再 JSON 编码一层（`"\"right\""`），这里退化一层。 */
function parseStoredValue(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : String(parsed)
  } catch {
    return raw
  }
}

/** 现读分区偏好（**不缓存停靠侧**：用户刚改过就要立刻生效，见 `togglePageDevTools()`）。 */
function readPrefs(session: Session): StoredPrefs {
  const file = preferencesFile(session)
  if (!file) return NO_PREFS
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      electron?: { devtools?: { preferences?: Record<string, string> } }
    }
    const stored = raw.electron?.devtools?.preferences ?? {}
    return {
      dockState: parseStoredValue(stored.currentDockState),
      languageDecided: stored.language !== undefined || stored['disable-locale-info-bar'] !== undefined
    }
  } catch {
    // 文件不存在 / 被 Chromium 正在写 / 结构变了：都按"没记录"处理（见文件头）。
    return NO_PREFS
  }
}

/** 语言是否已经处理过：播种成功后由我们置位，避免同一分区重复 reload。 */
const languageSeeded = new Set<string>()

function languageDecided(session: Session): boolean {
  const partition = sessionPartition(session) ?? ''
  if (languageSeeded.has(partition)) return true
  return readPrefs(session).languageDecided
}

/** 停靠侧的合法取值（Electron `OpenDevToolsOptions['mode']`）。 */
type DockMode = 'bottom' | 'left' | 'right' | 'undocked' | 'detach'

const DOCK_MODES = new Set<string>(['bottom', 'left', 'right', 'undocked', 'detach'])

/**
 * 决定这次用哪个 `mode`。
 *
 * **每次都显式传 `mode`**，不用"不带 mode 让 Electron 恢复"：
 * 2026-11-28 复现到不带 mode 会落在**独立窗口**（`DevTools is undocked`），
 * 即使同一进程里刚刚才停靠过（用户报的"设置好停靠后，再次 F12 打开的却是弹窗"）。
 * 显式 `mode` 是确定性的；不确定的只有 `right`（见下）。
 *
 * `right` 在本内核（E39.8.10 + 本仓库补丁）下两种走法都会变成"取消停靠"：
 * `mode: 'right'` 与"恢复 right 偏好"落到同一个结果，而 DevTools 自带的停靠菜单
 * （Electron 的原生上下文菜单）里选右侧是能停靠的。没有可选的手段去复现那条路径，
 * 因此 `right` 记忆退回下部停靠——**保持"停靠"成立**，绝不弹成独立窗口。
 */
function dockModeOf(dockState: string | undefined): { mode: DockMode; degraded: boolean } {
  if (dockState === undefined) return { mode: FIRST_RUN_DOCK_MODE, degraded: false }
  if (dockState === 'right') return { mode: FIRST_RUN_DOCK_MODE, degraded: true }
  if (DOCK_MODES.has(dockState)) return { mode: dockState as DockMode, degraded: false }
  return { mode: FIRST_RUN_DOCK_MODE, degraded: false }
}

/**
 * 开关页面视图的 DevTools（F12 与 `Ctrl+Shift+I` 共用）。
 *
 * 停靠侧照抄分区里的记忆（`currentDockState`），首次给下部；`right` 因内核例外退回下部。
 * 偏好**每次现读**，不缓存：用户刚在 DevTools 里改过停靠侧，下一次按 F12 就要按新值开。
 */
export function togglePageDevTools(contents: WebContents): void {
  if (contents.isDestroyed()) return
  if (contents.isDevToolsOpened()) {
    contents.closeDevTools()
    return
  }
  const { mode, degraded } = dockModeOf(readPrefs(contents.session).dockState)
  if (degraded) {
    console.info('[devtools] 本内核无法恢复 right 停靠（会变成独立窗口），改用下部停靠')
  }
  contents.openDevTools({ mode })
}

/**
 * 播种 DevTools 的语言偏好：`browserLanguage` = 跟随 Chromium 的界面语言。
 *
 * 为什么不写死 `zh-CN`：DevTools 的取值里 `browserLanguage` 是"跟随浏览器"的语义；
 * 将来应用做 i18n、在 ready 之前按用户选择 `appendSwitch('lang', …)`，DevTools 会自动跟上，
 * 不需要再改这里。写死语言反而会把已经统一的选项拆成两套。
 *
 * 为什么要 reload：语言是在前端启动时读的，写偏好不会即时生效（DevTools 自己切语言也是重载）。
 * 只在前端文档就绪后写一次，且只在分区从未处理过语言时写。
 */
const BROWSER_LANGUAGE_SCRIPT = `(() => {
  try {
    InspectorFrontendHost.setPreference('language', '"browserLanguage"')
    InspectorFrontendHost.setPreference('disable-locale-info-bar', 'true')
    return 'ok'
  } catch (error) {
    return 'error: ' + (error && error.message ? error.message : String(error))
  }
})()`

function seedLanguage(session: Session, front: WebContents): void {
  if (languageDecided(session)) return
  const run = (): void => {
    if (front.isDestroyed()) return
    void front.executeJavaScript(BROWSER_LANGUAGE_SCRIPT).then((result) => {
      if (result !== 'ok') return
      /**
       * **写成功之后**才标记已处理：用户可能在播种还没跑完时就关掉 DevTools（前端随之销毁），
       * 那一次什么都没写成；标记必须留给下一次打开重试，否则这个分区的语言会永远是默认英文。
       */
      languageSeeded.add(sessionPartition(session) ?? '')
      if (!front.isDestroyed()) front.reload()
    }).catch(() => { /* 前端结构变了就放弃，不影响 DevTools 正常使用 */ })
  }
  if (front.isLoading()) front.once('did-finish-load', run)
  else run()
}

/**
 * DevTools 自己拿到焦点时的关闭键。
 *
 * **为什么不用 `before-input-event`**：它挂在 DevTools 的 WebContents 上收不到任何事件
 * （2026-11-28 实测：监听数确实是 1，真实 F12 也进了前端 DOM，但回调一次都没跑——
 * Electron 不会为 devtools 这个特殊 WebContents 发 `before-input-event`）。
 *
 * 可行的是**在 DevTools 前端文档里装一个 keydown 捕获**，再用 `console-message` 把"要关"
 * 这件事带回主进程（同一组实测：console 能到主进程，DOM 能收到真实按键）。
 * 注意前端会重载（语言播种、DevTools 自己刷新），所以每次 `did-finish-load` 都要重装一次。
 */
const CLOSE_MARKER = '__bao_devtools_close__'

const INSTALL_KEYS_SCRIPT = `(() => {
  if (window.__baoDevtoolsKeys) return 'installed'
  window.__baoDevtoolsKeys = true
  window.addEventListener('keydown', (event) => {
    const key = (event.key || '').toLowerCase()
    const toggle = event.key === 'F12' ||
      (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && key === 'i')
    if (!toggle) return
    event.preventDefault()
    event.stopPropagation()
    console.log('${CLOSE_MARKER}')
  }, true)
  return 'installed'
})()`

const boundFronts = new WeakSet<WebContents>()

function bindDevToolsKeys(page: WebContents, front: WebContents): void {
  if (boundFronts.has(front)) return
  boundFronts.add(front)
  front.on('console-message', (_event, _level, message) => {
    if (message !== CLOSE_MARKER) return
    /**
     * 必须**延后一拍**再关：这个回调是 DevTools 前端自己 `console.log` 的同步尾巴，
     * 在这里直接 `closeDevTools()` 会销毁正在执行脚本的那个 WebContents——2026-11-28 实测
     * 主进程直接退出（退出码 `0xFFFF0003`，日志里表现为整个应用消失）。
     */
    setImmediate(() => {
      if (!page.isDestroyed() && page.isDevToolsOpened()) page.closeDevTools()
    })
  })
  const install = (): void => {
    if (front.isDestroyed()) return
    void front.executeJavaScript(INSTALL_KEYS_SCRIPT).catch(() => {
      // 前端结构/权限变化时装不上就放弃：F12 在页面里仍然可用，不影响 DevTools 本身。
    })
  }
  front.on('did-finish-load', install)
  install()
}

/**
 * 给一个页面视图接上 DevTools 支撑（在 `bind()` 里调用；同一个视图重复绑定无副作用）。
 *
 * **必须等 `devToolsWebContents` 就绪**：`devtools-opened` 触发时它还是 `null`
 * （2026-11-28 实测：事件里取到 null，约 500 ms 后才拿到），所以这里轮询到它出现为止；
 * 否则按键监听与语言播种会静默变成空操作——现象就是"焦点进了 DevTools，F12 关不掉"。
 */
export function bindDevToolsSupport(contents: WebContents): void {
  contents.on('devtools-opened', () => attachWhenReady(contents, 0))
}

/** 最多等 1 s（20 × 50 ms）；仍未就绪就放弃，不影响 DevTools 正常使用。 */
function attachWhenReady(page: WebContents, attempt: number): void {
  if (page.isDestroyed()) return
  const front = page.devToolsWebContents
  if (front && !front.isDestroyed()) {
    bindDevToolsKeys(page, front)
    seedLanguage(page.session, front)
    return
  }
  if (attempt >= 20) return
  setTimeout(() => attachWhenReady(page, attempt + 1), 50)
}
