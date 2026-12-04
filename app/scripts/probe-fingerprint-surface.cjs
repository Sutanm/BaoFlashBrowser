/* 一次性探针：页面视图对外暴露的"指纹面"现状。
   目的：判断 CloakBrowser 那类内核级伪装补丁，对我们到底还有多少剩余价值。
   只读，不改产品代码。三组事实：
   1. UA / Client-Hints / plugins 的自洽性（哪些不一致是站点能直接读到的）
   2. 自动化痕迹（navigator.webdriver、debugger attach 前后、Runtime.enable 泄漏）
   3. 内核与命令行开关（是否带 --enable-automation 之类的前置条件）

   跑法：ELECTRON_EXEC_PATH=<abs>/electron.exe node scripts/probe-fingerprint-surface.cjs
*/
const { createServer } = require('node:http')
const { once } = require('node:events')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const PAGE = `<!doctype html><meta charset="utf-8"><title>fingerprint-surface</title>
<canvas id="c" width="200" height="60"></canvas><script>
  const ctx = document.getElementById('c').getContext('2d')
  ctx.textBaseline = 'top'
  ctx.font = '16px "Arial"'
  ctx.fillStyle = '#f60'
  ctx.fillRect(10, 10, 120, 30)
  ctx.fillStyle = '#069'
  ctx.fillText('BaoFlashBrowser 指纹', 12, 14)
</script>`

// 在页面里跑：读所有"站点能直接拿到"的自洽性相关字段
const READ = `(async () => {
  const gl = document.createElement('canvas').getContext('webgl')
  const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info')
  const digest = (text) => {
    let h = 0
    for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0
    return (h >>> 0).toString(16)
  }
  const data = navigator.userAgentData
  let high = null
  try { high = data ? await data.getHighEntropyValues(['fullVersionList', 'platformVersion', 'architecture', 'bitness', 'uaFullVersion']) : null } catch (e) { high = String(e) }
  return {
    ua: navigator.userAgent,
    appVersion: navigator.appVersion,
    hasElectronToken: /Electron/i.test(navigator.userAgent),
    brandCount: data ? data.brands.length : null,
    brands: data ? data.brands.map((b) => b.brand + '/' + b.version) : null,
    high,
    platform: navigator.platform,
    webdriver: navigator.webdriver,
    chromeType: typeof window.chrome,
    chromeKeys: window.chrome ? Object.keys(window.chrome) : null,
    plugins: Array.from(navigator.plugins).map((p) => p.name + ' / ' + p.filename + ' / ' + p.length),
    mimeCount: navigator.mimeTypes.length,
    flashMime: Boolean(navigator.mimeTypes['application/x-shockwave-flash']),
    languages: navigator.languages,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    screen: [screen.width, screen.height, devicePixelRatio],
    webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
    webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
    canvasHash: digest(document.getElementById('c').toDataURL()),
    cdpLeak: window.__cdpLeak === true
  }
})()`

// Runtime.enable 的经典泄漏检测：CDP 打开 Runtime 后会去读异常的 stack
const ARM_LEAK_TRAP = `(() => {
  window.__cdpLeak = false
  const error = new Error('trap')
  Object.defineProperty(error, 'stack', { configurable: true, get() { window.__cdpLeak = true; return 'trapped' } })
  console.debug(error)
  return true
})()`

;(async () => {
  const seen = []
  const server = createServer((request, response) => {
    seen.push({
      path: request.url,
      ua: request.headers['user-agent'] ?? null,
      secChUa: request.headers['sec-ch-ua'] ?? null,
      secChUaPlatform: request.headers['sec-ch-ua-platform'] ?? null
    })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(PAGE)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`

  const { app, close } = await launchApp()
  try {
    // 主进程侧：命令行开关（webdriver 的真正来源是 --enable-automation）
    const switches = await app.evaluate(({ app }) => ({
      enableAutomation: app.commandLine.hasSwitch('enable-automation'),
      remoteDebuggingPort: app.commandLine.getSwitchValue('remote-debugging-port') || null,
      inspect: process.execArgv.filter((a) => a.startsWith('--inspect')),
      argv: process.argv.slice(1).filter((a) => a.startsWith('--'))
    }))

    // 拿页面视图并导航到本地页
    const target = await app.evaluate(async ({ BrowserWindow }, url) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      const view = win.contentView.children.find((c) => c.webContents)
      await view.webContents.loadURL(url)
      return { id: view.webContents.id }
    }, `${base}/probe.html`)

    const evaluate = (code) => app.evaluate(async ({ webContents }, payload) => {
      const contents = webContents.fromId(payload.id)
      return contents.executeJavaScript(payload.code, true)
    }, { id: target.id, code })

    const before = await evaluate(READ)
    await evaluate(ARM_LEAK_TRAP)

    // 模拟 Agent 正式路径：CDP Hub 会给每个 WebContents 挂唯一 debugger
    const attached = await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      contents.debugger.attach('1.3')
      await contents.debugger.sendCommand('Runtime.enable')
      await contents.debugger.sendCommand('Page.enable')
      return contents.debugger.isAttached()
    }, target.id)

    const withCdp = await evaluate(READ)

    console.log(JSON.stringify({
      switches,
      requests: seen,
      page: { beforeCdp: before, afterCdp: withCdp, debuggerAttached: attached },
      delta: {
        webdriver: [before.webdriver, withCdp.webdriver],
        cdpLeak: [before.cdpLeak, withCdp.cdpLeak],
        canvasHashStable: before.canvasHash === withCdp.canvasHash
      }
    }, null, 1))
  } finally {
    await close()
    server.close()
  }
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
