const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, pageViewBounds, startFixtureServer, waitFor, waitForTabLabel } = require('./helpers.cjs')

/**
 * 最小化 → 还原 之后，页面视图必须仍然"有面积"。
 *
 * 回归的是 2026-11-27 实测到的一条确定性缺陷：`layout()` 用 `window.getContentSize()` 算矩形，
 * 而窗口最小化期间它返回 `0×0`。只要最小化期间有任何一次布局（页面的后台导航让收藏夹横条
 * 的 `barHold` 释放、切换标签、改设置、崩溃恢复气泡……），页面视图就被压成 `0×0`；
 * **还原不会补发 `resize`**，于是永久白到下一次切标签（`select() → layout()`）为止。
 *
 * 判据只有两条，都不依赖像素（`capturePage` 会自己强制出帧、把缺陷掩盖掉）：
 * 1. 还原后页面视图 bounds 与最小化之前**完全一致**（宽度/高度不为 0）；
 * 2. 页面里的 rAF 计数继续增长（渲染没停）。
 *
 * 前台专属：`BAO_SMOKE_HIDDEN` / `BAO_SMOKE_BACKGROUND` 下窗口从不 show，`minimize()` 没有意义。
 * 跑法：`node scripts/test.cjs smoke --only=host-restore --foreground`
 */
const HIDDEN = process.env.BAO_SMOKE_HIDDEN === '1'
const BACKGROUND = process.env.BAO_SMOKE_BACKGROUND === '1'
const AUTOMATED = HIDDEN || BACKGROUND

const BODY = '<p id="mark">宿主还原</p><script>'
  + 'let frames = 0; const tick = () => { frames += 1; requestAnimationFrame(tick) }; requestAnimationFrame(tick);'
  + 'window.__frames = () => frames;'
  + '</script>'

test(
  '最小化期间的后台导航不会把页面视图压成 0×0',
  { timeout: 90_000, skip: AUTOMATED && '最小化/还原需要真实窗口，请用 --foreground 跑。' },
  async () => {
    const server = await startFixtureServer({ '/host-restore': page('宿主还原', BODY) })
    const { app, shell, close } = await launchApp()
    try {
      const address = shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(`${server.baseUrl}/host-restore`)
      await address.press('Enter')
      await waitForTabLabel(shell, '宿主还原')

      const shellWindow = () =>
        app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows().find((item) =>
            (item.webContents.getURL() ?? '').endsWith('/out/renderer/index.html'))
          return win ? win.isMinimized() : null
        })
      const pageContentsId = () =>
        app.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows().find((item) =>
            (item.webContents.getURL() ?? '').endsWith('/out/renderer/index.html'))
          const view = win.contentView.children.find(
            (child) => child.webContents && child.webContents !== win.webContents)
          return view ? view.webContents.id : null
        })
      const frames = () =>
        app.evaluate(async ({ webContents }, id) => {
          const contents = webContents.fromId(id)
          return contents && !contents.isDestroyed()
            ? contents.executeJavaScript('window.__frames()')
            : -1
        }, id)

      // 首帧之后布局才稳定（工具栏/横条都要先画出来）。
      const before = await waitFor(async () => {
        const bounds = await pageViewBounds(app)
        return bounds && bounds.width > 0 && bounds.height > 0 ? bounds : null
      }, { message: '页面视图没有拿到初始尺寸。' })
      const id = await pageContentsId()
      assert.ok(id, '没有找到页面视图。')

      // 最小化，然后让页面在后台自己导航一次——这是挂机游戏最常做的事
      // （登录跳转 / 广告 / SPA 路由），也是触发 `layout()` 的那条真实路径。
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize())
      await waitFor(() => shellWindow().then((minimized) => minimized === true),
        { message: '窗口没有进入最小化状态。' })
      await app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((item) =>
          (item.webContents.getURL() ?? '').endsWith('/out/renderer/index.html'))
        const view = win.contentView.children.find(
          (child) => child.webContents && child.webContents !== win.webContents)
        await view.webContents
          .executeJavaScript('location.href = location.href + "?background-nav=1"')
          .catch(() => {})
      })
      // 给后台导航留出提交 + 横条释放的时间（不需要断言它一定发生过）。
      await new Promise((resolve) => setTimeout(resolve, 2000))

      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore())
      await waitFor(() => shellWindow().then((minimized) => minimized === false),
        { message: '窗口没有还原。' })

      // 判据 1：还原后视图仍有面积，且与最小化之前同一矩形。
      const after = await waitFor(async () => {
        const bounds = await pageViewBounds(app)
        return bounds && bounds.width > 0 && bounds.height > 0 ? bounds : null
      }, { message: '还原后页面视图仍是 0×0（layout 没有重新套用）。' })
      assert.deepEqual(after, before, '还原后页面视图矩形与最小化之前不一致。')

      // 判据 2：出帧没有停。rAF 在最小化期间被节流属于正常，只看"还原后是否恢复"。
      const first = await frames()
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const second = await frames()
      assert.ok(second > first, `还原后 rAF 没有继续推进：${first} → ${second}`)
    } finally {
      await close()
      await server.close()
    }
  }
)
