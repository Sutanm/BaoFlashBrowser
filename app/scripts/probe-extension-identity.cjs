// chrome.identity.getRedirectURL 验收。
//
// 核心断言是**同步**：`getRedirectURL()` 必须立刻返回字符串，因为暴力猴
// （以及绝大多数 OAuth 扩展）都是 `.getRedirectURL().split('/')[2]` 这样用。
// 退化成 Promise 会让它们抛 TypeError，所以这里显式检查 `instanceof Promise`。
//
// 两个上下文都要跑：MV3 扩展的代码主要在 Service Worker 里执行，只在扩展页
// 通过不代表 VM 能用。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-identity-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Identity E2E',
    version: '1.0',
    manifest_version: 3,
    permissions: ['identity'],
    background: { service_worker: 'sw.js' },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'sw.js'), `
    globalThis.__probe = () => {
      try {
        const url = chrome.identity.getRedirectURL('fromSW')
        return {
          ok: true,
          url,
          isPromise: url instanceof Promise,
          host: chrome.identity.getRedirectURL().split('/')[2],
          keys: Object.keys(chrome.identity).sort().join(',')
        }
      } catch (e) {
        return { ok: false, error: String(e) }
      }
    }
    chrome.runtime.onMessage.addListener((_m, _s, reply) => { reply(globalThis.__probe()) })
  `)
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>identity</title>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, extensionPath) => {
      const out = {}
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        const evalJs = (code) => win.webContents.executeJavaScript(code)

        out.extensionId = extension.id
        out.namespace = await evalJs('typeof chrome.identity')
        out.keys = await evalJs('Object.keys(chrome.identity).sort().join(",")')

        // 扩展页上下文
        out.pagePlain = await evalJs('chrome.identity.getRedirectURL()')
        out.pageIsPromise = await evalJs(
          'chrome.identity.getRedirectURL() instanceof Promise')
        out.pagePath = await evalJs('chrome.identity.getRedirectURL("cb")')
        out.pageSlashQuery = await evalJs(
          'chrome.identity.getRedirectURL("/a?b=1")')
        out.pageHost = await evalJs(
          'chrome.identity.getRedirectURL().split("/")[2]')

        // Service Worker 上下文（MV3 的主要执行环境）
        out.serviceWorker = await evalJs(
          'new Promise((res) => chrome.runtime.sendMessage({ping:1}, (r) => res(r ?? null)))')

        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, dir)

    console.log(JSON.stringify(result, null, 2))

    const id = result.extensionId
    const base = `https://${id}.chromiumapp.org`

    assert.equal(result.namespace, 'object', 'chrome.identity 必须存在')
    assert.equal(result.keys, 'getRedirectURL,launchWebAuthFlow',
      `只应声明已实现的这两个函数：${result.keys}`)

    assert.equal(result.pagePlain, `${base}/`, '默认路径应为 /')
    assert.equal(result.pageIsPromise, false,
      'getRedirectURL 必须同步返回字符串，不能是 Promise')
    assert.equal(result.pagePath, `${base}/cb`, '路径缺少前导 / 时应自动补上')
    assert.equal(result.pageSlashQuery, `${base}/a?b=1`, '应保留查询串')
    assert.equal(result.pageHost, `${id}.chromiumapp.org`,
      'split("/")[2] 必须拿到 host（VM 就是这么用的）')

    const sw = result.serviceWorker
    assert.ok(sw && sw.ok, `Service Worker 里调用失败：${JSON.stringify(sw)}`)
    assert.equal(sw.isPromise, false, 'Service Worker 里同样必须同步')
    assert.equal(sw.url, `${base}/fromSW`, 'Service Worker 里的 URL 不对')
    assert.equal(sw.host, `${id}.chromiumapp.org`,
      'Service Worker 里 split("/")[2] 必须拿到 host')
    assert.equal(sw.keys, 'getRedirectURL,launchWebAuthFlow',
      'Service Worker 里的 API 面应一致')

    console.log('chrome.identity.getRedirectURL 验收通过（扩展页 + Service Worker，均同步）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
