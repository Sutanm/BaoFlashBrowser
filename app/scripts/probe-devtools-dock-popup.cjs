/**
 * 复现两条新报告：
 *   A. 停靠侧记成 right 后，再次 F12 打开变成**独立窗口**（期望：停靠）。
 *   B. 打开 DevTools 后页面被"裁剪"而不是挤压；关闭后留白边、内容丢失。
 *
 * 判据（B 用可量化的信号，不靠肉眼）：
 *   - 页面视口（innerWidth×innerHeight）是否跟着变小 → 没变小 = 被裁剪；
 *   - `capturePage()` 的实际像素尺寸 vs 视图矩形 → 不一致 = 渲染表面尺寸错了（白边的来源）。
 *
 * 用法：
 *   $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
 *   node scripts\probe-devtools-dock-popup.cjs
 */
const { _electron: electron } = require('playwright')
const { createServer } = require('node:http')
const { mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const ROOT = resolve(__dirname, '..')
const PROFILE = join(tmpdir(), 'bao-devtools-popup')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const prefsPath = () => join(PROFILE, 'Partitions', 'bao-next-pages', 'Preferences')

async function main() {
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(dirname(prefsPath()), { recursive: true })
  // 语言预置，避免播种的 reload 干扰观察。
  writeFileSync(prefsPath(), JSON.stringify({
    electron: { devtools: { preferences: { language: '"browserLanguage"', 'disable-locale-info-bar': 'true' } } }
  }))

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    // 一份"满屏"的页面：常见的 100vh 布局，最容易看出挤压 vs 裁剪。
    response.end(`<!doctype html><meta charset="utf-8"><title>tall</title>
      <style>html,body{margin:0;height:100%;overflow:hidden}
      main{height:100vh;background:linear-gradient(#fff,#cde)}</style>
      <main><h1>tall</h1></main>`)
  })
  server.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))

  delete process.env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({
    executablePath: process.env.ELECTRON_EXEC_PATH,
    args: [ROOT, `--user-data-dir=${PROFILE}`],
    timeout: 20_000
  })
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

    const snapshot = (label) => app.evaluate(async ({ webContents, BrowserWindow }, input) => {
      const contents = webContents.fromId(input.id)
      const window = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.webContents.getURL().endsWith('index.html'))
      const view = window.contentView.children.find((child) => child.webContents === contents)
      const bounds = view ? view.getBounds() : null
      const image = await contents.capturePage().catch((error) => ({ error: error.message }))
      const size = image && image.getSize ? image.getSize() : image
      const viewport = await contents.executeJavaScript('innerWidth + "x" + innerHeight').catch(() => '?')
      const devtools = webContents.getAllWebContents().find((other) =>
        !other.isDestroyed() && other.getURL().startsWith('devtools://'))
      const dockText = devtools
        ? await devtools.executeJavaScript('(document.body ? document.body.innerText : "").trim()', true).catch(() => '?')
        : null
      return { label: input.label, bounds, captured: size, viewport, devtools: Boolean(devtools), dockText }
    }, { id: pageId, label })

    const pressF12 = () => app.evaluate(({ webContents }, id) =>
      webContents.fromId(id).sendInputEvent({ type: 'keyDown', keyCode: 'F12' }), pageId)
    const frontEval = (code) => app.evaluate(async ({ webContents }, source) => {
      const front = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith('devtools://'))
      return front ? front.executeJavaScript(source, true).catch((error) => `err ${error.message}`) : 'none'
    }, code)

    console.log('基线:', JSON.stringify(await snapshot('baseline')))
    await pressF12()
    await sleep(3_000)
    console.log('打开后:', JSON.stringify(await snapshot('open')))

    // A) 模拟用户把停靠侧改成右侧（DevTools 菜单那条路：先取消停靠再按偏好停靠）
    console.log('取消停靠:', await frontEval(`(() => { InspectorFrontendHost.setIsDocked(false, () => {}); return 'ok' })()`))
    await sleep(1_500)
    console.log('  取消停靠后:', JSON.stringify(await snapshot('undocked')))
    console.log('带偏好重新停靠:', await frontEval(`(() => {
      InspectorFrontendHost.setPreference('currentDockState', '"right"')
      InspectorFrontendHost.setIsDocked(true, () => {})
      return 'ok'
    })()`))
    await sleep(2_000)
    console.log('  re-dock 后:', JSON.stringify(await snapshot('redock')))

    // 关闭 → 再按 F12：这就是用户看到"弹窗"的那一步
    await pressF12()
    await sleep(1_500)
    console.log('关闭后:', JSON.stringify(await snapshot('closed')))
    await pressF12()
    await sleep(3_000)
    console.log('再次打开:', JSON.stringify(await snapshot('reopen')))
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
