// DNR `redirect.transform` 的四种场景矩阵：定位「302 目标不改写」到底是
// 「重定向目标不匹配」还是「导航请求根本不经过 DNR」。
//
// 全是同一套规则形状（transform host → localhost），只换匹配的 path 与资源类型：
//   A xhr200      fetch 直接命中        （已知通过，基线）
//   B xhr302target fetch 经 302 到达目标（重定向目标 + 子资源）
//   C nav200      导航直接命中          （导航是否也走 DNR）
//   D nav302target 导航经 302 到达目标  （交接文档里的失败场景）
//
// 判定标准只有一个：本地服务器收到的 Host 头。direct → 未改写；localhost → 已改写。
const assert = require('node:assert/strict')
const http = require('node:http')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const hits = []
  const server = http.createServer((req, res) => {
    const host = req.headers.host ?? ''
    const url = req.url ?? ''
    hits.push({ host, url })
    if (url === '/xhr302' || url === '/nav302') {
      res.writeHead(302, { location: url.replace('302', '302target') })
      res.end('')
      return
    }
    res.writeHead(200, {
      'content-type': url.startsWith('/nav') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      'access-control-allow-origin': '*'
    })
    res.end(url.startsWith('/nav') ? `<!doctype html><title>${url}</title>` : 'ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const root = await mkdtemp(join(tmpdir(), 'bao-dnrm-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'DNR matrix probe',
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
      const out = { steps: [] }
      const step = (name, value) => { out.steps.push(`${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`) }
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      const transform = (path, resourceType) => ({
        id: null,
        priority: 1,
        action: { type: 'redirect', redirect: { transform: { host: 'localhost', port: String(port), scheme: 'http' } } },
        condition: { urlFilter: `|http://127.0.0.1:${port}${path}|`, resourceTypes: [resourceType] }
      })
      const rules = [
        { ...transform('/xhr200', 'xmlhttprequest'), id: 1 },
        { ...transform('/xhr302target', 'xmlhttprequest'), id: 2 },
        { ...transform('/nav200', 'main_frame'), id: 3 },
        { ...transform('/nav302target', 'main_frame'), id: 4 }
      ]
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        step('extId', extension.id)
        step('dnrType', await win.webContents.executeJavaScript('typeof chrome.declarativeNetRequest'))
        step('added', await win.webContents.executeJavaScript(`
          chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [1,2,3,4], addRules: ${JSON.stringify(rules)}
          }).then(() => 'added', (e) => 'rej: ' + e.message)`))

        // A / B：子资源
        step('xhr200', await win.webContents.executeJavaScript(`
          fetch('http://127.0.0.1:${port}/xhr200').then(
            (r) => 'status:' + r.status, (e) => 'rej: ' + e.message)`))
        step('xhr302', await win.webContents.executeJavaScript(`
          fetch('http://127.0.0.1:${port}/xhr302').then(
            (r) => 'status:' + r.status, (e) => 'rej: ' + e.message)`))

        // C / D：导航（同一个窗口，每次导航后回到扩展页，避免规则跟着页面走）
        const nav = async (name, path) => {
          try {
            await win.loadURL(`http://127.0.0.1:${port}${path}`)
            step(name, win.webContents.getURL())
          } catch (error) {
            step(name, 'ERR ' + error.message)
          }
        }
        await nav('nav200', '/nav200')
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        await nav('nav302', '/nav302')
        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, { extensionPath: dir, port })

    const got = (path) => hits.filter((hit) => hit.url === path)
    const report = {
      steps: result.steps,
      hits,
      summary: {
        xhr200: got('/xhr200').map((h) => h.host),
        xhr302target: got('/xhr302target').map((h) => h.host),
        nav200: got('/nav200').map((h) => h.host),
        nav302target: got('/nav302target').map((h) => h.host)
      }
    }
    console.log('===MATRIX===')
    console.log(JSON.stringify(report, null, 2))
    console.log('===END===')
    assert.equal(result.steps.includes('added=added'), true, `规则添加失败：${result.steps.join(' | ')}`)
    // 四象限都必须被改写：Host 变成 localhost:<port>。这是本探针的全部意义——
    // 「302 目标不改写」正是上一轮交接文档的核心误判（真因见 probe-dnr-urlfilter-anchor）。
    for (const [name, hosts] of Object.entries(report.summary)) {
      assert.deepEqual(hosts, [`localhost:${port}`],
        `${name} 没有被改写（期望 Host=localhost:${port}）：${JSON.stringify(hosts)}`)
    }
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
