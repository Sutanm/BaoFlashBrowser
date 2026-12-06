/* 通道自检：区分「探针没触发」和「探针触发了但日志收不到」。
   这是 autofill 信号探针的**前置排除步骤**，必须先跑通再谈结论。

   三项检查：
     A. 页面 console.log 能否被 webContents 'console-message' 收到（通道本身）
     B. 内核里是否真有探针代码（构造函数自检行 [baop-probe] boot）
     C. AddMessageToConsole 出来的消息能否被收到
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOST = `
const { app, BrowserWindow } = require('electron')
const sink = []
app.on('web-contents-created', (_e, contents) => {
  contents.on('console-message', (...args) => {
    const f = args[0]
    const t = typeof f === 'string' ? f : (f && f.message) || args[2] || ''
    const line = '[captured] ' + String(t)
    sink.push(line)
    // 同时打到主进程 stdout：这是独立于 CDP evaluate 的第二条通道，
    // 避免"evaluate 没拿到值"把真实结果吞掉。
    console.log('SINK ' + line)
  })
})
globalThis.__sink = sink
globalThis.__load = async (url) => {
  if (!globalThis.__win || globalThis.__win.isDestroyed()) {
    globalThis.__win = new BrowserWindow({ width: 900, height: 700, show: true })
  }
  await globalThis.__win.loadURL(url)
  globalThis.__win.show()
  globalThis.__win.focus()
  return 'loaded'
}
// 真实键盘注入：Blink 的 DidSetValueByUserEdit 只在"用户编辑且已聚焦"时触发，
// 程序化 setValue 走不到。sendInputEvent 是主进程注入，属真实输入。
globalThis.__type = async (selector, text) => {
  const wc = globalThis.__win.webContents
  const pt = await wc.executeJavaScript(
    '(() => { const e = document.querySelector(' + JSON.stringify(selector) + '); e.focus(); const r = e.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] })()')
  wc.focus()
  wc.sendInputEvent({ type: 'mouseDown', x: pt[0], y: pt[1], button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: pt[0], y: pt[1], button: 'left', clickCount: 1 })
  await new Promise((r) => setTimeout(r, 150))
  for (const ch of text) {
    wc.sendInputEvent({ type: 'char', keyCode: ch })
    await new Promise((r) => setTimeout(r, 20))
  }
  return 'typed'
}
app.whenReady().then(() => { globalThis.__load('about:blank') })
`

function startServer() {
  const server = http.createServer((req, res) => {
    const body = `<!doctype html><meta charset="utf-8"><title>selftest</title>
<form id="f">
  <input id="u" name="username" type="text">
  <input id="p" name="password" type="password">
  <button id="go" type="submit">go</button>
</form>
<script>console.log('PAGE-CONSOLE-OK')</script>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(body)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function connectCdp(port) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) return (await res.json()).webSocketDebuggerUrl
    } catch { /* not ready */ }
    await sleep(250)
  }
  throw new Error('CDP 没起来')
}

function makeClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.id && pending.has(m.id)) {
        const { ok, fail } = pending.get(m.id); pending.delete(m.id)
        m.error ? fail(new Error(m.error.message)) : ok(m.result)
      }
    })
    ws.addEventListener('error', () => reject(new Error('ws error')))
    ws.addEventListener('open', () => resolve({
      send(method, params, sessionId) {
        const id = nextId++
        return new Promise((ok, fail) => {
          pending.set(id, { ok, fail })
          ws.send(JSON.stringify({ id, method, params, sessionId }))
        })
      },
      close() { try { ws.close() } catch { /* noop */ } }
    }))
  })
}

async function main() {
  const { server, baseUrl } = await startServer()
  const dir = mkdtempSync(join(__dirname, '.probe-selftest-'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const port = 9500 + Math.floor(Math.random() * 400)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(EXE, [dir, `--user-data-dir=${join(dir, 'profile')}`, `--remote-debugging-port=${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'], env
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  let client
  try {
    client = await makeClient(await connectCdp(port))
    const { targetInfos } = await client.send('Target.getTargets')
    const page = targetInfos.find((t) => t.type === 'page')
    const { sessionId } = await client.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })

    // ⚠️ 关键概念：attach 到 page target 后，Runtime.evaluate 跑在**页面**的主世界，
    //    不是 Electron 主进程。所以 `globalThis.__load`（主进程里的）在这里根本不存在。
    //    页面导航必须走 Page.navigate，注入必须走 Input.* 或主进程侧。
    //    2026-12-06 踩过：用了 globalThis.__load 直接报 null / undefined，
    //    一路被误判成"注入失败"。
    const ev = async (expression) => {
      const r = await client.send('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true }, sessionId)
      if (r?.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? ''
        return 'EXC:' + String(desc).split('\n')[0]
      }
      return r?.result?.value
    }

    await client.send('Page.enable', {}, sessionId)

    // A. 页面 console.log → console-message
    await client.send('Page.navigate', { url: `${baseUrl}/page.html` }, sessionId)
    await sleep(1800)
    // 结果同时从两条通道取：CDP evaluate 与主进程 stdout。
    const fromStdout = logs.join('').split('\n').filter((l) => l.includes('SINK '))
    const a = fromStdout.length ? fromStdout : ((await ev('(() => { const s = globalThis.__sink.slice(); globalThis.__sink.length = 0; return s })()')) ?? [])

    // B. 探针自检：是否有 [baop-probe] boot 行
    const b = a.filter((l) => l.includes('[baop-probe]'))

    // C. 真实键盘注入密码框。
    //    注意：只发 `char` 不够 —— Blink 的 DidSetValueByUserEdit 由编辑命令路径驱动，
    //    需要 keyDown(+text) → keyUp 的完整序列（char 单独发只改 DOM 值，
    //    不产生 user-edit 语义）。2026-12-06 实测：纯 char 得 0 行，
    //    keyDown+text 得 TextFieldValueChanged / TextFieldCleared。
    const base = logs.join('').split('\n').filter((l) => l.includes('SINK ')).length
    await ev(`(() => { const p = document.getElementById('p'); p.focus(); return p !== null })()`)
    for (const ch of 'abc123') {
      await client.send('Input.dispatchKeyEvent',
        { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch }, sessionId)
      await client.send('Input.dispatchKeyEvent',
        { type: 'keyUp', key: ch }, sessionId)
    }
    await sleep(1200)
    // ⚠️ 对照：必须确认键盘输入真的进了输入框。
    //    若 value 为空，说明注入失败（聚焦没落到 input / 坐标偏了），
    //    此时"回调没触发"是**假阴性**，不能当结论。
    const injected = await ev(`document.getElementById('p').value`)
    const c = logs.join('').split('\n').filter((l) => l.includes('SINK ')).slice(base)

    // D. 清空字段：走 DidClearValueInTextField 的"值为空"分支
    const base2 = logs.join('').split('\n').filter((l) => l.includes('SINK ')).length
    await ev(`(() => { const p = document.getElementById('p'); p.focus(); p.select(); document.execCommand('delete'); return document.getElementById('p').value })()`)
    await sleep(1200)
    const d = logs.join('').split('\n').filter((l) => l.includes('SINK ')).slice(base2)

    console.log('\n============ 通道自检 ============')
    console.log('A. 页面 console.log 被收到:', a.some((l) => l.includes('PAGE-CONSOLE-OK')) ? '✅' : '❌')
    console.log('   实际收到行数:', a.length)
    if (a.length) a.slice(0, 5).forEach((l) => console.log('     ', l.slice(0, 120)))
    console.log('B. 内核探针代码存在:', b.length > 0 ? '✅' : '❌（electron.exe 里没有探针，或构造函数没打自检行）')
    b.slice(0, 5).forEach((l) => console.log('     ', l.slice(0, 160)))
    console.log('C. 键盘注入后密码框 value:', JSON.stringify(injected))
    console.log('   注入后的事件行数:', c.length)
    c.slice(0, 10).forEach((l) => console.log('     ', l.slice(0, 160)))
    console.log('D. 清空字段后的事件行数:', d.length)
    d.slice(0, 10).forEach((l) => console.log('     ', l.slice(0, 160)))

    console.log('\n判读：')
    console.log('  A ❌ → console-message 通道本身不通，前面"全零"是假阴性，先修通道；')
    console.log('  A ✅ 且 B ❌ → 跑的 electron.exe 不含探针（检查 ELECTRON_EXEC_PATH）；')
    console.log('  C 的 value 为空 → 注入失败，本次结果不可判读；')
    console.log('  A ✅ B ✅ 注入成功 但 C/D 空 → 回调确实没触发，这才是真结论。')
  } catch (error) {
    console.error('[selftest] 失败:', error.message)
    if (logs.length) console.error(logs.join('').slice(-1500))
    process.exitCode = 1
  } finally {
    client?.close()
    try { child.kill() } catch { /* noop */ }
    server.close()
    for (let i = 0; i < 5; i += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(300) }
    }
  }
}

main()
