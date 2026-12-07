/* P1-c 补漏验收：iframe 与 Shadow DOM 里的登录框。

   初版 `PROBE_SCRIPT` 只在主框架跑 `document.querySelectorAll`，于是两类真实形态填不到：
     1. 跨站 iframe —— 7k7k 玩法页把游戏 HTML 放在 web.7k7k.com 那层；
     2. Shadow DOM —— Web Components 封装的登录组件。

   本探针验四个场景：
     A. 同源 iframe 里的登录框
     B. **跨源** iframe 里的登录框（关键：靠 WebFrameMain.executeJavaScript 逐帧执行）
     C. Shadow DOM 里的登录框
     D. 主框架 + 子帧都有登录框 → **不填**（跨帧歧义）

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-password-fill-frames.cjs
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const http = require('node:http')
const { tmpdir } = require('node:os')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const APP = resolve(__dirname, '..')

/* ------------------------------ 夹具 ------------------------------ */

const FORM = (id) => `
<form id="f${id}" action="/done">
  <input id="u${id}" name="username" type="text" autocomplete="username">
  <input id="p${id}" name="password" type="password" autocomplete="current-password">
  <button type="submit">登录</button>
</form>`

// A. 同源 iframe
const SAME_ORIGIN = `<!doctype html><meta charset="utf-8"><title>same-origin</title>
<iframe id="fr" src="/child.html" width="400" height="300"></iframe>`

// B. 跨源 iframe（127.0.0.1 vs localhost）
const CROSS_ORIGIN = `<!doctype html><meta charset="utf-8"><title>cross-origin</title>
<iframe id="fr" src="CHILD_URL" width="400" height="300"></iframe>`

// C. Shadow DOM（open root）
const SHADOW = `<!doctype html><meta charset="utf-8"><title>shadow</title>
<div id="host"></div>
<script>
  const host = document.getElementById('host')
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = \`
    <form id="f" action="/done">
      <input id="u" name="username" type="text" autocomplete="username">
      <input id="p" name="password" type="password" autocomplete="current-password">
      <button type="submit">登录</button>
    </form>\`
</script>`

// D. 主框架 + 子帧都有登录框（歧义）
const AMBIGUOUS = `<!doctype html><meta charset="utf-8"><title>ambiguous</title>
${FORM('main')}
<iframe id="fr" src="CHILD_URL" width="400" height="300"></iframe>`

const CHILD = `<!doctype html><meta charset="utf-8"><title>child</title>
${FORM('child')}`

const HOST = `
const { app, BrowserWindow } = require('electron')
const { attemptFill } = require('./password-fill.bundle.js')

const CRED = { username: 'alice', password: 'S3cret!pass' }

// 在每个 frame 里读出值，用于断言"到底填没填"
const READ = \`(() => {
  function deepQueryAll(selector) {
    var roots = [document]
    var all = document.querySelectorAll('*')
    for (var i = 0; i < all.length; i += 1) {
      if (all[i].shadowRoot) {
        roots.push(all[i].shadowRoot)
        var inner = all[i].shadowRoot.querySelectorAll('*')
        for (var j = 0; j < inner.length; j += 1) if (inner[j].shadowRoot) roots.push(inner[j].shadowRoot)
      }
    }
    var out = []
    for (var k = 0; k < roots.length; k += 1) {
      var found = roots[k].querySelectorAll(selector)
      for (var m = 0; m < found.length; m += 1) if (out.indexOf(found[m]) === -1) out.push(found[m])
    }
    return out
  }
  var pws = deepQueryAll('input[type=password]')
  var users = deepQueryAll('input[type=text]')
  return {
    passwords: pws.map(function (e) { return e.value }),
    usernames: users.map(function (e) { return e.value })
  }
})()\`

app.whenReady().then(async () => {
  const out = {}
  const win = new BrowserWindow({ width: 1000, height: 780, show: true })
  const wc = win.webContents

  async function load(url) {
    await win.loadURL(url)
    await new Promise((r) => setTimeout(r, 900)) // 等子帧装载
  }

  // 读出所有 frame 的值
  async function readAllFrames() {
    const rows = []
    for (const frame of wc.mainFrame.framesInSubtree) {
      let url = ''
      try { url = frame.url } catch { continue }
      try {
        const v = await frame.executeJavaScript(READ)
        rows.push({ url, ...v })
      } catch { rows.push({ url, error: true }) }
    }
    return rows
  }

  try {
    await load(process.env.URL_SAME)
    const a = await attemptFill(wc, CRED)
    out.sameOrigin = { attempt: a, frames: await readAllFrames() }

    await load(process.env.URL_CROSS)
    const b = await attemptFill(wc, CRED)
    out.crossOrigin = { attempt: b, frames: await readAllFrames() }

    await load(process.env.URL_SHADOW)
    const c = await attemptFill(wc, CRED)
    out.shadow = { attempt: c, frames: await readAllFrames() }

    await load(process.env.URL_AMBIGUOUS)
    const d = await attemptFill(wc, CRED)
    out.ambiguous = { attempt: d, frames: await readAllFrames() }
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
    const port = server.address().port
    const routes = {
      '/same.html': SAME_ORIGIN,
      '/cross.html': CROSS_ORIGIN.replace('CHILD_URL', `http://localhost:${port}/child.html`),
      '/shadow.html': SHADOW,
      '/ambiguous.html': AMBIGUOUS.replace('CHILD_URL', `http://localhost:${port}/child.html`),
      '/child.html': CHILD,
      '/done': '<!doctype html><title>done</title>done'
    }
    const body = routes[path]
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
    bundle: true, platform: 'node', format: 'cjs',
    external: ['electron'], outfile: outFile, logLevel: 'silent'
  })
}

async function main() {
  const { server, baseUrl } = await startServer()
  const dir = mkdtempSync(join(APP, '.p1c-frames-'))
  await bundle(join(dir, 'password-fill.bundle.js'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const profile = mkdtempSync(join(tmpdir(), 'bao-p1c-fr-'))
  const env = {
    ...process.env,
    URL_SAME: `${baseUrl}/same.html`,
    URL_CROSS: `${baseUrl}/cross.html`,
    URL_SHADOW: `${baseUrl}/shadow.html`,
    URL_AMBIGUOUS: `${baseUrl}/ambiguous.html`
  }
  delete env.ELECTRON_RUN_AS_NODE

  const child = spawn(EXE, [dir, `--user-data-dir=${profile}`], { stdio: ['ignore', 'pipe', 'pipe'], env })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  for (let i = 0; i < 100; i += 1) {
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
    console.error('没拿到 RESULT；尾部输出：')
    console.error(logs.join('').slice(-1500))
    process.exit(1)
  }
  const out = JSON.parse(line.slice(line.indexOf('RESULT ') + 7))

  /* ------------------------------ 判读 ------------------------------ */
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })
  const allFilled = (scene, value) =>
    (scene.frames ?? []).some((f) => (f.passwords ?? []).includes(value))

  const same = out.sameOrigin ?? {}
  add('A. 同源 iframe：填成功', same.attempt?.outcome === 'filled', same.attempt?.outcome)
  add('A. 同源 iframe：值落在子帧', allFilled(same, 'S3cret!pass'))

  const cross = out.crossOrigin ?? {}
  add('B. **跨源** iframe：填成功', cross.attempt?.outcome === 'filled', cross.attempt?.outcome)
  add('B. 跨源 iframe：值落在子帧', allFilled(cross, 'S3cret!pass'),
    JSON.stringify((cross.frames ?? []).map((f) => f.passwords)))

  const shadow = out.shadow ?? {}
  add('C. Shadow DOM：填成功', shadow.attempt?.outcome === 'filled', shadow.attempt?.outcome)
  add('C. Shadow DOM：值写进去了', allFilled(shadow, 'S3cret!pass'),
    JSON.stringify((shadow.frames ?? []).map((f) => f.passwords)))

  const amb = out.ambiguous ?? {}
  add('D. 主框架+子帧都有登录框：不填', amb.attempt?.outcome === 'unsupported-form', amb.attempt?.outcome)
  add('D. 歧义时两边都没被写', !allFilled(amb, 'S3cret!pass'),
    JSON.stringify((amb.frames ?? []).map((f) => f.passwords)))

  console.log('\n============ iframe / Shadow DOM 填充验收 ============')
  if (out.error) console.log('驱动异常: ' + out.error + '\n')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(40)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }

  console.log('\n各场景 frame 读数：')
  for (const [name, scene] of Object.entries({
    同源: out.sameOrigin, 跨源: out.crossOrigin, Shadow: out.shadow, 歧义: out.ambiguous
  })) {
    console.log(`  ${name}: ` + JSON.stringify((scene?.frames ?? []).map((f) => ({
      url: (f.url ?? '').slice(-22), pw: f.passwords, user: f.usernames
    }))))
  }

  const pass = checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
