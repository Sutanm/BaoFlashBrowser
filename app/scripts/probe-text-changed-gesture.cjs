/* P1-b 方案 A 验证：真实用户手势下，`text-field-value-changed` 会不会触发。

   背景（见 docs/reports/2026-12-06-p1b-password-capture.md §4）：
   CDP 的 `Input.dispatchKeyEvent` 给不出 transient user activation，
   因此 `TextFieldInputType::DidSetValueByUserEdit()` 那条路径走不到，
   事件流里只有 `password-field-reset` / `javascript-set-value`。

   本探针改用**主进程的 `webContents.sendInputEvent`**（P1-a 的 datalist 探针
   证明这条路径有真实手势），看同一个页面会不会冒出 `text-field-value-changed`。

   做法：探针自带一个最小宿主（BrowserWindow），不经过应用外壳——
   要验的是**内核行为**，不是应用行为。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-text-changed-gesture.cjs

   判读：
     - 出现 text-field-value-changed → 方案 A 成立，快照方案可用；
     - 仍无 → 引擎层这条路在无真实 OS 输入时不可达，须走 preload（方案 B）。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const PAGE = `<!doctype html><meta charset="utf-8"><title>gesture</title>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>`

// 宿主自己驱动：sendInputEvent 只能在主进程侧调用
const HOST = `
const { app, BrowserWindow } = require('electron')

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 900, height: 700, show: true })
  const wc = win.webContents
  wc.on('autofill-event', (e) => {
    console.log('EV ' + JSON.stringify(e))
  })
  win.show(); win.focus()
  await win.loadURL(process.env.PROBE_URL)
  await new Promise((r) => setTimeout(r, 600))

  // 先用**鼠标点击**输入框拿到焦点：实测只发 Tab 时 activeElement 仍是 body
  // （TYPED {"u":"","p":"","active":""}），按键会被丢弃，那会把"注入失败"
  // 误判成"事件不触发"。坐标取自元素自身 rect。
  const pt = await wc.executeJavaScript(
    "(() => { const r = document.getElementById('p').getBoundingClientRect(); return [Math.round(r.x + r.width/2), Math.round(r.y + r.height/2)] })()")
  wc.sendInputEvent({ type: 'mouseDown', x: pt[0], y: pt[1], button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: pt[0], y: pt[1], button: 'left', clickCount: 1 })
  await new Promise((r) => setTimeout(r, 300))

  // 逐字输入密码
  for (const ch of 'probepass123') {
    wc.sendInputEvent({ type: 'char', keyCode: ch })
    await new Promise((r) => setTimeout(r, 60))
  }
  await new Promise((r) => setTimeout(r, 600))

  // 全选后删除 → 触发清空形态（真实按键）
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
  await new Promise((r) => setTimeout(r, 120))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  await new Promise((r) => setTimeout(r, 1200))
  // 对照：确认按键真的进了输入框。没有这一步就会把"注入失败"误判成"事件不触发"。
  const typed = await wc.executeJavaScript(
    "JSON.stringify({ u: document.getElementById('u')?.value, p: document.getElementById('p')?.value, active: document.activeElement?.id })")
  console.log('TYPED ' + typed)

  console.log('DONE')
  app.quit()
})
`

function startServer() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(path === '/done' ? '<!doctype html><title>done</title>done' : PAGE)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function main() {
  const { server, baseUrl } = await startServer()
  const dir = mkdtempSync(join(__dirname, '.gesture-'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const env = { ...process.env, PROBE_URL: `${baseUrl}/login.html` }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(EXE, [dir, `--user-data-dir=${join(dir, 'profile')}`], {
    stdio: ['ignore', 'pipe', 'pipe'], env
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  for (let i = 0; i < 60; i += 1) {
    if (logs.join('').includes('DONE')) break
    await sleep(500)
  }
  try { child.kill('SIGKILL') } catch { /* noop */ }
  server.close()
  for (let i = 0; i < 5; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(200) }
  }

  if (process.env.BAO_RAW === '1') {
    console.log('--- RAW STDOUT ---')
    console.log(logs.join('').slice(0, 3000))
    console.log('--- END RAW ---')
  }
  const events = logs.join('').split('\n')
    .filter((l) => l.includes('EV '))
    .map((l) => JSON.parse(l.slice(l.indexOf('EV ') + 3)))

  const KINDS = ['UserGestureObserved', 'TextFieldCleared', 'PasswordFieldReset',
    'JavaScriptSetValue', 'FormElementChanged', 'AjaxSucceeded', 'TextFieldValueChanged']
  const seen = new Map()
  for (const e of events) {
    const name = KINDS[e.kind] ?? ('kind' + e.kind)
    seen.set(name, (seen.get(name) ?? 0) + 1)
  }

  console.log('\n===== 真实手势 sendInputEvent 下的事件 =====')
  console.log(`事件总数：${events.length}`)
  for (const [k, v] of [...seen.entries()].sort()) console.log(`  ${String(v).padStart(3)}x  ${k}`)

  const hasTextChanged = seen.has('TextFieldValueChanged')
  console.log(`\ntext-field-value-changed 是否触发: ${hasTextChanged ? '✅ 是' : '❌ 否'}`)
  console.log(hasTextChanged
    ? '\n→ 方案 A 成立：快照方案可用（在值变化时读 DOM）。'
    : '\n→ 方案 A 不成立：即使主进程注入也给不出 user activation，须走 preload（方案 B）。')
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
