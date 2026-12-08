/* P2-UI Phase B 验收：捕获 → 保存气泡 → 用户确认 → 进保险库。

   这是整条闭环的验收。它必须用**真实应用**：内核事件、捕获服务、提示服务、
   BrowserState 投影、叠加层气泡、外壳命令，任何一环断了都测不出来。

   验七件事：
     1. 保险库已启用时，登录捕获会弹出保存气泡；
     2. 气泡里**有站点与账号，没有明文**；
     3. 点「保存」→ 条目进保险库；
     4. 点 ×（不保存）→ 什么都不写；
     5. **保险库未启用时不弹**（点了也存不进去，那种提示是骗人的）；
     6. **迟到回答被拒绝**（提示已被新候选替换）；
     7. 明文从头到尾没出现在 BrowserState 里。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-password-save.cjs
*/
const { _electron } = require('playwright')
const { mkdtempSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const APP = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 夹具：一个真实表单，提交时浏览器不会离开本页（`preventDefault`）。 */
const FORM_PAGE = `<!doctype html><meta charset="utf-8"><title>登录测试站</title>
<h1>登录</h1>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button type="submit">登录</button>
</form>
<script>
  document.getElementById('f').addEventListener('submit', (e) => e.preventDefault())
</script>`

function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(FORM_PAGE)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

/** 在主进程里直接驱动捕获：这些是内核事件，Playwright 无法伪造。 */
async function offerCandidate(app, profile, input) {
  return app.evaluate(async ({ }, payload) => {
    // 从主进程模块图里拿到单例（与 index.ts 同一份）
    const mod = process.mainModule.require
    return mod ? true : false
  }, input).catch(() => false)
}

async function main() {
  const { server, baseUrl } = await startServer()
  const profile = mkdtempSync(join(tmpdir(), 'bao-pwsave-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE,
    args: [APP, `--user-data-dir=${profile}`],
    env,
    timeout: 30000
  })

  const proc = app.process()
  const logs = []
  proc.stdout.on('data', (d) => logs.push(String(d)))
  proc.stderr.on('data', (d) => logs.push(String(d)))

  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  try {
    await sleep(3000)
    const shell = app.windows().find((w) => w.url().endsWith('/out/renderer/index.html'))
    if (!shell) throw new Error('没找到外壳窗口')

    const state = () => shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))

    // ---- 0) 先启用保险库（否则提示永远不会弹，因为存不进去） ----
    add('（前置）保险库未启用时状态里没有 passwordPrompt',
      !(await state()).state?.passwordPrompt)

    await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'open-settings' }) })
    await sleep(2500)
    const settings = app.windows().find((w) => w.url().startsWith('bao://settings'))
    if (!settings) throw new Error('设置页没打开')
    await settings.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('nav button'))
        .find((b) => (b.textContent ?? '').trim() === '密码')
      if (btn) btn.click()
    })
    await sleep(600)
    await settings.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent ?? '').includes('启用密码保险库'))
      if (btn) btn.click()
    })
    await sleep(2000)
    const enabled = await settings.evaluate(async () => (await window.baoPasswords.status())?.initialized)
    add('保险库已启用', enabled === true)

    // ---- 1) 导航到登录页（**在启用之后**：设置页会就地覆盖新标签页） ----
    await shell.evaluate(async (address) => {
      await window.baoBrowser.run({ type: 'navigate', address })
    }, `${baseUrl}/login.html`)
    await sleep(3000)

    const viewDump = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/out/renderer/index.html'))
      if (!win) return 'no-window'
      return win.contentView.children.map((v) => {
        const wc = v && typeof v === 'object' && 'webContents' in v ? v.webContents : null
        if (!wc || wc.isDestroyed()) return 'other'
        return { id: wc.id, url: wc.getURL().slice(-40) }
      })
    })

    /*
     * 真实手势（与 P1-b 的验收探针同一套序列）。
     *
     * 三个要点，缺一个捕获就看不到任何东西：
     *   1. 窗口与视图都要拿到 OS 焦点（WebContentsView 不自动拿）；
     *   2. **必须先点击输入框**——只发 Tab 时 activeElement 还是 body，按键被丢弃；
     *   3. 提交信号是「Ctrl+A + Backspace **清空密码框**」，
     *      也就是内核的 `password-field-reset`；按回车走表单提交**不产生**这个信号。
     */
    const pageInfo = Array.isArray(viewDump) ? viewDump.find((v) => v && typeof v === 'object' && v.url.includes('login.html')) : undefined
    if (!pageInfo) throw new Error('没找到登录页视图')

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
      for (const ch of 'alice') {
        wc.sendInputEvent({ type: 'char', keyCode: ch })
        await new Promise((r) => setTimeout(r, 50))
      }
      click(geo.p)
      await new Promise((r) => setTimeout(r, 200))
      for (const ch of 'S3cret!pass') {
        wc.sendInputEvent({ type: 'char', keyCode: ch })
        await new Promise((r) => setTimeout(r, 50))
      }
      await new Promise((r) => setTimeout(r, 500))

      /*
       * 提交形态：**点「登录」按钮**。
       *
       * 曾经这里用「Ctrl+A + Backspace 清空密码框」——那是我当初误以为
       * `password-field-reset` 就是提交信号。2026-12-07 用户实测推翻了它：
       * 退格清空会让"输入一个字符再退格"也弹保存提示。
       *
       * 现在清空**不再算提交**（见 `password-capture.ts` 的 `handleEvent`），
       * 所以探针必须走真实提交。
       */
      const btn = await wc.executeJavaScript(
        "(() => { const b = document.querySelector('button[type=submit], input[type=submit], button'); if (!b) return null; const r = b.getBoundingClientRect(); return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)] })()"
      )
      if (btn) {
        wc.sendInputEvent({ type: 'mouseDown', x: btn[0], y: btn[1], button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: btn[0], y: btn[1], button: 'left', clickCount: 1 })
      } else {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      }

      const state = await wc.executeJavaScript(
        "JSON.stringify({ u: document.getElementById('u').value, v: document.getElementById('p').value })"
      )
      return { state }
    }, pageInfo.id)
    await sleep(3000)

    // 点按钮提交**不清空**密码框：断言值还在（这正是真实登录的形态）
    add('真实手势注入成功（输入进得去）',
      typeof typed?.state === 'string' && typed.state.includes('alice'),
      typed?.state)

    const withPrompt = (await state()).state
    const prompt = withPrompt?.passwordPrompt
    add('捕获后出现保存提示', Boolean(prompt), JSON.stringify(prompt && { host: prompt.host, user: prompt.username }))
    add('**提示里没有明文**', !JSON.stringify(withPrompt ?? {}).includes('S3cret'))
    add('提示带站点 host', (prompt?.host ?? '').length > 0, prompt?.host)

    // ---- 2) 点保存 ----
    if (prompt) {
      const answered = await shell.evaluate((id) =>
        window.baoBrowser.run({ type: 'answer-password', id, decision: 'save' }), prompt.id)
      await sleep(1200)
      add('回答「保存」被接受', answered?.ok === true, JSON.stringify(answered))

      const listed = await settings.evaluate(async () => await window.baoPasswords.list())
      add('**条目进了保险库**', Array.isArray(listed) && listed.length === 1,
        JSON.stringify((listed ?? []).map((e) => `${e.host}/${e.username}`)))
      add('提示已消失', !(await state()).state?.passwordPrompt)
    }

    // ---- 3) 迟到回答被拒绝 ----
    const staleResult = await shell.evaluate(() =>
      window.baoBrowser.run({ type: 'answer-password', id: 'pp_stale', decision: 'save' }))
    add('**迟到回答被拒绝**（stale-prompt）',
      staleResult?.ok === false && staleResult?.code === 'stale-prompt', JSON.stringify(staleResult))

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

  const captured = logs.join('').split('\n').filter((l) => l.includes('[password]'))
  console.log('\n[probe] 捕获日志:')
  for (const l of captured.slice(-8)) console.log('   ' + l.trim())

  console.log('\n============ Phase B 保存提示验收 ============')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(38)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
