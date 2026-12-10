// 扩展登录窗口（`chrome.identity.launchWebAuthFlow` 的应用层半）验收。
//
// 走的是**真实启动路径**：探针不注册任何 handler，靠 `app/src/main/index.ts` 里
// `installExtensionAuthFlow()` 在启动时装好的那一份，所以这条用例同时是接线回归。
//
// 覆盖五件事（每一条都对应一个具体的失败方式）：
//   1. 全链路：VM 同款 DNR 规则（`urlFilter: '|' + redirect_uri` + transform 到
//      `<id>.chromiumapp.org`）+ 302 回调 → 扩展拿到带 code 的 URL；
//   2. 回调**没有**打到真实服务器（改写与拦截都发生在发请求之前）；
//   3. 来源条只写 host，不写 path/查询串（查询串里就是授权码，不能显示）；
//   4. 授权页没有 preload / Node 能力（第三方网页，不该拿到本应用任何东西）；
//   5. 用户关窗 → Chrome 同款取消文案；明文降级到非环回 → 直接中止。
const http = require('node:http')
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const CODE = 'CODE999'
const STATE = 'STATE777'

async function main() {
  const hits = []
  let port = 0
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    hits.push({ host: req.headers.host ?? '', url })
    if (url.startsWith('/landing')) {
      // 先给一个**已提交**的页面，让探针有机会量授权窗口（来源条 / 尺寸 / preload），
      // 1.2s 后再用脚本跳到 /authorize 走真实的「服务端 302」路径。
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><title>landing</title>
        <p>sign in with the probe provider</p>
        <script>setTimeout(() => { location.href = '/authorize?client_id=probe' }, 1200)</script>`)
      return
    }
    if (url.startsWith('/authorize')) {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/callback?code=${CODE}&state=${STATE}` })
      res.end('')
      return
    }
    if (url.startsWith('/static')) {
      // 停住不动的落地页：给「静态 content_scripts 会不会被注入进来」这条检查用。
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><title>static</title><p>stay here</p>')
      return
    }
    if (url.startsWith('/escape')) {
      // 非环回明文 http：授权窗口必须中止它（降级攻击面）。
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><script>location.href = "http://example.com/steal"</script>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('callback reached')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
  const origin = `http://127.0.0.1:${port}`

  const root = await mkdtemp(join(tmpdir(), 'bao-authwin-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Auth window probe',
    version: '1.0',
    manifest_version: 3,
    permissions: ['identity', 'declarativeNetRequestWithHostAccess'],
    host_permissions: ['<all_urls>'],
    // 静态 content script：用来验证它**不会**被注入到授权窗口里。
    content_scripts: [{ matches: ['<all_urls>'], js: ['cs.js'], run_at: 'document_idle' }],
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>authwin</title>')
  await writeFile(join(dir, 'cs.js'),
    "document.documentElement.dataset.baoContentScript = 'injected'")

  let browser
  try {
    browser = await launchApp()
    const report = await browser.app.evaluate(async ({ BrowserWindow, session }, { extensionPath, origin, code, state }) => {
      const out = { steps: [] }
      const step = (name, value) => out.steps.push(`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      /** @type {import('electron').BrowserWindow | undefined} */
      let page
      try {
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const redirectUri = `${origin}/callback`
      // 场景 1 从 `/landing` 起步：落地页先提交（探针要量窗口），再由页面脚本跳到
      // `/authorize`，由服务端 302 完成真正的「重定向回 redirect_uri」。
      const landingUrl = `${origin}/landing?client_id=probe`
      page = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      await page.loadURL(`chrome-extension://${extension.id}/page.html`)
      // VM 的真实形状：会话规则、只锚开头的 urlFilter、transform 到 getRedirectURL() 的 host。
      step('rule', await page.webContents.executeJavaScript(`
        (async () => {
          const redirectUri = ${JSON.stringify(redirectUri)}
          const host = chrome.identity.getRedirectURL().split('/')[2]
          await chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [99],
            addRules: [{
              id: 99,
              condition: { urlFilter: '|' + redirectUri, resourceTypes: ['main_frame', 'xmlhttprequest'] },
              action: { type: 'redirect', redirect: { transform: { host, port: '', scheme: 'https' } } }
            }]
          })
          return 'host=' + host
        })().then((v) => v, (e) => 'rej: ' + e.message)`))

      const authWindow = () => BrowserWindow.getAllWindows()
        .find((item) => item !== page && item.getTitle().startsWith('扩展登录'))
      const pageviewOf = (win) => win.contentView.children
        .map((child) => child.webContents)
        .filter((contents) => contents && !contents.isDestroyed())
        .at(-1)

      // --- 场景 1：全链路 -----------------------------------------------------
      const flow = page.webContents.executeJavaScript(`
        chrome.identity.launchWebAuthFlow({ interactive: true, url: ${JSON.stringify(landingUrl)} })
          .then((v) => 'ok:' + v, (e) => 'rej:' + e.message)`)
      // 等授权窗口出现，在它消失前把现场记下来。
      for (let attempt = 0; attempt < 100 && !authWindow(); attempt += 1) {
        await new Promise((done) => setTimeout(done, 100))
      }
      const win = authWindow()
      if (!win) {
        out.windowSeen = false
      } else {
        out.windowSeen = true
        step('windows', BrowserWindow.getAllWindows().map((item) =>
          item.isDestroyed() ? '<destroyed>' : `${item.getTitle()}|${item.getContentSize().join('x')}`))
        const safe = async (run, label) => {
          try {
            return await run()
          } catch (error) {
            return `${label} ERR ${error.message}`
          }
        }
        const [width, height] = await safe(() => win.getContentSize(), 'size')
        // 等页面真的进了 /authorize 再量——服务器把 302 推迟了 1.5s，这段窗口期就是检查时机。
        let pageUrl = ''
        for (let attempt = 0; attempt < 60; attempt += 1) {
          pageUrl = await safe(() => pageviewOf(win)?.getURL() ?? '', 'url')
          if (typeof pageUrl === 'string' && pageUrl.includes('/landing')) break
          await new Promise((done) => setTimeout(done, 25))
        }
        const view = await safe(() => pageviewOf(win), 'view')
        step('window', {
          title: await safe(() => win.getTitle(), 'title'),
          resizable: await safe(() => win.isResizable(), 'resizable'),
          destroyed: await safe(() => win.isDestroyed(), 'destroyed'),
          size: [width, height],
          bar: await safe(
            () => win.webContents.executeJavaScript('document.body.innerText.replace(/\\s+/g, " ").trim()'),
            'bar'),
          pageUrl,
          preload: typeof view === 'string' ? view : await safe(
            () => view.executeJavaScript(
              'JSON.stringify({bao: typeof window.baoBrowser, require: typeof require, process: typeof process})'),
            'preload')
        })
      }
      step('flow', await flow)
      step('paths', await page.webContents.executeJavaScript(
        `chrome.declarativeNetRequest.getSessionRules().then((rules) => rules.length)`))

      // --- 场景 2：用户关窗 = 取消 -------------------------------------------
      const cancel = page.webContents.executeJavaScript(`
        chrome.identity.launchWebAuthFlow({ interactive: true, url: ${JSON.stringify(landingUrl)} })
          .then((v) => 'ok:' + v, (e) => 'rej:' + e.message)`)
      for (let attempt = 0; attempt < 100 && !authWindow(); attempt += 1) {
        await new Promise((done) => setTimeout(done, 100))
      }
      const closing = authWindow()
      step('cancelWindowSeen', Boolean(closing))
      closing?.destroy()
      step('cancel', await cancel)

      // --- 场景 3：明文降级到非环回必须中止 -----------------------------------
      const escape = page.webContents.executeJavaScript(`
        chrome.identity.launchWebAuthFlow({ interactive: true, url: ${JSON.stringify(`${origin}/escape`)} })
          .then((v) => 'ok:' + v, (e) => 'rej:' + e.message)`)
      // 不设超时的话，万一拦截没生效这条会一直挂到窗口的 5 分钟兜底，把三分钟的探针拖成八分钟。
      const escapeResult = await Promise.race([
        escape,
        new Promise((done) => setTimeout(() => done('timeout'), 20_000))
      ])
      if (escapeResult === 'timeout') authWindow()?.destroy()
      step('escape', escapeResult)

      // --- 场景 4：静态 content script 的注入状况（已知边界，不是断言目标）---------
      // 授权窗口必须与扩展同一个 session（DNR 规则按 session 注册），而同 session 的
      // WebContents 会被已安装扩展的静态 `content_scripts` 注入。2026-12-10 实测：
      // 注入发生在**渲染进程**（`extensions/renderer/script_injection_manager.cc` 拿推送到
      // 渲染进程的脚本集合本地匹配），内核侧没有 per-WebContents 关闭点，加开关也拦不住。
      // 所以这里只**记录**现状：注入发生 = 与 Chrome 的 WebAuthFlow 一致（同 profile 开标签页）；
      // 一旦哪天内核补上真正的隔离，这里会从 `injected` 变成 `none`，需要同步改文档。
      const injected = page.webContents.executeJavaScript(`
        chrome.identity.launchWebAuthFlow({ interactive: true, url: ${JSON.stringify(`${origin}/static`)} })
          .then((v) => 'ok:' + v, (e) => 'rej:' + e.message)`)
      for (let attempt = 0; attempt < 100 && !authWindow(); attempt += 1) {
        await new Promise((done) => setTimeout(done, 50))
      }
      const staticWindow = authWindow()
      let marker = 'no-window'
      if (staticWindow) {
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const view = pageviewOf(staticWindow)
          if (view && !view.isDestroyed() && view.getURL().includes('/static')) {
            await new Promise((done) => setTimeout(done, 300))
            marker = await view.executeJavaScript(
              'document.readyState + "|" + (document.documentElement.dataset.baoContentScript ?? "none")'
            ).catch((error) => 'ERR ' + error.message)
            break
          }
          await new Promise((done) => setTimeout(done, 50))
        }
        if (!staticWindow.isDestroyed()) staticWindow.destroy()
      }
      step('contentScript', marker)
      step('contentScriptFlow', await injected)

      await page.webContents.executeJavaScript(
        `chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [99] })`).catch(() => {})
      pageSession.extensions.removeExtension(extension.id)
      out.extensionId = extension.id
      out.prefix = `https://${extension.id}.chromiumapp.org/`
      } catch (error) {
        out.error = String((error && error.stack) || error)
      }
      if (page && !page.isDestroyed()) page.destroy()
      return { ...out, code, state }
    }, { extensionPath: dir, origin, code: CODE, state: STATE })

    console.log('===AUTH-WINDOW===')
    console.log(JSON.stringify({ report, hits }, null, 2))
    console.log('===END===')

    const stepOf = (name) => {
      const line = report.steps.find((item) => item.startsWith(`${name}=`))
      return line === undefined ? undefined : line.slice(name.length + 1)
    }
    assert.match(stepOf('rule'), /^host=[a-p]{32}\.chromiumapp\.org$/, `规则没装上：${stepOf('rule')}`)
    assert.equal(report.windowSeen, true, '授权窗口没有出现')

    // 1. 全链路
    const expected = `${report.prefix}callback?code=${CODE}&state=${STATE}`
    assert.equal(stepOf('flow'), `ok:${expected}`, `全链路没把回调交回扩展：${stepOf('flow')}`)

    // 2. 回调没有打到真实服务器
    assert.equal(hits.filter((hit) => hit.url.startsWith('/callback')).length, 0,
      `服务端收到了未改写的回调：${JSON.stringify(hits)}`)

    // 3. 来源条只有 host
    const windowInfo = JSON.parse(stepOf('window'))
    assert.equal(windowInfo.resizable, false, '授权窗口必须固定尺寸')
    // Windows 的 1px DWM 边框会让内容尺寸多出 1–2px，所以给 ±2 的容差（AAP 尺寸不是重点，
    // 重点是固定、小窗，不能伪装成主窗口）。
    assert.equal(windowInfo.size[0], 480, `授权窗口宽度应为 480：${windowInfo.size}`)
    assert.ok(Math.abs(windowInfo.size[1] - 640) <= 2, `授权窗口高度应约 640：${windowInfo.size}`)
    assert.match(windowInfo.pageUrl, /\/landing/, `授权页应停在落地页：${windowInfo.pageUrl}`)
    assert.match(windowInfo.title, /^扩展登录 · Auth window probe$/, `窗口标题应带扩展名：${windowInfo.title}`)
    assert.ok(windowInfo.bar.includes(`127.0.0.1:${new URL(origin).port}`),
      `来源条没有显示 host：${windowInfo.bar}`)
    assert.ok(!windowInfo.bar.includes('authorize'), `来源条不该显示 path：${windowInfo.bar}`)
    assert.ok(!windowInfo.bar.includes('client_id'), `来源条不该显示查询串：${windowInfo.bar}`)
    assert.ok(windowInfo.bar.includes('Auth window probe'), `来源条没有显示扩展名：${windowInfo.bar}`)

    // 4. 授权页没有 preload / Node
    assert.equal(windowInfo.preload,
      JSON.stringify({ bao: 'undefined', require: 'undefined', process: 'undefined' }),
      `授权页不该有 preload 或 Node 能力：${windowInfo.preload}`)

    // 5. 取消与降级
    assert.equal(stepOf('cancelWindowSeen'), 'true', '取消场景的窗口没出现')
    assert.equal(stepOf('cancel'), 'rej:The user did not approve access.',
      `关窗应报 Chrome 同款文案：${stepOf('cancel')}`)
    assert.equal(stepOf('escape'), 'rej:The user did not approve access.',
      `明文降级到非环回必须中止：${stepOf('escape')}`)

    // 4.5 已知边界：静态 content script 仍会被注入（与 Chrome 的 WebAuthFlow 一致）。
    // 这条不是"期望的安全属性"，而是**钉住现状**：哪天内核真能隔离，这里会变成 none，
    // 届时必须连同文档一起更新，而不是让一句过期的安全承诺留在代码里。
    assert.match(stepOf('contentScript'), /^complete\|injected$/,
      `授权窗口的扩展脚本注入状况变了（现在是 ${stepOf('contentScript')}）：` +
      '要么内核真的隔离了（好事，请更新文档与注释），要么探针本身失效了。')

    console.log('扩展登录窗口验收通过：改写 / 拦截 / 来源条 / 无 preload / 取消与降级。')
  } finally {
    await browser?.close()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error('PROBE FAILED: ' + error.message)
  process.exitCode = 1
})
