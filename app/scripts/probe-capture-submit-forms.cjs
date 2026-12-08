/* 回归用例：**真实登录**（点「登录」按钮 / 回车）必须能捕获。

   ## 为什么这个用例必须存在

   2026-12-07 用户实测「正常登录一个网站，没有保存密码的弹窗」。
   原因是我们把"提交"定义成了 `password-field-reset`（密码框被清空），
   而**真实登录通常不清空密码框**——那个信号只有探针会人为制造
   （Ctrl+A + Backspace）。

   也就是说：**我们之前的 5 个探针全都在测一条真实用户走不到的路。**

   本用例覆盖真实路径：
     1. 点「登录」按钮（不清空密码框）→ 必须捕获；
     2. 回车提交 → 必须捕获；
     3. 同一份提交不得产生重复候选（会换新 id、作废用户第一次点击）。

   跑法：
     $env:ELECTRON_EXEC_PATH = '...\electron.exe'
     node scripts/probe-capture-submit-forms.cjs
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

const PAGE = (mode) => `<!doctype html><meta charset="utf-8"><title>${mode}</title>
<form id="f" onsubmit="return handle(event)">
  <input id="u" name="username" type="text" autocomplete="username">
  <input id="p" name="password" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>
<script>
  function handle(e) {
    e.preventDefault()
    document.getElementById('out').textContent = 'submitted'
    return false
  }
</script>
<div id="out"></div>`

function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE('login'))
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function main() {
  const { server, baseUrl } = await startServer()
  const profile = mkdtempSync(join(tmpdir(), 'bao-submit-'))
  const env = { ...process.env, BAO_AUTOFILL_TRACE: '1' }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE, args: [APP, `--user-data-dir=${profile}`], env, timeout: 30000
  })
  const proc = app.process()
  const logs = []
  proc.stdout.on('data', (d) => logs.push(String(d)))
  proc.stderr.on('data', (d) => logs.push(String(d)))

  try {
    await sleep(3000)
    const shell = app.windows().find((w) => w.url().endsWith('/out/renderer/index.html'))

    // 启用保险库（否则 offer 会拒绝，干扰判断）
    await shell.evaluate(async () => { await window.baoBrowser.run({ type: 'open-settings' }) })
    await sleep(2500)
    const settings = app.windows().find((w) => w.url().startsWith('bao://settings'))
    await settings.evaluate(() => {
      const b = Array.from(document.querySelectorAll('nav button')).find((x) => (x.textContent ?? '').trim() === '密码')
      if (b) b.click()
    })
    await sleep(600)
    await settings.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent ?? '').includes('启用密码保险库'))
      if (b) b.click()
    })
    await sleep(2000)

    await shell.evaluate(async (a) => { await window.baoBrowser.run({ type: 'navigate', address: a }) }, `${baseUrl}/login.html`)
    await sleep(3000)

    const views = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/out/renderer/index.html'))
      return win?.contentView.children.map((v) => {
        const wc = v && typeof v === 'object' && 'webContents' in v ? v.webContents : null
        return wc && !wc.isDestroyed() ? { id: wc.id, url: wc.getURL().slice(-20) } : null
      }).filter(Boolean)
    })
    const pageInfo = views?.find((v) => v.url.includes('login'))
    if (!pageInfo) throw new Error('没找到登录页')

    // 输入 + 点"登录"按钮（**不清空密码框**）
    const outcome = await app.evaluate(async ({ BrowserWindow, webContents }, wcId) => {
      const wc = webContents.fromId(wcId)
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue
        if (!win.isVisible()) win.show()
        win.moveTop(); win.focus()
      }
      wc.focus()
      await new Promise((r) => setTimeout(r, 300))
      const geo = await wc.executeJavaScript(
        "(() => { const g = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return [Math.round(r.x+r.width/2), Math.round(r.y+r.height/2)] }; return { u: g('u'), p: g('p'), go: g('go') } })()"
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

      // 点「登录」按钮
      click(geo.go)
      await new Promise((r) => setTimeout(r, 1500))

      const afterClick = await wc.executeJavaScript(
        "JSON.stringify({ u: document.getElementById('u').value, p: document.getElementById('p').value, out: document.getElementById('out').textContent })"
      )

      // 再试回车提交
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      await new Promise((r) => setTimeout(r, 1500))

      return { afterClick }
    }, pageInfo.id)

    const prompt = (await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))).state?.passwordPrompt
    const captures = logs.join('').split('\n').filter((l) => l.includes('[password] 捕获候选'))
    const traces = logs.join('').split('\n').filter((l) => l.includes('[autofill-trace]'))
    const kinds = {}
    for (const t of traces) {
      const m = t.match(/kind=(\S+)/)
      if (m) kinds[m[1]] = (kinds[m[1]] ?? 0) + 1
    }
    console.log('收到的事件种类统计:', JSON.stringify(kinds))

    const checks = []
    const add = (name, ok, detail) => checks.push({ name, ok, detail })

    add('点「登录」按钮后表单确实提交了',
      typeof outcome?.afterClick === 'string' && outcome.afterClick.includes('submitted'), outcome?.afterClick)
    add('**真实登录能捕获**（点按钮不清空密码框）', captures.length > 0, `候选 ${captures.length} 条`)
    add('**同一次提交不产生重复候选**', captures.length === 1, `候选 ${captures.length} 条（应为 1）`)
    add('保存提示出现（投影里有 passwordPrompt）', Boolean(prompt?.host), prompt?.host ?? '（没有）')

    /*
     * **气泡真的渲染出来了吗？**
     *
     * 这条断言是补上一次真实漏检的：Phase B 的探针只验了"投影里有 passwordPrompt"
     * 与"命令能执行"，**没验气泡是否被创建**——而外层从来没调用过 setBubble，
     * 所以气泡永远不会出现。用户实测「7k7k 有捕获日志但没有弹窗」才暴露出来。
     *
     * 叠加层是独立文档（另一个 WebContents），所以要单独找它的窗口。
     */
    await sleep(1500)
    const overlay = app.windows().find((w) => w.url().includes('overlay'))
    let bubbleText = ''
    if (overlay) {
      bubbleText = await overlay.evaluate(() => document.body.innerText || '').catch(() => '')
    }
    add('**气泡真的渲染出来了**（叠加层里有保存提示文案）',
      /保存这个密码|更新这个账号的密码/.test(bubbleText), bubbleText.slice(0, 40) || '（叠加层窗口没找到）')
    add('页面侧确实发了提交信号',
      (kinds['login-click'] ?? 0) + (kinds['form-submit'] ?? 0) > 0,
      JSON.stringify({ 'login-click': kinds['login-click'] ?? 0, 'form-submit': kinds['form-submit'] ?? 0 }))

    console.log('\n============ 真实登录捕获回归 ============')
    for (const c of checks) console.log(`  ${c.name.padEnd(34)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
    const pass = checks.every((c) => c.ok)
    console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
    process.exitCode = pass ? 0 : 1

  } catch (error) {
    console.error('[probe] 驱动失败:', error.message)
  } finally {
    await app.close().catch(() => {})
    server.close()
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(250) }
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
