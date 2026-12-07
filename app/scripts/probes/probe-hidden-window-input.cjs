/** 探针：隐藏窗口里，键盘激活（Enter）能不能真的触发页面 click 与 window.open。 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/top') {
      res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
        <button id="b">open</button>
        <a id="a" href="/p">link</a>
        <script>
          window.__clicks = []
          document.getElementById('b').addEventListener('click', (e) => {
            window.__clicks.push({ on: 'b', trusted: e.isTrusted })
            window.open('/p1', 'x', 'width=300,height=200')
          })
        </script>`)
      return
    }
    res.end('<!doctype html><title>p</title>p')
  })
  await new Promise((r) => server.listen(0, '0.0.0.0', r))
  const port = server.address().port

  const win = new BrowserWindow({ show: false, width: 700, height: 500 })
  const log = []
  win.webContents.on('input-event', (_e, input) => log.push('input:' + input.type))
  win.webContents.setWindowOpenHandler(() => { log.push('handler'); return { action: 'deny' } })
  await win.loadURL(`http://127.0.0.1:${port}/top`)

  await win.webContents.executeJavaScript("(() => { document.getElementById('b').focus(); return document.activeElement.id })()")
  for (const type of ['keyDown', 'char', 'keyUp']) {
    win.webContents.sendInputEvent({ type, keyCode: 'Enter' })
  }
  await new Promise((r) => setTimeout(r, 600))
  const clicks = await win.webContents.executeJavaScript('window.__clicks')
  console.log('[probe] hidden keyboard → ' + JSON.stringify({ log, clicks }))
  server.close()
  app.exit(0)
})
