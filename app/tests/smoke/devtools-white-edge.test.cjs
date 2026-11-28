const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { launchAppAt, startFixtureServer, waitFor } = require('./helpers.cjs')

/**
 * 侧停靠 DevTools 关闭后的**白边**门禁（2026-11-28 审计 P2）。
 *
 * 现象：窄窗口（约 1100×760）里侧停靠 DevTools，关闭后页面顶部一块不再重绘，右侧留下白边
 * （`docs/reports/2026-11-28-devtools-handoff.md` §3：4399 实测内容右边界 1060 → 686 CSS）。
 * DOM 侧 `innerWidth/clientWidth` 始终正常，`capturePage()` 里也是白的——所以**只能靠像素判据**，
 * 「DevTools 开得开、关得掉」那类断言对它完全无感。
 *
 * 判据：捕获页面视图的位图，取**上区**（顶部 1/3）里最右边一个非白像素的 x，与位图宽度比。
 * 正常应接近 1；白边时约 0.6。
 *
 * 复现三要素（缺一不可，见 handoff §3）：**侧停靠** + 窗口不大（1100×760）+
 * 站点有横向溢出。停靠侧必须走**分区偏好**（`currentDockState`）而不是运行期 `setDockSide`——
 * 后者本身就是另一个诱因。
 *
 * `BAO_WHITE_EDGE=1` 去掉 skip（调查用）；`BAO_WHITE_EDGE_URL=<url>` 换成真实站点；
 * `BAO_WHITE_EDGE_DOCK=left|right` 选停靠侧；`BAO_WHITE_EDGE_FOCUS=devtools` 让关闭键落在
 * DevTools 前端（走 `console-message` 桥那条路径）。
 *
 * **2026-11-28 晚的实测结论：当前无法复现**。4399 / 1100×760（dpr 1.5，页面被挤到 546 CSS）/
 * 左右两种停靠 / 页面键与 DevTools 焦点两条关闭路径，关闭后 4 s 测上区内容右边界都是
 * 1648/1652（满幅）；把摘挂自愈整条关掉（`BAO_NO_DEVTOOLS_SURFACE_REFRESH=1`）也不复现。
 * 所以那条"自愈到底有没有用"的疑问**无法用这条路回答**：现在没有症状可挡。
 *
 * 因此 skip 的理由改成"当前不可复现"而不是"未闭环"——**判据保留**，它才是这条 bug 的仲裁：
 * 一旦又出现，`BAO_WHITE_EDGE=1` 直接跑，红/绿都是结论。
 */
const WHITE_EDGE_SKIP = '当前无法复现：2026-11-28 晚在 4399 / 1100×760 / 左右停靠 / 两条关闭路径上' +
  '都重绘满幅（含关掉摘挂自愈的对照组）。判据保留：真实复现时用 BAO_WHITE_EDGE=1 跑这条。'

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
  skip: process.env.BAO_WHITE_EDGE ? false : WHITE_EDGE_SKIP
}, async () => {
  // 站点要**有横向溢出**才会触发这条（handoff §3：触发条件是"页面被挤很窄 + 站点有横向溢出"）。
  const wide = '<!doctype html><meta charset="utf-8"><title>wide</title>' +
    '<style>body{margin:0}main{width:2400px;height:1200px;background:linear-gradient(90deg,#123,#48c,#123)}</style>' +
    '<main>横向溢出</main>'
  const server = await startFixtureServer({ '/wide': wide })
  // 让 DevTools 打开时就**停靠在侧**：分区偏好是唯一不引入"运行期改侧"诱因的入口。
  // 停靠侧可切换：handoff §3 的四格矩阵里左/右都出现过（`BAO_WHITE_EDGE_DOCK=left`）。
  const dock = process.env.BAO_WHITE_EDGE_DOCK ?? 'right'
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-white-edge-'))
  const prefsFile = join(profilePath, 'Partitions', 'bao-next-pages', 'Preferences')
  await mkdir(dirname(prefsFile), { recursive: true })
  await writeFile(prefsFile, JSON.stringify({
    electron: { devtools: { preferences: { currentDockState: JSON.stringify(dock) } } }
  }))
  const { app, shell, close } = await launchAppAt(profilePath)
  try {
    // 调查旁路：`BAO_WHITE_EDGE_URL` 可以指向真实站点（文档里的复现是 4399 / 1100×760 / 右侧）。
    // 门禁本身用合成 fixture（不依赖公网）；真实站点只用来对齐"到底什么条件才触发"。
    const custom = process.env.BAO_WHITE_EDGE_URL
    const targetUrl = custom ?? `${server.baseUrl}/wide`
    const marker = custom ? new URL(custom).host : '/wide'

    const handle = await app.browserWindow(shell)
    const pageViewId = () => handle.evaluate((window) => {
      const view = window.contentView.children
        .filter((child) => child.webContents && child.webContents !== window.webContents)
        .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
      return view ? view.webContents.id : -1
    })

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(targetUrl)
    await address.press('Enter')
    // 等**真的加载完**：只看快照的 `loading` 会在 did-start-loading 之前就为假（实测会立刻返回）。
    await waitFor(async () => {
      const id = await pageViewId()
      if (id < 0) return null
      return app.evaluate(({ webContents }, input) => {
        const contents = webContents.fromId(input.id)
        if (!contents || contents.isDestroyed()) return null
        return !contents.isLoading() && (contents.getURL() ?? '').includes(input.marker) ? true : null
      }, { id, marker })
    }, { timeout: 90_000, message: `页面没有加载完：${targetUrl}` })

    // 用户实际窗口：1100×760（handoff §4 第 6 条）。
    await handle.evaluate((window) => window.setBounds({ width: 1100, height: 760 }))
    await new Promise((done) => setTimeout(done, 800))
    const baseline = await waitFor(async () => {
      const metrics = await topRightEdgeRatio(handle)
      return metrics && metrics.ratio > 0.95 ? metrics : null
    }, { message: '前置条件：窗口化后页面应当先重绘满幅' })

    const viewId = await pageViewId()
    const opened = () => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, viewId)
    /** 键盘落点：默认投给页面；`BAO_WHITE_EDGE_FOCUS=devtools` 时投给当前焦点（DevTools 前端）。 */
    const press = (target = 'page') => app.evaluate(({ webContents }, input) => {
      const contents = input.target === 'focused'
        ? webContents.getFocusedWebContents()
        : webContents.fromId(input.id)
      if (!contents) throw new Error('没有可用的 WebContents')
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
    }, { id: viewId, target })
    const closeTarget = process.env.BAO_WHITE_EDGE_FOCUS === 'devtools' ? 'focused' : 'page'

    await press()
    await waitFor(() => opened(), { message: 'F12 没有打开 DevTools' })
    await new Promise((done) => setTimeout(done, 500))
    // 前置条件：确实停在侧边（页面被挤窄、高度不变）。
    const squeezed = await app.evaluate(async ({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript('[innerWidth, innerHeight]'), viewId)
    assert.ok(squeezed[0] < baseline.width * 0.8,
      `前置条件：${dock} 停靠应把页面挤窄，实际 ${squeezed[0]}（基线 ${baseline.width}）`)
    console.log(`[white-edge] dock=${dock} 挤窄后 innerWidth=${squeezed[0]} innerHeight=${squeezed[1]}（基线 ${baseline.width}）`)

    await press(closeTarget)
    await waitFor(async () => (await opened()) ? null : true, { message: 'F12 没能关闭 DevTools' })

    // 给它时间重绘（handoff 实测 1 s / 4 s / 7 s 都还是白的，所以这里等足 4 s）。
    await new Promise((done) => setTimeout(done, 4_000))
    const after = await topRightEdgeRatio(handle)
    assert.ok(after, '没有取到页面位图')
    console.log(`[white-edge] 关闭后 内容右边界=${Math.round(after.ratio * after.width)}/${after.width}` +
      `（基线 ${Math.round(baseline.ratio * baseline.width)}/${baseline.width}）`)
    assert.ok(after.ratio > 0.95,
      `关闭 DevTools 后页面顶部没有重绘满幅（内容右边界 ${Math.round(after.ratio * after.width)} / ${after.width}，` +
      `基线 ${Math.round(baseline.ratio * baseline.width)} / ${baseline.width}）`)
  } finally {
    await close()
    await server.close()
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})
