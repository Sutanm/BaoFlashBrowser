/**
 * 真实按键时间线探针：每 500 ms 记录一次 DevTools 开关状态，供外部用 SendKeys 驱动。
 *
 * 目的：区分三种可能
 *   a) 真实按键根本没到（SendKeys 打到了错误的 HWND）；
 *   b) 到了页面视图但没到 DevTools 的 WebContents（`before-input-event` 在其上不触发）；
 *   c) 到了并且我们的处理跑了。
 *
 * 另外在 DevTools 前端挂一个 DOM keydown 钩子，看真实按键有没有进渲染层。
 *
 * 用法：
 *   $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
 *   node scripts\probe-devtools-realkeys.cjs      # 打印 TIMELINE，外部按时发 F12
 */
const { _electron: electron } = require('playwright')
const { createServer } = require('node:http')
const { mkdirSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const ROOT = resolve(__dirname, '..')
const PROFILE = join(tmpdir(), 'bao-devtools-realkeys')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function main() {
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(PROFILE, { recursive: true })
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><meta charset="utf-8"><title>realkeys</title><h1>realkeys</h1>')
  })
  server.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))

  delete process.env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({
    executablePath: process.env.ELECTRON_EXEC_PATH,
    args: [ROOT, `--user-data-dir=${PROFILE}`],
    timeout: 20_000
  })
  const started = Date.now()
  const log = (line) => console.log(`${String(Date.now() - started).padStart(6)} ms  ${line}`)
  app.process().on('exit', (code, signal) => log(`APP_EXIT code=${code} signal=${signal}`))
  app.process().on('close', (code, signal) => log(`APP_CLOSE code=${code} signal=${signal}`))
  try {
    const shell = app.windows().find((page) => page.url().endsWith('/out/renderer/index.html')) ??
      await app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/out/renderer/index.html'), timeout: 30_000 })
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`http://127.0.0.1:${server.address().port}/`)
    await address.press('Enter')
    await sleep(1_500)
    const handle = await app.browserWindow(shell)
    const [pageId] = await handle.evaluate((window) => window.contentView.children
      .filter((child) => child.webContents && child.webContents !== window.webContents)
      .map((child) => child.webContents.id))

    globalThis.__pageHits = 0
    globalThis.__frontHits = 0
    await app.evaluate(({ webContents }, id) => {
      const page = webContents.fromId(id)
      page.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown') globalThis.__pageHits += 1
      })
    }, pageId)

    log('READY（页面已就绪，DevTools 关闭）')

    let last = null
    let frontHooked = false
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      let state
      try {
        state = await app.evaluate(async ({ webContents }, id) => {
          const page = webContents.fromId(id)
          const front = page.devToolsWebContents
          if (front && !front.isDestroyed() && !globalThis.__frontHooked) {
            front.on('before-input-event', (event, input) => {
              if (input.type === 'keyDown') globalThis.__frontHits += 1
            })
            await front.executeJavaScript(
              `(() => { window.__keys = window.__keys || []; window.addEventListener('keydown', (event) => window.__keys.push(event.key), true); return 'ok' })()`,
              true).catch(() => {})
            globalThis.__frontHooked = true
          }
          const domKeys = front && !front.isDestroyed()
            ? await front.executeJavaScript('JSON.stringify(window.__keys || [])', true).catch(() => '[]')
            : '[]'
          return {
            open: page.isDevToolsOpened(),
            focus: webContents.getFocusedWebContents()?.id ?? null,
            frontId: front && !front.isDestroyed() ? front.id : null,
            pageHits: globalThis.__pageHits,
            frontHits: globalThis.__frontHits,
            domKeys
          }
        }, pageId)
      } catch (error) {
        log(`evaluate 失败：${error.message}`)
        await sleep(1_000)
        continue
      }
      const stamp = `${state.open ? 'OPEN' : 'CLOSED'} focus=${state.focus} front=${state.frontId} pageHits=${state.pageHits} frontHits=${state.frontHits} domKeys=${state.domKeys}`
      if (stamp !== last) {
        log(stamp)
        last = stamp
      }
      await sleep(500)
    }
    log('END')
  } finally {
    await app.close().catch(() => {})
    await new Promise((done) => server.close(done))
    rmSync(PROFILE, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
