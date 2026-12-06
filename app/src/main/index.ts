import { app, BrowserWindow, Menu, protocol } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBrowserWindow, flushSession, holdSession, registerBrowserIpc, sessionRestorePending } from './browser-window'
import { flushDownloads, initDownloads } from './downloads'
import { configureFlashPlugin } from './plugins'
import { ruffleSchemePrivileges, registerRuffleIpc } from './ruffle'
import { registerPopupChromeIpc } from './popup-chrome'
import { registerWindowControlIpc } from './window-control'
import { registerNetBroker } from './net-broker'
import { internalSchemePrivileges } from './internal-pages'
import { closeStorage, initStorage, markSessionExit, session as storedSession, sessionExit, settings } from './storage'
import { sessionTabCount } from '../shared/session'
import type { SessionSnapshot } from '../shared/session'
import { backgroundSmoke, hiddenSmoke } from './automation'

app.setName('BaoFlashBrowser Next')

/**
 * 单实例 + 二次启动开新窗口（Chrome / Edge 语义）。
 *
 * 为什么必须单实例：多开时两个进程共用同一份 `userData`——session 库、设置、Flash 缓存
 * 都是同一份。两边都会 `markSessionExit()` 并各自节流写 session，最后谁写算谁的，
 * 「上次打开的标签」会被另一个实例覆盖。
 *
 * 二次启动**不是**聚焦旧窗口：浏览器语义是再开一个窗口（命令行带 http(s) 地址时，
 * 用它当新窗口的第一个标签）。这一点与老项目 `BaoFlashBrowser` 一致。
 *
 * 锁按 `userData` 目录分裂：冒烟每个用例都用 `--user-data-dir=<临时目录>`
 * （`tests/smoke/helpers.cjs`），所以并行跑不会互相抢锁。
 */
const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) app.quit()

// 浏览器外壳不挂 Electron 默认应用菜单：否则 Ctrl+W / Ctrl+R 等快捷键会被
// 默认菜单的 accelerator 抢走，标签级快捷键无法生效（架构 §3 商标交互沿用 Chrome 式目标）。
Menu.setApplicationMenu(null)

/**
 * 允许 DevTools 停靠在右侧（我们自绘窗口控件，不与它抢位置）。
 *
 * **156 起这个开关已不再需要**：142 时代的内核补丁 0010 用
 * `--bao-devtools-dock-right` 门控"跳过 WCO 强制取消停靠"，那时的写法只能把开关加在
 * WCO 判断的外层。156 版补丁
 * [`0001-156-devtools-explicit-dock-side-wins`](../../docs/kernel/0001-156-devtools-explicit-dock-side-wins.patch)
 * 改成了把整个 WCO 覆写挪进 `if (dock_state_.empty())`——只有"用户没显式指定停靠侧"时
 * 才套用这个启发式，所以显式 `openDevTools({mode:'right'})` 天然生效，不需要任何开关。
 *
 * 保留这一行是为了**过渡期兼容**：万一回退到 142 内核，它仍然必需；未打补丁的内核
 * 会把未知开关当普通参数忽略，不会报错。等 156 稳定、142 运行时不再保留时可以删掉。
 */
app.commandLine.appendSwitch('bao-devtools-dock-right')

/**
 * 自动化模式下关闭 Chromium 的后台节流，避免不可见窗口的页面定时器影响回归结果。
 */
if (hiddenSmoke || backgroundSmoke) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
}

// 自定义 scheme 必须在 ready 之前登记，而且**只能调用一次**（多次调用会覆盖而不是追加）。
// Ruffle 的资源协议与内部页 `bao://settings` 因此合并成一次登记。
protocol.registerSchemesAsPrivileged([...ruffleSchemePrivileges(), ...internalSchemePrivileges()])

// 内核插件注册必须在 ready 之前写入命令行（架构 §3 引擎）。
const flash = configureFlashPlugin()
registerBrowserIpc()
registerRuffleIpc()
registerPopupChromeIpc()
registerWindowControlIpc()
// 引擎网络 broker：按 crossdomain.xml 放行 Ruffle 的跨域读（架构 §3 引擎）。
registerNetBroker()

function shellDocument(): string {
  const devUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  return devUrl ? new URL(devUrl).href : pathToFileURL(join(__dirname, '../renderer/index.html')).href
}

/**
 * 命令行里第一个 http(s) 参数（`BaoFlashBrowser Next.exe <网址>`）。
 *
 * **不要给 `argv` 默认值**：`address: string | undefined = initialAddress()` 这种写法在实参
 * 显式传 `undefined` 时仍会求值，于是「二次启动没带网址」会落回首实例的 `process.argv`——
 * 打开上次启动时那个网址，而不是空白新标签页（2026-11-28 审计 P2）。两个入口因此分开：
 * 首实例用 `startupAddress()`，二次启动用 `firstWebAddress(argv)`。
 *
 * 传 `argv` 是为了二次启动：`second-instance` 给的是**新实例**的命令行，形状与
 * `process.argv` 一致（打包后第 0 项是 exe，开发态前两项是 electron 与 app 目录）。
 */
function firstWebAddress(argv: readonly string[]): string | undefined {
  return argv.slice(app.isPackaged ? 1 : 2).find((arg) => /^https?:\/\/\S+$/i.test(arg))
}

/** 首实例启动时的地址（只从 `process.argv` 读）。 */
function startupAddress(): string | undefined {
  return firstWebAddress(process.argv)
}

async function openShellWindow(
  session?: { crashSession?: SessionSnapshot; initialSession?: SessionSnapshot },
  /**
   * 首个标签的地址。`undefined` 明确表示**空白新标签页**——不再隐式回落到启动地址，
   * 所以「新建窗口」与「二次启动不带网址」开出来的都是空白页。
   */
  address?: string
): Promise<void> {
  await createBrowserWindow({
    shellUrl: shellDocument(),
    flash: flash.enabled,
    flashHint: flash.hint,
    initialAddress: address,
    ...session
  })
}

/**
 * 启动顺序（架构 §4 数据）：先开业务库并应用设置，**再**建窗口。
 *
 * 主题必须在第一个窗口之前就位，否则暗色下会先闪一下亮色；存储失败不阻断浏览，
 * `initStorage()` 会退化成默认设置并让写入返回稳定错误码。
 *
 * 启动行为由设置项 `session.startup` 决定（Chrome 的 `On startup`）：
 * - `newtab`（默认）：正常退出后重启**不恢复**，一律是新标签页；只有上次异常退出
 *   （`session.last-exit === 'crash'`）且确实存有会话时，才把会话交给首个窗口挂起，
 *   由外壳提示条等用户点「恢复标签页」；
 * - `continue`：用户明确要求「继续上次会话」，启动即恢复，不再提示。
 *
 * 无论哪种模式，启动时都先把标记改回 `crash` 武装（本次若再崩溃，下次能识别），
 * 命令行显式带网址时则不恢复也不提示（用户当下要打开的东西优先）。
 */
const started = app.whenReady()
  .then(async () => {
    // 第二实例：拿到锁失败后什么都不做 —— 不读会话、不武装退出标记、不建窗口。
    // 建窗由第一实例在 `second-instance` 里完成。
    if (!primaryInstance) return
    await initStorage()
    await initDownloads()
    const saved = startupAddress() ? undefined : storedSession()
    /**
     * `'pending'` = 上次的恢复提示**没人回答**（用户直接退出或关掉了提示窗口）。
     *
     * 这种启动必须继续提示，否则保存的会话会在本次的某次写盘里被覆盖掉——「看不到提示」
     * 和「没有会话」是两件事，不能混（2026-11-26 审计）。
     */
    const exit = sessionExit()
    const awaitingRestore = (exit === 'crash' || exit === 'pending') && !!saved && sessionTabCount(saved) > 0
    // 先武装再开窗口：武装失败只影响下一次崩溃检测，不阻断启动。
    markSessionExit(awaitingRestore ? 'pending' : 'crash')
    if (saved && settings().sessionStartup === 'continue') {
      // 「继续上次会话」：恢复即用户已选择，不需要再问一次。
      await openShellWindow({ initialSession: saved })
      return
    }
    if (awaitingRestore && saved) {
      // 用户回答之前不许覆盖磁盘上的崩溃会话（否则提示条还在、内容已经没了）。
      holdSession()
      await openShellWindow({ crashSession: saved })
      return
    }
    // 命令行显式带网址：用它当首个标签（`startupAddress()` 只在这里读，不再当默认值）。
    await openShellWindow(undefined, startupAddress())
  })
  .catch((error: unknown) => {
    console.error('浏览器外壳启动失败。', error)
    app.exit(1)
  })

/**
 * 二次启动：在新窗口里打开（Chrome / Edge 语义）。命令行带地址时用它当首个标签。
 *
 * 等 `started` 再建窗：第二实例可能赶在首次启动的 `initStorage()` 之前到达，
 * 那时候设置还没应用、主题也没就位。
 */
app.on('second-instance', (_event, argv) => {
  if (!primaryInstance) return
  // 只认**新实例**的命令行：没有网址就是 `undefined` → 空白新标签页。
  const address = firstWebAddress(argv)
  void started
    .then(() => openShellWindow(undefined, address))
    .catch((error: unknown) => console.error('二次启动新建窗口失败。', error))
})

/** 正常退出：先冻结会话内容，再把退出标记改成 `clean`（硬杀时这两步都来不及）。 */
let downloadShutdown: Promise<void> | undefined
app.on('before-quit', (event) => {
  const downloads = downloadShutdown ?? flushDownloads()
  if (downloads) {
    event.preventDefault()
    if (!downloadShutdown) {
      downloadShutdown = downloads
      void downloads.finally(() => {
        downloadShutdown = undefined
        app.quit()
      })
    }
    return
  }
  flushSession()
  /**
   * 提示还没被回答时**不能**写 `clean`：那会让下次启动不再提示，磁盘上那份崩溃会话随后
   * 被本次的空白会话覆盖（2026-11-26 审计）。关掉提示窗口也算"没回答"。
   */
  markSessionExit(sessionRestorePending() ? 'pending' : 'clean')
})
app.on('will-quit', () => closeStorage())

/**
 * 新建窗口请求。当前默认生命周期仍是单窗口，此事件留给多窗口入口与真实产物冒烟：
 * 冒烟需要验证窗口销毁后旧事件不会污染新建窗口（架构 §3、§6）。
 */
const appEvents = app as unknown as { on(event: string, listener: () => void): void }
appEvents.on('bao-next:open-window', () => {
  void openShellWindow().catch((error: unknown) => console.error('新建窗口失败。', error))
})

app.on('activate', () => {
  if (primaryInstance && BrowserWindow.getAllWindows().length === 0) {
    void openShellWindow().catch((error: unknown) => console.error('新建窗口失败。', error))
  }
})

app.on('window-all-closed', () => app.quit())
