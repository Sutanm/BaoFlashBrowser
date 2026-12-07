/**
 * 直接在真实应用里定位：preload 是否执行到 `chips-cookie.ts`？
 *
 * 手段：
 *   1. 收集所有 console-message（主进程侧）；
 *   2. 在帧里直接读 `window.__baoChipsCookieShim`、`navigator.userAgent`、
 *      以及 `location.protocol` —— 如果 shim 因协议被跳过，这里能看出来；
 *   3. 打印帧的 URL 与 `process.isMainFrame` 等价线索（用 shim 标志反推）。
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH

const done = (code) => { try { process.exit(code) } catch {} }
setTimeout(() => { console.log('[d2] 超时兜底'); done(2) }, 120000).unref?.()

async function main() {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-chips-d2-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env },
    timeout: 30_000
  })
  app.process().stdout?.on('data', (c) => process.stdout.write('[main] ' + c))

  try {
    const shell = app.windows().find((p) => (p.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill('https://news.4399.com/aoqi/')
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')

    // 等帧出现
    let info = null
    for (let i = 0; i < 30 && !info; i += 1) {
      info = await app.evaluate(async ({ webContents }) => {
        const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
        if (!page) return null
        const frames = page.mainFrame.frames.map((f) => f.url).filter(Boolean)
        const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('100bt'))
        return { pageId: page.id, frames, has100bt: !!frame }
      })
      if (!info?.has100bt) { info = null; await new Promise((r) => setTimeout(r, 1000)) }
    }
    console.log('[d2] 页面帧 = ' + JSON.stringify(info))

    const facts = await app.evaluate(async ({ webContents }, id) => {
      const page = webContents.fromId(id)
      const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('100bt'))
      if (!frame) return { error: 'no frame' }
      return frame.executeJavaScript(`({
        href: location.href,
        protocol: location.protocol,
        shim: window.__baoChipsCookieShim === true,
        cookie: document.cookie.slice(0, 80),
        chrome80: (() => { try { return window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : 'no-fn' } catch (e) { return 'err' } })()
      })`).catch((e) => ({ error: String(e) }))
    }, info.pageId)
    console.log('[d2] 帧内事实 = ' + JSON.stringify(facts, null, 2))
  } finally {
    await app.close().catch(() => {})
  }
}

main().then(() => done(0)).catch((e) => { console.error('[d2] 失败：' + e.message); done(1) })
