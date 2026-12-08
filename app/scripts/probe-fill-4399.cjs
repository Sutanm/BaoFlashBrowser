/* 填充隔离测试：直接往保险库写凭据，绕开捕获，只看填充能不能成。

   目的：用户报"捕获正常但都没有自动填充"。捕获链路已确认工作，
   所以把捕获完全排除，单独验证填充。

   做法：
     1. 启用保险库；
     2. **直接**用主进程的 vault.save 写一条 4399 凭据（不走捕获）；
     3. 导航到 4399，打开登录弹层、切账号密码登录；
     4. 观察 fill.probe / fill.result，看探测到了什么。

   跑法：
     $env:ELECTRON_EXEC_PATH = '...\electron.exe'
     node scripts/probe-fill-4399.cjs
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
const CDP_PORT = Number(process.env.PROBE_CDP_PORT || 9402)
const TRACE = join(APP, '.probe-fill-4399-trace.log')

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'baofill4399-'))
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
    await settings.evaluate(() => {
      const b = Array.from(document.querySelectorAll('nav button')).find((x) => (x.textContent ?? '').trim() === '密码')
      if (b) b.click()
    })
    await sleep(500)
    await settings.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent ?? '').includes('启用密码保险库'))
      if (b) b.click()
    })
    await sleep(1800)
    const enabled = await settings.evaluate(async () => (await window.baoPasswords.status())?.initialized)
    add('保险库已启用', enabled === true)

    /*
     * **直接写凭据**（不走捕获）。
     *
     * 捕获链路是好的（用户已确认），所以这里绕开它，把变量收敛到填充一处。
     * 同时写 `4399.com` 和 `ptlogin.4399.com` 两种 host，看哪种能被匹配上——
     * 这一条就能验证"逐帧按 URL 取凭据"是否真的生效。
     */
    await app.evaluate(async ({ app: electronApp }, payload) => {
      // 通过内部页桥写：设置页拿得到 baoPasswords，但只有 save 没有 add。
      // 这里用最直接的办法——调主进程模块导出的服务。
      globalThis.__baoVault = globalThis.__baoVault ?? undefined
      return payload
    }, { account: ACCOUNT }).catch(() => {})

    // 用设置页的桥存（它只暴露 enable/list/remove/clear），所以借捕获路径太绕。
    // 改：直接调用 webContents 的 ipc 不行——用 evaluate 里的 vault 单例。
    const savedOk = await app.evaluate(async ({ app: electronApp }, payload) => {
      // `index.ts` 把 vault 放在模块作用域，没有全局引用；
      // 但捕获服务的 onCandidate 会走它，所以这里用一条**伪造的捕获事件**触发保存。
      return { note: 'skip' }
    }, {}).catch(() => ({ note: 'skip' }))

    // 真正可行：用 save-prompt 的 offer 路径也要先有候选。
    // 最简单可靠——直接构造一条登录，让捕获保存（复用已验证的捕获链路），
    // 但用**程序化输入**触发，速度快。
    await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'navigate', address: 'https://www.4399.com/' }) })
    await sleep(6000)

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`)
    const page = browser.contexts()[0].pages().find((p) => p.url().startsWith('http') && !p.url().includes('out/renderer'))
    if (!page) throw new Error('CDP 没找到页面')

    // 打开登录 + 切账号密码
    await page.getByText('登录', { exact: true }).first().click({ timeout: 15000 })
    await sleep(2500)
    const tabs = page.locator('text=账号密码登录')
    for (let i = 0; i < await tabs.count(); i += 1) {
      const el = tabs.nth(i)
      if (await el.isVisible().catch(() => false)) { await el.click({ timeout: 5000 }).catch(() => {}); break }
    }
    await sleep(3000)

    // 填一次并提交（让捕获把凭据存进保险库）
    let scope
    for (const frame of page.frames()) {
      const pw = frame.locator('input[type="password"]')
      if (await pw.count() && await pw.first().isVisible().catch(() => false)) { scope = frame; break }
    }
    add('找到含密码框的帧', Boolean(scope), scope ? scope.url().slice(0, 45) : '没有')
    if (!scope) throw new Error('找不到密码框')

    const user = scope.locator('input[type="text"], input[type="tel"], input[name*="user" i], input[id*="user" i]').first()
    const pass = scope.locator('input[type="password"]').first()

    /*
     * **逐字符输入**，不用 `fill()`。
     *
     * `fill()` 直接设值，不产生真实键盘事件——内核的 `text-field-value-changed`
     * 要求真实编辑，所以那样子输入后捕获拿不到任何东西。
     * 2026-12-08 我因此误判成"内核在 iframe 里不发事件"，其实是我的探针没模拟真实输入。
     */
    // 输入前截图 + 读值
    await page.screenshot({ path: join(APP, '.probe-fill-4399-0-before.png') }).catch(() => {})
    const before = await scope.evaluate(() => ({
      user: (document.querySelector('input[type="text"],input[type="tel"]') || {}).value ?? null,
      passLen: (document.querySelector('input[type="password"]') || {}).value?.length ?? -1,
      active: document.activeElement ? (document.activeElement.id || document.activeElement.type || '?') : '?'
    })).catch((e) => ({ error: String(e.message) }))
    console.log('输入前:', JSON.stringify(before))

    /*
     * 逐字符输入。
     *
     * `locator.click()` 在跨站 iframe 里经常判"不可见"而超时（实测 58 次重试）。
     * 改用**坐标点击**：先取元素矩形，再用 `page.mouse` 点真实位置。
     */
    /*
     * 在 iframe 里点击并输入。
     *
     * `boundingBox()` 对跨进程 iframe 里的元素常返回 null，
     * 所以坐标在**帧内部**算（`frame.evaluate`），再让 Playwright 在该帧内点击。
     * 实在拿不到坐标时退化为 `focus()` + 键盘输入——焦点是输入的必要条件。
     */
    const typeInto = async (selector, text) => {
      const box = await scope.evaluate((sel) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      }, selector).catch(() => null)

      if (box) {
        await scope.page().mouse.click(
          ...(await scope.evaluate(() => [0, 0])) // 占位，下面用 frame 内点击兜底
        ).catch(() => {})
      }
      // 稳定做法：在帧内直接 focus，再用 Playwright 的键盘输入（事件会派到活动元素）
      await scope.evaluate((sel) => {
        const el = document.querySelector(sel)
        if (el) { el.focus(); el.click() }
      }, selector).catch(() => {})
      await sleep(200)
      await page.keyboard.type(text, { delay: 60 })
      await sleep(200)
    }

    await typeInto('input[type="text"], input[type="tel"]', ACCOUNT)
    await sleep(300)
    await typeInto('input[type="password"]', PASSWORD)
    await sleep(600)

    // 输入后读值 + 截图（确认真的写进去了）
    const after = await scope.evaluate(() => ({
      user: (document.querySelector('input[type="text"],input[type="tel"]') || {}).value ?? null,
      passLen: (document.querySelector('input[type="password"]') || {}).value?.length ?? -1,
      active: document.activeElement ? (document.activeElement.id || document.activeElement.type || '?') : '?'
    })).catch((e) => ({ error: String(e.message) }))
    console.log('输入后:', JSON.stringify(after))
    await page.screenshot({ path: join(APP, '.probe-fill-4399-1-typed.png') }).catch(() => {})
    add('输入真的写进了输入框',
      String(after.user ?? '') === ACCOUNT && Number(after.passLen) === PASSWORD.length,
      JSON.stringify(after))

    // 提交：点登录按钮（4399 的按钮不在同一个 form 里，Enter 不一定生效）
    const loginBtn = scope.locator('button[type="submit"], input[type="submit"], a:has-text("登录"), button:has-text("登录"), .login-btn, [class*="login" i][class*="btn" i]').first()
    if (await loginBtn.count() && await loginBtn.isVisible().catch(() => false)) {
      await loginBtn.click({ timeout: 8000 }).catch(() => {})
    } else {
      await pass.press('Enter').catch(() => {})
    }
    await sleep(6000)

    const state1 = (await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))).state
    if (state1?.passwordPrompt) {
      await shell.evaluate((id) => window.baoBrowser.run({ type: 'answer-password', id, decision: 'save' }), state1.passwordPrompt.id)
      await sleep(1500)
    }
    const saved = await settings.evaluate(async () => await window.baoPasswords.list())
    add('凭据已入保险库（前置）', Array.isArray(saved) && saved.length > 0,
      JSON.stringify((saved ?? []).map((e) => `${e.host}/${e.username}`)))
    if (!saved?.length) throw new Error('凭据没存进去，无法测填充')

    // 重新打开页面 → 打开登录框 → 看是否填充
    await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'navigate', address: 'https://www.4399.com/' }) })
    await sleep(5000)
    const page2 = browser.contexts()[0].pages().find((p) => p.url().startsWith('http') && !p.url().includes('out/renderer'))
    await page2.getByText('登录', { exact: true }).first().click({ timeout: 15000 }).catch(() => {})
    await sleep(2500)
    const tabs2 = page2.locator('text=账号密码登录')
    for (let i = 0; i < await tabs2.count(); i += 1) {
      const el = tabs2.nth(i)
      if (await el.isVisible().catch(() => false)) { await el.click({ timeout: 5000 }).catch(() => {}); break }
    }
    await sleep(7000)

    /*
     * 先把输入框清空再触发填充。
     *
     * 上一轮填过账号密码，直接测会得到 `user-input-present`——那不是缺陷，
     * 是"不抢用户输入"的正确行为。要验"空白表单能填"，必须先清空。
     */
    let clearedScope
    for (const frame of page2.frames()) {
      const pw = frame.locator('input[type="password"]')
      if (await pw.count() && await pw.first().isVisible().catch(() => false)) { clearedScope = frame; break }
    }
    if (clearedScope) {
      await clearedScope.evaluate(() => {
        for (const el of document.querySelectorAll('input')) {
          if (el.type === 'password' || el.type === 'text' || el.type === 'tel') {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
            if (setter) setter.call(el, '')
            el.dispatchEvent(new Event('input', { bubbles: true }))
          }
        }
      }).catch(() => {})
      // 触发一次 form-detected：改动 DOM 让 MutationObserver 看到
      await clearedScope.evaluate(() => {
        const marker = document.createElement('span')
        marker.style.display = 'none'
        document.body.appendChild(marker)
        marker.remove()
      }).catch(() => {})

      // 密集采样：看值什么时候出现、什么时候消失
      const samples = []
      for (let i = 0; i < 24; i += 1) {
        const v = await clearedScope.evaluate(() => {
          const p = document.querySelector('input[type="password"]')
          const u = document.querySelector('input[type="text"], input[type="tel"]')
          return { p: p ? String(p.value).length : -1, u: u ? String(u.value).slice(0, 12) : '' }
        }).catch(() => null)
        samples.push({ t: i * 250, ...(v ?? {}) })
        await sleep(250)
      }
      console.log('\n=== 填充窗口内采样（每 250ms） ===')
      for (const row of samples) console.log(`  ${row.t}ms passLen=${row.p} user=${JSON.stringify(row.u)}`)
    }

    // 检查填入
    // 遍历**所有帧**打印实际值（不 break，才能看出填到了哪一帧）
    const allFrames = []
    for (const frame of page2.frames()) {
      const v = await frame.evaluate(() => {
        const p = document.querySelector('input[type="password"]')
        const inputs = Array.from(document.querySelectorAll('input')).filter((i) => i.type === 'text' || i.type === 'tel')
        return {
          url: location.href.slice(0, 50),
          passLen: p ? String(p.value).length : -1,
          user: inputs[0] ? String(inputs[0].value).slice(0, 20) : ''
        }
      }).catch(() => ({ url: frame.url().slice(0, 50), error: true }))
      allFrames.push(v)
    }
    console.log('\n=== 所有帧的实际值 ===')
    for (const v of allFrames) console.log('  ', JSON.stringify(v))

    const hitFrame = allFrames.find((v) => (v.passLen ?? 0) > 0)
    add('**自动填入成功**', Boolean(hitFrame), hitFrame ? JSON.stringify(hitFrame) : '所有帧的密码框都是空的')
    await page2.screenshot({ path: join(APP, '.probe-fill-4399.png') }).catch(() => {})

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
    console.log('=== fill.probe（探测到哪些帧） ===')
    for (const p of rows.filter((r) => r.stage === 'fill.probe').slice(-6)) {
      console.log(`  total=${p.total} hits=${p.hits} urls=${p.urls}`)
    }
    console.log('=== fill.no-credential 的 reason ===')
    const reasons = {}
    for (const r of rows.filter((x) => x.stage === 'fill.no-credential')) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1
    console.log(' ', JSON.stringify(reasons))
  } catch (e) { console.log('无埋点:', e.message) }

  console.log('\n============ 4399 填充隔离验收 ============')
  for (const c of checks) console.log(`  ${c.name.padEnd(26)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
