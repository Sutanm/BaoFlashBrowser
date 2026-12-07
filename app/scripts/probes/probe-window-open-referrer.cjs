/**
 * 探针：跨站 iframe 里发起带 features 的 window.open 时，
 * Electron 的 setWindowOpenHandler 收到的 details.referrer 到底是“顶层页 URL”还是“发起帧 URL”。
 *
 * 结论决定「同站判定用谁」能否改成发起帧。
 * 顶层用 http://127.0.0.1:P（site=127.0.0.1），iframe 用 http://localhost:P（site=localhost），
 * 两者按项目里的 registrableDomain/isSameSite 判据就是**跨站**。
 */
const { app, BrowserWindow } = require('electron')
const http = require('node:http')

const TOP = 0

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x')
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (url.pathname === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <h1>top</h1>
          <iframe id="f" src="http://localhost:${server.address().port}/frame" width="400" height="300"></iframe>`)
        return
      }
      if (url.pathname === '/frame') {
        res.end(`<!doctype html><meta charset="utf-8"><title>frame</title>
          <meta name="referrer" content="no-referrer-when-downgrade">
          <button id="b" onclick="window.open('http://localhost:${server.address().port}/popup', '_blank', 'width=400,height=300')">open</button>
          <script>setTimeout(() => { document.getElementById('b').click() }, 500)</script>`)
        return
      }
      res.end('<!doctype html><title>popup</title>popup')
    })
    server.listen(TOP, '0.0.0.0', () => resolve(server))
  })
}

app.whenReady().then(async () => {
  const server = await startServer()
  const port = server.address().port
  console.log('[probe] port=' + port)

  const win = new BrowserWindow({ show: false, width: 800, height: 600 })
  let reported = false
  win.webContents.setWindowOpenHandler((details) => {
    reported = true
    console.log('[probe] windowOpen ' + JSON.stringify({
      url: details.url,
      features: details.features,
      disposition: details.disposition,
      referrer: details.referrer,
      tabUrl: win.webContents.getURL()
    }, null, 2))
    return { action: 'deny' }
  })

  await win.loadURL(`http://127.0.0.1:${port}/top`)
  console.log('[probe] frames=' + win.webContents.frames.length)
  console.log('[probe] frameUrls=' + JSON.stringify(win.webContents.frames.map((f) => f.url)))

  setTimeout(async () => {
    if (!reported) {
      console.log('[probe] 自动点击没有触发 handler，改为在发起帧里用 userGesture 执行 window.open')
      const frame = win.webContents.frames.find((f) => f.url.includes('/frame'))
      if (frame) {
        try {
          await frame.executeJavaScript(
            `window.open('http://localhost:${port}/popup', '_blank', 'width=400,height=300')`, true)
        } catch (error) {
          console.log('[probe] 帧内 open 抛错: ' + error.message)
        }
      }
    }
    setTimeout(() => {
      console.log('[probe] reported=' + reported)
      server.close()
      app.quit()
    }, 1200)
  }, 2500)
})
