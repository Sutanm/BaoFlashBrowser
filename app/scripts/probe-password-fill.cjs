/* P1-c 验收：密码填充。

   四条判据（都来自老项目用真机反馈换来的结论，见 P 系列立项 §3.3）：
     1. **能填**：空表单被正确填入，且框架能感知（React/Vue 受控组件）；
     2. **不抢用户输入**：字段已有内容时不覆盖；
     3. **绝不自动提交**：填完不点按钮、不派发 submit；
     4. **不填注册表单 / 多密码框**：这类表单填一半比不填更糟。

   手法：与 P1-b 的关系——用 esbuild 现场打包 `src/main/password-fill.ts`
   （产品源码），自带宿主。填充不依赖真实手势（不需要焦点），
   所以用裸 BrowserWindow 就能验，不必上完整应用。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-password-fill.cjs
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const APP = resolve(__dirname, '..')

/* ------------------------------ 夹具 ------------------------------ */

// 1) 普通登录表单（空白，可填）
const PLAIN = `<!doctype html><meta charset="utf-8"><title>plain</title>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>
<script>
  window.__submits = 0
  document.getElementById('f').addEventListener('submit', (e) => { window.__submits += 1; e.preventDefault() })
  // 记录 input/change 事件，验证"框架能感知"
  window.__events = []
  for (const id of ['u', 'p']) {
    const el = document.getElementById(id)
    el.addEventListener('input', () => window.__events.push('input:' + id))
    el.addEventListener('change', () => window.__events.push('change:' + id))
  }
</script>`

// 2) 用户已填了别的账号
const USER_FILLED = PLAIN.replace(
  '<input id="u" name="username" type="text" autocomplete="username">',
  '<input id="u" name="username" type="text" autocomplete="username" value="bob">'
)

// 3) 提示文字（value 属性就是提示，7k7k 形态）
const HINT_TEXT = PLAIN
  .replace(
    '<input id="u" name="username" type="text" autocomplete="username">',
    '<input id="u" name="username" type="text" autocomplete="username" placeholder="用户名/邮箱/KK号" value="用户名/邮箱/KK号">'
  )

// 4) 注册表单（两个密码框）
const REGISTER = `<!doctype html><meta charset="utf-8"><title>register</title>
<form id="f" action="/register">
  <input id="u" name="username" type="text">
  <input id="p" name="password" type="password" autocomplete="new-password">
  <input id="p2" name="password2" type="password" autocomplete="new-password">
  <button type="submit">注册</button>
</form>`

// 5) 隐藏登录层（先插入后显示）
const HIDDEN = PLAIN.replace(
  '<form id="f" action="/done" method="post">',
  '<form id="f" action="/done" method="post" style="display:none">'
)

// 6) 清空后可再填（"动过手"不是持久状态）
const RE_FILLABLE = PLAIN

const ROUTES = {
  '/plain.html': PLAIN,
  '/user.html': USER_FILLED,
  '/hint.html': HINT_TEXT,
  '/register.html': REGISTER,
  '/hidden.html': HIDDEN,
  '/refill.html': RE_FILLABLE
}

/* --------------------------- 宿主 ---------------------------- */

const HOST = `
const { app, BrowserWindow } = require('electron')
const { attemptFill } = require('./password-fill.bundle.js')

const CRED = { username: 'alice', password: 'S3cret!pass' }

app.whenReady().then(async () => {
  const out = {}
  const win = new BrowserWindow({ width: 900, height: 700, show: true })
  const wc = win.webContents

  async function load(url) {
    await win.loadURL(url)
    await new Promise((r) => setTimeout(r, 400))
  }

  try {
    // 1) 普通表单：应填成功，且 input/change 都派发了
    await load(process.env.URL_PLAIN)
    const r1 = await attemptFill(wc, CRED)
    const after1 = await wc.executeJavaScript(
      "JSON.stringify({ u: document.getElementById('u').value, p: document.getElementById('p').value, submits: window.__submits, events: window.__events })")
    out.plain = { attempt: r1, dom: JSON.parse(after1) }

    // 2) 用户已填别的账号：不该覆盖
    await load(process.env.URL_USER)
    const r2 = await attemptFill(wc, CRED)
    const after2 = await wc.executeJavaScript(
      "JSON.stringify({ u: document.getElementById('u').value, p: document.getElementById('p').value })")
    out.userFilled = { attempt: r2, dom: JSON.parse(after2) }

    // 3) 提示文字：算空，应该填
    await load(process.env.URL_HINT)
    const r3 = await attemptFill(wc, CRED)
    const after3 = await wc.executeJavaScript(
      "JSON.stringify({ u: document.getElementById('u').value, p: document.getElementById('p').value })")
    out.hint = { attempt: r3, dom: JSON.parse(after3) }

    // 4) 注册表单：不该填
    await load(process.env.URL_REGISTER)
    const r4 = await attemptFill(wc, CRED)
    const after4 = await wc.executeJavaScript(
      "JSON.stringify({ p: document.getElementById('p').value, p2: document.getElementById('p2').value })")
    out.register = { attempt: r4, dom: JSON.parse(after4) }

    // 5) 隐藏登录层：不该填
    await load(process.env.URL_HIDDEN)
    const r5 = await attemptFill(wc, CRED)
    const after5 = await wc.executeJavaScript(
      "JSON.stringify({ p: document.getElementById('p').value })")
    out.hidden = { attempt: r5, dom: JSON.parse(after5) }

    // 6) 填过之后清空，再填一次应当成功（"动过手"不是持久状态）
    await load(process.env.URL_REFILL)
    const r6a = await attemptFill(wc, CRED)
    await wc.executeJavaScript("document.getElementById('u').value=''; document.getElementById('p').value=''; 'cleared'")
    const r6b = await attemptFill(wc, CRED)
    const after6 = await wc.executeJavaScript(
      "JSON.stringify({ u: document.getElementById('u').value, p: document.getElementById('p').value })")
    out.refill = { first: r6a, second: r6b, dom: JSON.parse(after6) }
  } catch (e) {
    out.error = String(e && e.message)
  }

  console.log('RESULT ' + JSON.stringify(out))
  app.quit()
})
`

function startServer() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    const body = ROUTES[path]
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(body ?? 'nope')
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function bundle(outFile) {
  const esbuild = require('esbuild')
  await esbuild.build({
    entryPoints: [join(APP, 'src', 'main', 'password-fill.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    outfile: outFile,
    logLevel: 'silent'
  })
}

async function main() {
  const { server, baseUrl } = await startServer()
  const dir = mkdtempSync(join(APP, '.p1c-'))
  await bundle(join(dir, 'password-fill.bundle.js'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const { tmpdir } = require('node:os')
  const profile = mkdtempSync(join(tmpdir(), 'bao-p1c-'))
  const env = {
    ...process.env,
    URL_PLAIN: `${baseUrl}/plain.html`,
    URL_USER: `${baseUrl}/user.html`,
    URL_HINT: `${baseUrl}/hint.html`,
    URL_REGISTER: `${baseUrl}/register.html`,
    URL_HIDDEN: `${baseUrl}/hidden.html`,
    URL_REFILL: `${baseUrl}/refill.html`
  }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(EXE, [dir, `--user-data-dir=${profile}`], { stdio: ['ignore', 'pipe', 'pipe'], env })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  for (let i = 0; i < 80; i += 1) {
    if (logs.join('').includes('RESULT ')) break
    await sleep(400)
  }
  try { child.kill('SIGKILL') } catch { /* noop */ }
  server.close()
  for (let i = 0; i < 6; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* retry */ }
    try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(200) }
  }

  const line = logs.join('').split('\n').find((l) => l.includes('RESULT '))
  if (!line) {
    console.error('没拿到 RESULT；原始输出尾部：')
    console.error(logs.join('').slice(-1500))
    process.exit(1)
  }
  const out = JSON.parse(line.slice(line.indexOf('RESULT ') + 7))

  /* ------------------------------ 判读 ------------------------------ */
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  const plain = out.plain ?? {}
  add('普通表单：填成功', plain.attempt?.outcome === 'filled', JSON.stringify(plain.attempt))
  add('普通表单：用户名正确', plain.dom?.u === 'alice', `u=${JSON.stringify(plain.dom?.u)}`)
  add('普通表单：密码正确', plain.dom?.p === 'S3cret!pass', `p=${JSON.stringify(plain.dom?.p)}`)
  add('普通表单：派发了 input/change（框架可感知）',
    Array.isArray(plain.dom?.events) && plain.dom.events.includes('input:u') && plain.dom.events.includes('input:p'),
    JSON.stringify(plain.dom?.events))
  add('**绝不自动提交**', plain.dom?.submits === 0, `submits=${plain.dom?.submits}`)

  const userFilled = out.userFilled ?? {}
  add('用户已填别的账号：不覆盖',
    userFilled.dom?.u === 'bob' && userFilled.dom?.p === '',
    `u=${JSON.stringify(userFilled.dom?.u)} p=${JSON.stringify(userFilled.dom?.p)}`)
  add('用户已填：结果标记为 user-input-present',
    userFilled.attempt?.outcome === 'user-input-present', userFilled.attempt?.outcome)

  const hint = out.hint ?? {}
  add('提示文字算空：照常填',
    hint.attempt?.outcome === 'filled' && hint.dom?.u === 'alice',
    `outcome=${hint.attempt?.outcome} u=${JSON.stringify(hint.dom?.u)}`)

  const register = out.register ?? {}
  add('注册/多密码框表单：不填',
    register.attempt?.outcome === 'unsupported-form' && register.dom?.p === '' && register.dom?.p2 === '',
    `outcome=${register.attempt?.outcome}`)

  const hidden = out.hidden ?? {}
  add('隐藏登录层：不填',
    hidden.attempt?.outcome === 'no-form' && hidden.dom?.p === '',
    `outcome=${hidden.attempt?.outcome}`)

  const refill = out.refill ?? {}
  add('清空后可再填（"动过手"不是持久状态）',
    refill.first?.outcome === 'filled' && refill.second?.outcome === 'filled' && refill.dom?.p === 'S3cret!pass',
    `first=${refill.first?.outcome} second=${refill.second?.outcome}`)

  console.log('\n============ P1-c 填充验收 ============')
  if (out.error) console.log('驱动异常: ' + out.error + '\n')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(44)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }

  const pass = checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
