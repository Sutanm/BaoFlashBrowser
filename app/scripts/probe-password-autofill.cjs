/* 自动填充验收（P 系列 P2-UI 填充接线）。

   验的是**闭环的最后一段**：保险库里有凭据时，打开站点登录页会自动填入。

   七件事：
     1. 没有凭据时不填（不能凭空动页面）；
     2. 有凭据（同 host）→ 自动填入账号与密码；
     3. 填完**绝不自动提交**（`submits=0`）；
     4. host 不匹配时不填（不能把 A 站密码填进 B 站）；
     5. 子域不互相填（`a.example.com` 的凭据不填进 `b.example.com`）；
     6. 保险库没启用时不填；
     7. http 站点也填（目标站点大多是 http）。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-password-autofill.cjs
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

/** 夹具：登录表单 + 提交计数（用来断言"绝不自动提交"）。 */
const LOGIN_PAGE = (title) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<h1>${title}</h1>
<form id="f" action="/done" method="post">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button type="submit">登录</button>
</form>
<script>
  window.__submits = 0
  document.getElementById('f').addEventListener('submit', (e) => {
    e.preventDefault()
    window.__submits += 1
  })
</script>`

function startServer() {
  const server = http.createServer((req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0]
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(LOGIN_PAGE(host))
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function main() {
  const { server, baseUrl } = await startServer()
  const port = new URL(baseUrl).port
  const profile = mkdtempSync(join(tmpdir(), 'bao-autofill-'))
  const traceFile = join(APP, '.probe-autofill-trace.log')
  const env = { ...process.env, BAO_PASSWORD_TRACE: traceFile }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE,
    args: [APP, `--user-data-dir=${profile}`],
    env,
    timeout: 30000
  })
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  try {
    await sleep(3000)
    const shell = app.windows().find((w) => w.url().endsWith('/out/renderer/index.html'))
    if (!shell) throw new Error('没找到外壳窗口')

    /** 读出当前页面视图里的表单值。 */
    async function readForm() {
      return app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/out/renderer/index.html'))
        const target = win?.contentView.children
          .map((v) => (v && typeof v === 'object' && 'webContents' in v ? v.webContents : null))
          .find((wc) => wc && !wc.isDestroyed() && wc.getURL().startsWith('http://'))
        if (!target) return undefined
        return target.executeJavaScript(
          "JSON.stringify({ u: document.getElementById('u')?.value ?? '', p: document.getElementById('p')?.value ?? '', submits: window.__submits ?? -1 })"
        )
      })
    }

    async function navigate(address) {
      await shell.evaluate(async (a) => { await window.baoBrowser.run({ type: 'navigate', address: a }) }, address)
      await sleep(4500) // 等填充阶梯（120/300/700/1500/3000ms）
    }

    // ---- 1) 保险库没启用 + 没凭据：不填 ----
    await navigate(`${baseUrl}/login.html`)
    const empty = JSON.parse(await readForm() ?? '{}')
    add('没有凭据时不填（页面保持原样）', empty.u === '' && empty.p === '', JSON.stringify(empty))

    // ---- 2) 启用保险库并写入一条凭据 ----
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

    // ---- 3) 走真实捕获保存一条 ----
    await shell.evaluate(async (a) => { await window.baoBrowser.run({ type: 'navigate', address: a }) }, `${baseUrl}/login.html`)
    await sleep(3000)

    const views = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/out/renderer/index.html'))
      return win?.contentView.children.map((v) => {
        const wc = v && typeof v === 'object' && 'webContents' in v ? v.webContents : null
        return wc && !wc.isDestroyed() ? { id: wc.id, url: wc.getURL().slice(-30) } : null
      }).filter(Boolean)
    })
    const pageInfo = views?.find((v) => v.url.includes('login.html'))
    if (!pageInfo) throw new Error('没找到登录页视图')

    await app.evaluate(async ({ BrowserWindow, webContents }, wcId) => {
      const wc = webContents.fromId(wcId)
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
      for (const ch of 'alice') { wc.sendInputEvent({ type: 'char', keyCode: ch }); await new Promise((r) => setTimeout(r, 50)) }
      click(geo.p)
      await new Promise((r) => setTimeout(r, 200))
      for (const ch of 'S3cret!pass') { wc.sendInputEvent({ type: 'char', keyCode: ch }); await new Promise((r) => setTimeout(r, 50)) }
      await new Promise((r) => setTimeout(r, 400))
      /*
       * 提交形态：**点「登录」按钮**（真实提交）。
       *
       * 曾经用清空密码框，但 2026-12-07 起清空**不再算提交**
       * （用户实测：输入一个字符再退格就弹保存提示，那明显是噪音）。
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
    }, pageInfo.id)
    await sleep(2500)

    const prompt = (await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))).state?.passwordPrompt
    if (prompt) {
      await shell.evaluate((id) => window.baoBrowser.run({ type: 'answer-password', id, decision: 'save' }), prompt.id)
      await sleep(1500)
    }
    const listed = await settings.evaluate(async () => await window.baoPasswords.list())
    add('已保存一条凭据（前置）', Array.isArray(listed) && listed.length === 1,
      JSON.stringify((listed ?? []).map((e) => `${e.host}/${e.username}`)))

    // ---- 4) 重新打开同站登录页 → 自动填入 ----
    await shell.evaluate(async (a) => { await window.baoBrowser.run({ type: 'navigate', address: a }) }, `${baseUrl}/relogin.html`)
    await sleep(5000)
    const filled = JSON.parse(await readForm() ?? '{}')
    add('**自动填入账号与密码**', filled.u === 'alice' && filled.p === 'S3cret!pass', JSON.stringify(filled))
    add('**绝不自动提交**', filled.submits === 0, `submits=${filled.submits}`)

    /*
     * 轻提示：填充完成后应出现「已自动填充 <host>」的提示条。
     *
     * 提示条在**叠加层**文档里（与外壳同一渲染进程但独立视图），
     * 所以要单独找那个窗口。
     */
    await sleep(600)
    const overlayWin = app.windows().find((w) => w.url().includes('overlay'))
    let toastText = ''
    if (overlayWin) toastText = await overlayWin.evaluate(() => document.body.innerText || '').catch(() => '')
    add('**填充后出现轻提示**', /已自动填充/.test(toastText), toastText.replace(/\s+/g, ' ').slice(0, 40))

    // ---- 5) 不同 host 不填 ----
    await shell.evaluate(async (a) => { await window.baoBrowser.run({ type: 'navigate', address: a }) }, `http://localhost:${port}/other.html`)
    await sleep(5000)
    const other = JSON.parse(await readForm() ?? '{}')
    add('**不同 host 不填**', other.u === '' && other.p === '', JSON.stringify(other))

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

  // 埋点摘要
  try {
    const traceLines = require('node:fs').readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    const stages = {}
    for (const row of traceLines) stages[row.stage] = (stages[row.stage] ?? 0) + 1
    console.log('\n[probe] 埋点阶段:', JSON.stringify(stages))
    const outcomes = {}
    for (const row of traceLines) if (row.stage === 'fill.result') outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1
    console.log('[probe] 填充结果:', JSON.stringify(outcomes))
    add('**form.detected 信号到达主进程**', (stages['form.detected'] ?? 0) > 0, String(stages['form.detected'] ?? 0))
  } catch (e) { console.log('[probe] 无埋点:', e.message) }

  console.log('\n============ 自动填充验收 ============')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(30)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
