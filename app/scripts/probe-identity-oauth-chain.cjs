// `chrome.identity` 通用 OAuth 半的**全链路验收**：用暴力猴（VM 2.50.0 `sw.js`）的真实规则形状
// 跑一遍「假 provider 302 → DNR 把目标改写成 <id>.chromiumapp.org → 授权窗口接住 → 扩展拿到 code」。
//
// 为什么必须走 VM 的真实形状：
//   交接文档曾判定「DNR 的 redirect.transform 不作用于 302 目标」，据此认定 identity 无路可走。
//   但 VM 的规则是 `urlFilter: '|' + redirect_uri`（**只有前导 `|`**），
//   而那次实验用的是 `|.../callback|`（尾部 `|` 锚定 URL 结尾）——302 目标带 `?code=` 查询串，
//   尾部锚点自然不匹配。probe-dnr-urlfilter-anchor.cjs 已经把这一点单独钉死。
//
// 本探针分两段，避免「改写生效」和「窗口接住」互相掩盖：
//   阶段 1（只验改写）：装 VM 同款规则 + 不拦截 → 服务端必须**收不到** /callback，
//                      窗口导航以 DNS 失败收场（说明请求真的去了 chromiumapp.org）。
//   阶段 2（验全链路）：窗口在 will-redirect 拦下 chromiumapp.org → completeWebAuthFlow，
//                      扩展侧 `launchWebAuthFlow` 必须解析出带 code 的回调 URL。
const http = require('node:http')
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const CODE = 'CODE123'
const STATE = 'STATE456'

async function main() {
  const hits = []
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    hits.push({ host: req.headers.host ?? '', url })
    if (url.startsWith('/authorize')) {
      res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/callback?code=${CODE}&state=${STATE}` })
      res.end('')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('callback reached')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const root = await mkdtemp(join(tmpdir(), 'bao-oauth-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'OAuth chain probe',
    version: '1.0',
    manifest_version: 3,
    permissions: ['identity', 'declarativeNetRequestWithHostAccess'],
    host_permissions: ['<all_urls>'],
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>oauth</title>')

  let browser
  try {
    browser = await launchApp()
    const report = await browser.app.evaluate(async ({ BrowserWindow, session }, { extensionPath, port, code, state }) => {
      const out = { steps: [], intercepted: [] }
      const step = (name, value) => out.steps.push(`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const redirectUri = `http://127.0.0.1:${port}/callback`
      const authorizeUrl = `http://127.0.0.1:${port}/authorize?client_id=probe`
      const prefix = `https://${extension.id}.chromiumapp.org/`
      const page = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      await page.loadURL(`chrome-extension://${extension.id}/page.html`)

      // VM 的真实规则形状：会话规则、`urlFilter: '|' + redirect_uri`、transform 到
      // `getRedirectURL()` 的 host、port 空、scheme https。
      const added = await page.webContents.executeJavaScript(`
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
          return host
        })().then((host) => 'host=' + host, (e) => 'rej: ' + e.message)`)
      step('rule', added)
      step('prefix', prefix)

      // 阶段 1：不拦截，看请求是不是真的被改写到 chromiumapp.org。
      const loader = async (label, onRedirect) => {
        const win = new BrowserWindow({
          show: false,
          webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
        })
        const seen = { redirects: [], failed: '', loaded: '' }
        win.webContents.on('will-redirect', (event) => {
          const url = event.url
          seen.redirects.push(url)
          onRedirect?.(win, event, url)
        })
        try {
          await win.loadURL(authorizeUrl)
          seen.loaded = win.webContents.getURL()
        } catch (error) {
          seen.failed = error.message
        }
        if (!win.isDestroyed()) win.destroy()
        step(label, seen)
        return seen
      }

      const rewriteOnly = await loader('phase1', null)
      step('phase1Redirects', rewriteOnly.redirects)

      // 阶段 2：在 will-redirect 里接住 chromiumapp.org，等价于应用层授权窗口的做法。
      pageSession.extensions.setWebAuthFlowHandler((requestId, authUrl, redirectPrefix) => {
        const win = new BrowserWindow({
          show: false,
          webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
        })
        const finish = (url) => {
          out.intercepted.push({ requestId, authUrl, url })
          pageSession.extensions.completeWebAuthFlow(requestId, url)
          if (!win.isDestroyed()) win.destroy()
        }
        win.webContents.on('will-redirect', (event) => {
          if (!event.url.startsWith(redirectPrefix)) return
          event.preventDefault()
          finish(event.url)
        })
        win.webContents.on('will-navigate', (event) => {
          if (!event.url.startsWith(redirectPrefix)) return
          event.preventDefault()
          finish(event.url)
        })
        win.loadURL(authUrl).catch(() => {})
      })
      const result = await page.webContents.executeJavaScript(`
        chrome.identity.launchWebAuthFlow({ interactive: true, url: ${JSON.stringify(authorizeUrl)} })
          .then((v) => 'ok:' + v, (e) => 'rej:' + e.message)`)
      step('phase2', result)

      await page.webContents.executeJavaScript(
        `chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [99] })`).catch(() => {})
      pageSession.extensions.setWebAuthFlowHandler(null)
      if (!page.isDestroyed()) page.destroy()
      pageSession.extensions.removeExtension(extension.id)
      return { ...out, extensionId: extension.id, redirectUri, expected: prefix + `callback?code=${code}&state=${state}` }
    }, { extensionPath: dir, port, code: CODE, state: STATE })

    console.log('===OAUTH-CHAIN===')
    console.log(JSON.stringify({ report, hits }, null, 2))
    console.log('===END===')

    const step = (name) => report.steps.find((line) => line.startsWith(`${name}=`))
    const value = (name) => {
      const line = step(name)
      return line === undefined ? undefined : line.slice(name.length + 1)
    }
    assert.match(value('rule'), /^host=[a-p]{32}\.chromiumapp\.org$/,
      `VM 形状的会话规则没装上：${value('rule')}`)

    // 阶段 1：不拦截时，302 目标必须被改写到 chromiumapp.org——服务端一次都不该收到 /callback。
    const callbacks = hits.filter((hit) => hit.url.startsWith('/callback'))
    assert.equal(callbacks.length, 0,
      `服务端收到了未被改写的回调请求（说明 DNR 没作用于 302 目标）：${JSON.stringify(callbacks)}`)
    const redirects = JSON.parse(value('phase1Redirects'))
    assert.ok(redirects.some((url) => url.startsWith(report.expected.split('callback')[0])),
      `重定向链里没有出现 chromiumapp.org：${JSON.stringify(redirects)}`)
    assert.match(value('phase1').includes('failed') ? value('phase1') : '',
      /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_TUNNEL|ERR_/,
      `无拦截时窗口应因「去访问 chromiumapp.org」而失败：${value('phase1')}`)

    // 阶段 2：拦截后扩展必须拿到带 code 的回调 URL。
    assert.equal(value('phase2'), `ok:${report.expected}`,
      `全链路没把回调交回扩展：${value('phase2')}`)
    assert.equal(report.intercepted.length, 1,
      `授权窗口应恰好接住一次：${JSON.stringify(report.intercepted)}`)
    assert.equal(report.intercepted[0].url, report.expected,
      `接住的 URL 与预期不符：${report.intercepted[0].url}`)

    console.log('identity 全链路验收通过：302 → DNR 改写 → 授权窗口接住 → 扩展拿到 code。')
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
