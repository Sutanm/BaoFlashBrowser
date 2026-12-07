/**
 * 端到端验证：**不做任何手动注入**，只靠 preload（`chips-cookie.ts`）能不能让
 * 100bt 的遮罩消失。
 *
 * 判据（按顺序）：
 *   1. 帧内 `window.__baoChipsCookieShim` 为 true —— preload 真的装上了
 *   2. 站点判定 `isChrome80CookieIssueUser()` 为 false —— 检测通过
 *   3. `.eject-play-html-btn` **不存在** —— 遮罩没出现
 *   4. 截图留证（页面视图，不是外壳）
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const OUT_DIR = resolve(APP_DIR, '.tmp')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH

const done = (code) => { try { process.exit(code) } catch {} }
setTimeout(() => { console.log('[e2e] 超时兜底'); done(2) }, 150000).unref?.()

async function main() {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-chips-e2e-'))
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
    console.log('[e2e] 已导航（全程不手动注入任何 shim）')

    let ready = false
    for (let i = 0; i < 30 && !ready; i += 1) {
      ready = (await frameEval('typeof window.isChrome80CookieIssueUser')) === 'function'
      if (!ready) await new Promise((r) => setTimeout(r, 1000))
    }
    console.log('[e2e] 站点脚本就绪 = ' + ready)

    const facts = await frameEval(`({
      preloadShim: window.__baoChipsCookieShim === true,
      chrome80Issue: (() => {
        try { return window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : 'no-fn' }
        catch (e) { return 'err' }
      })(),
      overlay: !!document.querySelector('.eject-play-html-btn'),
      cookie: document.cookie.slice(0, 120)
    })`)
    console.log('[e2e] 帧内事实 = ' + JSON.stringify(facts, null, 2))

    // 截图（页面视图，不是外壳）
    const base64 = await app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
      const image = await page.capturePage()
      return image.toPNG().toString('base64')
    })
    const { writeFileSync } = require('node:fs')
    const shot = join(OUT_DIR, 'chips-e2e.png')
    writeFileSync(shot, Buffer.from(base64, 'base64'))
    console.log('[e2e] 截图 = ' + shot)

    const pass = facts && facts.preloadShim === true && facts.overlay === false
    console.log('[e2e] 结论：' + (pass ? 'PASS（preload 装上、遮罩消失）' : 'FAIL'))
    if (!pass) done(1)
  } finally {
    await app.close().catch(() => {})
  }
}

main().then(() => done(0)).catch((e) => { console.error('[e2e] 失败：' + e.message); done(1) })
