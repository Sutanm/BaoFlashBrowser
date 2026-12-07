/**
 * 矩阵探针：跨站 iframe 里 `document.cookie` 能不能写读？
 * 目的：确认 C87 与 C156 的行为差异，并找出有没有开关能回到 C87 的行为。
 *
 * 用 127.0.0.1 与 127.0.0.2 两个 loopback（都算 secure context），避开 localhost 特例。
 * 注意：`node:` 前缀在 Electron 11（Node 12）不认，必须用裸模块名。
 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

const FLAGS = process.env.PROBE_FLAGS ? JSON.parse(process.env.PROBE_FLAGS) : []
for (const flag of FLAGS) app.commandLine.appendSwitch(flag)

app.whenReady().then(async () => {
  let port = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/ping') {
      res.setHeader('content-type', 'text/plain')
      res.end('cookieHeader=' + JSON.stringify(req.headers.cookie || null))
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/top') {
      res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
        <iframe src="http://127.0.0.2:${port}/frame" width="380" height="90"></iframe>`)
      return
    }
    res.end(`<!doctype html><meta charset="utf-8"><title>frame</title>
      <script>
        const out = { href: location.href }
        try {
          document.cookie = 'mtx=1; path=/'
          out.plain = document.cookie
          document.cookie = 'mtx_none=1; path=/; SameSite=None; Secure'
          out.sameSiteNone = document.cookie
        } catch (e) { out.error = String(e) }
        fetch('/ping').then((r) => r.text()).then((t) => { window.__r.ping = t })
        window.__r = out
      </script>`)
  })
  await new Promise((r) => server.listen(0, '0.0.0.0', r))
  port = server.address().port

  const win = new BrowserWindow({ show: false })
  await win.loadURL(`http://127.0.0.1:${port}/top`)
  await new Promise((r) => setTimeout(r, 1200))

  const frame = win.webContents.mainFrame.frames.find((f) => f.url.indexOf('127.0.0.2') !== -1)
  const facts = frame
    ? await frame.executeJavaScript('window.__r').catch((error) => ({ error: String(error) }))
    : { error: 'no frame' }
  console.log('[matrix] chrome=' + process.versions.chrome + ' flags=' + JSON.stringify(FLAGS) +
    ' → plain=' + JSON.stringify(facts.plain) +
    ' sameSiteNone=' + JSON.stringify(facts.sameSiteNone) +
    ' ping=' + JSON.stringify(String(facts.ping || '').slice(0, 60)))

  server.close()
  app.exit(0)
})
