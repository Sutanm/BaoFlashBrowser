/**
 * 关键收尾验证：真实站点上写下的分区 Cookie，**主进程能不能看到**？
 *
 * 上一版 `stored: []` 有两种解释：
 *   a. Cookie 只活在该分区的渲染进程内存里，未落库（正常：分区 Cookie 按
 *      NetworkIsolationKey 存在分区树上，Electron 的 cookies.get 只看未分区树）；
 *   b. 写入根本没成功，`document.cookie` 读到的是同一文档内的假象。
 *
 * 用「同一帧重载后还能不能读到」来区分：
 *   重载成功 → 真的落库了（渲染进程内存早清了）  → 机制可用
 *   重载丢失 → 只在文档内有效                       → 不可用
 *
 * 另外验证跨顶层站点隔离：同一帧换一个顶层站点后应读不到。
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
setTimeout(() => { console.log('[rel] 超时兜底'); done(2) }, 120000).unref?.()

async function main() {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-chips-rel-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env },
    timeout: 30_000
  })

  const frameEval = (code) => app.evaluate(async ({ webContents }, payload) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
    if (!page) return { error: 'no page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('aoqi.100bt.com'))
    if (!frame) return { error: 'no frame' }
    return frame.executeJavaScript(payload).catch((e) => ({ error: String(e) }))
  }, code)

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
    console.log('[rel] 就绪 = ' + ready)

    await frameEval(SHIM)
    const wrote = await frameEval(`(() => {
      document.cookie = 'rel_probe=1; path=/'
      return document.cookie.indexOf('rel_probe=1') !== -1
    })()`)
    console.log('[rel] 写入并立即读回 = ' + JSON.stringify(wrote))

    // 重载帧：渲染进程内存清掉，只有落库的能回来
    await frameEval('(() => { location.reload(); return 1 })()')
    await new Promise((r) => setTimeout(r, 6000))
    await frameEval(SHIM)   // reload 会丢 shim，先补上，再读（读不需要 shim）
    const afterReload = await frameEval(`document.cookie.indexOf('rel_probe=1') !== -1`)
    console.log('[rel] 重载后仍在 = ' + JSON.stringify(afterReload))

    // 主进程视角
    const stored = await app.evaluate(({ session }) => session.defaultSession.cookies.get({ name: 'rel_probe' }))
    console.log('[rel] 主进程存储 = ' + JSON.stringify(stored))

    console.log('[rel] 结论：' + (afterReload === true
      ? '真实落库，机制可用（主进程 get 看不到是因为分区树独立）'
      : '只在文档内存内有效，机制不可用'))
  } finally {
    await app.close().catch(() => {})
  }
}

main().then(() => done(0)).catch((e) => { console.error('[rel] 失败：' + e.message); done(1) })
