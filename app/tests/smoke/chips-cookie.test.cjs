const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { test } = require('node:test')
const { launchApp, waitFor } = require('./helpers.cjs')

/**
 * 跨站子帧的 Cookie 兼容层（CHIPS 分区 Cookie）——**保守边界**与**生效范围**。
 *
 * 背景：老站点（4399 / 100bt）把登录态写在跨站 iframe 里，C87 时代普通 Cookie 跨站可读写；
 * Chromium 156 把 `SameSite` 默认值改成 Lax 后写入失效，站点自己的 `canUseCookie()`
 * 判定"浏览器限制"并盖上遮罩。修法见 `src/preload/chips-cookie.ts`：https 子帧里把写入
 * 补成 `SameSite=None; Secure; Partitioned`（分区，不扩大 CSRF 面）。
 *
 * ## 本用例为什么只测"不注入"
 *
 * 兼容层**只对 https 生效**（`Partitioned` 强制要求 `Secure`，而 http 页面加 `Secure`
 * 会被整条丢弃——那会从"能用"退化成"更不能用"）。
 *
 * 冒烟的样本服务器是 **http 回环**，所以这里能验证的、也正是最该钉住的，是**边界**：
 *
 *   1. http 跨站子帧里**不注入**（否则等于把 http 站点的 Cookie 弄坏）；
 *   2. 顶层文档里**不注入**（那里 Cookie 本来就是第一方）。
 *
 * https 下的正向行为由 `app/scripts/probes/probe-chips-e2e.cjs` 在真实站点上验收
 * （100bt：遮罩消失、`isChrome80CookieIssueUser()` 翻转成 false、Cookie 写读正常），
 * 因为冒烟没有 https 样本服务器，本地自签证书不在本用例范围内。
 *
 * ## 为什么要自己起服务器
 *
 * `helpers.cjs` 的 `startFixtureServer` 固定 `listen(0, '127.0.0.1')`，而这里需要两个
 * 不同 host（`127.0.0.1` 与 `127.0.0.2`：不同 site）。所以显式 `listen(0, '0.0.0.0')`。
 *
 * ## 超时
 *
 * 本机回环 + 静态 HTML，正常 5 s 内跑完。`test` 给 90 s（留冷启动余量），
 * 每个 `waitFor` 给 15 s——再长说明真的坏了，而不是"慢"。
 */
const FRAME_HOST = '127.0.0.2'
const TOP_HOST = '127.0.0.1'
const WAIT = 15_000

/** 双 host 可访问的静态服务器。`routes` 的 value 可以是字符串，也可以是 `(port) => html`。 */
async function startDualHostServer(routes) {
  let port = 0
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1')
    const route = routes[pathname]
    if (route === undefined) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('not found')
      return
    }
    const html = typeof route === 'function' ? route(port) : route
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  port = server.address().port
  return {
    port,
    url: (host, path) => `http://${host}:${port}${path}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose))
  }
}

/** 在指定页面视图的跨站子帧里执行脚本。 */
async function crossFrameEval(app, pagePath, code) {
  return app.evaluate(async ({ webContents }, payload) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes(payload.pagePath))
    if (!page) return { error: 'no-page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('127.0.0.2'))
    if (!frame) return { error: 'no-frame' }
    return frame.executeJavaScript(payload.code).catch((error) => ({ error: String(error) }))
  }, { pagePath, code })
}

const pageWithFrame = (frameUrl, title) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>
   <iframe id="f" src="${frameUrl}" width="500" height="200"></iframe>`

test('Cookie 兼容层只在 https 子帧生效：http 跨站帧与顶层文档都不注入', { timeout: 90_000 }, async () => {
  const live = await startDualHostServer({
    // 值用函数：端口要等 listen 之后才确定，而 iframe 的 src 需要完整 URL
    '/top': (port) => pageWithFrame(`http://${FRAME_HOST}:${port}/frame`, '顶层'),
    '/frame': '<!doctype html><meta charset="utf-8"><title>frame</title><p>frame</p>'
  })

  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(live.url(TOP_HOST, '/top'))
    await address.press('Enter')
    await waitFor(async () => {
      const state = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' })).then((r) => r.state)
      return state.tabs.some((tab) => tab.title === '顶层' && !tab.loading) ? state : null
    }, { timeout: WAIT, message: '顶层页没有加载完' })

    // 等帧可用（preload 至少跑到了，否则连标志都读不到）
    const frameReachable = await waitFor(async () => {
      const value = await crossFrameEval(app, '/top', 'typeof location.href')
      return value === 'string' ? value : null
    }, { timeout: WAIT, message: '取不到跨站子帧' })
    assert.equal(frameReachable, 'string')

    // ① http 跨站子帧：不进注入
    const httpFrame = await crossFrameEval(app, '/top', `({
      shim: window.__baoChipsCookieShim === true,
      protocol: location.protocol,
      crossSite: (() => { try { return window.top !== window.self } catch { return true } })()
    })`)
    assert.deepEqual(httpFrame, { shim: false, protocol: 'http:', crossSite: true },
      'http 跨站子帧不该注入兼容层（Secure 在 http 上会让整条 Cookie 失效）')

    // ② 顶层文档：不进注入
    const topLevel = await app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('/top'))
      if (!page) return { error: 'no-page' }
      return page.executeJavaScript('window.__baoChipsCookieShim === true').catch((error) => ({ error: String(error) }))
    })
    assert.equal(topLevel, false, '顶层文档不该注入兼容层（那里的 Cookie 本来就是第一方）')
  } finally {
    await close()
    await live.close()
  }
})
