// 验证 DNR 的 `redirect.transform` 在**运行时**真的生效——不只是 schema 里合法。
//
// 为什么这件事决定 identity 值不值得做：
//   暴力猴的 OAuth 回调靠一条 DNR 规则把请求 host 改写成
//   `identity.getRedirectURL()` 的 host（`<id>.chromiumapp.org`），
//   再由 launchWebAuthFlow 接住。如果 transform 只是「schema 接受、运行时忽略」，
//   那么即使把 launchWebAuthFlow 实现了，VM 的流程也接不到。
//
// 验证手法：起一个本地服务，让 DNR 把 host/port 改写成「同一个服务的另一个名字」，
// 然后断言服务端收到的 Host 头是改写后的值。这是直接证据，不依赖任何推测。
const assert = require('node:assert/strict')
const http = require('node:http')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push({ host: req.headers.host ?? '', url: req.url ?? '' })
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' })
    res.end('ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const root = await mkdtemp(join(tmpdir(), 'bao-dnr-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'DNR transform probe',
    version: '1.0',
    manifest_version: 3,
    permissions: ['declarativeNetRequestWithHostAccess'],
    host_permissions: ['<all_urls>'],
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>dnr</title>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { extensionPath, port }) => {
      const out = {}
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)

        out.dnrType = await win.webContents.executeJavaScript(
          'typeof chrome.declarativeNetRequest')

        // 改写 host + port：从 127.0.0.1:<port> 变成 localhost:<port>
        // 这正是 VM 那条规则的形状（它改的是 host，保留 path）。
        const added = await win.webContents.executeJavaScript(`
          chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [1],
            addRules: [{
              id: 1,
              priority: 1,
              action: {
                type: 'redirect',
                redirect: { transform: { host: 'localhost', port: '${port}', scheme: 'http' } }
              },
              condition: {
                urlFilter: '|http://127.0.0.1:${port}/rewrite|',
                resourceTypes: ['xmlhttprequest', 'other']
              }
            }]
          }).then(() => 'added', (e) => 'rej: ' + e.message)`)
        out.addRule = added

        // 发一个匹配的请求；若 transform 生效，服务端会看到 Host: localhost:<port>
        out.fetchMatched = await win.webContents.executeJavaScript(`
          fetch('http://127.0.0.1:${port}/rewrite').then(
            (r) => 'status:' + r.status,
            (e) => 'rej: ' + e.message)`)

        // 对照：不匹配 filter 的请求必须原样到达（证明不是「所有请求都被改写」）
        out.fetchPlain = await win.webContents.executeJavaScript(`
          fetch('http://127.0.0.1:${port}/plain').then(
            (r) => 'status:' + r.status,
            (e) => 'rej: ' + e.message)`)

        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, { extensionPath: dir, port })

    const rewritten = hits.filter((h) => h.url === '/rewrite')
    const plain = hits.filter((h) => h.url === '/plain')

    console.log(JSON.stringify({ result, hits }, null, 2))

    assert.equal(result.dnrType, 'object', 'declarativeNetRequest 命名空间必须存在')
    assert.equal(result.addRule, 'added', `动态规则添加失败：${result.addRule}`)

    assert.equal(rewritten.length, 1, `改写请求应到达 1 次：${JSON.stringify(rewritten)}`)
    assert.equal(rewritten[0].host, `localhost:${port}`,
      `redirect.transform 未改写 host：实际 Host = ${rewritten[0].host}`)

    // 对照组：不匹配的请求保留原始 host
    assert.equal(plain.length, 1, `对照请求应到达 1 次：${JSON.stringify(plain)}`)
    assert.equal(plain[0].host, `127.0.0.1:${port}`,
      `不匹配 filter 的请求不该被改写：实际 Host = ${plain[0].host}`)

    console.log('DNR redirect.transform 运行时验证通过（host 改写生效，且不误伤其他请求）。')
  } finally {
    await browser?.close()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
