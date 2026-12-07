/*
 * 固定标签的站点图标位置探针（2026-12-07）。
 *
 * 反馈：「固定标签页，favicon 偏移，超出了标签页的位置」。
 *
 * 判据是**几何**的：固定标签盒宽 44，可见主体只有中间 20（盒子两侧各 12 是底脚，
 * 见 `.tab.selected::after` 的 clip-path），16 宽的图标槽必须居中落在里面。
 * 探针在**同一个构建**里跑两遍：先按当前 CSS 量/截一张，再注入改动前的那几条规则
 * （`padding-inline: var(--tab-inset)` + `justify-content: normal` + 图标槽 8px 外边距
 * + 标题 `flex: 1`）量/截一张 —— 两张图除这几条规则外完全同源，差异只可能来自修复本身。
 *
 *   $env:ELECTRON_EXEC_PATH = (Resolve-Path '.runtime\win-x64\electron.exe').Path
 *   node scripts/probe-pinned-tab-icon.cjs
 */
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { _electron: electron } = require('playwright')

/** 16×16 的绿色方块（带白边与两个白点）：够小、无外部依赖，`<img>` 能直接解码。 */
const ICON_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAb0lEQVR4nGNkgAK3VXL/GUgAu8IeMYJoJnI0I+thhDF2hj4kyQD31fJgmgWbICGAbBkLPkliDGQiykpaGsCCLkBsONDOBdgAvoBlYqAQMNHFC+54AhbFAFKTMwiAcxQ5mQkEQDkSHAawrEmqZpB6AJtUIkiiQN6XAAAAAElFTkSuQmCC',
  'base64'
)

/** 改动前的那几条规则（见 App.vue 的 `.tab.pinned` 注释）。 */
const OLD_RULES = `
.tab.pinned { padding-inline: var(--tab-inset); justify-content: normal; }
.tab.pinned .tab-lead { margin-inline-end: var(--space-s); }
.tab.pinned .tab-title { flex: 1; width: auto; }
`

const EVIDENCE = resolve(__dirname, '..', '..', 'docs', 'evidence', 'screenshots')
const CLIP = { x: 0, y: 0, width: 260, height: 40 }

const html = (title, icon) => `<!doctype html><meta charset="utf-8"><title>${title}</title>`
  + (icon ? '<link rel="icon" type="image/png" href="/icon.png">' : '')
  + `<h1>${title}</h1>`

async function startServer() {
  const routes = {
    '/icon.png': { type: 'image/png', body: ICON_PNG },
    '/a': { type: 'text/html; charset=utf-8', body: Buffer.from(html('固定标签', true)) },
    '/b': { type: 'text/html; charset=utf-8', body: Buffer.from(html('普通标签', false)) }
  }
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]
    const route = routes[path]
    if (!route) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('not found')
      return
    }
    response.writeHead(200, { 'Content-Type': route.type, 'Content-Length': route.body.length })
    response.end(route.body)
  })
  server.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done))
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** 量固定标签：盒 / 可见主体 / 图标槽 / 音量按钮 / 保持活跃圆点。 */
const measure = (shell) => shell.evaluate(() => {
  const foot = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue('--tab-foot')
  ) || 12
  const rect = (element) => {
    if (!element || element.getClientRects().length === 0) return null
    const box = element.getBoundingClientRect()
    return { left: box.left, right: box.right, width: box.width }
  }
  const tab = document.querySelector('.tab.pinned')
  const box = tab.getBoundingClientRect()
  return {
    box: rect(tab),
    visible: [box.left + foot, box.right - foot],
    icon: rect(tab.querySelector('.tab-lead')),
    audio: rect(tab.querySelector('.tab-audio')),
    awake: rect(tab.querySelector('.awake-mark'))
  }
})

const center = (box) => (box.left + box.right) / 2

function report(label, state) {
  const box = state.box
  const icon = state.icon ?? state.audio
  const delta = (center(icon) - center(box)).toFixed(2)
  const spill = (icon.right - state.visible[1]).toFixed(2)
  console.log(`${label}：图标 ${icon.left.toFixed(2)}..${icon.right.toFixed(2)}`
    + `，中心 ${center(icon).toFixed(2)}（盒中心 ${center(box).toFixed(2)}，差 ${delta}）`
    + `，可见主体 ${state.visible[0].toFixed(2)}..${state.visible[1].toFixed(2)}`
    + `，${Number(spill) > 0 ? `右缘越界 ${spill} px` : '完整落在可见主体内'}`
    + (state.awake ? `，保持活跃圆点 ${state.awake.left.toFixed(2)}..${state.awake.right.toFixed(2)}` : ''))
}

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE
  const executablePath = process.env.ELECTRON_EXEC_PATH
  assert.ok(executablePath, '请设置 ELECTRON_EXEC_PATH 为自编译 Electron 的绝对路径。')
  mkdirSync(EVIDENCE, { recursive: true })
  const profilePath = mkdtempSync(join(tmpdir(), 'bao-pinned-icon-'))
  const server = await startServer()
  const app = await electron.launch({
    executablePath,
    args: [resolve(__dirname, '..'), `--user-data-dir=${profilePath}`],
    timeout: 20_000
  })
  try {
    const shell = app.windows().find((page) => page.url().endsWith('/out/renderer/index.html')) ??
      await app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/out/renderer/index.html') })
    shell.setDefaultTimeout(15_000)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/a`)
    await address.press('Enter')
    await shell.waitForFunction(() => {
      const image = document.querySelector('.tab img.favicon')
      return Boolean(image && image.naturalWidth > 0)
    })

    const snapshot = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
    const tabId = snapshot.state.tabs[0].id
    await shell.evaluate((id) => window.baoBrowser.run({ type: 'pin', id }), tabId)
    await shell.getByRole('button', { name: '新建标签页', exact: true }).click()
    // 第二个标签去 `/b`（无 favicon → 画通用页形），图标稳定，两张截图才是同一画面。
    await address.fill(`${server.baseUrl}/b`)
    await address.press('Enter')
    await shell.waitForFunction(() => [...document.querySelectorAll('.tab-label')]
      .some((label) => label.textContent.trim() === '普通标签'))
    await shell.evaluate((id) => window.baoBrowser.run({ type: 'select', id }), tabId)
    await sleep(300)

    const after = await measure(shell)
    report('修复后', after)
    await shell.screenshot({ path: join(EVIDENCE, '2026-12-07-pinned-tab-icon-after.png'), clip: CLIP })

    await shell.evaluate((css) => {
      const style = document.createElement('style')
      style.textContent = css
      document.head.append(style)
    }, OLD_RULES)
    await sleep(300)
    const before = await measure(shell)
    report('修复前', before)
    await shell.screenshot({ path: join(EVIDENCE, '2026-12-07-pinned-tab-icon-before.png'), clip: CLIP })
    await shell.evaluate(() => {
      for (const style of document.querySelectorAll('head style')) {
        if (style.textContent.includes('.tab.pinned { padding-inline')) style.remove()
      }
    })

    // 保持活跃：固定标签上的小圆点也必须落在可见主体里。
    await shell.evaluate((id) => window.baoBrowser.run({ type: 'keep-awake', id, value: true }), tabId)
    await shell.waitForSelector('.tab.pinned .awake-mark')
    const awake = await measure(shell)
    report('修复后 + 保持活跃', awake)

    // ---- 断言（判据是几何，不是"看着对"）----
    assert.ok(Math.abs(center(after.icon) - center(after.box)) < 0.5,
      `修复后图标没有居中：中心 ${center(after.icon)}，盒中心 ${center(after.box)}`)
    assert.ok(after.icon.left >= after.visible[0] && after.icon.right <= after.visible[1],
      `修复后图标超出了可见主体：${after.icon.left}..${after.icon.right} vs ${after.visible.join('..')}`)
    assert.ok(before.icon.right > before.visible[1],
      '注入旧规则后没有复现出越界：探针量错了元素或规则没生效')
    assert.ok(awake.awake && awake.awake.left >= awake.visible[0] && awake.awake.right <= awake.visible[1],
      `保持活跃圆点超出了可见主体：${JSON.stringify(awake.awake)} vs ${awake.visible.join('..')}`)

    console.log('全部断言通过。证据：docs/evidence/screenshots/2026-12-07-pinned-tab-icon-{before,after}.png')
  } finally {
    await app.close().catch(() => {})
    await server.close()
    rmSync(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
