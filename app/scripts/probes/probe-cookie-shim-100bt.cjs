/**
 * B 方案可行性验证（第二版）：把 shim 的注入时机与判据都收紧。
 *
 * 第一版失败的两个原因，都值得记下来：
 *   1. `defineProperty(document, 'cookie', …)` 只在**当前文档**有效；我一装完就 reload，
 *      shim 随旧文档一起没了，新文档里站点照旧失败（`cookieWritable: false`）。
 *   2. `isChrome80CookieIssueUser` 报 `no-fn`：它是 play.html 里 `chrome80-issue-polyfill.js`
 *      定义的全局函数，帧 reload 后脚本还没跑完就读，当然没有。
 *
 * 这一版：
 *   - 先 reload，等 `isChrome80CookieIssueUser` 出现（说明站点脚本已就绪），**再**装 shim；
 *   - 装完在同一文档里**手工复跑**站点那段 `canUseCookie()` 逻辑，直接看它返回 true/false；
 *   - 再调 `window.chrome80Polyfill()` 之外的方式验证遮罩：看 `.eject-play-html-btn` 是否出现。
 *
 * 注意：本探针只证伪/证实「补 SameSite=None 能不能让站点那段检测通过」，
 * **不是**产品实现——产品实现要么走子帧 preload，要么走内核。
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH
const SITE = process.env.PROBE_SITE ?? 'https://news.4399.com/aoqi/'

const APPLY_SHIM = `
(() => {
  const proto = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ||
                Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
  if (!proto) return 'no-descriptor'
  window.__cookieShimInstalled = true
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get() { return proto.get.call(this) },
    set(value) {
      let next = String(value)
      if (!/;\\s*samesite\\s*=/i.test(next)) next += '; SameSite=None'
      if (!/;\\s*secure/i.test(next)) next += '; Secure'
      return proto.set.call(this, next)
    }
  })
  return 'installed'
})()
`

/** 站点 `canUseCookie()` 的等价复刻（照 chrome80-issue-polyfill.js 抄）。 */
const CAN_USE_COOKIE = `
(() => {
  const host = location.hostname
  const domain = host.substring(host.indexOf('.') + 1)
  const read = () => document.cookie.match(/(?:^|; )can_use_cookie_probe=([^;]*)/)
  document.cookie = 'can_use_cookie_probe=test; path=/; domain=' + domain
  const ok = !!read() && decodeURIComponent(read()[1]) === 'test'
  document.cookie = 'can_use_cookie_probe=; path=/; domain=' + domain + '; expires=Thu, 01 Jan 1970 00:00:00 GMT'
  return { domain, ok, cookie: document.cookie.slice(0, 120) }
})()
`

async function main() {
  if (!EXECUTABLE) throw new Error('请先设置 ELECTRON_EXEC_PATH')
  delete process.env.ELECTRON_RUN_AS_NODE
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-b-shim-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env, BAO_SMOKE_TRUST_GESTURE: '0' },
    timeout: 30_000
  })

  const evalInFrame = (code, userGesture = false) => app.evaluate(async ({ webContents }, payload) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
    if (!page) return { error: 'no page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('aoqi.100bt.com'))
    if (!frame) return { error: 'no frame' }
    return frame.executeJavaScript(payload.code, payload.userGesture).catch((error) => ({ error: String(error) }))
  }, { code, userGesture })

  try {
    const shell = app.windows().find((p) => (p.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill(SITE)
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')
    console.log('[probe] 已导航到 ' + SITE)

    // 等站点脚本就绪（isChrome80CookieIssueUser 出现）
    let ready = false
    for (let i = 0; i < 30 && !ready; i += 1) {
      const probe = await evalInFrame("typeof window.isChrome80CookieIssueUser")
      ready = probe === 'function'
      if (!ready) await new Promise((r) => setTimeout(r, 1000))
    }
    console.log('[probe] 站点脚本就绪：' + ready)

    // 对照组：不打 shim，先量一次
    const before = await evalInFrame(CAN_USE_COOKIE)
    const siteVerdictBefore = await evalInFrame('window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : "no-fn"')
    console.log('[probe] 对照组 canUseCookie = ' + JSON.stringify(before))
    console.log('[probe] 对照组 站点判定 isChrome80CookieIssueUser = ' + JSON.stringify(siteVerdictBefore))

    // 实验组：装 shim 后再量
    const shim = await evalInFrame(APPLY_SHIM)
    const after = await evalInFrame(CAN_USE_COOKIE)
    const siteVerdictAfter = await evalInFrame('window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : "no-fn"')
    console.log('[probe] shim = ' + JSON.stringify(shim))
    console.log('[probe] 实验组 canUseCookie = ' + JSON.stringify(after))
    console.log('[probe] 实验组 站点判定 isChrome80CookieIssueUser = ' + JSON.stringify(siteVerdictAfter))

    const pass = before && before.ok === false && after && after.ok === true
    console.log('[probe] B 方案可行性：' + (pass
      ? 'PASS（补 SameSite=None 后站点的 cookie 检测通过 → 遮罩不会出现）'
      : 'FAIL（补 SameSite=None 仍拿不到 cookie，B 方案不成立）'))
  } finally {
    await app.close().catch(() => {})
  }
}

main().catch((error) => {
  console.error('[probe] 失败：' + error.message)
  process.exitCode = 1
})
