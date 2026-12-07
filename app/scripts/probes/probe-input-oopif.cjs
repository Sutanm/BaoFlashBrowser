/**
 * 关键探针：主进程的 `input-event` 能不能看到**跨站（OOPIF）iframe 里的点击**？
 *
 * 这决定 B1 的兜底手势（`popup-gesture.ts` 监听 `input-event`）对「4399 频道页 → 100bt 游戏」
 * 这类场景到底有没有用。同源 iframe 与跨站 iframe 各点一次做对照。
 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (req.url === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <h1>top</h1>
          <iframe id="same" src="/frame?who=same" width="300" height="120"></iframe>
          <iframe id="cross" src="http://localhost:${server.address().port}/frame?who=cross" width="300" height="120"></iframe>`)
        return
      }
      res.end(`<!doctype html><meta charset="utf-8"><title>frame</title>
        <button id="b" style="margin:10px;width:200px;height:80px">click</button>`)
    })
    server.listen(0, '0.0.0.0', () => resolve(server))
  })
}

app.whenReady().then(async () => {
  const server = await serve()
  const port = server.address().port
  const win = new BrowserWindow({ show: true, width: 900, height: 600 })
  const counts = { total: 0, mouseDown: 0, rawKeyDown: 0 }
  win.webContents.on('input-event', (_e, input) => {
    counts.total += 1
    if (input.type === 'mouseDown') counts.mouseDown += 1
    if (input.type === 'rawKeyDown') counts.rawKeyDown += 1
  })
  await win.loadURL(`http://127.0.0.1:${port}/top`)
  win.focus()
  await new Promise((r) => setTimeout(r, 500))

  const clickAt = async (x, y) => {
    win.webContents.debugger.attach('1.3')
    try {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
          type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1
        })
        await new Promise((r) => setTimeout(r, 100))
      }
    } finally {
      win.webContents.debugger.detach()
    }
  }

  // 顶层区域的点击（对照基线）
  const before = { ...counts }
  await clickAt(60, 30)
  await new Promise((r) => setTimeout(r, 400))
  console.log('[probe] 顶层点击 → ' + JSON.stringify({ before, after: counts }))

  // 同源 iframe 里的按钮（约 y=40+start 处）
  const box = await win.webContents.executeJavaScript(`(() => {
    const out = {}
    for (const id of ['same', 'cross']) {
      const frame = document.getElementById(id).getBoundingClientRect()
      out[id] = { x: Math.round(frame.left + 110), y: Math.round(frame.top + 50) }
    }
    return out
  })()`)
  const afterTop = { ...counts }
  await clickAt(box.same.x, box.same.y)
  await new Promise((r) => setTimeout(r, 400))
  console.log('[probe] 同源 iframe 点击 → ' + JSON.stringify({ before: afterTop, after: counts }))

  const afterSame = { ...counts }
  await clickAt(box.cross.x, box.cross.y)
  await new Promise((r) => setTimeout(r, 400))
  console.log('[probe] 跨站 iframe 点击 → ' + JSON.stringify({ before: afterSame, after: counts }))

  server.close()
  app.exit(0)
})
