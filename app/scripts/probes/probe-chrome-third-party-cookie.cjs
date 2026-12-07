/**
 * 真 Chrome 158 对照：跨站 iframe 里能不能写读自己的 Cookie？
 * 直接对标 `.tmp/probe-cookie-3p.cjs`（Electron 45）的结果。
 */
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require('playwright')

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      const port = server.address().port
      if (req.url === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <iframe id="same" src="/frame?who=same" width="380" height="90"></iframe>
          <iframe id="cross" src="http://localhost:${port}/frame?who=cross" width="380" height="90"></iframe>`)
        return
      }
      if (req.url.startsWith('/frame')) {
        const who = new URL(req.url, 'http://x').searchParams.get('who')
        res.end(`<!doctype html><meta charset="utf-8"><title>${who}</title>
          <button id="b">${who}</button>
          <script>
            window.__r = { who: ${JSON.stringify(who)}, href: location.href }
            try {
              document.cookie = 'probe_${who}=1; path=/'
              window.__r.afterSet = document.cookie
            } catch (e) { window.__r.setError = String(e) }
            window.__r.hasStorageAccess = typeof document.hasStorageAccess === 'function' ? 'fn' : 'none'
            document.getElementById('b').addEventListener('click', async () => {
              if (typeof document.requestStorageAccess === 'function') {
                try {
                  await document.requestStorageAccess()
                  window.__r.storageAccess = 'granted'
                  document.cookie = 'probe_${who}_after=1; path=/'
                  window.__r.afterGrant = document.cookie
                } catch (e) { window.__r.storageAccess = 'denied: ' + e.name }
              }
            })
          </script>`)
        return
      }
      res.end('ok')
    })
    server.listen(0, '0.0.0.0', () => resolve(server))
  })
}

;(async () => {
  const server = await serve()
  const port = server.address().port
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-cookie-'))
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check']
  })
  const page = context.pages()[0] ?? await context.newPage()
  await page.goto(`http://127.0.0.1:${port}/top`)
  await page.waitForTimeout(700)

  // 跨站帧里点一下（给 requestStorageAccess 一个手势）
  const frame = page.frames().find((f) => f.url().includes('who=cross'))
  await frame.click('#b').catch(() => {})
  await page.waitForTimeout(500)

  const results = []
  for (const f of page.frames()) {
    if (!f.url().includes('/frame')) continue
    results.push(await f.evaluate(() => window.__r).catch((error) => ({ error: String(error) })))
  }
  console.log('[probe] Chrome 帧内结果：' + JSON.stringify(results, null, 2))

  await context.close()
  server.close()
})().catch((error) => {
  console.error('[probe] 失败：' + error.message)
  process.exitCode = 1
})
