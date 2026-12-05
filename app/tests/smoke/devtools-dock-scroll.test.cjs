const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { launchAppAt, startFixtureServer, waitFor } = require('./helpers.cjs')

/**
 * 侧停靠 DevTools 时**页面不能被横向滚走**（2026-11-28，内核补丁 0012 的回归门禁）。
 *
 * 现象：窄窗口 + 侧停靠 + 页面比视口宽 + `html{overflow-x:hidden}` 时，页面被横滚，
 * 只剩左边一条内容可见、右侧一片背景（用户报的"白边"）。
 *
 * 根因（内核层，实测时间线）：停靠把视口从 1100 挤到 545，而停靠过渡里
 * 1. `Layout()` 在 strategy 还没上报时把页面按**整窗宽**摆了一帧（545→1100→545）；
 * 2. 隐藏带焦点的 DevTools 视图时 views 把焦点移给页面，Blink 恢复上次聚焦的元素并把它滚进视野。
 * 两者叠加让 `scrollX` 从 0 跳到 398，且关闭后不还原。
 *
 * 判据：`window.scrollX` 在「停靠前 / 停靠后 / 关闭后」三个时刻都必须是 0。
 * 这个数字免疫页面元素差异（侧栏/背景色带/纹理背景都骗不了它），比像素判据可靠。
 *
 * fixture 照着触发条件搭：`overflow-x:hidden` + 定宽主列 + 一个 1872px 宽元素（4399 实测宽度）。
 */
/**
 * 页面必须同时满足三条前置，否则这条用例是**假阴性**（官方 Electron 上也会通过）：
 *
 * 1. 停靠发生时**焦点在页面外**（外壳/工具栏）——由用例在打开 DevTools 前 `win.webContents.focus()` 保证；
 * 2. 页面里有一个"Blink 记得、但当前没有焦点"的元素 —— 用 `el.focus(); el.blur()` 造出来
 *    （`blur()` 后 `activeElement` 回到 `<body>`，但 Blink 内部仍保留 `previouslyFocusedElement`）；
 * 3. 该元素落在**被挤窄后的视口之外**，且页面声明 `html{overflow-x:hidden}`。
 *
 * 这三条抄自提给上游的复现脚本 [`docs/reports/electron-issue-dock-scroll/repro.js`]，
 * 2026-12-04 实测：没这三条时官方 45.5.0 也"通过"（假阴性）；补上之后官方 45.5.0 与
 * stock 156 都是 `scrollX` 0→430 必红。**不要为了让它变绿而删掉 `#target` 或那段 script。**
 */
const WIDE_PAGE = `<!doctype html><meta charset="utf-8"><title>wide</title>
<style>
  html, body { margin: 0; padding: 0; overflow-x: hidden; }
  body { background: #7a1f1f; font: 14px/1.4 sans-serif; }
  .fixed-top { position: fixed; top: 0; left: 0; right: 0; height: 40px; background: #1f5fbf; }
  .wrap { width: 1000px; margin: 40px auto 0; }
  .wide { width: 1872px; height: 60px; background: #0a7; }
  .row { width: 1000px; height: 30px; border-bottom: 1px solid #ccc; background: #fff; }
  /* 条件 3：这个元素在窄视口（545）之外，Blink 恢复焦点时只能靠横向滚动把它滚进视野。 */
  #target { position: absolute; left: 1150px; top: 200px; width: 380px; height: 60px; background: #06c; }
</style>
<div class="fixed-top"></div>
<div class="wrap">
  <div class="wide"></div>
  ${'<div class="row">row</div>'.repeat(24)}
</div>
<a id="target" href="#" tabindex="0">remembered element</a>
<script>
  // 条件 2：让 Blink 记住 #target，但把当前焦点与滚动位置都还原干净。
  // focus() 自己会 scrollIntoView，所以后面必须 blur() + scrollTo(0,0)。
  (function arm() {
    const el = document.getElementById('target')
    if (!el) return
    el.focus()
    el.blur()
    window.scrollTo(0, 0)
  })()
</script>`

test('DevTools：侧停靠时页面不被横向滚走（0012 回归门禁）', {
  timeout: 180_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools 会开窗口并抢焦点，留给前台测试'
}, async () => {
  const server = await startFixtureServer({ '/wide': WIDE_PAGE })
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-dock-scroll-'))
  const prefsFile = join(profilePath, 'Partitions', 'bao-next-pages', 'Preferences')
  await mkdir(dirname(prefsFile), { recursive: true })
  await writeFile(prefsFile, JSON.stringify({
    electron: { devtools: { preferences: { currentDockState: '"right"' } } }
  }))
  const { app, shell, close } = await launchAppAt(profilePath)
  try {
    const handle = await app.browserWindow(shell)
    const pageViewId = () => handle.evaluate((window) => {
      const view = window.contentView.children
        .filter((child) => child.webContents && child.webContents !== window.webContents)
        .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
      return view ? view.webContents.id : -1
    })
    const run = (id, code) => app.evaluate(async ({ webContents }, payload) => {
      const contents = webContents.fromId(payload.id)
      if (!contents || contents.isDestroyed()) throw new Error('页面视图不存在')
      return contents.executeJavaScript(payload.code)
    }, { id, code })
    const metrics = async (id) => run(id,
      `(() => {
         const wide = document.querySelector('.wide')
         return {
           w: innerWidth,
           x: Math.round(window.scrollX),
           // 页面里有比视口宽的元素才会被横滚；overflow-x:hidden 会让 scrollWidth 失真，
           // 所以直接量那个宽元素本身。
           widest: wide ? Math.round(wide.getBoundingClientRect().width) : 0
         }
       })()`)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/wide`)
    await address.press('Enter')
    const viewId = await waitFor(async () => {
      const id = await pageViewId()
      if (id < 0) return null
      const ready = await app.evaluate(({ webContents }, target) => {
        const contents = webContents.fromId(target)
        return Boolean(contents && !contents.isDestroyed() && !contents.isLoading())
      }, id)
      return ready ? id : null
    }, { message: '页面没有加载完' })

    await handle.evaluate((window) => window.setBounds({ width: 1100, height: 760 }))
    await new Promise((done) => setTimeout(done, 800))

    // 条件 1：停靠发生时焦点必须在**页面外**（外壳/工具栏），否则隐藏 DevTools 视图时
    // 没有焦点可以交给页面，Blink 也就不会去恢复 previouslyFocusedElement —— 用例会假通过。
    // 用户在真实浏览器里按 F12 时，焦点本来就在工具栏/地址栏这一侧。
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.isFocused()) ?? BrowserWindow.getAllWindows()[0]
      if (!win) return
      win.webContents.focus()
    })
    await new Promise((done) => setTimeout(done, 400))
    const focusOutsidePage = await app.evaluate(({ webContents }, target) => {
      const contents = webContents.fromId(target)
      return Boolean(contents && contents.isFocused())
    }, viewId)
    assert.equal(focusOutsidePage, false,
      '前置条件不成立：焦点仍在页面里（条件 1 未满足，这条用例会假通过）')

    const before = await metrics(viewId)
    assert.ok(before.x === 0, `前置条件不成立：基线 scrollX=${before.x} 不是 0`)
    // 前置条件：页面必须比视口宽，否则这条用例什么都测不到。
    assert.ok(before.widest > before.w + 200,
      `前置条件不成立：最宽元素 ${before.widest} 没有明显超过视口 ${before.w}`)

    await app.evaluate(({ webContents }, target) => {
      webContents.fromId(target).sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
    }, viewId)
    await waitFor(() => app.evaluate(({ webContents }, target) =>
      Boolean(webContents.fromId(target)?.isDevToolsOpened()), viewId), { message: 'F12 没有打开 DevTools' })
    await new Promise((done) => setTimeout(done, 1_500))
    const docked = await metrics(viewId)

    await app.evaluate(({ webContents }, target) => {
      webContents.fromId(target).sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
    }, viewId)
    await waitFor(async () => !(await app.evaluate(({ webContents }, target) =>
      Boolean(webContents.fromId(target)?.isDevToolsOpened()), viewId)), { message: 'F12 没能关闭 DevTools' })
    await new Promise((done) => setTimeout(done, 2_000))
    const after = await metrics(viewId)

    assert.equal(docked.w < before.w - 100, true,
      `前置条件不成立：停靠没有把视口挤窄（${before.w} → ${docked.w}）`)
    assert.equal(docked.x, 0,
      `停靠 DevTools 后页面被横向滚走 ${docked.x}px（最宽元素 ${docked.widest} / 视口 ${docked.w}）`)
    assert.equal(after.x, 0, `关闭 DevTools 后页面停在横向滚动位置 ${after.x}px`)
    assert.equal(after.w, before.w, '关闭后视口没有恢复')
  } finally {
    await close()
    await server.close()
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})
