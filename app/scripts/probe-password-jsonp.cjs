/* P1-d 验收：JSONP / URL 形态的登录捕获。

   为什么必须单独验：这类提交**没有表单控件、没有值变化**，
   引擎的 WebAutofillClient 完全看不到（P1-a 探针实测：JSONP 场景零事件）。
   只能靠页面侧旁路（`preload/page-capture.ts`）。

   验五件事：
     1. `<script src="...?password=...">`（7k7k 形态）能捕获；
     2. `<img src="...?password=...">` 能捕获；
     3. `fetch(...?password=...)` 能捕获；
     4. **不含密码的普通请求不误报**（噪声控制）；
     5. 走**完整应用**（真实 preload + 真实 IPC 校验）。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-password-jsonp.cjs
*/
const { _electron } = require('playwright')
const { mkdtempSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const http = require('node:http')
const { tmpdir } = require('node:os')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const APP = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ------------------------------ 夹具 ------------------------------ */

const PAGE = `<!doctype html><meta charset="utf-8"><title>jsonp</title>
<div id="out"></div>
<script>
  // 1) 7k7k 形态：动态插 <script>，密码走 query
  window.__scriptJsonp = () => new Promise((done) => {
    const s = document.createElement('script')
    s.onload = () => done('loaded')
    s.onerror = () => done('error')
    s.src = '/Post_pay.php?username=alice&password=S3cret111&cb=' + Math.random()
    document.head.appendChild(s)
  })

  // 2) <img> 隐式 ping
  window.__imgPing = () => new Promise((done) => {
    const i = new Image()
    i.onload = () => done('loaded')
    i.onerror = () => done('error')
    i.src = '/beacon.gif?user=bob&pass=S3cret222&r=' + Math.random()
  })

  // 3) fetch 带 query 参数
  window.__fetchJsonp = async () => {
    const r = await fetch('/api/login?username=carol&password=S3cret333')
    return r.status
  }

  // 4) 噪声：不含密码的普通请求，不该被当成凭据
  window.__noise = async () => {
    await fetch('/api/list?page=2&sort=desc')
    const s = document.createElement('script')
    s.src = '/static/app.js?v=123'
    document.head.appendChild(s)
    return 'noise-sent'
  }
</script>`

function startServer() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    if (path === '/Post_pay.php') {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end('window.__jsonpOk=1')
      return
    }
    if (path === '/beacon.gif') {
      res.writeHead(200, { 'content-type': 'image/gif' })
      res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'))
      return
    }
    if (path === '/api/login') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    if (path === '/api/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"items":[]}')
      return
    }
    if (path === '/static/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end('/* app */')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE)
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    server, baseUrl: `http://127.0.0.1:${server.address().port}`
  })))
}

async function main() {
  const { server, baseUrl } = await startServer()
  const profile = mkdtempSync(join(tmpdir(), 'bao-jsonp-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE,
    args: [APP, `--user-data-dir=${profile}`],
    env,
    timeout: 30000
  })

  // 主进程 stdout：`[password] JSONP 候选 …`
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

    const navOk = await shell.evaluate(async (address) => {
      const result = await window.baoBrowser.run({ type: 'navigate', address })
      return result && result.ok === true
    }, `${baseUrl}/page.html`)
    add('外壳桥导航成功', navOk === true)
    await sleep(3000)

    // 找到页面视图（真实 WebContentsView）
    const page = app.windows().find((w) => w.url().includes('page.html'))
    if (!page) throw new Error('没找到页面视图')

    const countCandidates = () =>
      logs.join('').split('\n').filter((l) => l.includes('[password] JSONP 候选')).length

    // 逐场景触发
    const before1 = countCandidates()
    const r1 = await page.evaluate(() => window.__scriptJsonp())
    await sleep(1500)
    const after1 = countCandidates()
    add('1. script.src JSONP（7k7k 形态）能捕获',
      after1 > before1 && r1 === 'loaded', `${r1}, 候选 +${after1 - before1}`)

    const before2 = countCandidates()
    const r2 = await page.evaluate(() => window.__imgPing())
    await sleep(1500)
    const after2 = countCandidates()
    add('2. <img> 隐式 ping 能捕获', after2 > before2, `${r2}, 候选 +${after2 - before2}`)

    const before3 = countCandidates()
    await page.evaluate(() => window.__fetchJsonp())
    await sleep(1500)
    const after3 = countCandidates()
    add('3. fetch 带 query 能捕获', after3 > before3, `候选 +${after3 - before3}`)

    // 噪声：不应该新增候选
    const before4 = countCandidates()
    await page.evaluate(() => window.__noise())
    await sleep(1500)
    const after4 = countCandidates()
    add('4. **不含密码的普通请求不误报**', after4 === before4, `候选 +${after4 - before4}（应为 0）`)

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

  const text = logs.join('')
  const candidates = text.split('\n').filter((l) => l.includes('[password] JSONP 候选'))
  console.log('\n============ P1-d JSONP 捕获验收 ============')
  console.log(`[password] JSONP 候选 日志行：${candidates.length}`)
  for (const l of candidates) console.log('  ' + l.trim())

  console.log('\n验收点：')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(40)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }

  if (!candidates.length) {
    console.log('\n诊断：stderr/stdout 含 password 的行：')
    text.split('\n').filter((l) => l.toLowerCase().includes('password')).slice(0, 10)
      .forEach((l) => console.log('    ' + l.trim()))
  }

  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
