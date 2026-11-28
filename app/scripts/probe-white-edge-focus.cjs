const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { _electron: electron } = require('playwright')

/**
 * 白边**根因**验证：侧停靠把视口挤窄时，Chromium 会把**当前聚焦的元素滚进视野**（横向），
 * 而站点常写 `html { overflow-x: hidden }`，于是裁剪区被平移、只剩左边一条内容可见。
 *
 * 这个探针只回答一个问题：**停靠前 blur 掉活动元素，是不是就不会滚了**。
 *
 *   $env:ELECTRON_EXEC_PATH = "<abs>\electron.exe"
 *   node scripts/probe-white-edge-focus.cjs                     # 对照组（不 blur）
 *   node scripts/probe-white-edge-focus.cjs --blur=1            # 处理组（停靠前 blur）
 *   node scripts/probe-white-edge-focus.cjs --url=<url>         # 换页面（默认本地保存的 4399）
 *
 * 输出：活动元素、停靠前后的 innerWidth / scrollX。对照组应看到 scrollX 0 → 397；
 * 处理组若保持 0，则"滚动由聚焦元素引起"成立，预防手段也就有了。
 */
function argValue(name, fallback) {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? fallback : hit.slice(prefix.length)
}

const url = argValue('url', 'http://127.0.0.1:18777/index.html')
const dock = argValue('dock', 'right')
const blur = argValue('blur', '0') === '1'
const executablePath = process.env.ELECTRON_EXEC_PATH
if (!executablePath) throw new Error('请设置 ELECTRON_EXEC_PATH')

const appPath = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'bao-focus-'))
const prefsFile = join(profile, 'Partitions', 'bao-next-pages', 'Preferences')
mkdirSync(dirname(prefsFile), { recursive: true })
writeFileSync(prefsFile, JSON.stringify({
  electron: { devtools: { preferences: { currentDockState: JSON.stringify(dock) } } }
}))

const pageViewId = (handle) => handle.evaluate((window) => {
  const view = window.contentView.children
    .filter((child) => child.webContents && child.webContents !== window.webContents)
    .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
  return view ? view.webContents.id : -1
})

const run = (app, id, code) => app.evaluate(async ({ webContents }, payload) => {
  const contents = webContents.fromId(payload.id)
  if (!contents || contents.isDestroyed()) throw new Error('页面视图不存在')
  return contents.executeJavaScript(payload.code)
}, { id, code })

async function main() {
  const app = await electron.launch({
    executablePath,
    args: [appPath, `--user-data-dir=${profile}`],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    timeout: 30_000
  })
  try {
    const shell = app.windows().find((page) => (page.url() ?? '').endsWith('/out/renderer/index.html')) ??
      await app.waitForEvent('window', {
        predicate: (page) => (page.url() ?? '').endsWith('/out/renderer/index.html'), timeout: 15_000
      })
    shell.setDefaultTimeout(15_000)
    const handle = await app.browserWindow(shell)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    const deadline = Date.now() + 60_000
    let viewId = -1
    while (Date.now() < deadline) {
      viewId = await pageViewId(handle)
      if (viewId > 0) {
        const ready = await app.evaluate(({ webContents }, id) => {
          const contents = webContents.fromId(id)
          return Boolean(contents && !contents.isDestroyed() && !contents.isLoading())
        }, viewId)
        if (ready) break
      }
      await new Promise((done) => setTimeout(done, 250))
    }
    if (viewId <= 0) throw new Error('页面视图没有出现')
    await new Promise((done) => setTimeout(done, 1_500))

    const state = () => run(app, viewId,
      `({ innerWidth, x: Math.round(window.scrollX), w: innerWidth, ` +
      `active: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className || '') : null })`)
    const before = await state()
    console.log(`[focus] 停靠前  innerWidth=${before.w} scrollX=${before.x} active=${before.active}`)

    if (blur) {
      const blurred = await run(app, viewId,
        `(() => { const el = document.activeElement; const info = el ? el.tagName + '.' + String(el.className || '') : null; if (el && el.blur) el.blur(); return info })()`)
      await new Promise((done) => setTimeout(done, 300))
      const after = await state()
      console.log(`[focus] 已 blur：${blurred} → active 现在 ${after.active}`)
    }

    await app.evaluate(({ webContents }, id) => {
      webContents.fromId(id).sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
    }, viewId)
    // 时序：谁先发生 —— 聚焦还是滚动？每 25 ms 采一次，看两者的先后。
    const timeline = []
    for (let i = 0; i < 30; i += 1) {
      const sample = await run(app, viewId,
        `({ w: innerWidth, x: Math.round(window.scrollX), ` +
        `a: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className || '') : '-' })`)
      timeline.push(`${i * 25}ms:w=${sample.w},x=${sample.x},a=${sample.a}`)
      await new Promise((done) => setTimeout(done, 25))
    }
    console.log(`[focus] 时序 ${timeline.join('  ')}`)
    const docked = await state()
    console.log(`[focus] 停靠后  innerWidth=${docked.w} scrollX=${docked.x} active=${docked.active}`)
    console.log(`[focus] 结论：${blur ? 'blur 后' : '不 blur'}${docked.x === 0 ? '**没有横滚**' : `**横滚了 ${docked.x}**`}`)
  } finally {
    await app.close().catch(() => {})
    rmSync(profile, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('[focus] 失败：', error)
  process.exit(1)
})
