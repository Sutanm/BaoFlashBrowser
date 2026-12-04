/* 探针：三条输入注入路径分别能到哪一层。
   背景：docs/archive/2026-11-18-140-experiments.md:207 记过 "sendInputEvent 不会送到插件进程"，
   但 2026-11-21 的自证帧探针又证明 H5 点击回环 0.5px 命中、sendInputEvent 直收。
   两者不矛盾 —— 那是两个不同的层。本探针把层切开来量：

     L1 浏览器 → 渲染进程（DOM / canvas 上的监听器，含 pointer events）
     L2 渲染进程 → PPAPI 插件进程（Flash 内部，用 keyprobe 的 ExternalInterface 读）

   跑法：ELECTRON_EXEC_PATH=<abs>/electron.exe node scripts/probe-input-paths.cjs

   注意：地址栏导航会**替换**页面视图（newtab 的 WebContents 被销毁，新 id），
   所以每次都要按 URL 重新解析 target，不能缓存 webContents.id。
*/
const { launchApp, startFixtureServer } = require('../tests/smoke/helpers.cjs')

const PAGE = `<!doctype html><meta charset="utf-8"><title>input-paths</title>
<style>
  body { margin: 0; font: 12px/1.4 monospace; }
  #dom { position: absolute; left: 40px; top: 40px; width: 200px; height: 100px; background: #3a6; }
  #cv  { position: absolute; left: 40px; top: 180px; width: 200px; height: 100px; background: #a63; }
  #flash { position: absolute; left: 40px; top: 320px; width: 400px; height: 300px; }
</style>
<div id="dom">DOM</div>
<canvas id="cv" width="200" height="100"></canvas>
<embed id="flash" src="/keyprobe.swf" type="application/x-shockwave-flash" width="400" height="300" allowscriptaccess="always">
<script>
  window.__hits = { dom: [], cv: [], flashRegion: [], document: [] }
  const kinds = ['pointerdown', 'pointermove', 'mousedown', 'mousemove', 'click', 'dblclick']
  for (const kind of kinds) {
    document.addEventListener(kind, (event) => {
      const target = event.target || {}
      const name = target.id || target.tagName || '?'
      window.__hits.document.push(kind + '@' + name)
      if (name === 'dom') window.__hits.dom.push(kind)
      if (name === 'cv') window.__hits.cv.push(kind)
      if (name === 'flash') window.__hits.flashRegion.push(kind)
    }, true)
  }
  window.__reset = () => { window.__hits = { dom: [], cv: [], flashRegion: [], document: [] } }
  window.__where = (x, y) => { const el = document.elementFromPoint(x, y); return el ? (el.id || el.tagName) : null }
  window.__probeReady = () => {
    const flash = document.getElementById('flash')
    return Boolean(flash && typeof flash.keyProbe === 'function')
  }
  window.__probe = () => {
    const flash = document.getElementById('flash')
    if (!flash || typeof flash.keyProbe !== 'function') return 'unavailable'
    return String(flash.keyProbe())
  }
</script>`

const POINTS = { dom: [140, 90], cv: [140, 230], flash: [240, 470] }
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

async function main() {
  const server = await startFixtureServer({ '/inputmap.html': PAGE })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/inputmap.html`)
    await address.press('Enter')
    const id = await findPageView(app, 'inputmap.html')

    const run = (code) => app.evaluate(async ({ webContents }, payload) => {
      return webContents.fromId(payload.id).executeJavaScript(payload.code, true)
    }, { id, code })
    const hits = async () => JSON.parse(await run('JSON.stringify(__hits)'))

    await sleep(1500)
    const ready = await run('__probeReady()')
    const where = JSON.parse(await run(`JSON.stringify({ dom: __where(${POINTS.dom}), cv: __where(${POINTS.cv}), flash: __where(${POINTS.flash}) })`))
    const windowState = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      return { focused: win.isFocused(), visible: win.isVisible() }
    })

    const clickViaSendInput = async (x, y) => app.evaluate(({ webContents }, payload) => {
      const target = webContents.fromId(payload.id)
      target.sendInputEvent({ type: 'mouseMove', x: payload.x, y: payload.y })
      target.sendInputEvent({ type: 'mouseDown', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
      target.sendInputEvent({ type: 'mouseUp', x: payload.x, y: payload.y, button: 'left', clickCount: 1 })
    }, { id, x, y })

    const results = {}

    // 通道 1：sendInputEvent（进程内，无 CDP 足迹）
    results.sendInputEvent = {}
    for (const [label, [x, y]] of Object.entries(POINTS)) {
      await run('__reset()')
      await clickViaSendInput(x, y)
      await sleep(350)
      results.sendInputEvent[label] = await hits()
    }

    // 通道 1b：窗口失焦后（Electron 文档提示 sendInputEvent 需要窗口聚焦）
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      win.blur()
    })
    await sleep(600)
    results.sendInputEventBlurred = {}
    for (const [label, [x, y]] of Object.entries(POINTS)) {
      await run('__reset()')
      await clickViaSendInput(x, y)
      await sleep(350)
      results.sendInputEventBlurred[label] = await hits()
    }
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      win.focus()
    })
    await sleep(400)

    // 通道 2：CDP Input.dispatchMouseEvent（有 CDP 足迹）
    await app.evaluate(({ webContents }, targetId) => {
      const target = webContents.fromId(targetId)
      if (!target.debugger.isAttached()) target.debugger.attach('1.3')
    }, id)
    results.cdpInput = {}
    for (const [label, [x, y]] of Object.entries(POINTS)) {
      await run('__reset()')
      await app.evaluate(async ({ webContents }, payload) => {
        const target = webContents.fromId(payload.id)
        const steps = [
          ['mouseMoved', 0],
          ['mousePressed', 1],
          ['mouseReleased', 0]
        ]
        for (const [type, buttons] of steps) {
          await target.debugger.sendCommand('Input.dispatchMouseEvent', {
            type, x: payload.x, y: payload.y, pointerType: 'mouse', buttons,
            ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
          })
        }
      }, { id, x, y })
      await sleep(350)
      results.cdpInput[label] = await hits()
    }

    // L2：Flash 内部是否收到键盘（keyprobe 构造时 stage.focus 自聚焦，与鼠标无关）
    const keysWithoutClick = await app.evaluate(async ({ webContents }, targetId) => {
      const target = webContents.fromId(targetId)
      const read = () => target.executeJavaScript('window.__probe()', true)
      const before = await read()
      target.sendInputEvent({ type: 'keyDown', keyCode: 'a' })
      target.sendInputEvent({ type: 'char', keyCode: 'a' })
      target.sendInputEvent({ type: 'keyUp', keyCode: 'a' })
      await new Promise((done) => setTimeout(done, 600))
      return { before, after: await read() }
    }, id)

    console.log(JSON.stringify({
      targetId: id, windowState, rendererReady: ready, elementAtPoint: where,
      flashKeyWithoutMouseClick: keysWithoutClick, results
    }, null, 1))
  } finally {
    await close()
    await server.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
