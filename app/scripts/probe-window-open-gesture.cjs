/**
 * 0014 通道探针：`setWindowOpenHandler` 的 `details.userGesture` 到底有没有值。
 *
 * 三组对照，缺一不可：
 *  1. 顶层页面 + 真实鼠标（`sendInputEvent`，窗口可见）  → 期望 true
 *  2. 顶层页面 + 无手势的自动 `window.open`              → 期望 false
 *  3. **跨站 iframe** 里点击后 `window.open`             → 期望 true（0014 的核心价值：
 *     这是 `input-event` 永远收不到的场景，见 scripts/probes/probe-input-oopif.cjs）
 *
 * 用法：`electron probe-window-open-gesture.cjs`
 * 结果直接决定应用侧 `KERNEL_EXPOSES_WINDOW_OPEN_GESTURE` 该不该翻成 true。
 */
const { app, BrowserWindow } = require('electron')
const http = require('node:http')

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      const port = server.address().port
      if (req.url === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <button id="click" style="margin:20px;width:200px;height:80px">click</button>
          <div id="auto"></div>
          <iframe id="x" src="http://localhost:${port}/frame" width="600" height="200"></iframe>
          <script>
            document.getElementById('click').onclick = () =>
              window.open('/p1', 'n1', 'width=300,height=200')
          </script>`)
        return
      }
      if (req.url === '/frame') {
        res.end(`<!doctype html><meta charset="utf-8"><title>frame</title>
          <button id="f" style="margin:20px;width:240px;height:90px">frame click</button>
          <script>
            document.getElementById('f').onclick = () =>
              window.open('http://localhost:${port}/p2', 'n2', 'width=300,height=200')
          </script>`)
        return
      }
      res.end('<!doctype html><meta charset="utf-8"><title>p</title><h1>p</h1>')
    })
    server.listen(0, '0.0.0.0', () => resolve(server))
  })
}

app.whenReady().then(async () => {
  const server = await serve()
  const port = server.address().port
  const win = new BrowserWindow({ show: true, width: 900, height: 700 })
  const seen = []
  win.webContents.setWindowOpenHandler((details) => {
    seen.push({
      url: details.url.replace(`http://127.0.0.1:${port}`, '').replace(`http://localhost:${port}`, ''),
      userGesture: details.userGesture === undefined ? 'undefined' : details.userGesture
    })
    return { action: 'deny' }
  })
  await win.loadURL(`http://127.0.0.1:${port}/top`)
  win.focus()
  await new Promise((r) => setTimeout(r, 600))

  const clickAt = async (x, y) => {
    win.webContents.debugger.attach('1.3')
    try {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
          type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1
        })
        await new Promise((r) => setTimeout(r, 90))
      }
    } finally {
      win.webContents.debugger.detach()
    }
    await new Promise((r) => setTimeout(r, 700))
  }

  // 顺序有讲究：**先测无手势**。transient activation 有 5 s 寿命，先点后测会把它
  // 复用给后面的脚本调用（第一版探针就是这样把第 2 组测成了 true，是探针的错，不是补丁的错）。
  // 1) 无手势：页面自己开（此刻页面加载完但从未被点击）
  await win.webContents.executeJavaScript("window.open('/p0', 'n0', 'width=300,height=200')")
  await new Promise((r) => setTimeout(r, 600))
  // 2) 顶层真实点击
  await clickAt(60, 40)
  // 3) 跨站 iframe 里的真实点击
  const frameBox = await win.webContents.executeJavaScript(`(() => {
    const f = document.getElementById('x').getBoundingClientRect()
    return { x: Math.round(f.left + 60), y: Math.round(f.top + 40) }
  })()`)
  await clickAt(frameBox.x, frameBox.y)

  const expected = ['false', 'true', 'true']
  const actual = seen.map((item) => String(item.userGesture))
  console.log('[probe] 观察到的窗口请求：' + JSON.stringify(seen, null, 2))
  console.log('[probe] 期望 userGesture=' + JSON.stringify(expected) + ' 实际=' + JSON.stringify(actual))
  const pass = seen.length === 3 && expected.every((value, index) => actual[index] === value)
  console.log('[probe] 结果：' + (pass ? 'PASS' : 'FAIL'))

  server.close()
  app.exit(pass ? 0 : 1)
})
