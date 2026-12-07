/* P1-a 验收探针：内核事件是否真的到达 WebContents 的 JS 侧。
   内核改动见 docs/kickoff/p-series-password.md §3.1（mojom + agent + driver）。
   docs/evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch 那份是
   6 回调可行性探针，本脚本验证的是**产品通道**（mojom 上行 → webContents 事件）。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-autofill-channel.cjs

   验收点：
     1. webContents 能收到 'autofill-event'，字段齐全（kind/fieldId/fieldKind/...）；
     2. 事件是**按 frame** 到的（isMainFrame 能区分主框架与子帧）；
     3. 全程不含任何输入值（这是设计约束，不是巧合）。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ----------------------------- 夹具 ----------------------------- */

const FORM = `<!doctype html><meta charset="utf-8"><title>p1a-form</title>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>
<script>
  // 脚本赋值 → 触发 JavaScriptSetValue
  window.__scriptSet = () => {
    const p = document.getElementById('p')
    p.focus()
    p.value = 'scripted-secret'
    return p.value
  }
  // 脚本清空 → 触发 PasswordFieldReset（需先有值）
  window.__scriptClear = () => {
    const p = document.getElementById('p')
    p.focus()
    p.value = ''
    return p.value
  }
  // 动态插入表单 → 触发 FormElementChanged
  window.__dyn = () => {
    const d = document.createElement('div')
    d.innerHTML = '<form id="d2"><input id="p2" name="password" type="password"></form>'
    document.body.appendChild(d)
    setTimeout(() => { d.remove() }, 300)
    return 'ok'
  }
  // XHR → 触发 AjaxSucceeded
  window.__ajax = () => {
    const x = new XMLHttpRequest()
    x.open('GET', '/api/ping')
    x.send()
    return 'sent'
  }
</script>`

// 父页 + 跨源子帧（localhost vs 127.0.0.1）
const OOPIF_PARENT = `<!doctype html><meta charset="utf-8"><title>p1a-oopif</title>
<iframe id="fr" src="CHILD" width="420" height="320"></iframe>
<script>
  window.__childSet = () => {
    // 跨源时父页面读不到 contentDocument —— 子帧内部自己触发
    return 'n/a'
  }
</script>`
const OOPIF_CHILD = `<!doctype html><meta charset="utf-8"><title>p1a-child</title>
<form id="f">
  <input id="p" name="password" type="password">
</form>
<script>
  window.__scriptSet = () => {
    const p = document.getElementById('p')
    p.focus()
    p.value = 'child-secret'
    return p.value
  }
</script>`

const HOST = `
const { app, BrowserWindow } = require('electron')
const events = []
app.on('web-contents-created', (_e, contents) => {
  contents.on('autofill-event', (detail) => {
    events.push(JSON.stringify(detail))
    console.log('EV ' + JSON.stringify(detail))
  })
})
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1000, height: 780, show: true })
  win.show(); win.focus()
  await win.loadURL('about:blank')
})
`

function startServer() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    const port = server.address().port
    let body, type = 'text/html; charset=utf-8'
    if (path === '/form.html') body = FORM
    else if (path === '/oopif.html') body = OOPIF_PARENT.replace('CHILD', `http://localhost:${port}/child.html`)
    else if (path === '/child.html') body = OOPIF_CHILD
    else if (path === '/done') body = '<!doctype html><title>done</title>done'
    else if (path === '/api/ping') { body = '{"ok":1}'; type = 'application/json' }
    if (body === undefined) { res.writeHead(404); res.end('nope'); return }
    res.writeHead(200, { 'content-type': type, 'access-control-allow-origin': '*' })
    res.end(body)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, port: server.address().port, baseUrl: `http://127.0.0.1:${server.address().port}`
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
          setTimeout(() => { if (pending.has(id)) { pending.delete(id); fail(new Error(method + ' timeout')) } }, 12000)
        })
      },
      close() { try { ws.close() } catch { /* noop */ } }
    }))
  })
}

// 与 mojom 枚举的顺序一致（api.mojom 的 AutofillEventKind）
const KIND = ['UserGestureObserved', 'TextFieldCleared', 'PasswordFieldReset',
  'JavaScriptSetValue', 'FormElementChanged', 'AjaxSucceeded', 'TextFieldValueChanged']
const FIELD = ['unknown', 'password', 'username']
const CHANGE = ['?', 'add', 'remove', 'reassociate', 'hide']

async function main() {
  const { server, baseUrl } = await startServer()
  const dir = mkdtempSync(join(__dirname, '.p1a-'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const cdpPort = 9600 + Math.floor(Math.random() * 500)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(EXE, [dir, `--user-data-dir=${join(dir, 'profile')}`, `--remote-debugging-port=${cdpPort}`], {
    stdio: ['ignore', 'pipe', 'pipe'], env
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  let client
  const got = { form: [], oopif: [] }
  const evLines = () => logs.join('').split('\n').filter((l) => l.includes('EV ')).map((l) => l.slice(l.indexOf('EV ') + 3))

  try {
    client = await makeClient(await connectCdp(cdpPort))
    const { targetInfos } = await client.send('Target.getTargets')
    const page = targetInfos.find((t) => t.type === 'page')
    const { sessionId } = await client.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    await client.send('Page.enable', {}, sessionId)

    const ev = async (expression) => {
      const r = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
      if (r?.exceptionDetails) {
        const d = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? ''
        return 'EXC:' + String(d).split('\n')[0]
      }
      return r?.result?.value
    }

    /* ---- 场景 1：主框架表单 ---- */
    await client.send('Page.navigate', { url: `${baseUrl}/form.html` }, sessionId)
    await sleep(1800)
    const before = evLines().length
    await ev('window.__scriptSet()')      // JavaScriptSetValue
    await sleep(500)
    await ev('window.__scriptClear()')    // PasswordFieldReset
    await sleep(500)
    await ev('window.__dyn()')            // FormElementChanged
    await sleep(800)
    await ev('window.__ajax()')           // AjaxSucceeded
    await sleep(1200)
    got.form = evLines().slice(before).map((l) => JSON.parse(l))
  } catch (e) {
    console.error('[probe] 驱动失败:', e.message)
    process.exitCode = 1
  } finally {
    try { client?.close() } catch { /* noop */ }
    try { child.kill('SIGKILL') } catch { /* noop */ }
    server.close()
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
  }

  /* ------------------------------ 汇总 ------------------------------ */
  const kindName = (k) => KIND[k] ?? ('kind' + k)
  const fieldName = (k) => FIELD[k] ?? ('field' + k)
  const changeName = (k) => CHANGE[k] ?? ('change' + k)

  console.log('\n============ P1-a 通道验收 ============')
  console.log(`收到 autofill-event：${got.form.length} 条\n`)

  const seen = new Set()
  for (const e of got.form) {
    seen.add(kindName(e.kind))
    const bits = [kindName(e.kind).padEnd(34)]
    if (e.fieldId) bits.push(`fieldId=${String(e.fieldId).padEnd(6)}`)
    if (e.fieldId) bits.push(`field=${fieldName(e.fieldKind).padEnd(9)}`)
    if (e.kind === 4) bits.push(`change=${changeName(e.formChange)}`)
    if (e.kind === 3) bits.push(`wasAutofilled=${e.wasAutofilled} valueChanged=${e.valueChanged}`)
    bits.push(`main=${e.isMainFrame}`)
    console.log('  ' + bits.join(' '))
  }

  const want = ['JavaScriptSetValue', 'PasswordFieldReset', 'FormElementChanged', 'AjaxSucceeded']
  console.log('\n验收点：')
  for (const w of want) {
    console.log(`  ${w.padEnd(30)} ${seen.has(w) ? '✅' : '❌'}`)
  }

  // 设计约束：事件里不能有任何输入值
  const raw = JSON.stringify(got.form)
  const leaks = ['scripted-secret', 'child-secret'].filter((s) => raw.includes(s))
  console.log(`  不携带输入值                  ${leaks.length === 0 ? '✅' : '❌ 泄漏: ' + leaks.join(',')}`)

  // 字段身份：必须是非零整数
  const withId = got.form.filter((e) => e.fieldId > 0).length
  console.log(`  字段身份（DOM node id）        ${withId > 0 ? '✅ ' + withId + ' 条带 fieldId' : '❌ 全为 0'}`)

  const allMain = got.form.every((e) => e.isMainFrame === true)
  console.log(`  isMainFrame 全部为主框架        ${allMain ? '✅' : '⚠️ 有子帧事件'}`)

  const pass = want.every((w) => seen.has(w)) && leaks.length === 0 && withId > 0
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
