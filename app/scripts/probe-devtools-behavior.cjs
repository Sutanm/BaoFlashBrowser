/**
 * DevTools 修复后的行为验证：F12 双向、焦点在 DevTools 时关闭、语言跟随、停靠侧沿用分区偏好。
 *
 * 停靠侧的验证方式：**预先**在分区 Preferences 里写 `currentDockState = right`
 * （等价于用户上一次在 DevTools 里把面板拖到右侧后被保存下来的状态），再看按 F12 打开时
 * 是右侧停靠（页面视口变窄）而不是被我们强制回下部。
 *
 * 用法：
 *   $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
 *   node scripts\probe-devtools-behavior.cjs
 */
const { _electron: electron } = require('playwright')
const { createServer } = require('node:http')
const { mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const ROOT = resolve(__dirname, '..')
const PROFILE = join(tmpdir(), 'bao-devtools-behavior')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const READ_UI = `(() => {
  const texts = []
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot)
    for (const el of root.querySelectorAll('*')) {
      if (el.children.length === 0) {
        const text = (el.textContent || '').trim()
        if (text) texts.push(text)
      }
    }
  }
  visit(document)
  const unique = Array.from(new Set(texts))
  return JSON.stringify({
    announcement: (document.body ? document.body.innerText : '').trim().slice(0, 40),
    chinese: unique.filter((text) => /[\\u4e00-\\u9fa5]/.test(text)).slice(0, 4)
  })
})()`

function prefsPath(partition) {
  return join(PROFILE, 'Partitions', partition, 'Preferences')
}
function readPrefs(partition) {
  try {
    return JSON.parse(readFileSync(prefsPath(partition), 'utf8'))?.electron?.devtools?.preferences ?? {}
  } catch {
    return {}
  }
}

async function launch() {
  delete process.env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({
    executablePath: process.env.ELECTRON_EXEC_PATH,
    args: [ROOT, `--user-data-dir=${PROFILE}`],
    timeout: 20_000
  })
  const shell = app.windows().find((page) => page.url().endsWith('/out/renderer/index.html')) ??
    await app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/out/renderer/index.html'), timeout: 30_000 })
  return { app, shell }
}

function harness(app, shell) {
  const ids = async () => {
    const handle = await app.browserWindow(shell)
    return handle.evaluate((window) => window.contentView.children
      .filter((child) => child.webContents && child.webContents !== window.webContents)
      .map((child) => child.webContents.id))
  }
  const viewport = (id) => app.evaluate(({ webContents }, target) =>
    webContents.fromId(target).executeJavaScript('innerWidth + "x" + innerHeight'), id)
  const isOpen = (id) => app.evaluate(({ webContents }, target) => webContents.fromId(target).isDevToolsOpened(), id)
  const pressF12 = (id) => app.evaluate(({ webContents }, target) =>
    webContents.fromId(target).sendInputEvent({ type: 'keyDown', keyCode: 'F12' }), id)
  /** 焦点在 DevTools 里按 F12：直接发给 DevTools 的 WebContents（与真实按键同样会进前端 DOM）。 */
  const pressF12OnFocus = () => app.evaluate(({ webContents }) => {
    const focused = webContents.getFocusedWebContents()
    if (!focused) throw new Error('没有焦点 WebContents')
    focused.sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
  })
  const frontEval = (code) => app.evaluate(async ({ webContents }, source) => {
    const front = webContents.getAllWebContents()
      .find((contents) => !contents.isDestroyed() && contents.getURL().startsWith('devtools://'))
    if (!front) return 'no devtools'
    return front.executeJavaScript(source, true).catch((error) => `js failed: ${error.message}`)
  }, code)
  const closeIt = (id) => app.evaluate(({ webContents }, target) => webContents.fromId(target).closeDevTools(), id)
  return { ids, viewport, isOpen, pressF12, pressF12OnFocus, frontEval, closeIt }
}

async function main() {
  rmSync(PROFILE, { recursive: true, force: true })
  // 预置"上次用户把 DevTools 停靠在右侧"的分区偏好（网页分区）。
  mkdirSync(dirname(prefsPath('bao-next-pages')), { recursive: true })
  writeFileSync(prefsPath('bao-next-pages'), JSON.stringify({
    electron: { devtools: { preferences: { currentDockState: '"right"' } } }
  }))

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><meta charset="utf-8"><title>probe</title><h1>probe</h1>')
  })
  server.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))
  const url = `http://127.0.0.1:${server.address().port}/`

  let first
  try {
    first = await launch()
    const h = harness(first.app, first.shell)
    const address = first.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await sleep(1_500)
    const [pageId] = await h.ids()
    const base = await h.viewport(pageId)
    console.log('基线视口:', base, ' 预置偏好:', JSON.stringify(readPrefs('bao-next-pages')))

    await h.pressF12(pageId)
    await sleep(5_000)
    console.log('1) F12 打开 → 视口 =', await h.viewport(pageId),
      '（宽度变小=右侧停靠沿用；高度变小=又被改成下部）')
    console.log('   UI =', await h.frontEval(READ_UI))

    await h.pressF12OnFocus()
    await sleep(1_500)
    console.log('2) 焦点在 DevTools 里再按 F12 → open =', await h.isOpen(pageId), '（期望 false）')

    await h.pressF12(pageId)
    await sleep(2_000)
    console.log('3) 再按一次 F12 重开 → open =', await h.isOpen(pageId), ' 视口 =', await h.viewport(pageId))
    await h.closeIt(pageId)
    await sleep(600)

    // 4) 新标签（内部页分区）：语言也要一致（该分区没有任何 DevTools 偏好）
    await first.app.evaluate(({ webContents }, target) => {
      webContents.fromId(target).sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: ['control'] })
    }, pageId)
    await sleep(1_500)
    const ids = await h.ids()
    const internalId = ids[ids.length - 1]
    await h.pressF12(internalId)
    await sleep(5_000)
    console.log('4) 新标签（内部页）F12 → UI =', await h.frontEval(READ_UI))
    console.log('   内部页偏好:', JSON.stringify(readPrefs('bao-next-internal')))
    await first.app.close()

    // 5) 重启同一 profile：停靠侧与语言都应保持
    const second = await launch()
    try {
      const h2 = harness(second.app, second.shell)
      const address2 = second.shell.getByRole('textbox', { name: '地址栏' })
      await address2.fill(url)
      await address2.press('Enter')
      await sleep(1_500)
      const [pageId2] = await h2.ids()
      await h2.pressF12(pageId2)
      await sleep(3_500)
      console.log('5) 重启后 F12 → 视口 =', await h2.viewport(pageId2), ' UI =', await h2.frontEval(READ_UI))
      console.log('   分区偏好 =', JSON.stringify(readPrefs('bao-next-pages')))
    } finally {
      await second.app.close().catch(() => {})
    }
  } finally {
    if (first) await first.app.close().catch(() => {})
    await new Promise((done) => server.close(done))
    rmSync(PROFILE, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
