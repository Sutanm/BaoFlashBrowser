/**
 * 精确诊断：跨站 iframe 里的 Cookie 到底是被谁拦的。
 *
 * 三组对照 + 主进程侧旁证：
 *   ① 同源 iframe 读写 cookie        —— 基线，排除"cookie 整体坏了"
 *   ② 跨站 iframe 读写 cookie        —— 复现 100bt 的 canUseCookie() 失败
 *   ③ 主进程 session.cookies.get()   —— 判断是"没存进去"还是"存了但读不到"
 *   ④ document.requestStorageAccess() —— 现代标准出路在这个内核上可不可用
 */
const { app, BrowserWindow, session } = require('electron')
const http = require('node:http')

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      const port = server.address().port
      if (req.url === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <h1>top</h1>
          <iframe id="same" src="/frame?who=same" width="380" height="90"></iframe>
          <iframe id="cross" src="http://localhost:${port}/frame?who=cross" width="380" height="90"></iframe>`)
        return
      }
      if (req.url.startsWith('/frame')) {
        const who = new URL(req.url, 'http://x').searchParams.get('who')
        res.end(`<!doctype html><meta charset="utf-8"><title>${who}</title>
          <button id="b" style="width:330px;height:60px">${who}: click</button>
          <script>
            window.__r = { who: ${JSON.stringify(who)}, href: location.href }
            try {
              document.cookie = 'probe_${who}=1; path=/'
              window.__r.afterSet = document.cookie
            } catch (e) { window.__r.setError = String(e) }
            window.__r.cookieEnabled = navigator.cookieEnabled
            window.__r.hasStorageAccess = typeof document.hasStorageAccess === 'function' ? 'fn' : 'none'
            // 点一下再请求存储访问（需要手势），把结果记下来
            document.getElementById('b').addEventListener('click', async () => {
              window.__r.clicked = true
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

app.whenReady().then(async () => {
  const server = await serve()
  const port = server.address().port
  const win = new BrowserWindow({ show: true, width: 900, height: 500 })
  await win.loadURL(`http://127.0.0.1:${port}/top`)
  win.focus()
  await new Promise((r) => setTimeout(r, 800))

  const clickIn = async (frameId, sel) => {
    const box = await win.webContents.executeJavaScript(`(() => {
      const f = document.getElementById(${JSON.stringify(frameId)}).getBoundingClientRect()
      const inner = ${JSON.stringify(sel)}
      return { x: Math.round(f.left + 165), y: Math.round(f.top + 30) }
    })()`)
    win.webContents.debugger.attach('1.3')
    try {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
          type, x: box.x, y: box.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1
        })
        await new Promise((r) => setTimeout(r, 80))
      }
    } finally {
      win.webContents.debugger.detach()
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  await clickIn('cross', '#b')

  const frames = await win.webContents.mainFrame.frames.map(async (frame) => {
    if (!frame.url.includes('/frame')) return null
    return frame.executeJavaScript('window.__r').catch((error) => ({ error: String(error) }))
  })
  const results = (await Promise.all(frames)).filter(Boolean)
  console.log('[probe] 帧内结果：' + JSON.stringify(results, null, 2))

  const stored = await session.defaultSession.cookies.get({ name: 'probe_cross' })
  const storedSame = await session.defaultSession.cookies.get({ name: 'probe_same' })
  console.log('[probe] 主进程 cookie 存储：cross=' + JSON.stringify(stored) + ' same=' + JSON.stringify(storedSame))

  server.close()
  app.exit(0)
})
