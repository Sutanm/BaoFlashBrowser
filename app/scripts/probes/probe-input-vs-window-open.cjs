/**
 * 探针：确认「主进程 input-event」与「页面 click → window.open」的先后，
 * 并区分窗口可见 / 隐藏两种模式下 sendInputEvent 是否真的产生点击。
 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (req.url === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <button id="b" style="margin:40px;width:200px;height:80px">open</button>
          <div id="log"></div>
          <script>
            window.__clicks = []
            document.getElementById('b').addEventListener('click', (e) => {
              window.__clicks.push({ trusted: e.isTrusted })
              window.open('/p', 'x', 'width=300,height=200')
            })
          </script>`)
        return
      }
      res.end('<!doctype html><title>p</title>p')
    })
    server.listen(0, '0.0.0.0', () => resolve(server))
  })
}

async function tryMode(server, port, visible) {
  const win = new BrowserWindow({ show: visible, width: 700, height: 500 })
  const log = []
  win.webContents.on('input-event', (_e, input) => log.push('input:' + input.type))
  win.webContents.setWindowOpenHandler(() => {
    log.push('handler')
    return { action: 'deny' }
  })
  await win.loadURL(`http://127.0.0.1:${port}/top`)
  if (visible) win.focus()
  const box = await win.webContents.executeJavaScript(
    "(() => { const r = document.getElementById('b').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) } })()")
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await new Promise((r) => setTimeout(r, 700))
  const clicks = await win.webContents.executeJavaScript('window.__clicks')
  console.log(`[probe] visible=${visible} box=${JSON.stringify(box)} log=${JSON.stringify(log)} clicks=${JSON.stringify(clicks)}`)
}

app.whenReady().then(async () => {
  const server = await serve()
  const port = server.address().port
  await tryMode(server, port, false)
  await tryMode(server, port, true)
  server.close()
  app.exit(0)
})
