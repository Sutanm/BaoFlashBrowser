const { _electron: electron } = require('playwright')
const { mkdirSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const ROOT = resolve(__dirname, '..')
const sleep = (ms) => new Promise((d) => setTimeout(d, ms))
async function main() {
  const PROFILE = join(tmpdir(), 'bao-f12focus')
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(PROFILE, { recursive: true })
  delete process.env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({ executablePath: process.env.ELECTRON_EXEC_PATH, args: [ROOT, `--user-data-dir=${PROFILE}`], timeout: 20000 })
  const shell = app.windows().find((p) => p.url().endsWith('/out/renderer/index.html')) ?? await app.waitForEvent('window', { predicate: (p) => p.url().endsWith('/out/renderer/index.html'), timeout: 30000 })
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill('data:text/html,<title>t</title><h1>t</h1>')
  await address.press('Enter')
  await sleep(2000)
  const handle = await app.browserWindow(shell)
  const pageId = await handle.evaluate((w) => w.contentView.children.filter((c) => c.webContents && c.webContents !== w.webContents)[0].webContents.id)
  const state = () => app.evaluate(async ({ webContents }, id) => {
    const page = webContents.fromId(id)
    const front = page.devToolsWebContents
    let flags = null
    if (front && !front.isDestroyed()) {
      flags = await front.executeJavaScript('JSON.stringify({ installed: window.__baoDevtoolsKeys === true, ready: document.readyState })', true).catch((e) => 'err ' + e.message)
    }
    return { opened: page.isDevToolsOpened(), frontId: front && !front.isDestroyed() ? front.id : null, flags, focus: webContents.getFocusedWebContents()?.id ?? null, pageId: id }
  }, pageId)
  console.log('基线:', JSON.stringify(await state()))
  await app.evaluate(({ webContents }, id) => webContents.fromId(id).sendInputEvent({ type: 'keyDown', keyCode: 'F12' }), pageId)
  for (const t of [150, 400, 900, 1600]) { await sleep(t === 150 ? 150 : t - (t === 400 ? 150 : t === 900 ? 400 : 900)); console.log(`打开后 +${t}ms:`, JSON.stringify(await state())) }
  console.log('向焦点发 F12 ...')
  await app.evaluate(({ webContents }) => { const f = webContents.getFocusedWebContents(); if (f) f.sendInputEvent({ type: 'keyDown', keyCode: 'F12' }) })
  await sleep(1200)
  console.log('发完之后:', JSON.stringify(await state()))
  await app.close().catch(() => {})
  rmSync(PROFILE, { recursive: true, force: true })
}
main().catch((e) => { console.error(e); process.exit(1) })
