/* P1-b 验收：捕获服务能否从内核事件攒出一次登录候选。

   ⚠️ 为什么不用"跑真实应用 + CDP 驱动"：实测（2026-12-06）在应用的
   `WebContentsView` 里，CDP 的 `Input.dispatchKeyEvent` 拿不到焦点
   （`document.hasFocus()` 为 false），按键全被丢弃，事件一个都不来。
   那是**探针驱动失败**，不是产品缺陷，会给出假阴性。
   真结论见 docs/reports/2026-12-06-p1b-password-capture.md §4.5。

   本探针自带最小宿主（BrowserWindow），用主进程 `webContents.sendInputEvent`
   驱动真实手势——这是唯一能让 `text-field-value-changed` 触发的路径。
   然后直接调用**产品代码里的捕获服务**，验证"事件 → 候选"这条逻辑。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
     node scripts/probe-password-capture.cjs

   设计取舍：捕获服务是 TypeScript 源码，探针把它的**编译产物**（out/main/index.js
   里的实现）用不了——主进程被 bundle 成单文件。所以这里用 esbuild 现场把
   `src/main/password-capture.ts` + `src/shared/password.ts` 打成一个宿主可 require
   的 CJS 文件，验的就是产品源码，不是复制品。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } = require('node:fs')
const { join, resolve } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const APP = resolve(__dirname, '..')

const PAGE = `<!doctype html><meta charset="utf-8"><title>登录</title>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>`

const HOST = `
const { app, BrowserWindow, safeStorage } = require('electron')

// 现场打包的产品代码（见探针文件头）
const { createPasswordCaptureService } = require('./password-capture.bundle.js')

app.whenReady().then(async () => {
  const candidates = []

  const service = createPasswordCaptureService({
    async readCredentials(contents, candidate) {
      // 提交时 DOM 通常已空；这里模拟"回渲染进程取"的失败路径，
      // 以验证**快照**是不是真的顶上来了。
      return undefined
    },
    onCandidate(contents, candidate, credentials) {
      candidates.push({
        host: candidate.host,
        passwordFields: candidate.passwordFieldIds.length,
        usernameFields: candidate.usernameFieldIds.length,
        username: credentials.username,
        password: credentials.password
      })
      console.log('CANDIDATE ' + JSON.stringify(candidates[candidates.length - 1]))
    }
  })

  const win = new BrowserWindow({ width: 1000, height: 780, show: true })
  const wc = win.webContents
  service.attach(wc)

  win.show(); win.focus(); win.moveTop()
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  await win.loadURL(process.env.PROBE_URL)
  await new Promise((r) => setTimeout(r, 800))

  // ⚠️ 顺序有讲究（2026-12-06 实测）：
  //   1. 先把窗口提到前台并 focus —— 否则 document.hasFocus() 为 false，
  //      sendInputEvent 的按键会被整体丢弃（activeElement 恒空）；
  //   2. 必须**鼠标点击**输入框，只发 Tab 拿不到焦点；
  //   3. 逐字 char 输入会产生 text-field-value-changed，快照就在这里建立。
  wc.focus()
  await new Promise((r) => setTimeout(r, 200))

  const geo = await wc.executeJavaScript(\`
    (() => {
      const u = document.getElementById('u').getBoundingClientRect()
      const p = document.getElementById('p').getBoundingClientRect()
      return {
        u: [Math.round(u.x + u.width / 2), Math.round(u.y + u.height / 2)],
        p: [Math.round(p.x + p.width / 2), Math.round(p.y + p.height / 2)]
      }
    })()\`)
  const click = (pt) => {
    wc.sendInputEvent({ type: 'mouseDown', x: pt[0], y: pt[1], button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: pt[0], y: pt[1], button: 'left', clickCount: 1 })
  }

  click(geo.u)
  await new Promise((r) => setTimeout(r, 200))
  for (const ch of 'probeuser') {
    wc.sendInputEvent({ type: 'char', keyCode: ch })
    await new Promise((r) => setTimeout(r, 50))
  }

  click(geo.p)
  await new Promise((r) => setTimeout(r, 200))
  for (const ch of 'probepass123') {
    wc.sendInputEvent({ type: 'char', keyCode: ch })
    await new Promise((r) => setTimeout(r, 50))
  }
  await new Promise((r) => setTimeout(r, 500))

  const typed = await wc.executeJavaScript(
    "JSON.stringify({ v: document.getElementById('p').value, active: document.activeElement && document.activeElement.id })")
  console.log('TYPED ' + typed)

  // 提交形态：真键全选 + 删除 → password-field-reset → 捕获判定提交
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
  await new Promise((r) => setTimeout(r, 150))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  await new Promise((r) => setTimeout(r, 1000))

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

async function bundleCaptureService(outFile) {
  // 用项目自己的 esbuild 打一份宿主可 require 的 CJS。
  const esbuild = require('esbuild')
  await esbuild.build({
    entryPoints: [join(APP, 'src', 'main', 'password-capture.ts')],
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
  const dir = mkdtempSync(join(APP, '.p1b-'))
  await bundleCaptureService(join(dir, 'password-capture.bundle.js'))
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

  for (let i = 0; i < 80; i += 1) {
    if (logs.join('').includes('DONE')) break
    await sleep(400)
  }
  try { child.kill('SIGKILL') } catch { /* noop */ }
  server.close()
  for (let i = 0; i < 6; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(250) }
  }

  const text = logs.join('')
  const typedLine = text.split('\n').find((l) => l.includes('TYPED '))
  const found = text.split('\n')
    .filter((l) => l.includes('CANDIDATE '))
    .map((l) => JSON.parse(l.slice(l.indexOf('CANDIDATE ') + 10)))

  console.log('\n============ P1-b 捕获验收 ============')
  console.log('输入检查: ' + (typedLine ? typedLine.trim() : '(没有 TYPED 行)'))
  console.log(`\nonCandidate 调用次数：${found.length}`)
  for (const c of found) {
    console.log(`  host=${c.host} user="${c.username}" pwLen=${c.password ? c.password.length : 0} ` +
      `pwFields=${c.passwordFields} userFields=${c.usernameFields}`)
  }

  const first = found[0]
  const checks = [
    ['捕获到候选', found.length >= 1],
    ['host 归一化', first?.host === '127.0.0.1'],
    ['密码字段已登记', (first?.passwordFields ?? 0) >= 1],
    ['用户名已取到', first?.username === 'probeuser'],
    ['**明文来自快照**（DOM 已空仍拿到）', first?.password === 'probepass123']
  ]

  console.log('\n验收点：')
  for (const [name, ok] of checks) console.log(`  ${name.padEnd(34)} ${ok ? '✅' : '❌'}`)

  const pass = checks.every(([, ok]) => ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
