import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Session, WebContents } from 'electron'
import { sessionPartition } from './sessions'
import { KERNEL_DOCKS_DEVTOOLS_RIGHT } from './kernel-features'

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
 * - 停靠侧：**每次显式传 `mode`**（不带 mode 会落到独立窗口），取值 = 本次运行实测到的侧
 *   （`observedSides`）→ 分区偏好文件 → 下部。浮窗不还原。
 *   **运行期不再改停靠侧**：`right` 在 WCO 下会被 Electron 改成 `undocked`，唯一绕法是运行期
 *   调 `EUI.DockController…setDockSide`，但它会让页面顶部一块不再重绘（4399 窗口化实测：
 *   `capturePage()` 里右半边也是白的）。所以 `right` 在打上内核补丁
 *   （[`0010-devtools-dock-right-wco.patch`](../../../docs/kernel/0010-devtools-dock-right-wco.patch)，
 *   并把 `kernel-features.ts` 的开关打开）之前一律落回下部停靠。
 * - 语言：分区里从没处理过语言时，写入 `language = browserLanguage`
 *   （= 跟随 Chromium 的界面语言，而不是写死某个语言），并让前端重载一次生效。
 *   用户自己点过提示条（`language` 或 `disable-locale-info-bar` 已存在）就一律尊重，不再插手。
 * - 按键：在 DevTools 前端里捕获 F12 / `Ctrl+Shift+I` 并桥回主进程关闭（Chrome 就是这个行为）。
 *
 * 读的是 Electron 的内部偏好文件而不是公开 API：失败**一律降级**成"没记录"，
 * 最坏情况是首次开 DevTools 又用一次下部停靠，不会崩、也不会写坏别人的偏好。
 */

/** 停靠侧的首次默认值：与 2026-11-22 起的既有手感一致（下部）。 */
const FIRST_RUN_SIDE: DockSide = 'bottom'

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

/** 我们允许的停靠侧。浮窗（`undocked` / `detach`）不在其中，见 `desiredSide()`。 */
type DockSide = 'bottom' | 'left' | 'right'

const DOCK_SIDES = new Set<string>(['bottom', 'left', 'right'])

/**
 * 分区里记下的停靠侧 → 这次要停靠到哪一侧。
 *
 * 两条归一规则：
 * 1. `undocked` / `detach` **不还原**：本应用没有"把面板浮起来"的产品意图，而且 Electron 在
 *    WCO 开启时会把 `right` 主动改成 `undocked`，两者叠在一起会让浮窗变成永远回不去的坏状态。
 * 2. 内核不支持右侧停靠时（`KERNEL_DOCKS_DEVTOOLS_RIGHT === false`），`right` 落回下部。
 *    原因是应用侧绕法（运行期 `setDockSide`）会让页面顶部一块不再重绘——4399 窗口化时右半边
 *    整片白、内容"丢失"，用户 2026-11-28 报告的就是它。宁可不给右侧，也不给白边。
 */
function desiredSide(stored: string | undefined): DockSide {
  const side = stored !== undefined && DOCK_SIDES.has(stored) ? (stored as DockSide) : FIRST_RUN_SIDE
  if (side === 'right' && !KERNEL_DOCKS_DEVTOOLS_RIGHT) {
    console.info('[devtools] 当前内核没有右侧停靠补丁（docs/kernel/0009-*），退回下部停靠')
    return FIRST_RUN_SIDE
  }
  return side
}

/**
 * 打开时传哪个 `mode`。
 *
 * 现在就是记忆侧本身——**运行期不再改停靠侧**。曾经的"先左后右"绕法（`EUI.DockController…`
 * `setDockSide`）有两个副作用，两次都被用户抓到了：面板先左后右跳一下；以及页面顶部一块不再重绘
 * （白边/内容丢失）。两者都随"运行期改侧"消失，等内核补丁把右侧变原生能力后，右侧又能用了。
 */
function dockModeForOpen(side: DockSide): DockSide {
  return side
}


/**
 * 本次运行里**实测到**的停靠侧（按分区记）。
 *
 * 为什么不能只信分区 Preferences：Chromium 的偏好是**异步落盘**的，用户在 DevTools 里刚点完
 * "右侧"、马上按 F12 关掉再开，文件里往往还是上一个值——表现就是"设成右侧重开变下侧、
 * 设成别的又变右侧"（2026-11-28 用户报告）。DevTools 前端自己一定知道当前停在哪（无障碍播报
 * 里就写着 "已停靠至right" / "DevTools is docked to right"），关闭前读一次即可。
 */
const observedSides = new Map<string, DockSide>()

/**
 * 从 DevTools 的播报文本里认停靠侧（中英文都含 right/left/bottom 这几个词）。
 *
 * 只作为 `READ_DOCK_SIDE_SCRIPT` 的**兜底**判据：156 的文档 `innerText` 开头是 CSS，
 * 真正可靠的是 `document.body` 上的 dock 类名。留在这里是因为早期 142 前端确实只有文案
 * 可靠，而且单元层可以直接测这两个纯函数。
 */
function sideOfAnnouncement(text: string): DockSide | undefined {
  if (/取消停靠|undocked/i.test(text)) return undefined
  if (/\bright\b|至right/i.test(text)) return 'right'
  if (/\bleft\b|至left/i.test(text)) return 'left'
  if (/\bbottom\b|至bottom/i.test(text)) return 'bottom'
  return undefined
}

/** 关闭前的读取与"正在关闭"标记：连按 F12 时避免重复读写。 */
const closingSides = new WeakSet<WebContents>()

/**
 * 读出 DevTools 前端**自称**的停靠侧（只用于诊断日志，不写回记忆值）。
 *
 * 为什么不能用它决定"关掉重开用哪一侧"（2026-12-05 实测）：Electron 的
 * `InspectorFrontendHost.setIsDocked` 只有**布尔**参数（`inspectable_web_contents.cc:785`
 * `SetIsDocked(callback, docked)`），停靠侧根本不在那条通道上。156 的 DevTools 前端按下
 * 自己的"切换停靠侧"快捷键后，**只会改它自己的状态与播报文本，面板并不会移动**（实测连续
 * 按 8 次，页面视口一直在 1100×375 与 1100×375 之间不变，只有 body 类名与播报在
 * `right` / `bottom` 之间来回）。
 *
 * 旧实现拿这段播报当权威去覆盖记忆值，于是用户按过 DevTools 里的切侧之后，关闭再打开会被
 * 带去一个**它其实没停过**的侧——正是"设成右侧关闭再开又变成下侧"这一类报告的另一半。
 * 现在只在关闭时读一次、写进诊断日志，记忆值以"我们实际用哪一侧打开的"为准。
 */
const READ_DOCK_SIDE_SCRIPT = `(() => {
  const text = document.body ? String(document.body.innerText || '') : ''
  if (/取消停靠|undocked/i.test(text)) return 'undocked'
  const match = /(?:已停靠至|docked to)\\s*(left|right|bottom)/i.exec(text)
  return match ? match[1].toLowerCase() : ''
})()`

/**
 * 关掉 DevTools 之前读一次前端的说法（诊断 + 兜底）。
 *
 * 记忆值在**打开时**就已经记下（见 `togglePageDevTools`），这里只在"读到的侧与记忆值一致"
 * 时保持不变、不一致时**不覆盖**：前端可能报出一个它无法真正应用的侧（见
 * `READ_DOCK_SIDE_SCRIPT` 的说明）。
 */
function closeAfterRemembering(contents: WebContents, front: WebContents | null): void {
  if (closingSides.has(contents)) return
  closingSides.add(contents)
  const partition = sessionPartition(contents.session) ?? ''
  const done = (): void => {
    closingSides.delete(contents)
    if (!contents.isDestroyed() && contents.isDevToolsOpened()) contents.closeDevTools()
  }
  if (!front || front.isDestroyed()) {
    done()
    return
  }
  void front.executeJavaScript(READ_DOCK_SIDE_SCRIPT, true)
    .then((raw: unknown) => {
      const announced = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      const remembered = observedSides.get(partition)
      if (announced && remembered && announced !== remembered) {
        // 不覆盖：前端能播报一个它自己应用不了的侧（上面解释过）。
        console.info(`[devtools] 前端播报 ${announced}，与实际打开侧 ${remembered} 不一致；沿用实际侧`)
      }
      if (announced === 'undocked') observedSides.delete(partition)
    })
    .catch(() => { /* 读不到就保留打开时的记忆值 */ })
    .then(done)
}

/**
 * 开关页面视图的 DevTools（F12 与 `Ctrl+Shift+I` 共用）。
 *
 * 停靠侧的取值顺序：**本次运行实测到的** → 分区偏好文件 → 下部。
 * 浮窗不还原，右侧靠前端 API 挪过去；偏好每次现读，用户刚改过就立刻生效。
 */
export function togglePageDevTools(contents: WebContents): void {
  if (contents.isDestroyed()) return
  if (contents.isDevToolsOpened()) {
    const front = contents.devToolsWebContents
    closeAfterRemembering(contents, front && !front.isDestroyed() ? front : null)
    return
  }
  const partition = sessionPartition(contents.session) ?? ''
  const side = observedSides.get(partition) ?? desiredSide(readPrefs(contents.session).dockState)
  /**
   * 打开这一侧的同时把它记进本次运行的观测值。
   *
   * 为什么在这里就记（2026-12-05）：关闭那一刻的读取依赖 DevTools 前端**还活着**并且
   * 报出了播报文本；那条路在"原生 X 关闭""前端重载中"等情况下读不到。记住"我们是用哪一侧
   * 打开的"是零成本、且与用户此刻看到的一致——这样「关掉重开沿用同一侧」不再取决于一次
   * 跨进程脚本能否成功。
   */
  observedSides.set(partition, side)
  contents.openDevTools({ mode: dockModeForOpen(side) })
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
     *
     * 走 `togglePageDevTools()` 而不是直接 `closeDevTools()`：关闭前要先把**当前停靠侧**
     * 记下来（`closeAfterRemembering`）。这正是用户"设成右侧→关掉→重开又变下侧"的入口——
     * 焦点在 DevTools 里按 F12 关的那条路径。
     */
    setImmediate(() => {
      if (!page.isDestroyed()) togglePageDevTools(page)
    })
  })
  /**
   * 每次前端文档就绪都做两件事：装关闭键、把停靠侧挪到记忆值。
   *
   * 只装关闭键：**不再在这里改停靠侧**——运行期 `setDockSide` 有两个副作用（面板跳一下、
   * 页面顶部一块不再重绘），2026-11-28 都实测过。停靠侧只在打开时由 `openDevTools({mode})` 决定。
   */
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

