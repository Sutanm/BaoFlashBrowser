/**
 * 探针：`webContents.on('input-event')` 到底会收到哪些类型。
 * 只关心一件事——鼠标移动（无按键）会不会被当成「输入」，因为手势兜底方案
 * 打算只认 mouseDown / keyDown。
 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<!doctype html><meta charset="utf-8"><title>p</title><div style="height:800px">page</div>')
  })
  await new Promise((r) => server.listen(0, '0.0.0.0', r))
  const port = server.address().port

  const win = new BrowserWindow({ show: false })
  const seen = new Map()
  win.webContents.on('input-event', (_event, input) => {
    seen.set(input.type, (seen.get(input.type) ?? 0) + 1)
  })
  await win.loadURL(`http://127.0.0.1:${port}/`)
  await new Promise((r) => setTimeout(r, 300))

  const send = (event) => win.webContents.sendInputEvent(event)
  send({ type: 'mouseMove', x: 40, y: 40 })
  send({ type: 'mouseMove', x: 60, y: 50 })
  await new Promise((r) => setTimeout(r, 200))
  send({ type: 'mouseDown', x: 60, y: 50, button: 'left', clickCount: 1 })
  send({ type: 'mouseUp', x: 60, y: 50, button: 'left', clickCount: 1 })
  await new Promise((r) => setTimeout(r, 200))
  send({ type: 'keyDown', keyCode: 'A' })
  send({ type: 'char', keyCode: 'A' })
  send({ type: 'keyUp', keyCode: 'A' })
  await new Promise((r) => setTimeout(r, 300))

  console.log('[probe] ' + JSON.stringify(Object.fromEntries(seen)))
  server.close()
  app.exit(0)
})
