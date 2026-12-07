/* P1-b 真实集成验收：在**完整应用**里验证密码捕获。

   为什么需要这个脚本（而不是 P1-b 的自宿主探针）：
   `probe-password-capture.cjs` 把捕获服务挂在一个裸 `BrowserWindow` 上，
   验的是**模块逻辑**。它验不到：
     - `createPageView()` 里 `options.passwordCapture?.attach(...)` 是否真的生效；
     - `index.ts` 构造的单例有没有被注入到窗口；
     - 真实的 `WebContentsView`（焦点行为与 BrowserWindow 不同）；
     - 真实的"内部页 → http"换视图流程。
   本文补的就是这四条。

   关键手法：用 Playwright 的 `app.evaluate()` 在**主进程**里直接调
   `webContents.sendInputEvent` —— 这样产品代码里**不需要任何测试分支**
   （上一版曾在 `password-capture.ts` 里加 `BAO_PASSWORD_PROBE_INPUT` 驱动，
   为了不污染产品代码已删除，那个 PASS 也随之不可复现）。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-password-capture-app.cjs

   观测点：应用把捕获结果打到主进程 stdout（`[password] 捕获候选 ...`）。
   这里读的是**同样的 stdout 通道**，不额外在生产代码里开观测口。
*/
const { _electron } = require('playwright')
const { mkdtempSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }

const APP = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const PAGE = `<!doctype html><meta charset="utf-8"><title>登录</title>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>`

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
  const { tmpdir } = require('node:os')
  const profile = mkdtempSync(join(tmpdir(), 'bao-p1b-app-'))
  const url = `${baseUrl}/login.html`

  // 与 tests/smoke/helpers.cjs 的 launchApp 对齐：显式传 env、profile 放系统临时目录。
  // 2026-12-06 实测：profile 放 app/ 下 + 不传 env 时 _electron.launch 会
  // "Process failed to launch!"（smoke 用同样参数却是好的）。
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    executablePath: EXE,
    args: [APP, `--user-data-dir=${profile}`],
    env,
    timeout: 30000
  })

  // 主进程 stdout：应用把 `[password] 捕获候选 …` 打在这里
  const proc = app.process()
  const logs = []
  proc.stdout.on('data', (d) => logs.push(String(d)))
  proc.stderr.on('data', (d) => logs.push(String(d)))

  const checks = []
  const record = (name, ok, detail) => checks.push({ name, ok, detail })

  try {
    // ⚠️ `firstWindow()` 在 WebContentsView 场景下可能拿到页面视图（没有 baoBrowser 桥）。
    // 必须按 URL 认外壳文档 —— 与 tests/smoke/helpers.cjs 的 isShellPage 同一判据。
    await sleep(3000)
    const allWindows = app.windows()
    console.log('[probe] 窗口列表：' + JSON.stringify(allWindows.map((w) => w.url())))
    const shell = allWindows.find((w) => w.url().endsWith('/out/renderer/index.html'))
      ?? await app.waitForEvent('window', {
        predicate: (page) => page.url().endsWith('/out/renderer/index.html'),
        timeout: 15000
      })
    await shell.setDefaultTimeout(15000)

    // ── 1) 通过外壳桥导航（走真实"内部页 → http"换视图路径）──
    const navResult = await shell.evaluate(async (address) => {
      const result = await window.baoBrowser.run({ type: 'navigate', address })
      return result && result.ok === true
    }, url)
    record('外壳桥导航成功（内部页 → http 换视图）', navResult === true)
    await sleep(2500)

    // ── 2) 确认页面视图已创建（真实 WebContentsView）──
    const pageInfo = await app.evaluate(async ({ webContents }) => {
      const target = webContents.getAllWebContents().find((c) => (c.getURL() ?? '').includes('login.html'))
      if (!target) return null
      return { id: target.id, url: target.getURL() }
    })
    record('页面视图已创建（WebContentsView）', !!pageInfo, pageInfo ? `wc=${pageInfo.id}` : '未找到')

    if (!pageInfo) throw new Error('页面视图没建出来，后续无法验证')

    // ── 3) 主进程注入真实手势（探针侧完成，产品代码无测试分支）──
    //    必须先点击输入框：只发 Tab 时 activeElement 仍是 body，按键会被丢弃。
    //    窗口也要提到前台，否则 WebContentsView 里的页面拿不到 focus。
    const typed = await app.evaluate(async ({ BrowserWindow, webContents }, wcId) => {
      const wc = webContents.fromId(wcId)
      if (!wc) return { error: 'no wc' }

      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue
        if (!win.isVisible()) win.show()
        win.moveTop()
        win.focus()
      }
      wc.focus()
      await new Promise((r) => setTimeout(r, 300))

      const geo = await wc.executeJavaScript(
        "(() => { const u = document.getElementById('u').getBoundingClientRect(); const p = document.getElementById('p').getBoundingClientRect(); return { u: [Math.round(u.x+u.width/2), Math.round(u.y+u.height/2)], p: [Math.round(p.x+p.width/2), Math.round(p.y+p.height/2)] } })()"
      )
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

      const state = await wc.executeJavaScript(
        "JSON.stringify({ u: document.getElementById('u').value, v: document.getElementById('p').value, active: document.activeElement && document.activeElement.id })"
      )
      return { state }
    }, pageInfo.id)
    record('真实手势注入成功（输入进得去）', typeof typed?.state === 'string' && typed.state.includes('probepass123'), typed?.state ?? typed?.error)

    // ── 4) 提交形态：真键全选 + 删除 → password-field-reset ──
    await app.evaluate(async ({ webContents }, wcId) => {
      const wc = webContents.fromId(wcId)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
      await new Promise((r) => setTimeout(r, 150))
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
    }, pageInfo.id)
    await sleep(2000)

  } catch (error) {
    console.error('[probe] 驱动失败:', error.message)
    process.exitCode = 1
  } finally {
    await app.close().catch(() => {})
    server.close()
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(250) }
    }
  }

  // ── 5) 结果：应用自己的 onCandidate 日志 ──
  const text = logs.join('')
  const captures = text.split('\n').filter((l) => l.includes('[password] 捕获候选'))
  console.log('\n============ P1-b 真实集成验收 ============')
  console.log(`[password] 捕获候选 日志行：${captures.length}`)
  for (const l of captures) console.log('  ' + l.trim())

  record('应用 onCandidate 被调用（host + 有无凭据）', captures.length >= 1)
  record('host 正确', captures.some((l) => l.includes('host=127.0.0.1')))
  record('用户名已取到', captures.some((l) => l.includes('user=yes')))
  record('密码已取到（快照生效）', captures.some((l) => l.includes('pass=yes')))

  console.log('\n验收点：')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(38)} ${c.ok ? '✅' : '❌'}${c.detail ? '  ' + c.detail : ''}`)
  }

  if (!captures.length) {
    console.log('\n诊断：')
    console.log(`  stdout 行数：${text.split('\n').length}`)
    const rel = text.split('\n').filter((l) => l.includes('[password]') || l.includes('password'))
    console.log(`  含 password 的行：${rel.length}`)
    rel.slice(0, 10).forEach((l) => console.log('    ' + l.trim()))
  }

  const pass = checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
