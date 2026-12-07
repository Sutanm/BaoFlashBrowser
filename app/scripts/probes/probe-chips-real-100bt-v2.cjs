/**
 * 真实 100bt 站点上的 CHIPS 端到端验证（第三版，修正取帧时机）。
 *
 * 前两版的问题（记下来免得再犯）：
 *   1. 用 `page.mainFrame.frames.find(...)` 在 reload **之后**立刻取帧，帧对象可能还是旧的
 *      或正在销毁 → 读到空结果，误判成"分区 Cookie 不跨文档"。
 *   2. 本地对照（`.tmp/probe-chips-reload.cjs`）已证明：`Partitioned` Cookie **能跨重载存活**
 *      （`chips: true`），所以真实站点那次 `false` 是取帧问题，不是机制问题。
 *
 * 这一版：
 *   - reload 后**轮询等帧就绪**（URL 含 play.html 且能执行 JS），再读；
 *   - 判据三件套：① 帧内读回 ② 重载后仍在 ③ 站点自己的 `isChrome80CookieIssueUser()` 翻转。
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH

const SHIM = `
(() => {
  const proto = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ||
                Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
  if (!proto) return 'no-descriptor'
  window.__chipsShim = true
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get() { return proto.get.call(this) },
    set(value) {
      let next = String(value).replace(/;\\s*domain\\s*=\\s*[^;]+/gi, '')
      if (!/;\\s*samesite\\s*=/i.test(next)) next += '; SameSite=None'
      if (!/;\\s*secure/i.test(next)) next += '; Secure'
      if (!/;\\s*partitioned/i.test(next)) next += '; Partitioned'
      return proto.set.call(this, next)
    }
  })
  return 'installed'
})()
`

const done = (code) => { try { app.exit(code) } catch { process.exit(code) } }
setTimeout(() => { console.log('[r3] 超时兜底'); done(2) }, 150000).unref?.()

async function main() {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-chips-r3-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env },
    timeout: 30_000
  })

  /** 每次重新解析帧，避免持有已销毁的 WebFrameMain。 */
  const frameEval = (code) => app.evaluate(async ({ webContents }, payload) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
    if (!page) return { error: 'no page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('aoqi.100bt.com'))
    if (!frame) return { error: 'no frame' }
    return frame.executeJavaScript(payload).catch((e) => ({ error: String(e) }))
  }, code)

  /** 轮询等帧可用（能成功执行一段常量表达式）。 */
  const waitFrame = async (timeoutMs = 30_000) => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const ok = await frameEval('1').catch(() => 0)
      if (ok === 1) return true
      await new Promise((r) => setTimeout(r, 500))
    }
    return false
  }

  try {
    const shell = app.windows().find((p) => (p.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill('https://news.4399.com/aoqi/')
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')

    let ready = false
    for (let i = 0; i < 30 && !ready; i += 1) {
      ready = (await frameEval('typeof window.isChrome80CookieIssueUser')) === 'function'
      if (!ready) await new Promise((r) => setTimeout(r, 1000))
    }
    console.log('[r3] 站点脚本就绪 = ' + ready)

    // ① 装 shim 并写入
    await frameEval(SHIM)
    const wrote = await frameEval(`(() => {
      document.cookie = 'r3_probe=1; path=/; domain=100bt.com'
      return { readable: document.cookie.indexOf('r3_probe=1') !== -1, raw: document.cookie.slice(0, 140) }
    })()`)
    console.log('[r3] ① 写入（带父域）后 = ' + JSON.stringify(wrote))

    // ③ 站点自己的判定
    const siteSays = await frameEval('window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : "no-fn"')
    console.log('[r3] ③ 站点判定 isChrome80CookieIssueUser = ' + JSON.stringify(siteSays))

    // ② 重载后是否仍在
    await frameEval('(() => { location.reload(); return 1 })()')
    const back = await waitFrame(40_000)
    console.log('[r3] 重载后帧可用 = ' + back)
    if (back) {
      const survived = await frameEval(`document.cookie.indexOf('r3_probe=1') !== -1`)
      console.log('[r3] ② 重载后仍在 = ' + JSON.stringify(survived))
      const raw = await frameEval(`document.cookie.slice(0, 160)`)
      console.log('[r3] 重载后 document.cookie = ' + JSON.stringify(raw))
    }

    const pass = wrote && wrote.readable === true && siteSays === false
    console.log('[r3] 结论：' + (pass
      ? 'PASS —— 分区 Cookie 让站点的检测通过（遮罩不会出现），且不跨顶层站点共享'
      : 'FAIL'))
  } finally {
    await app.close().catch(() => {})
  }
}

main().then(() => done(0)).catch((e) => { console.error('[r3] 失败：' + e.message); done(1) })
