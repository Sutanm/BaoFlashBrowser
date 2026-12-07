/* 探针：补齐 WebAutofillClient 六回调矩阵里未验证的四个。
   首次矩阵见 docs/reports/2026-12-06-autofill-signal-probe.md（2/6 已证）。
   本脚本专攻剩下的四个，且**每次只测一个回调**，任一失败不牵连其他。

   跑法（需先用 docs/evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch
        打过补丁并 ninja electron 重链接）：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-autofill-matrix.cjs

   未验证目标：
     - JavaScriptSetValue：脚本给输入框赋值时触发（带 old_value/was_autofilled）
     - PasswordFieldReset：密码框曾被填过、随后被置空
     - DidChangeFormRelatedElementDynamically：动态增删表单元素
     - AjaxSucceeded：XHR 完成

   工程设计要点（上次多场景版卡死 >3min 的教训）：
     - 每个场景**独立进程**，跑完立刻杀，绝不连续 navigate；
     - 每个 CDP 调用都有超时；
     - 脚本末尾 `process.exit()` —— 上次就是 Node 等 WebSocket 关闭而 hang。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* --------------------------- 夹具 --------------------------- */

// JavaScriptSetValue：脚本整体替换 form 内容，让新元素首次赋值
const SET_VALUE = `<!doctype html><meta charset="utf-8"><title>setvalue</title>
<div id="host"></div>
<script>
  window.__fire = () => {
    document.getElementById('host').innerHTML =
      '<form><input id="u" name="username" type="text"><input id="p" name="password" type="password"></form>'
    const p = document.getElementById('p')
    p.focus()
    p.value = 'scriptpass123'   // ← 脚本赋值，期望触发 JavaScriptSetValue
    return p.value
  }
</script>`

// PasswordFieldReset：先真键填充、再清空
const FIELD_RESET = `<!doctype html><meta charset="utf-8"><title>pwreset</title>
<form id="f">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
</form>
<script>
  // PasswordFieldReset 的触发条件是 HTMLInputElement::SetValue 路径：
  //   value_changed && sanitized_value.empty() && HasBeenPasswordField()
  // 用户按 Backspace 走的是 user-edit 路径，不会触发它；必须用脚本赋值清空。
  window.__clear = () => { document.getElementById('p').value = ''; return 'cleared' }
</script>`

// DidChangeFormRelatedElementDynamically：动态插入/移除带密码框的节点
const FORM_CHANGE = `<!doctype html><meta charset="utf-8"><title>formchange</title>
<div id="host"></div>
<script>
  window.__fire = () => {
    const d = document.createElement('div')
    d.innerHTML = '<form id="dyn"><input id="p" name="password" type="password"></form>'
    document.getElementById('host').appendChild(d)      // add
    setTimeout(() => { d.style.display = 'none' }, 400)  // hide
    setTimeout(() => { d.remove() }, 900)                // remove
    return 'ok'
  }
</script>`

// AjaxSucceeded：XHR 完成
const AJAX = `<!doctype html><meta charset="utf-8"><title>ajax</title>
<script>
  window.__fire = () => {
    const x = new XMLHttpRequest()
    x.open('GET', '/api/ping')
    x.onload = () => { window.__done = 1 }
    x.send()
    return 'sent'
  }
</script>`

const HOST = `
const { app, BrowserWindow } = require('electron')
app.on('web-contents-created', (_e, contents) => {
  contents.on('console-message', (...args) => {
    const f = args[0]
    const t = typeof f === 'string' ? f : (f && f.message) || args[2] || ''
    if (String(t).includes('[baop-probe]')) console.log('SINK ' + String(t))
  })
})
// 与 probe-autofill-selftest.cjs 一致：whenReady 里显式 loadURL，不依赖"窗口建了就完事"。
// 2026-12-06 实测：只 new BrowserWindow 而先不导航，attach 后 Page.enable 会一直不返回。
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1000, height: 780, show: true })
  win.show()
  win.focus()
  await win.loadURL('about:blank')
})
`

function startServer() {
  const routes = {
    '/setvalue.html': SET_VALUE,
    '/pwreset.html': FIELD_RESET,
    '/formchange.html': FORM_CHANGE,
    '/ajax.html': AJAX,
    '/api/ping': '{"ok":1}'
  }
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    const body = routes[path]
    if (body === undefined) { res.writeHead(404); res.end('nope'); return }
    const isJson = path === '/api/ping'
    res.writeHead(200, { 'content-type': isJson ? 'application/json' : 'text/html; charset=utf-8' })
    res.end(body)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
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
          setTimeout(() => {
            if (pending.has(id)) { pending.delete(id); fail(new Error(`${method} timeout`)) }
          }, 12000)
        })
      },
      close() { try { ws.close() } catch { /* noop */ } }
    }))
  })
}

/* ------------------------- 单场景执行 ------------------------- */

async function runScene(baseUrl, scene) {
  const dir = mkdtempSync(join(__dirname, `.m-${scene.name}-`))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const port = 9400 + Math.floor(Math.random() * 500)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(EXE, [dir, `--user-data-dir=${join(dir, 'p')}`, `--remote-debugging-port=${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'], env
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  let client
  let lines = []
  try {
    client = await makeClient(await connectCdp(port))
    const { targetInfos } = await client.send('Target.getTargets')
    const page = targetInfos.find((t) => t.type === 'page')
    const { sessionId } = await client.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    await client.send('Page.enable', {}, sessionId)

    const ev = async (expression) => {
      const r = await client.send('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true }, sessionId)
      if (r?.exceptionDetails) {
        const d = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? ''
        return 'EXC:' + String(d).split('\n')[0]
      }
      return r?.result?.value
    }

    await client.send('Page.navigate', { url: `${baseUrl}${scene.page}` }, sessionId)
    await sleep(1800)

    if (scene.act) await scene.act({ ev, client, sessionId })

    await sleep(scene.waitMs ?? 2200)
    // ⚠️ 不按 before 计数切片：主进程 console.log 到子进程 stdout 有缓冲延迟，
    // 切片基线会错位（上次多场景版挂掉的真因之一）。直接取本次整个窗口的全部 SINK 行，
    // 交给上层按 event 名过滤。
    lines = logs.join('').split('\n')
      .filter((l) => l.includes('SINK '))
      .map((l) => l.replace(/^.*SINK /, ''))
  } catch (error) {
    lines = [`ERROR ${scene.name}: ${error.message}`]
  } finally {
    try { client?.close() } catch { /* noop */ }
    try { child.kill('SIGKILL') } catch { /* noop */ }
    for (let i = 0; i < 4; i += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
  }
  return lines
}

/* ---------------------- 真键输入（复用自自检） ---------------------- */
async function typeKeys({ ev, client, sessionId }, selector, text) {
  await ev(`(() => {
    const saved = document.querySelectorAll('input[type="password"], input[type="text"]')
    const old = document.getElementById('__probe_tmp')
    if (old) old.remove()
    const e = document.querySelector(${JSON.stringify(selector)})
    e.focus()
    return e !== null
  })()`)
  for (const ch of text) {
    await client.send('Input.dispatchKeyEvent',
      { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch }, sessionId)
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, sessionId)
    await sleep(20)
  }
}

/* ------------------------------ 主流程 ------------------------------ */

const SCENES = [
  {
    name: 'JavaScriptSetValue',
    page: '/setvalue.html',
    want: 'JavaScriptSetValue',
    waitMs: 1500,
    act: async (ctx) => { await ctx.ev('window.__fire()') }
  },
  {
    name: 'PasswordFieldReset',
    page: '/pwreset.html',
    want: 'PasswordFieldReset',
    waitMs: 2000,
    act: async (ctx) => {
      // 两步：先真键填入（保证有值、且已成为 password field），
      // 再用**脚本**清空 —— 只有 SetValue 路径会调 PasswordFieldReset。
      await typeKeys(ctx, '#p', 'resetpass123')
      await sleep(500)
      await ctx.ev(`(() => { const p = document.getElementById('p'); p.focus(); p.value = ''; return p.value })()`)
    }
  },
  {
    name: 'DidChangeFormRelatedElementDynamically',
    page: '/formchange.html',
    want: 'DidChangeFormRelatedElementDynamically',
    waitMs: 2500,
    act: async (ctx) => { await ctx.ev('window.__fire()') }
  },
  {
    name: 'AjaxSucceeded',
    page: '/ajax.html',
    want: 'AjaxSucceeded',
    waitMs: 2500,
    act: async (ctx) => { await ctx.ev('window.__fire()') }
  }
]

async function main() {
  const { server, baseUrl } = await startServer()
  const results = []
  try {
    for (const scene of SCENES) {
      const lines = await runScene(baseUrl, scene)
      const parsed = lines.map((line) => {
        const o = {}
        for (const part of (line.split('[baop-probe] ')[1] ?? '').split(' ')) {
          const eq = part.indexOf('=')
          if (eq > 0) o[part.slice(0, eq)] = part.slice(eq + 1)
        }
        return o
      }).filter((o) => o.event)
      const hit = parsed.filter((p) => p.event === scene.want)
      results.push({ scene, parsed, hit })
      process.stdout.write(`  ${scene.want.padEnd(42)} ${hit.length > 0 ? '✅ ' + hit.length + ' 次' : '❌ 无'}\n`)
    }
  } finally {
    server.close()
  }

  console.log('\n================ 明细 ================')
  for (const { scene, parsed, hit } of results) {
    console.log(`\n--- ${scene.want} (${parsed.length} 行) ---`)
    if (!parsed.length) { console.log('  （无）'); continue }
    for (const p of hit.slice(0, 6)) {
      console.log(`  ${p.event} top=${p.top}${p.type ? ' type=' + p.type : ''}` +
        `${p.was_autofilled ? ' was_autofilled=' + p.was_autofilled : ''}` +
        `${p.value_changed ? ' value_changed=' + p.value_changed : ''}` +
        `${p.change ? ' change=' + p.change : ''}`)
    }
    const others = parsed.filter((p) => p.event !== scene.want)
    if (others.length) {
      const uniq = [...new Set(others.map((p) => p.event))]
      console.log(`  （附带：${uniq.join(', ')}）`)
    }
  }

  console.log('\n结果：' + results.filter((r) => r.hit.length > 0).length + '/4 命中')
  process.exit(0)   // ← 显式退出：否则 Node 会等 WebSocket/进程句柄，表现为"卡住"
}

main().catch((error) => {
  console.error('[probe] 失败:', error)
  process.exit(1)
})
