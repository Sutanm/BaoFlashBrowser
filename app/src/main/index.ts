import { app, BrowserWindow, Menu, protocol, safeStorage } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBrowserWindow, flushSession, holdSession, registerBrowserIpc, sessionRestorePending } from './browser-window'
import { restoreViolentmonkey } from './violentmonkey'
import { flushDownloads, initDownloads } from './downloads'
import { configureFlashPlugin } from './plugins'
import { ruffleSchemePrivileges, registerRuffleIpc } from './ruffle'
import { registerPopupChromeIpc } from './popup-chrome'
import { abortExtensionAuthFlows, installExtensionAuthFlow } from './extension-auth-window'
import { registerWindowControlIpc } from './window-control'
import { registerNetBroker } from './net-broker'
import { internalSchemePrivileges } from './internal-pages'
import { closeStorage, initStorage, markSessionExit, session as storedSession, sessionExit, settings, vaultDatabase } from './storage'
import { applyDefaultZoomSessions } from './default-zoom'
import { sessionTabCount } from '../shared/session'
import type { SessionSnapshot } from '../shared/session'
import { backgroundSmoke, hiddenSmoke } from './automation'
import { createPasswordCaptureService } from './password-capture'
import { createPasswordVault } from './password-vault'
import { registerPasswordIpc } from './password-ipc'
import { createViewGate } from './view-gate'
import { helloAvailability, helloAvailableNow, helloVerify } from './native-view-gate'
import { createPasswordSavePrompt } from './password-save-prompt'
import { createFillScheduler } from './password-fill'
import { buildReadCredentialScript } from './password-fields-script'
import { vaultOriginOf } from '../shared/password-credential'
import { trace } from './password-trace'
import { canAutofillOnUrl, isFillable, pickCredentialFor } from '../shared/password-credential'
import { controllers } from './browser-window/controllers'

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

/**
 * 密码捕获服务（P 系列 P1-b）。
 *
 * **进程级单例**：捕获状态按 `webContents.id` 存，跨窗口天然隔离；每个窗口只是把
 * 自己的页面视图 `attach` 进来，所以没必要按窗口各建一个。
 *
 * P1-b 阶段 `readCredentials` 只做"能拿到值"的最小实现（见下），真正的
 * "只在用户确认时单次回读明文"要等 P2（保险库存在之后）才有意义——现在没有
 * 保存目标，取到值也只用于判断去重。`onCandidate` 同样只记日志，
 * UI 与去重提示在 P1-c/P2 接。
 */
/**
 * 密码保险库（P 系列 P2）。
 *
 * **进程级单例**，与捕获服务同构。密钥在 `userData/password-key.json`
 * （独立于 `db/`），密文条目在业务库的 `password_entries` 表。
 *
 * 启动时**只加载密钥、不建库**：首次启用必须由用户显式触发
 * （`initVault()`），因为建库会写密钥文件——启动期的隐式写入会让
 * "用户从没同意存密码"变成既成事实。
 *
 * 加载失败不影响浏览：状态是 `retrying` / `blocked` / `unavailable`，
 * 三者都只影响密码功能，不动任何数据。
 */
const passwordVault = createPasswordVault({
  userDataDirectory: app.getPath('userData'),
  // 直接传 Electron 的 safeStorage：它的异步 API 已在 P2 前置实测可用。
  // 不做自研 keyring——老项目那个 PowerShell 子进程正是 09-20 事故的超时来源。
  safeStorage,
  db: () => vaultDatabase()
})

/**
 * 自动填充调度器（P 系列 P2-UI 填充接线）。
 *
 * `resolveCredential` 是整条链路的**唯一数据源**——它把"这个页面该用哪份凭据"
 * 交给纯逻辑 `pickCredentialFor()` 判，自己只做"解密"这一件有副作用的事。
 *
 * 三道门禁（缺一不填）：
 *   1. `canAutofillOnUrl()`：只有 http(s) 才填（`file:` / 自定义协议没有站点归属）；
 *   2. `pickCredentialFor()`：**完整来源**（scheme + host + 端口）精确匹配；
 *      同一站点的父/子域可互相取（通用规则，不逐站登记），兄弟子域不互通；
 *   3. `isFillable()`：解出来的密码非空。
 *
 * 保险库没就绪时直接返回 `undefined`——不填，而不是填个空串进去。
 */
const passwordFill = createFillScheduler({
  resolveCredential(contents) {
    const snapshot = passwordVault.snapshot()
    if (!snapshot.initialized) {
      trace('fill.no-credential', { reason: 'vault-not-ready', status: snapshot.status })
      return undefined
    }
    let url = ''
    try {
      url = contents.getURL()
    } catch {
      trace('fill.no-credential', { reason: 'no-url' })
      return undefined
    }
    if (!canAutofillOnUrl(url)) {
      trace('fill.no-credential', { reason: 'url-not-allowed', url })
      return undefined
    }

    const all = passwordVault.list()
    const entry = pickCredentialFor(all, url)
    if (!entry) {
      trace('fill.no-credential', {
        reason: 'no-matching-origin',
        url,
        wantedOrigin: vaultOriginOf(url),
        knownOrigins: all.map((item) => item.origin).slice(0, 5).join(',')
      })
      return undefined
    }

    const revealed = passwordVault.reveal(entry.id)
    if (!revealed.ok || revealed.password === undefined) {
      trace('fill.no-credential', { reason: 'reveal-failed', host: entry.host, code: revealed.reason })
      return undefined
    }
    const credential = { username: entry.username, password: revealed.password }
    if (!isFillable(entry, credential)) {
      trace('fill.no-credential', { reason: 'not-fillable', host: entry.host })
      return undefined
    }
    trace('fill.credential', {
      host: entry.host, userLen: entry.username.length, passLen: credential.password.length
    })
    return credential
  },
  /**
   * 按**帧自己的 URL** 取凭据（老项目的做法，2026-12-08 补上）。
   *
   * 为什么必须有：4399 的登录框在 `ptlogin.4399.com` 的 iframe 里，
   * 而主框架是 `www.4399.com`。只用主框架 URL 取凭据时，
   * 探测到的 iframe 表单匹配不上 → 29 次 `no-form`。
   */
  resolveCredentialForFrame(_contents, frameUrl) {
    if (!passwordVault.snapshot().initialized) return undefined
    if (!canAutofillOnUrl(frameUrl)) return undefined
    const entry = pickCredentialFor(passwordVault.list(), frameUrl)
    if (!entry) return undefined
    const revealed = passwordVault.reveal(entry.id)
    if (!revealed.ok || revealed.password === undefined) return undefined
    return { username: entry.username, password: revealed.password }
  },
  onFilled(contents, attempt) {
    const host = hostOfContents(contents)
    trace('fill.filled', { host, fields: attempt.filledFields })
    console.info(`[password] 已填充 host=${host} fields=${attempt.filledFields}`)

    /*
     * 轻提示：告诉用户"刚才有东西被填进去了"。
     *
     * 没有它，页面上的值凭空出现会让人怀疑是不是中了什么。
     * 时长 1600ms——够扫一眼，又不会挡事。
     *
     * 广播到**所有窗口**（与保存提示同一考虑）：填充发生在某个页面视图上，
     * 但用户可能在另一个窗口。保险库是进程级的，提示也不该归属单个窗口。
     */
    for (const controller of controllers.values()) {
      controller.showHint({ text: `已自动填充 ${host}`, durationMs: 1600 })
    }
  }
})

/** 诊断用的 host（取不到就空串，不抛）。 */
function hostOfContents(contents: { getURL(): string }): string {
  try {
    return new URL(contents.getURL()).hostname
  } catch {
    return ''
  }
}

/**
 * 保存密码提示（P2-UI Phase B）。
 *
 * 只在**保险库已启用**时才真的弹（见 `password-save-prompt.ts` 的 `offer`）：
 * 没启用时用户点「保存」也存不进去，那种提示是骗人的。
 *
 * `onChange` 要广播到**所有窗口**：捕获发生在某个页面视图上，
 * 但提示要出现在用户当前看的那个窗口——而保险库是进程级的，不归属任何窗口。
 */
const passwordSavePrompt = createPasswordSavePrompt({
  vault: passwordVault,
  onChange() {
    for (const controller of controllers.values()) controller.refreshProjection()
  }
})

/**
 * 从文档 URL 取 origin（`scheme://host:port`）。取不到返回空串。
 *
 * 只做解析，不做判定——`http` 与 `https` 的区别由填充侧决定。
 */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/**
 * 查看门禁（P3）。
 *
 * C 档（自定义查看密码 + PBKDF2）是默认通道，跨平台可用。
 * A 档（Windows 系统凭据对话框）本轮不做——见 `docs/reports/2026-12-07-p3-view-gate.md`。
 *
 * 失败计数与凭据都放在 `userData` 根下（**不进业务库**）：
 * 清浏览数据 / `resetAll` 不该顺带解锁。
 */
const viewGate = createViewGate({
  userDataDirectory: app.getPath('userData'),
  vault: passwordVault,
  /*
   * A 档（Windows Hello）。
   *
   * `helloAvailable` 是**同步**读启动时探到的缓存——门禁的阶段判定在 IPC handler
   * 里，不能等异步探测。探不到就是 false，全部降级 C 档（用户自定义查看密码）。
   *
   * `helloVerify` 注入而不是让门禁直接 import：单测里可以给假实现，不弹系统对话框。
   */
  helloAvailable: helloAvailableNow,
  helloVerify: (hwnd, message) => helloVerify(hwnd, message)
})

const passwordCapture = createPasswordCaptureService({
  async readCredentials(contents, candidate) {
    /*
     * 回读明文：**逐帧**执行，而不是 `contents.executeJavaScript`。
     *
     * 2026-12-07 实测 4399：登录框在跨站 iframe（`ptlogin.4399.com`）里，
     * 主框架查询返回 null。`contents.executeJavaScript` 只在主框架跑，
     * 所以这条回读路径在 iframe 场景下**永远返回 undefined**。
     *
     * `WebFrameMain.executeJavaScript` 在该帧自己的文档里执行，
     * 不受同源策略限制——跨源子帧也能读。这与 P1-c 填充用的是同一个手段。
     */
    if (!candidate.passwordFieldIds[0]) return undefined
    const script = buildReadCredentialScript()

    let frames: Electron.WebFrameMain[]
    try {
      frames = contents.mainFrame.framesInSubtree
    } catch {
      return undefined
    }

    for (const frame of frames) {
      try {
        const value = (await frame.executeJavaScript(script)) as
          | { password?: unknown; username?: unknown }
          | null
        if (!value || typeof value.password !== 'string' || !value.password) continue
        return { username: String(value.username ?? ''), password: String(value.password) }
      } catch {
        // 该帧未就绪 / 已移除：跳过
      }
    }
    // 取不到就当没发生（老项目口径：保守放弃，不误报）。
    return undefined
  },
  /**
   * 页面上出现密码框 → 立刻补填（2026-12-08）。
   *
   * 这是「保存了密码但再次点开弹窗不会填」的修复点：
   * 登录弹层是**点击后才插入**的，导航后的时间阶梯早就跑完了。
   *
   * 走 `fillOnFormDetected()`：先立刻试一次，再补 200/600/1200ms 三档
   * （框刚插入时常常还不可见，早试会 `no-form`）。
   */
  onFormDetected(contents) {
    passwordFill.fillOnFormDetected(contents)
  },
  onCandidate(_contents, candidate, credentials) {
    // 诊断行**不含凭据**：明文长度都不打，只打"有没有"。
    console.info(
      `[password] 捕获候选 host=${candidate.host} fields=${candidate.passwordFieldIds.length}` +
        ` user=${credentials.username ? 'yes' : 'no'} pass=${credentials.password ? 'yes' : 'no'}`
    )
    /*
     * 交给提示。明文在这里进主进程内存槽，**不进 BrowserState**。
     *
     * `shouldPromptSave()` 的判定在服务内部（没有明文 / 没有 host / 保险库没启用 → 不弹）。
     */
    passwordSavePrompt.offer({
      host: candidate.host,
      username: credentials.username,
      password: credentials.password,
      // `origin` 从文档 URL 取：保险库按完整来源匹配（http 条目只填 http 页面）
      origin: originOf(candidate.url),
      title: candidate.title ?? ''
    })
  }
})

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
    passwordCapture,
    passwordSavePrompt,
    passwordFill,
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
    /**
     * 扩展登录窗口（`chrome.identity.launchWebAuthFlow` 的应用层半）。
     *
     * 必须**早于**任何扩展加载：暴力猴恢复（`restoreViolentmonkey()`）之后，
     * 用户的同步配置一旦触发 OAuth 就会立刻用到这里注册的 handler；
     * 没注册时内核只会返回「launchWebAuthFlow is not available」。
     */
    installExtensionAuthFlow()
    await restoreViolentmonkey()
    /**
     * 默认缩放是**会话级**的（内核补丁 0016）：必须在建第一个页面视图之前下发，
     * 否则首个导航会把默认档写进 per-host 表（默认档 ≠ 100% 时的旧缺陷）。
     */
    applyDefaultZoomSessions()
    await initDownloads()
    /**
     * 加载密码保险库密钥。
     *
     * **只加载、不建库**（建库要用户显式启用）。失败不阻断启动：
     * 捕获与填充会在状态非 `ok` 时自行放弃，页面浏览完全不受影响。
     * 这里不 await 失败——`loadKey()` 自己吞掉分类，只返回快照。
     */
    // 密码管理 IPC：独立注册，不依赖任何窗口（保险库是进程级单例）。
    registerPasswordIpc(passwordVault, viewGate)
    /*
     * A 档可行性探针：开机查一次 Windows Hello 可用性并记录。
     *
     * **只记日志，不改行为**——A 档接线是下一步的事。这条日志的价值是：
     * 打包后如果 Hello 不可用，原因（插件没进包 / ABI 不匹配 / 系统不支持）
     * 在日志里一眼能看出来，不用再猜。
     */
    void helloAvailability().then((availability) => {
      console.info(
        `[view-gate] Windows Hello 可用性：${availability ?? '不可用（或原生插件缺失，走 C 档）'}`
      )
      /*
       * 同时写文件埋点。
       *
       * 打包后的 GUI 应用**不写 stdout**（没有控制台），`console.info`
       * 在产物里看不到——2026-12-08 验打包时就卡在这：日志一行都读不到。
       * 文件通道与 stdout 无关，两种形态都能验。
       */
      trace('view-gate.hello', { availability: availability ?? 'unavailable' })
    })
    const vaultSnapshot = await passwordVault.loadKey()
    if (vaultSnapshot.status !== 'ok') {
      console.info(
        `[vault] 密码保险库未就绪：status=${vaultSnapshot.status}` +
          (vaultSnapshot.issue ? ` issue=${vaultSnapshot.issue}` : '')
      )
    }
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
app.on('will-quit', () => {
  // 退出时把还挂着的扩展登录流程按取消收场，不给内核留下永不回调的 Promise。
  abortExtensionAuthFlows()
  closeStorage()
})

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
