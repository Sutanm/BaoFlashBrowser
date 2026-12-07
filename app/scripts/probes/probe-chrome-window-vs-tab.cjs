/**
 * 用真实 Chrome（158）确认三件事，为方案 §6.3 的“残留差异”提供依据：
 *   1. 带 features 的 window.open → 新窗口（Browser.getWindowForTarget 的 windowId 变），返回非 null
 *   2. 不带 features 的 window.open → 新标签（同 windowId），返回值是否非 null
 *   3. <a target=_blank> → 新标签（同 windowId）
 * opener 在**子页面**里查（在顶层页查永远是 false，那是探针自己的坑，记在这里）。
 */
const http = require('http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require('playwright')

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (req.url === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <button id="b1">with features</button>
          <button id="b2">no features</button>
          <a id="a1" href="/p3" target="_blank">link</a>
          <script>
            window.__r = {}
            document.getElementById('b1').onclick = () => {
              const w = window.open('/p1', 'n1', 'width=420,height=320')
              window.__r.withFeatures = { nonNull: w !== null }
            }
            document.getElementById('b2').onclick = () => {
              const w = window.open('/p2')
              window.__r.noFeatures = { nonNull: w !== null, type: w === null ? 'null' : typeof w }
            }
          </script>`)
        return
      }
      res.end('<!doctype html><meta charset="utf-8"><title>p</title><h1>p</h1>')
    })
    server.listen(0, '0.0.0.0', () => resolve(server))
  })
}

;(async () => {
  const server = await serve()
  const port = server.address().port
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-probe-'))
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check']
  })
  const page = context.pages()[0] ?? await context.newPage()
  await page.goto(`http://127.0.0.1:${port}/top`)

  const cdp = await context.newCDPSession(page)
  const windowIds = async () => {
    const { targetInfos } = await cdp.send('Target.getTargets')
    const ids = []
    for (const info of targetInfos.filter((t) => t.type === 'page')) {
      try {
        const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: info.targetId })
        ids.push(windowId)
      } catch { ids.push('?') }
    }
    return ids
  }

  console.log('[probe] base=' + JSON.stringify(await windowIds()))
  for (const [label, selector, expectOpener] of [['with features', '#b1', true], ['no features', '#b2', false], ['anchor', '#a1', false]]) {
    const before = context.pages().length
    await page.click(selector)
    await page.waitForTimeout(900)
    const pages = context.pages()
    const child = pages[pages.length - 1]
    const childFacts = child && child !== page
      ? await child.evaluate(() => ({ opener: window.opener !== null, href: location.pathname })).catch(() => null)
      : null
    console.log(`[probe] ${label} → ` + JSON.stringify({
      result: await page.evaluate(() => window.__r),
      pages: [before, pages.length],
      windowIds: await windowIds(),
      child: childFacts,
      expectOpener
    }))
    if (childFacts && !expectOpener && child === page) console.log('[probe] (未新开页面)')
  }

  await context.close()
  server.close()
})().catch((error) => {
  console.error('[probe] failed: ' + error.message)
  process.exit(1)
})
