import { BrowserWindow, nativeTheme, WebContentsView } from 'electron'
import type { WebContents } from 'electron'
import { shellCssText } from '../shared/shell-tokens'
import type { ShellTheme } from '../shared/shell-theme'
import { getPageSession, getShellSession } from './sessions'

/**
 * `chrome.identity.launchWebAuthFlow` 的授权窗口（B 方案，2026-12-10 用户拍板）。
 *
 * **为什么需要它**：内核侧的 `launchWebAuthFlow` 只做「参数校验 + 请求 id 协议 + 前缀校验」，
 * 窗口留给应用层。扩展要的正是「给我看一个网页，然后告诉我用户最后停在哪」。
 *
 * **为什么必须与扩展同一个 session**：暴力猴这类扩展靠一条 DNR 规则把 provider 的回调
 * （`http://127.0.0.1:PORT/callback`、`https://violentmonkey.github.io/auth_*.html`）
 * 改写成 `https://<id>.chromiumapp.org/...`。DNR 规则是**按 session 注册**的
 * （`probe-identity-oauth-chain.cjs` 实测），换一个分区开窗口规则就不存在，
 * 回调会直接打到 provider 的真实地址上，`launchWebAuthFlow` 永远等不到。
 *
 * **安全边界（为什么是这样）**：
 * 1. 独立小窗、固定尺寸——不能伪装成浏览器主窗口的标签页；
 * 2. 顶部只读来源条由**我们**渲染，只显示 `host`（**不含 path / 查询串**）与扩展名——
 *    provider 改标题、改内容都动不了这一条。查询串里就是授权码，显示它等于把凭据摊在屏幕上；
 * 3. 页面 `WebContents` 不挂任何 preload；它也不是标签页，`scripting` / `userScripts`
 *    这类按 tabId 定向的注入接口找不到它；
 * 4. 顶层导航只允许 https 与环回 http，明文降级到非环回一律中止（拒绝，不是静默放行）；
 * 5. 拦截发生在**发网络请求之前**：`will-redirect` 来自导航节流器
 *    （`electron_navigation_throttle.cc:82` 的 `WillRedirectRequest`），
 *    `preventDefault()` 之后 `https://<id>.chromiumapp.org` 一个字节都不会被请求；
 * 6. 内核侧还有独立一道校验：应用层交回的 URL 必须以上述前缀开头，否则报错而不是交给扩展。
 */

/** 窗口内容尺寸（用户拍板约 480×640，固定）。 */
const WINDOW_WIDTH = 480
const WINDOW_HEIGHT = 640
/** 顶部来源条高度。 */
const BAR_HEIGHT = 36
/**
 * 兜底超时。
 *
 * Chrome 的交互式 OAuth 没有超时，但一个**关不掉的窗口本身就是缺陷**：用户走开、
 * 网络断了、provider 改版了，窗口都不该一直挂着等一个永远不会来的回调。
 */
const FLOW_TIMEOUT_MS = 5 * 60_000

/**
 * 内核补丁 0030 暴露的扩展侧 web auth flow 接口。
 *
 * 为什么用局部类型而不是改 `electron.d.ts`：与 `violentmonkey.ts` 里
 * `setUserScriptsAllowed` 同一套做法——这些方法只存在于我们这版内核，
 * 上游 typings 没有，改 npm 依赖会被 `npm ci` 覆盖。
 */
type AuthFlowExtensions = {
  setWebAuthFlowHandler(
    handler: ((requestId: string, authUrl: string, redirectPrefix: string) => void) | null
  ): void
  completeWebAuthFlow(requestId: string, responseUrl: string): boolean
  getAllExtensions(): { id: string; name: string }[]
}

function pageExtensions(): AuthFlowExtensions | undefined {
  const native = getPageSession().extensions as unknown as AuthFlowExtensions
  return typeof native.setWebAuthFlowHandler === 'function' ? native : undefined
}

function currentTheme(): ShellTheme {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

function parseUrl(rawUrl: string): URL | undefined {
  return URL.parse(rawUrl) ?? undefined
}

/** 环回 http：RFC 8252 允许 provider 用 `http://127.0.0.1:PORT/` 做 redirect_uri。 */
function isLoopbackHttp(url: URL): boolean {
  if (url.protocol !== 'http:') return false
  const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '')
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

/** 授权窗口的顶层导航策略：https 全放行，http 只放行环回。 */
function isAllowedTopLevel(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl)
  if (!parsed) return false
  return parsed.protocol === 'https:' || isLoopbackHttp(parsed)
}

/**
 * 来源条文档。
 *
 * 只放 `host`，**绝不**放 path 或查询串：OAuth 回调的查询串里就是授权码，
 * 把它显示在窗口里等于把凭据摊在屏幕上（截屏、录屏、直播都会带走它）。
 */
function barHtml(host: string, extensionName: string): string {
  const escape = (text: string): string =>
    text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
  return `<!doctype html><html lang="zh-CN" data-theme="${currentTheme()}"><head><meta charset="utf-8">
<title>扩展登录</title>
<style>
  ${shellCssText('light', ':root[data-theme="light"]')}
  ${shellCssText('dark', ':root[data-theme="dark"]')}
  html, body { height: 100%; margin: 0; }
  body {
    box-sizing: border-box; display: flex; align-items: center; gap: 8px; padding: 0 12px;
    border-bottom: 1px solid var(--stroke-divider); background: var(--surface-window);
    color: var(--text-primary); font: 12px/1.4 system-ui, "Segoe UI", sans-serif;
    overflow: hidden; user-select: none;
  }
  .lock { color: var(--text-secondary); flex: none; }
  #host { font-weight: 600; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  #extension {
    margin-inline-start: auto; flex: 0 1 auto; min-width: 0;
    color: var(--text-secondary); overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
</style></head>
<body>
  <span class="lock" aria-hidden="true">🔒</span>
  <span id="host" title="${escape(host)}">${escape(host)}</span>
  <span id="extension" title="${escape(extensionName)}">${escape(extensionName)}</span>
</body></html>`
}

/** 处理中的流程：requestId → 取消（结束并回报空串）。 */
const running = new Map<string, () => void>()
let installed = false

function extensionNameOf(extensions: AuthFlowExtensions, extensionId: string): string {
  try {
    const found = extensions.getAllExtensions().find((item) => item.id === extensionId)
    if (found?.name) return found.name
  } catch (error) {
    console.warn('[webauth] 取扩展名失败，来源条只显示 id。', error)
  }
  return extensionId
}

/** 从 `https://<id>.chromiumapp.org/` 里取扩展 id（内核保证这个形状）。 */
function extensionIdOf(prefix: string): string | undefined {
  const parsed = parseUrl(prefix)
  if (!parsed || parsed.protocol !== 'https:') return undefined
  const [id, domain, top, ...rest] = parsed.hostname.split('.')
  if (!id || domain !== 'chromiumapp' || top !== 'org' || rest.length > 0) return undefined
  return id
}

function openAuthWindow(
  extensions: AuthFlowExtensions,
  request: { requestId: string; authUrl: string; redirectPrefix: string },
  settle: (responseUrl: string) => void
): void {
  const extensionId = extensionIdOf(request.redirectPrefix)
  // 前缀形状不对说明内核侧契约被破坏：直接按「用户没同意」收场，绝不开窗。
  if (!extensionId) {
    settle('')
    return
  }
  if (!isAllowedTopLevel(request.authUrl)) {
    console.warn('[webauth] 授权 URL 不在允许范围内，拒绝打开。', { url: request.authUrl })
    settle('')
    return
  }

  const name = extensionNameOf(extensions, extensionId)
  const parsed = parseUrl(request.authUrl)
  const window = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: `扩展登录 · ${name}`,
    autoHideMenuBar: true,
    // 来源条是自绘的（住在 `window.webContents` 里），页面住在下面那个
    // `WebContentsView` 里——和主窗口「外壳 + 页面视图」是同一套结构。
    webPreferences: {
      // 条子用**外壳会话**：它是我们自己的 data: 文档，不该和网页分区有任何关系。
      session: getShellSession(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      devTools: false,
      spellcheck: false
    }
  })

  const page = new WebContentsView({
    webPreferences: {
      // 必须与扩展同一个 session——DNR 规则是按 session 注册的（见文件头注释）。
      session: getPageSession(),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false
      // 不挂 preload：这里的网页是第三方内容，没有理由让它拿到本应用的任何能力。
      //
      // **已知边界（2026-12-10 实测，见 docs/reports/2026-12-10-dnr-302-verdict.md）**：
      // 同 session 的 WebContents 会被注入已安装扩展的静态 `content_scripts`／用户脚本。
      // 这不是我们漏配了开关——Chromium 的注入发生在**渲染进程**
      // （`extensions/renderer/script_injection_manager.cc` 用推送到渲染进程的脚本集合
      // 本地匹配注入），内核侧没有 per-WebContents 的关闭点；Chrome 自己的
      // `WebAuthFlow` 也是同一个 profile 开标签页，同样会被注入（它靠的是一条信息条）。
      // 要彻底关掉需要在 `blink::web_pref::WebPreferences` 上加字段并改注入点，
      // 属于后续内核项；在那之前这条窗口的保证是：独立小窗 + 只读来源条 + 仅 https、
      // 环回 http + 不是标签页（`scripting`/`userScripts` 的 tabId 定向注入找不到它）。
    }
  })
  const contents: WebContents = page.webContents
  window.contentView.addChildView(page)
  // 窗口标题是「扩展登录 · 扩展名」，不能被来源条文档的 `<title>` 覆盖掉。
  window.on('page-title-updated', (event) => event.preventDefault())

  let done = false
  const finish = (responseUrl: string): void => {
    // `done` 只用于避免重复销毁窗口；「只结算一次」由 handler 侧的 settle 保证
    // （销毁窗口会同步触发 `closed`，那里还会 settle('') 一次）。
    if (done) return
    done = true
    settle(responseUrl)
    if (!window.isDestroyed()) window.destroy()
  }

  const layout = (): void => {
    if (window.isDestroyed()) return
    const [width, height] = window.getContentSize()
    page.setBounds({ x: 0, y: BAR_HEIGHT, width, height: Math.max(height - BAR_HEIGHT, 0) })
  }
  layout()
  window.on('resize', layout)

  const updateBar = (url: string): void => {
    const next = parseUrl(url)
    if (!next || window.isDestroyed() || window.webContents.isDestroyed()) return
    const host = next.host
    // 只写 textContent，不拼 HTML：host 来自第三方页面，拼接就是一条注入路径。
    void window.webContents.executeJavaScript(
      `(() => {
        const host = ${JSON.stringify(host)};
        const node = document.getElementById('host');
        if (node) { node.textContent = host; node.title = host; }
        document.documentElement.dataset.theme = '${currentTheme()}';
      })()`
    ).catch(() => {})
  }

  /**
   * 把 chromiumapp.org 的回调接住。
   *
   * `will-redirect` 出现在**跟随重定向前**，`preventDefault()` 之后浏览器取消这次导航——
   * 那个域我们并不拥有，一个字节都不该发出去（真发出去也只会是 DNS 失败）。
   */
  const interceptCallback = (details: { url: string; preventDefault(): void }): void => {
    if (!details.url.startsWith(request.redirectPrefix)) return
    details.preventDefault()
    finish(details.url)
  }
  contents.on('will-redirect', interceptCallback)
  // 少数 provider 用 `location.replace` 直接跳到环回地址，那条路径走 `will-navigate`。
  contents.on('will-navigate', interceptCallback)

  // 顶层导航策略：非 https / 非环回 http 一律中止并结束流程。
  contents.on('will-frame-navigate', (details) => {
    if (!details.isMainFrame) return
    if (details.url.startsWith(request.redirectPrefix)) return
    if (isAllowedTopLevel(details.url)) return
    details.preventDefault()
    console.warn('[webauth] 授权窗口出现不允许的顶层导航，已中止。', { url: details.url })
    finish('')
  })

  // OAuth provider 的弹窗在这里没有意义（Chrome 对 WebAuthFlow 也是同样处理），一律拒绝。
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', (event) => event.preventDefault())

  // 来源条跟着顶层导航走；`will-redirect` 之前页面里已有内容，所以这两个事件都接。
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame) updateBar(details.url)
  })
  contents.on('did-redirect-navigation', (details) => {
    if (details.isMainFrame) updateBar(details.url)
  })
  contents.on('did-navigate', (_event, url) => updateBar(url))
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) updateBar(url)
  })

  const timer = setTimeout(() => {
    console.warn('[webauth] 授权窗口超时（5 分钟），按取消处理。', { extensionId })
    finish('')
  }, FLOW_TIMEOUT_MS)

  window.on('closed', () => {
    clearTimeout(timer)
    running.delete(request.requestId)
    if (!contents.isDestroyed()) contents.close()
    // 用户直接关窗＝取消：内核把它变成 Chrome 同款文案「The user did not approve access.」。
    // `finish()` 已经结算过的话这里由 handler 侧的「只结算一次」吞掉，不会把回调 URL 覆盖成空串。
    settle('')
  })

  void window.webContents
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(barHtml(parsed?.host ?? '', name))}`)
    .catch(() => {})
  const reveal = (): void => {
    if (!window.isDestroyed() && !window.isVisible()) window.show()
  }
  window.once('ready-to-show', reveal)
  // `ready-to-show` 不保证会来（隐藏窗口里的 data: 文档极快，事件可能早于监听），
  // 再挂一次 `dom-ready` 兜底，避免窗口永不出现。
  window.webContents.once('dom-ready', reveal)

  contents.once('dom-ready', () => {
    if (!contents.isDestroyed()) contents.focus()
  })
  void contents.loadURL(request.authUrl).catch((error: unknown) => {
    // 加载失败不代表流程结束（用户可能还想重试）；兜底超时负责收场，这里只留诊断。
    console.warn('[webauth] 授权页加载失败。', { url: request.authUrl, error: String(error) })
  })
}

/**
 * 注册应用层 web auth flow handler（幂等）。
 *
 * 必须在任何扩展有机会调用 `launchWebAuthFlow` 之前调用——否则内核会返回
 * 「launchWebAuthFlow is not available in this application.」。
 */
export function installExtensionAuthFlow(): void {
  if (installed) return
  const extensions = pageExtensions()
  if (!extensions) {
    console.info('[webauth] 当前内核没有 web auth flow 接口，扩展登录窗口未接线。')
    return
  }
  installed = true
  extensions.setWebAuthFlowHandler((requestId, authUrl, redirectPrefix) => {
    // **只结算一次**：关窗、超时、拦到回调、退出中止这四条路径都会走到这里，
    // 而 `completeWebAuthFlow` 对同一个 requestId 只能有意义地调用一次
    // （第二次内核已经找不到请求，会打出一条误导人的警告）。
    let settled = false
    const settle = (responseUrl: string): void => {
      if (settled) return
      settled = true
      running.delete(requestId)
      if (!extensions.completeWebAuthFlow(requestId, responseUrl)) {
        console.warn('[webauth] 回调时内核已找不到该请求，可能已超时。', { requestId })
      }
    }
    running.set(requestId, () => settle(''))
    openAuthWindow(extensions, { requestId, authUrl, redirectPrefix }, settle)
  })
}

/** 退出时把还挂着的授权流程按取消收场（不给内核留永不回调的 Promise）。 */
export function abortExtensionAuthFlows(): void {
  for (const cancel of [...running.values()]) cancel()
  running.clear()
}
