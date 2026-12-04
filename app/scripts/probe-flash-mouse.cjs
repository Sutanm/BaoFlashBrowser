/* 探针：鼠标事件到底能不能进 PPAPI 插件进程（L2）。
   上一轮 probe-input-paths.cjs 只证明到 L1：mousedown 在 capture 阶段能看到、命中了 <embed>，
   但三通道都没有 click。这次用 Mouseprobe.swf 从**插件内部**计数，把 L2 测死。

   对照组 = 同一份 SWF 跑 Ruffle（Ruffle 的输入来自 DOM canvas，必然能通）：
     Ruffle 组 > 0 且 PPAPI 组 = 0  → SWF 没问题，是 PPAPI 这条路上的事件没到插件
     两组都 > 0                     → 鼠标能进插件，之前的"click 缺失"是 DOM 侧合成问题
     两组都 = 0                     → SWF 或坐标有问题，结论无效

   跑法：ELECTRON_EXEC_PATH=<abs>/electron.exe node scripts/probe-flash-mouse.cjs
*/
const { launchApp, startFixtureServer } = require('../tests/smoke/helpers.cjs')

// embed 在 mouseprobe.html 里位于 (8,8)，400x300 → 中心 208,158
const CENTER = { x: 208, y: 158 }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function findPageView(app, marker) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const views = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      return win.contentView.children
        .filter((c) => c.webContents)
        .map((c) => ({ id: c.webContents.id, url: c.webContents.getURL() }))
    })
    const hit = views.find((v) => v.url.includes(marker))
    if (hit) return hit.id
    await sleep(250)
  }
  throw new Error(`没找到页面视图：${marker}`)
}

async function waitFor(app, id, expression, timeout = 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await app.evaluate(async ({ webContents }, payload) => {
      try {
        return await webContents.fromId(payload.id).executeJavaScript(payload.code, true)
      } catch (error) {
        return `ERR:${String(error).slice(0, 120)}`
      }
    }, { id, code: expression })
    if (value === true) return true
    await sleep(300)
  }
  return false
}

async function navigate(shell, url) {
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(url)
  await address.press('Enter')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

async function main() {
  const server = await startFixtureServer()
  const { app, shell, close } = await launchApp()
  try {
    const runs = {}

    // ---------- A/B 组：PPAPI（产品默认引擎） ----------
    await navigate(shell, `${server.baseUrl}/mouseprobe.html`)
    let id = await findPageView(app, 'mouseprobe.html')
    const ppapiReady = await waitFor(app, id, 'window.__probeReady ? window.__probeReady() : false', 25_000)

    const run = (code) => app.evaluate(async ({ webContents }, payload) => {
      return webContents.fromId(payload.id).executeJavaScript(payload.code, true)
    }, { id, code })

    if (ppapiReady) {
      // 诊断：确认坐标确实落在 embed 上、以及渲染进程是否收到事件
      const diagnostics = await run(`(() => {
        window.__hits = []
        if (!window.__hitsBound) {
          window.__hitsBound = true
          for (const kind of ['pointerdown', 'mousedown', 'mouseup', 'click', 'mousemove'])
            document.addEventListener(kind, (event) => {
              const target = event.target || {}
              window.__hits.push(kind + '@' + (target.id || target.tagName || '?'))
            }, true)
        }
        const rect = document.getElementById('flash').getBoundingClientRect()
        const at = document.elementFromPoint(${CENTER.x}, ${CENTER.y})
        return JSON.stringify({ rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, atPoint: at && (at.id || at.tagName) })
      })()`)
      runs.diagnostics = JSON.parse(diagnostics)

      // 通道 1：sendInputEvent
      await run('window.__reset && window.__reset()')
      await app.evaluate(({ webContents }, payload) => {
        const target = webContents.fromId(payload.id)
        target.sendInputEvent({ type: 'mouseMove', x: payload.x, y: payload.y })
        target.sendInputEvent({ type: 'mouseDown', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
        target.sendInputEvent({ type: 'mouseUp', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
      }, { id, x: CENTER.x, y: CENTER.y })
      await sleep(700)
      runs.ppapiSendInput = await run('window.__probe()')
      runs.ppapiSendInputDomHits = await run('JSON.stringify(window.__hits || [])')
      await run('window.__hits = []')

      // 通道 2：CDP Input
      await run('window.__reset && window.__reset()')
      await app.evaluate(async ({ webContents }, payload) => {
        const target = webContents.fromId(payload.id)
        if (!target.debugger.isAttached()) target.debugger.attach('1.3')
        for (const [type, buttons] of [['mouseMoved', 0], ['mousePressed', 1], ['mouseReleased', 0]]) {
          await target.debugger.sendCommand('Input.dispatchMouseEvent', {
            type, x: payload.x, y: payload.y, pointerType: 'mouse', buttons,
            ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
          })
        }
      }, { id, x: CENTER.x, y: CENTER.y })
      await sleep(700)
      runs.ppapiCdp = await run('window.__probe()')

      // user activation 判据：先 arm，再用 sendInputEvent 点一次。
      // fs=granted → 合成事件在 Flash 侧构成 user activation；fs=denied:* → 不构成。
      await run('window.__reset && window.__reset()')
      runs.armResult = await run('window.__arm(true)')
      await app.evaluate(({ webContents }, payload) => {
        const target = webContents.fromId(payload.id)
        target.sendInputEvent({ type: 'mouseMove', x: payload.x, y: payload.y })
        target.sendInputEvent({ type: 'mouseDown', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
        target.sendInputEvent({ type: 'mouseUp', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
      }, { id, x: CENTER.x, y: CENTER.y })
      await sleep(500)
      runs.ppapiAfterArmClick = await run('window.__probe()')
      await sleep(1500)
      runs.ppapiAfterRestore = await run('window.__probe()')
    }

    // ---------- 对照组：Ruffle ----------
    await shell.evaluate(() => window.baoBrowser.run({ type: 'set-setting', key: 'engine.default', value: 'ruffle' }))
    await navigate(shell, 'bao://newtab/')
    await sleep(1200)
    await navigate(shell, `${server.baseUrl}/mouseprobe.html`)
    id = await findPageView(app, 'mouseprobe.html')
    const ruffleReady = await waitFor(app, id, 'window.__probeReady ? window.__probeReady() : false', 25_000)

    const run2 = (code) => app.evaluate(async ({ webContents }, payload) => {
      return webContents.fromId(payload.id).executeJavaScript(payload.code, true)
    }, { id, code })

    if (ruffleReady) {
      await run2('window.__reset && window.__reset()')
      await app.evaluate(({ webContents }, payload) => {
        const target = webContents.fromId(payload.id)
        target.sendInputEvent({ type: 'mouseMove', x: payload.x, y: payload.y })
        target.sendInputEvent({ type: 'mouseDown', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
        target.sendInputEvent({ type: 'mouseUp', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
      }, { id, x: CENTER.x, y: CENTER.y })
      await sleep(900)
      runs.ruffleSendInput = await run2('window.__probe()')
    }

    console.log(JSON.stringify({
      ppapi: { ready: ppapiReady, viewId: id, ...runs },
      ruffle: { ready: ruffleReady, result: runs.ruffleSendInput ?? null }
    }, null, 1))
  } finally {
    await close()
    await server.close()
  }
}
