/**
 * 探针：四种“开新窗口”的来源在 Electron 45 里各是什么 disposition / features，
 * 用来回答“不带 features 的 window.open 到底会不会被当成弹窗”。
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
  let index = 0
  const labels = ['anchor target=_blank', 'window.open(url)', "window.open(url,'_blank')", "window.open(url,'x','width=400,height=300')"]
  win.webContents.setWindowOpenHandler((details) => {
    console.log('[probe] ' + labels[index] + ' → ' + JSON.stringify({
      features: details.features,
      disposition: details.disposition,
      frameName: details.frameName
    }))
    return { action: 'deny' }
  })
  await win.loadURL(`http://127.0.0.1:${port}/top`)

  const steps = [
    `(() => { const a = document.createElement('a'); a.href = '/p'; a.target = '_blank'; document.body.appendChild(a); a.click() })()`,
    `window.open('/p')`,
    `window.open('/p', '_blank')`,
    `window.open('/p', 'x', 'width=400,height=300')`
  ]
  for (let i = 0; i < steps.length; i++) {
    index = i
    try {
      await win.webContents.executeJavaScript(steps[i], true)
    } catch (error) {
      console.log('[probe] ' + labels[i] + ' 抛错: ' + error.message)
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  setTimeout(() => { server.close(); app.exit(0) }, 500)
})
