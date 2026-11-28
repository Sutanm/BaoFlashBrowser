const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, startFixtureServer, waitFor } = require('./helpers.cjs')

/**
 * 侧停靠 DevTools 关闭后的**白边**门禁（2026-11-28 审计 P2）。
 *
 * 现象：窄窗口（约 1100×760）里侧停靠 DevTools，关闭后页面顶部一块不再重绘，右侧留下白边
 * （`docs/reports/2026-11-28-devtools-handoff.md` §3：4399 实测内容右边界 1060 → 686 CSS）。
 * DOM 侧 `innerWidth/clientWidth` 始终正常，`capturePage()` 也是白的——所以**只能靠像素判据**，
 * 「DevTools 开得开、关得掉」那类断言对它完全无感。
 *
 * 判据：捕获页面视图的位图，取**上区**（顶部 1/3）里最右边一个非白像素的 x，与位图宽度比。
 * 正常应接近 1；白边时约 0.65。
 *
 * 现在 `skip`：根因看起来在 Chromium 的停靠/重绘（应用侧试过窗口抖动、视图隐显、缩放微抖、
 * 页面重排、合成层重建，均无效），还没闭环。**用例必须存在**——否则修好了也没人知道；
 * 闭环后去掉 `skip` 即可，判据和阈值都不用改。
 */
const WHITE_EDGE_SKIP = '已知未闭环：窄窗口侧停靠关闭 DevTools 后页面顶部不重绘 ' +
  '（见 docs/reports/2026-11-28-devtools-handoff.md §3）。修好后删掉本 skip。'

/** 上区内容右边界 / 位图宽度。1 ≈ 满幅；明显小于 1 就是白边。 */
async function topRightEdgeRatio(windowHandle) {
  return windowHandle.evaluate(async (window) => {
    const view = window.contentView.children
      .filter((child) => child.webContents && child.webContents !== window.webContents)
      .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
    if (!view) return null
    const image = await view.webContents.capturePage()
    const { width, height } = image.getSize()
    if (width === 0 || height === 0) return null
    const bitmap = image.toBitmap() // BGRA
    const rows = Math.max(1, Math.floor(height / 3))
    let rightmost = 0
    for (let y = 0; y < rows; y += 1) {
      for (let x = width - 1; x > rightmost; x -= 1) {
        const index = (y * width + x) * 4
        const blue = bitmap[index]
        const green = bitmap[index + 1]
        const red = bitmap[index + 2]
        // 近白（>245）当背景：白边就是"本该有内容的地方全是背景色"。
        if (red < 245 || green < 245 || blue < 245) {
          rightmost = x
          break
        }
      }
    }
    return { width, height, ratio: rightmost / (width - 1) }
  })
}

test('DevTools：窄窗口右侧停靠关闭后，页面重绘满幅（白边门禁）', {
  timeout: 180_000,
  skip: WHITE_EDGE_SKIP
}, async () => {
  // 站点要**有横向溢出**才会触发这条（handoff §3：触发条件是"页面被挤很窄 + 站点有横向溢出"）。
  const wide = '<!doctype html><meta charset="utf-8"><title>wide</title>' +
    '<style>body{margin:0}main{width:2400px;height:1200px;background:linear-gradient(90deg,#123,#48c,#123)}</style>' +
    '<main>横向溢出</main>'
  const server = await startFixtureServer({ '/wide': wide })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/wide`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'wide', exact: true }).waitFor({ timeout: 30_000 })

    const handle = await app.browserWindow(shell)
    // 用户实际窗口：1100×760（handoff §4 第 6 条）。
    await handle.evaluate((window) => window.setBounds({ width: 1100, height: 760 }))
    await new Promise((done) => setTimeout(done, 600))
    const baseline = await waitFor(async () => {
      const metrics = await topRightEdgeRatio(handle)
      return metrics && metrics.ratio > 0.95 ? metrics : null
    }, { message: '前置条件：窗口化后页面应当先重绘满幅' })

    // F12 打开 DevTools 并停到右侧（偏好由 `openDevTools({mode})` 决定，这里直接按 F12 走真实入口）。
    await shell.locator('.tab').first().click()
    await app.evaluate(({ webContents }) => {
      const target = webContents.getAllWebContents().find((contents) =>
        (contents.getURL() ?? '').includes('/wide'))
      if (!target) throw new Error('页面视图不存在')
      target.sendInputEvent({ type: 'keyDown', keyCode: 'F12', modifiers: [] })
    })
    await waitFor(async () => handle.evaluate((window) => {
      const view = window.contentView.children.find((child) =>
        child.webContents && child.webContents !== window.webContents)
      return Boolean(view && view.webContents.isDevToolsOpened())
    }), { message: 'F12 没有打开 DevTools' })

    // 再关掉：这一下之后页面应当恢复满幅重绘。
    await app.evaluate(({ webContents }) => {
      const target = webContents.getAllWebContents().find((contents) =>
        (contents.getURL() ?? '').includes('/wide'))
      if (target) target.sendInputEvent({ type: 'keyDown', keyCode: 'F12', modifiers: [] })
    })
    await waitFor(async () => handle.evaluate((window) => {
      const view = window.contentView.children.find((child) =>
        child.webContents && child.webContents !== window.webContents)
      return Boolean(view && !view.webContents.isDevToolsOpened())
    }), { message: 'F12 没能关闭 DevTools' })

    // 给它时间重绘（handoff 实测 1 s / 4 s / 7 s 都还是白的，所以这里等足 4 s）。
    await new Promise((done) => setTimeout(done, 4_000))
    const after = await topRightEdgeRatio(handle)
    assert.ok(after, '没有取到页面位图')
    assert.ok(after.ratio > 0.95,
      `关闭 DevTools 后页面顶部没有重绘满幅（内容右边界 ${Math.round(after.ratio * after.width)} / ${after.width}，` +
      `基线 ${Math.round(baseline.ratio * baseline.width)} / ${baseline.width}）`)
  } finally {
    await close()
    await server.close()
  }
})
