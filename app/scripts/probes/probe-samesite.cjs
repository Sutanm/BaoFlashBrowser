/**
 * SameSite 机制探针（Electron 11 / 45 通用）。
 *
 * 关键设计：**不从主进程取跨站帧**——Electron 11 没有 `webContents.frames` / `mainFrame.frames`，
 * 取帧那条路在 C87 上直接拿不到东西（上一版 `cross = null` 就是这个原因）。
 * 改成让跨站帧自己 `postMessage` 回父页，父页存进 `window.__cross`，主进程只读顶层。
 *
 * 判读：
 *   - cr_plain / cr_lax 被挡、只有 cr_none 能存 → 三方 Cookie 只放行显式 SameSite=None（C156）
 *   - 全部能存                                    → 老行为（C87）
 */
const { app, BrowserWindow } = require('electron')
const http = require('http')

const FLAGS = process.env.PROBE_FLAGS ? JSON.parse(process.env.PROBE_FLAGS) : []
for (const flag of FLAGS) app.commandLine.appendSwitch(flag)

const PROBE = `
  (() => {
    const out = {}
    const write = (name, attrs) => {
      try {
        document.cookie = name + '=1; path=/' + attrs
        out[name] = document.cookie.indexOf(name + '=1') !== -1 ? 'stored' : 'blocked'
      } catch (e) { out[name] = 'error:' + (e && e.name) }
    }
    write('c_plain', '')
    write('c_lax', '; SameSite=Lax')
    write('c_none', '; SameSite=None; Secure')
    write('c_strict', '; SameSite=Strict')
    return out
  })()
`

function done(code) {
  try { app.exit(code) } catch { process.exit(code) }
}
setTimeout(() => { console.log('[samesite] TIMEOUT 兜底退出'); done(2) }, 15000).unref?.()

app.whenReady().then(async () => {
  let port = 0
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/top') {
      res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
        <script>
          window.__cross = null
          window.addEventListener('message', (e) => { window.__cross = e.data })
        </script>
        <iframe src="http://127.0.0.2:${port}/frame" width="420" height="90"></iframe>`)
      return
    }
    res.end(`<!doctype html><meta charset="utf-8"><title>frame</title>
      <script>
        const out = ${PROBE}
        try { parent.postMessage(out, '*') } catch (e) {}
        window.__r = out
      </script>`)
  })
  await new Promise((r) => server.listen(0, '0.0.0.0', r))
  port = server.address().port

  const win = new BrowserWindow({ show: false })
  await win.loadURL(`http://127.0.0.1:${port}/top`)
  await new Promise((r) => setTimeout(r, 1800))

  const top = await win.webContents.executeJavaScript(
    '({ probe: ' + PROBE + ', cross: window.__cross })'
  ).catch((error) => ({ error: String(error) }))

  console.log('[samesite] chrome=' + process.versions.chrome + ' flags=' + JSON.stringify(FLAGS))
  console.log('[samesite] top   = ' + JSON.stringify(top.probe ?? top))
  console.log('[samesite] cross = ' + JSON.stringify(top.cross))

  server.close()
  done(0)
}).catch((error) => {
  console.log('[samesite] 主流程异常：' + String(error))
  done(1)
})
