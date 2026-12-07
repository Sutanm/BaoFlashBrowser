/* P1-a 回归：确认给 TextFieldValueChanged 追加事件**没有**顶掉 datalist 下拉。
   Electron 的 datalist 由 AutofillAgent::TextFieldValueChanged → ShowSuggestions 驱动
   （electron_autofill_agent.cc 的 TextFieldValueChangedImpl）。产品补丁只在该函数
   开头追加了一行上行，所以下拉必须照旧能用。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-datalist-regression.cjs

   ⚠️ 驱动方式必须照 Electron 官方 spec/autofill.spec.ts：用**主进程的
      webContents.sendInputEvent**，不是 CDP 的 Input.dispatchKeyEvent。
      2026-12-06 实测：CDP 那条路在干净运行时上同样弹不出 suggestion，
      会给出"下拉坏了"的假结论。主进程注入才有真实用户手势语义。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const PAGE = `<!doctype html><meta charset="utf-8"><title>datalist</title>
<input id="i" list="dl" type="text">
<datalist id="dl">
  <option value="Eric Clapton">Eric Clapton</option>
  <option value="Slowhand">Slowhand</option>
</datalist>`

// 宿主自己完成整条驱动：sendInputEvent 只能在主进程侧调用
const HOST = `
const { app, BrowserWindow } = require('electron')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 800, height: 600, show: true })
  win.show(); win.focus()
  await win.loadURL('about:blank')

  // 把驱动函数挂到 global，供 CDP evaluate 调用（evaluate 附着在 page target，
  // 拿不到主进程 globalThis —— 所以改由主进程自己跑完再回传结果）。
  globalThis.__runDatalist = async (url) => {
    const wc = win.webContents
    await win.loadURL(url)
    await new Promise((r) => setTimeout(r, 400))
    wc.focus()

    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
    const text = 'clap'
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await new Promise((r) => setTimeout(r, 100))
    }
    const typed = await wc.executeJavaScript("document.querySelector('input').value")
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Down' })
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    await new Promise((r) => setTimeout(r, 600))
    const final = await wc.executeJavaScript("document.querySelector('input').value")
    console.log('RESULT ' + JSON.stringify({ typed, final }))
    return { typed, final }
  }

  // 启动后自动跑一次（探针只等结果，不参与驱动）
  try {
    await globalThis.__runDatalist(process.env.PROBE_URL)
  } catch (e) {
    console.log('RESULT ' + JSON.stringify({ error: String(e && e.message) }))
  }
})
`

function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function connectCdp(port) {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) return (await res.json()).webSocketDebuggerUrl
    } catch { /* not yet */ }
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
          setTimeout(() => { if (pending.has(id)) { pending.delete(id); fail(new Error(method + ' timeout')) } }, 15000)
        })
      },
      close() { try { ws.close() } catch { /* noop */ } }
    }))
  })
}

async function main() {
  const { server, baseUrl } = await startServer()
  const dir = mkdtempSync(join(__dirname, '.p1a-dl-'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const cdpPort = 9200 + Math.floor(Math.random() * 400)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.PROBE_URL = `${baseUrl}/dl.html`
  const child = spawn(EXE, [dir, `--user-data-dir=${join(dir, 'profile')}`, `--remote-debugging-port=${cdpPort}`], {
    stdio: ['ignore', 'pipe', 'pipe'], env
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  let client
  let result = null
  try {
    client = await makeClient(await connectCdp(cdpPort))

    // 宿主启动后自己驱动（见 HOST 尾部），探针只等 RESULT。
    // 为什么不从 CDP 触发：sendInputEvent 只能在主进程侧调用，而 CDP 在这里
    // 只有 Browser 域、没有可直接 evaluate 主进程的 session（2026-12-06 实测）。

    // 等 RESULT
    for (let i = 0; i < 60; i += 1) {
      const line = logs.join('').split('\n').find((l) => l.includes('RESULT '))
      if (line) { result = JSON.parse(line.slice(line.indexOf('RESULT ') + 7)); break }
      await sleep(300)
    }
  } catch (e) {
    console.error('[probe] 失败:', e.message)
    if (logs.length) console.error(logs.join('').slice(-800))
    process.exitCode = 1
  } finally {
    try { client?.close() } catch { /* noop */ }
    try { child.kill('SIGKILL') } catch { /* noop */ }
    server.close()
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
  }

  if (!result) {
    console.log('\n❌ 没拿到 RESULT（宿主驱动失败）')
    process.exit(1)
  }

  console.log(`\n输入后   value = ${JSON.stringify(result.typed)}`)
  console.log(`选中后   value = ${JSON.stringify(result.final)}`)
  // 与官方 spec 同判据：输入 clap 应选中 Eric Clapton。
  const ok = result.final === 'Eric Clapton'
  console.log('datalist 下拉仍可用:', ok ? '✅' : '❌')
  console.log(`\n结果：${ok ? 'PASS' : 'FAIL'}`)
  process.exit(ok ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
