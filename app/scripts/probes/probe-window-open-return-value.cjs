/**
 * 探针：`action: 'allow'` vs `'deny'` 时，`window.open` 的返回值与是否真建窗口。
 * 关键：每次用**不同的 frameName**，否则同名窗口会被复用，第二轮的返回值是上一轮那个。
 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/top') {
      res.end('<!doctype html><meta charset="utf-8"><title>top</title><h1>top</h1>')
      return
    }
    res.end('<!doctype html><title>p</title>p')
  })
  await new Promise((r) => server.listen(0, '0.0.0.0', r))
  const port = server.address().port

  const win = new BrowserWindow({ show: false })
  let mode = 'allow'
  win.webContents.setWindowOpenHandler(() => ({ action: mode }))

  await win.loadURL(`http://127.0.0.1:${port}/top`)

  const run = async (label, modeValue, name, features) => {
    mode = modeValue
    const before = BrowserWindow.getAllWindows().length
    const code = `(() => {
      const w = window.open('/p', ${JSON.stringify(name)}, ${JSON.stringify(features)})
      return { nonNull: w !== null, type: w === null ? 'null' : typeof w }
    })()`
    const result = await win.webContents.executeJavaScript(code, true)
    await new Promise((r) => setTimeout(r, 500))
    const after = BrowserWindow.getAllWindows().length
    console.log(`[probe] ${label} → ` + JSON.stringify({ ...result, windowsBefore: before, windowsAfter: after }))
  }

  await run('allow + features   ', 'allow', 'a1', 'width=400,height=300')
  await run('deny  + features   ', 'deny', 'd1', 'width=400,height=300')
  await run('allow + no features', 'allow', 'a2', '')
  await run('deny  + no features', 'deny', 'd2', '')

  server.close()
  app.exit(0)
})
