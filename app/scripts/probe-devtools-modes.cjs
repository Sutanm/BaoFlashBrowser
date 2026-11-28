/**
 * mode 矩阵：`openDevTools({mode})` 在 WebContentsView 下各值的实际效果（视口 + 公告文案）。
 * 预置 language 偏好以**跳过语言播种的 reload**，避免 reload 干扰停靠结果。
 */
const { _electron: electron } = require('playwright')
const { createServer } = require('node:http')
const { mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const ROOT = resolve(__dirname, '..')
const PROFILE = join(tmpdir(), 'bao-devtools-modes')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const prefsPath = () => join(PROFILE, 'Partitions', 'bao-next-pages', 'Preferences')

async function main() {
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(dirname(prefsPath()), { recursive: true })
  writeFileSync(prefsPath(), JSON.stringify({
    electron: { devtools: { preferences: {
      language: '"browserLanguage"',
      'disable-locale-info-bar': 'true'
    } } }
  }))

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><meta charset="utf-8"><title>modes</title><h1>modes</h1>')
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
    const viewport = () => app.evaluate(({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript('innerWidth + "x" + innerHeight'), pageId)
    const openWith = (mode) => app.evaluate(({ webContents }, input) => {
      const contents = webContents.fromId(input.id)
      if (input.mode) contents.openDevTools({ mode: input.mode })
      else contents.openDevTools()
    }, { id: pageId, mode })
    const closeIt = () => app.evaluate(({ webContents }, id) => webContents.fromId(id).closeDevTools(), pageId)
    const frontText = () => app.evaluate(async ({ webContents }) => {
      const front = webContents.getAllWebContents()
        .find((contents) => !contents.isDestroyed() && contents.getURL().startsWith('devtools://'))
      if (!front) return 'no devtools'
      return front.executeJavaScript('(document.body ? document.body.innerText : "").trim()', true).catch((error) => `js failed: ${error.message}`)
    })

    const base = await viewport()
    console.log('基线视口:', base)
    for (const mode of ['right', 'left', 'bottom', 'undocked', null]) {
      await openWith(mode)
      await sleep(2_500)
      console.log(`mode=${String(mode)} → 视口 ${await viewport()}  公告=${JSON.stringify(await frontText())}`)
      await closeIt()
      await sleep(600)
    }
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
