/* P3 查看门禁验收。

   验八件事（真实应用）：
     1. 没设查看密码时，查看被拦（`not-configured`）；
     2. 设置查看密码后能查看，**拿到正确明文**；
     3. 错误查看密码被拒，且剩余次数递减；
     4. **连续 5 次失败 → 锁定**，锁定期内即使密码正确也拒绝；
     5. **没有会话豁免**：成功一次后再看，仍要重新验证；
     6. 锁定状态**跨进程持久化**（重启后仍锁定）；
     7. 明文只在成功分支出现（失败分支没有 password 字段）；
     8. 查看密码本身**不以明文落盘**。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-view-gate.cjs
*/
const { _electron } = require('playwright')
const { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const http = require('node:http')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const APP = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const LOGIN_PAGE = `<!doctype html><meta charset="utf-8"><title>门禁测试</title>
<form id="f"><input id="u" name="username" type="text" autocomplete="username">
<input id="p" name="password" type="password" autocomplete="current-password">
<button type="submit">登录</button></form>
<script>document.getElementById('f').addEventListener('submit', (e) => e.preventDefault())</script>`

function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(LOGIN_PAGE)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

/** 起一个应用实例（profile 可复用，用于跨进程验证）。 */
async function launch(profile) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    executablePath: EXE, args: [APP, `--user-data-dir=${profile}`], env, timeout: 30000
  })
  await sleep(3000)
  const shell = app.windows().find((w) => w.url().endsWith('/out/renderer/index.html'))
  if (!shell) throw new Error('没找到外壳窗口')
  return { app, shell }
}

/** 打开设置页 → 密码分区，启用保险库并写入一条凭据（走真实捕获保存）。 */
async function seedCredential(app, shell, baseUrl) {
  await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'open-settings' }) })
  await sleep(2500)
  const settings = app.windows().find((w) => w.url().startsWith('bao://settings'))
  if (!settings) throw new Error('设置页没打开')
  await settings.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('nav button')).find((b) => (b.textContent ?? '').trim() === '密码')
    if (btn) btn.click()
  })
  await sleep(600)
  await settings.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('启用密码保险库'))
    if (btn) btn.click()
  })
  await sleep(2000)

  await shell.evaluate(async (a) => { await window.baoBrowser.run({ type: 'navigate', address: a }) }, `${baseUrl}/login.html`)
  await sleep(3000)

  const views = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/out/renderer/index.html'))
    return win?.contentView.children.map((v) => {
      const wc = v && typeof v === 'object' && 'webContents' in v ? v.webContents : null
      return wc && !wc.isDestroyed() ? { id: wc.id, url: wc.getURL().slice(-24) } : null
    }).filter(Boolean)
  })
  const pageInfo = views?.find((v) => v.url.includes('login.html'))
  if (!pageInfo) throw new Error('没找到登录页视图')

  await app.evaluate(async ({ BrowserWindow, webContents }, wcId) => {
    const wc = webContents.fromId(wcId)
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      if (!win.isVisible()) win.show()
      win.moveTop(); win.focus()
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
    click(geo.u); await new Promise((r) => setTimeout(r, 200))
    for (const ch of 'alice') { wc.sendInputEvent({ type: 'char', keyCode: ch }); await new Promise((r) => setTimeout(r, 50)) }
    click(geo.p); await new Promise((r) => setTimeout(r, 200))
    for (const ch of 'S3cret!pass') { wc.sendInputEvent({ type: 'char', keyCode: ch }); await new Promise((r) => setTimeout(r, 50)) }
    await new Promise((r) => setTimeout(r, 400))
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
    await new Promise((r) => setTimeout(r, 150))
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  }, pageInfo.id)
  await sleep(2500)

  const prompt = (await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))).state?.passwordPrompt
  if (prompt) {
    await shell.evaluate((id) => window.baoBrowser.run({ type: 'answer-password', id, decision: 'save' }), prompt.id)
    await sleep(1500)
  }
  return settings
}

async function main() {
  const { server, baseUrl } = await startServer()
  const profile = mkdtempSync(join(tmpdir(), 'bao-gate-'))
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })
  let app
  let settings

  try {
    const first = await launch(profile)
    app = first.app
    settings = await seedCredential(app, first.shell, baseUrl)

    const entries = await settings.evaluate(async () => await window.baoPasswords.list())
    const entryId = entries?.[0]?.id
    add('已保存一条凭据（前置）', Boolean(entryId), JSON.stringify((entries ?? []).map((e) => `${e.host}/${e.username}`)))

    // ---- 1) 未设置查看密码 → 被拦 ----
    const notConfigured = await settings.evaluate(async (id) => await window.baoPasswordsGate.gateStatus(id), entryId)
    add('**未设置查看密码时被拦**（not-configured）', notConfigured?.stage === 'not-configured',
      JSON.stringify(notConfigured))

    // ---- 2) 设置查看密码 ----
    const setResult = await settings.evaluate(async () => await window.baoPasswordsGate.setViewPassword('correct horse'))
    add('设置查看密码成功', setResult?.ok === true, JSON.stringify(setResult))

    // 查看密码不以明文落盘
    const authPath = join(profile, 'view-auth.json')
    const authRaw = existsSync(authPath) ? readFileSync(authPath, 'utf8') : ''
    add('**查看密码不以明文落盘**', authRaw.length > 0 && !authRaw.includes('correct horse'),
      authRaw ? 'sha256+' + JSON.parse(authRaw).iterations : 'file missing')

    // ---- 3) 错误密码被拒 ----
    const wrong = await settings.evaluate(async (id) =>
      await window.baoPasswordsGate.reveal(id, 'wrong pass'), entryId)
    add('错误查看密码被拒', wrong?.ok === false && wrong?.code === 'denied', JSON.stringify({ code: wrong?.code }))
    add('失败分支**不含明文**', !('password' in (wrong ?? {})))
    add('剩余次数递减', wrong?.remainingAttempts === 4, String(wrong?.remainingAttempts))

    // ---- 4) 正确密码 → 拿到明文 ----
    const good = await settings.evaluate(async (id) =>
      await window.baoPasswordsGate.reveal(id, 'correct horse'), entryId)
    add('**正确密码拿到正确明文**', good?.ok === true && good?.password === 'S3cret!pass',
      good?.ok ? `len=${good.password.length}` : JSON.stringify(good))

    // ---- 5) 无会话豁免：再看仍要验证 ----
    const again = await settings.evaluate(async (id) => await window.baoPasswordsGate.gateStatus(id), entryId)
    add('**没有会话豁免**（再看仍处于 verify）', again?.stage === 'verify', JSON.stringify(again?.stage))

    // ---- 6) 连错 5 次 → 锁定 ----
    let locked = undefined
    for (let i = 0; i < 5; i += 1) {
      locked = await settings.evaluate(async (id) => await window.baoPasswordsGate.reveal(id, 'nope nope'), entryId)
    }
    add('**连错 5 次触发锁定**', locked?.code === 'locked', JSON.stringify({ code: locked?.code }))

    // 锁定期内即使密码正确也拒绝
    const duringLock = await settings.evaluate(async (id) =>
      await window.baoPasswordsGate.reveal(id, 'correct horse'), entryId)
    add('**锁定期内正确密码也被拒**', duringLock?.code === 'locked', JSON.stringify({ code: duringLock?.code }))

    const lockFile = join(profile, 'view-lock.json')
    add('失败计数独立存储（不在业务库里）',
      existsSync(lockFile) && readdirSync(profile).includes('view-lock.json'))

    // ---- 7) 跨进程持久化 ----
    await app.close()
    app = undefined
    await sleep(1500)

    const second = await launch(profile)
    app = second.app
    const settings2 = app.windows().find((w) => w.url().startsWith('bao://settings'))
    // 重新打开设置页
    await second.shell.evaluate(async () => { await window.baoBrowser.run({ type: 'open-settings' }) })
    await sleep(2500)
    const settingsPage = app.windows().find((w) => w.url().startsWith('bao://settings')) ?? settings2
    const afterRestart = settingsPage
      ? await settingsPage.evaluate(async (id) => await window.baoPasswordsGate.gateStatus(id), entryId)
      : undefined
    add('**锁定状态跨进程持久化**（重启后仍锁定）', afterRestart?.stage === 'locked',
      JSON.stringify(afterRestart && { stage: afterRestart.stage }))

  } catch (error) {
    console.error('[probe] 驱动失败:', error.message)
    process.exitCode = 1
  } finally {
    if (app) await app.close().catch(() => {})
    server.close()
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(250) }
    }
  }

  console.log('\n============ P3 查看门禁验收 ============')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(36)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
