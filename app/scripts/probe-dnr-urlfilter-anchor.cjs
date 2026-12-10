// 决定性实验：交接文档「302 目标不被改写」的真正原因是不是 urlFilter 的尾部 `|` 锚点。
//
// 矩阵探针（probe-dnr-redirect-matrix.cjs）已证明：302 目标**会被**改写，导航与子资源都一样。
// 那么交接文档里实验 B 的失败只剩一个可疑差异——它的 filter 写成 `|origin/callback|`，
// 而 302 目标带查询串 `/callback?code=X`。DNR 的 `|` 表示「URL 的开头或结尾」，
// 因此尾部 `|` 会让任何带查询串的 URL 都匹配不上。
//
// 三条规则、三个各自独立的 302 目标，一次性验证：
//   T1  302 → /t1?code=X    filter `|http://127.0.0.1:P/t1|`   预期不改写（尾部锚点）
//   T2  302 → /t2?code=X    filter `|http://127.0.0.1:P/t2`    预期改写  （只锚开头）
//   T3  302 → /t3           filter `|http://127.0.0.1:P/t3|`   预期改写  （对照组：无查询串）
const http = require('node:http')
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const hits = []
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    hits.push({ host: req.headers.host ?? '', url })
    const jump = { '/q1': '/t1?code=X', '/q2': '/t2?code=X', '/q3': '/t3' }[url]
    if (jump) {
      res.writeHead(302, { location: jump })
      res.end('')
      return
    }
    res.writeHead(200, {
      'content-type': url.startsWith('/q') || url.startsWith('/t') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8'
    })
    res.end(`<!doctype html><title>${url}</title>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const root = await mkdtemp(join(tmpdir(), 'bao-anchor-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'DNR anchor probe',
    version: '1.0',
    manifest_version: 3,
    permissions: ['declarativeNetRequestWithHostAccess'],
    host_permissions: ['<all_urls>'],
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>anchor</title>')

  let browser
  try {
    browser = await launchApp()
    const steps = await browser.app.evaluate(async ({ BrowserWindow, session }, { extensionPath, port }) => {
      const out = []
      const step = (name, value) => out.push(`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      const rule = (id, urlFilter) => ({
        id,
        priority: 1,
        action: { type: 'redirect', redirect: { transform: { host: 'localhost', port: String(port), scheme: 'http' } } },
        condition: { urlFilter, resourceTypes: ['main_frame'] }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        step('added', await win.webContents.executeJavaScript(`
          chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [1,2,3],
            addRules: ${JSON.stringify([
              rule(1, `|http://127.0.0.1:${port}/t1|`),
              rule(2, `|http://127.0.0.1:${port}/t2`),
              rule(3, `|http://127.0.0.1:${port}/t3|`)
            ])}
          }).then(() => 'added', (e) => 'rej: ' + e.message)`))
        for (const path of ['/q1', '/q2', '/q3']) {
          try {
            await win.loadURL(`http://127.0.0.1:${port}${path}`)
            step(path, win.webContents.getURL())
          } catch (error) {
            step(path, 'ERR ' + error.message)
          }
          await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        }
        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, { extensionPath: dir, port })

    const hostOf = (url) => hits.filter((hit) => hit.url === url).map((hit) => hit.host)
    console.log('===ANCHOR===')
    console.log(JSON.stringify({
      steps,
      hits,
      summary: { t1: hostOf('/t1?code=X'), t2: hostOf('/t2?code=X'), t3: hostOf('/t3') },
      conclusion: {
        't1_trailing_anchor_with_query': hostOf('/t1?code=X')[0] === `localhost:${port}` ? 'rewritten' : 'NOT rewritten',
        't2_leading_anchor_with_query': hostOf('/t2?code=X')[0] === `localhost:${port}` ? 'rewritten' : 'NOT rewritten',
        't3_trailing_anchor_no_query': hostOf('/t3')[0] === `localhost:${port}` ? 'rewritten' : 'NOT rewritten'
      }
    }, null, 2))
    console.log('===END===')

    // 这三条断言就是本探针的结论，也是上一轮误判的解毒剂：
    //   T1 尾部 `|` + 查询串 → 匹配不上（不改写），精确复现「实验 B」；
    //   T2 只去掉尾部 `|`   → 改写，证明 302 目标本身完全没问题；
    //   T3 尾部 `|` 无查询串 → 改写，对照说明 T1 的差异变量就是查询串。
    assert.deepEqual(hostOf('/t1?code=X'), [`127.0.0.1:${port}`],
      `尾部锚点 + 查询串本应匹配不上：${JSON.stringify(hostOf('/t1?code=X'))}`)
    assert.deepEqual(hostOf('/t2?code=X'), [`localhost:${port}`],
      `只锚开头时 302 目标本应被改写：${JSON.stringify(hostOf('/t2?code=X'))}`)
    assert.deepEqual(hostOf('/t3'), [`localhost:${port}`],
      `无查询串时尾部锚点本应命中：${JSON.stringify(hostOf('/t3'))}`)
    console.log('urlFilter 锚点语义确认：TailPip 与查询串是上一轮假阴性的全部原因。')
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
