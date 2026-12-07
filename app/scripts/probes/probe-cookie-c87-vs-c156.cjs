/**
 * 探针：跨站 iframe 里能不能写/读自己的 Cookie —— 用来解释「老项目（Electron 11 / Chromium 87）
 * 不出现 100bt 的 chrome80 引导图，而新项目（Electron 45 / Chromium 156）出现」。
 *
 * 站点判据（chrome80-issue-polyfill.js）：
 *   isTargetChannel() && Chrome>=80 && !canUseCookie()
 * 其中 canUseCookie() = 在 iframe 里写一个 Cookie 再读回。读不回 → 显示引导图。
 *
 * 本探针用同一份代码分别跑 Electron 11 与 Electron 45，直接对比。
 * 顶层 127.0.0.1:P（site=127.0.0.1）、iframe localhost:P（site=localhost）→ 天然跨站。
 * 写成 Electron 11 也认得的 API（不用 webContents.frames / whenReady 之外的新东西）。
 */
const { app, BrowserWindow } = require('electron')
// 注意：Electron 11 的 Node 12 不认 `node:` 前缀，这里用裸模块名，两个版本都能跑。
const http = require('http')

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const path = req.url.split('?')[0]
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (path === '/top') {
        res.end(`<!doctype html><meta charset="utf-8"><title>top</title>
          <script>
            (function () {
              try {
                document.cookie = 'fp_probe=1; path=/'
                console.log('TPPROBE ' + JSON.stringify({ where: 'top', cookie: document.cookie }))
              } catch (e) { console.log('TPPROBE ' + JSON.stringify({ where: 'top', err: String(e) })) }
            })()
          </script>
          <iframe src="http://localhost:${server.address().port}/frame" width="400" height="300"></iframe>`)
        return
      }
      if (path === '/frame') {
        res.end(`<!doctype html><meta charset="utf-8"><title>frame</title>
          <script>
            (function () {
              var out = { where: 'frame', href: location.href, cookieEnabled: navigator.cookieEnabled }
              try {
                document.cookie = 'tpc_plain=1; path=/'
                out.plain = document.cookie
              } catch (e) { out.plainErr = String(e) }
              try {
                var domain = location.hostname.substring(location.hostname.indexOf('.') + 1)
                document.cookie = 'tpc_domain=1; path=/; domain=' + domain
                out.domainAttr = domain
                out.domain = document.cookie
              } catch (e) { out.domainErr = String(e) }
              out.hasStorageAccess = typeof document.hasStorageAccess === 'function' ? 'fn' : 'none'
              console.log('TPPROBE ' + JSON.stringify(out))
            })()
          </script>`)
        return
      }
      res.end('ok')
    })
    server.listen(0, '0.0.0.0', () => resolve(server))
  })
}

app.whenReady().then(async () => {
  const server = await startServer()
  const port = server.address().port
  console.log('[probe] electron=' + process.versions.electron + ' chrome=' + process.versions.chrome + ' port=' + port)

  const win = new BrowserWindow({ show: false, width: 800, height: 600 })
  win.webContents.on('console-message', function (event, levelOrDetails, message) {
    const text = typeof levelOrDetails === 'object' && levelOrDetails !== null
      ? levelOrDetails.message
      : message
    if (text && text.indexOf('TPPROBE') === 0) console.log('[probe] ' + text)
  })

  await win.loadURL('http://127.0.0.1:' + port + '/top')
  setTimeout(() => {
    server.close()
    app.exit(0)
  }, 2500)
})
