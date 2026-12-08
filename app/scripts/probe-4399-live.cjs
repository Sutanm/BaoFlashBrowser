/* 4399 真实站点自动验证：登录 → 保存 → 关弹窗 → 重点登录 → 看是否自动填入。

   用 Playwright CDP 直接操作真实页面（跨站 iframe 也能定位）。
   每一步都截图，失败时能直接看出卡在哪。

   跑法：
     $env:ELECTRON_EXEC_PATH = '...\electron.exe'
     node scripts/probe-4399-live.cjs
*/
const { _electron, chromium } = require('playwright')
const { mkdtempSync, rmSync, readFileSync, existsSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const APP = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ACCOUNT = process.env.PROBE_ACCOUNT || '1114777584'
const PASSWORD = process.env.PROBE_PASSWORD || 'a123456'
const CDP_PORT = Number(process.env.PROBE_CDP_PORT || 9401)
const TRACE = join(APP, '.probe-4399-live-trace.log')

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'bao4399live-'))
  const env = { ...process.env, BAO_PASSWORD_TRACE: TRACE }
  delete env.ELECTRON_RUN_AS_NODE
  if (existsSync(TRACE)) rmSync(TRACE, { force: true })

  const app = await _electron.launch({
    executablePath: EXE,
    args: [APP, `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`],
    env,
    timeout: 40000
  })
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  let browser
  try {
    await sleep(4000)
    const shell = app.windows().find((w) => w.url().endsWith('/out/renderer/index.html'))
    if (!shell) throw new Error('没找到外壳')

    // 启用保险库
    await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'open-settings' }) })
    await sleep(2500)
    const settings = app.windows().find((w) => w.url().startsWith('bao://settings'))
    if (!settings) throw new Error('设置页没打开')
    await settings.evaluate(() => {
      const b = Array.from(document.querySelectorAll('nav button')).find((x) => (x.textContent ?? '').trim() === '密码')
      if (b) b.click()
    })
    await sleep(600)
    await settings.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent ?? '').includes('启用密码保险库'))
      if (b) b.click()
    })
    await sleep(1800)
    add('保险库已启用', (await settings.evaluate(async () => (await window.baoPasswords.status())?.initialized)) === true)

    // 导航到 4399
    await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'navigate', address: 'https://www.4399.com/' }) })
    await sleep(6000)

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`)
    const page = browser.contexts()[0].pages().find((p) => p.url().startsWith('http') && !p.url().includes('out/renderer'))
    if (!page) throw new Error('CDP 没找到页面')
    add('CDP 接管页面', true, page.url().slice(0, 30))

    // ① 打开登录弹层
    await page.getByText('登录', { exact: true }).first().click({ timeout: 15000 })
    await sleep(2500)

    // ② 切「账号密码登录」（候选里挑可见的那个）
    const tabTexts = page.locator('text=账号密码登录')
    for (let i = 0; i < await tabTexts.count(); i += 1) {
      const el = tabTexts.nth(i)
      if (await el.isVisible().catch(() => false)) { await el.click({ timeout: 5000 }).catch(() => {}); break }
    }
    await sleep(3000)

    // ③ 找含可见密码框的帧并填
    let scope
    for (const frame of page.frames()) {
      const pw = frame.locator('input[type="password"]')
      if (await pw.count() && await pw.first().isVisible().catch(() => false)) { scope = frame; break }
    }
    add('找到含密码框的帧', Boolean(scope), scope ? scope.url().slice(0, 45) : '没有')
    if (!scope) throw new Error('找不到密码框')

    const user = scope.locator('input[type="text"], input[type="tel"], input[name*="user" i], input[id*="user" i]').first()
    const pass = scope.locator('input[type="password"]').first()
    await user.click(); await user.fill(ACCOUNT)
    await pass.click(); await pass.fill(PASSWORD)
    await sleep(300)
    await page.screenshot({ path: join(APP, '.probe-4399-1-filled.png') }).catch(() => {})

    // ④ 点登录
    const submit = scope.locator('button[type="submit"], input[type="submit"], a:has-text("登录"), button:has-text("登录")').first()
    if (await submit.count()) await submit.click({ timeout: 8000 }).catch(() => {})
    else await pass.press('Enter')
    await sleep(6000)

    const state1 = (await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))).state
    add('登录后出现保存提示', Boolean(state1?.passwordPrompt?.host), state1?.passwordPrompt?.host ?? '没有')

    // ⑤ 保存
    if (state1?.passwordPrompt) {
      await shell.evaluate((id) => window.baoBrowser.run({ type: 'answer-password', id, decision: 'save' }), state1.passwordPrompt.id)
      await sleep(1500)
    }
    const saved = await settings.evaluate(async () => await window.baoPasswords.list())
    add('凭据已保存', Array.isArray(saved) && saved.length > 0, JSON.stringify((saved ?? []).map((e) => `${e.host}/${e.username}`)))

    // ⑥ 关掉弹窗（点 ×），再重新打开登录 →
    const closeBtn = page.locator('text=×').first()
    if (await closeBtn.count()) await closeBtn.click({ timeout: 4000 }).catch(() => {})
    await sleep(1500)
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
    await sleep(4000)
    await page.getByText('登录', { exact: true }).first().click({ timeout: 15000 }).catch(() => {})
    await sleep(2500)
    for (let i = 0; i < await tabTexts.count(); i += 1) {
      const el = tabTexts.nth(i)
      if (await el.isVisible().catch(() => false)) { await el.click({ timeout: 5000 }).catch(() => {}); break }
    }
    await sleep(6000)

    await page.screenshot({ path: join(APP, '.probe-4399-2-reopened.png') }).catch(() => {})

    // ⑦ 检查是否自动填入
    let observed
    for (const frame of page.frames()) {
      const pw = frame.locator('input[type="password"]')
      if (!await pw.count()) continue
      observed = await frame.evaluate(() => {
        const p = document.querySelector('input[type="password"]')
        const inputs = Array.from(document.querySelectorAll('input')).filter((i) => i.type === 'text' || i.type === 'tel')
        return { pass: p ? String(p.value).length : 0, user: inputs[0] ? String(inputs[0].value) : '' }
      }).catch(() => undefined)
      if (observed) break
    }
    add('**重新打开登录后自动填入**', (observed?.pass ?? 0) > 0 || Boolean(observed?.user),
      JSON.stringify(observed))

  } catch (error) {
    console.error('[probe] 失败:', error.message)
    process.exitCode = 1
  } finally {
    await browser?.close().catch(() => {})
    await app.close().catch(() => {})
    for (let i = 0; i < 5; i += 1) { try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(200) } }
  }

  // 埋点摘要
  try {
    const rows = readFileSync(TRACE, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    const stages = {}
    for (const r of rows) stages[r.stage] = (stages[r.stage] ?? 0) + 1
    console.log('\n埋点:', JSON.stringify(stages))
    const outcomes = {}
    for (const r of rows) if (r.stage === 'fill.result') outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1
    console.log('填充结果:', JSON.stringify(outcomes))
    const probes = rows.filter((r) => r.stage === 'fill.probe').slice(-4)
    for (const p of probes) console.log(`  probe total=${p.total} hits=${p.hits} urls=${p.urls}`)
  } catch (e) { console.log('无埋点:', e.message) }

  console.log('\n============ 4399 真实站点验收 ============')
  for (const c of checks) console.log(`  ${c.name.padEnd(28)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
