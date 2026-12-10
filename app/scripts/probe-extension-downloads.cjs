// chrome.downloads 行为级验收。
//
// 只验证「命名空间存在」没有意义：这里走真实的下载链路——
// download() 真的发起一次 HTTP 下载、onChanged 真的随状态推进触发、
// search() 真的查得到、cancel() 真的能中断、erase() 真的从历史里移除。
const assert = require('node:assert/strict')
const http = require('node:http')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

// 一个慢速响应，保证下载在取消前仍处于 in_progress。
function startSlowServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/file.bin' || req.url === '/blocked.bin') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(64 * 1024)
        })
        let sent = 0
        const timer = setInterval(() => {
          if (sent >= 64 * 1024) {
            clearInterval(timer)
            res.end()
            return
          }
          res.write(Buffer.alloc(4096, 0x41))
          sent += 4096
        }, 200)
        res.on('close', () => clearInterval(timer))
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-downloads-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Downloads E2E',
    version: '1.0',
    manifest_version: 3,
    permissions: ['downloads'],
    background: { service_worker: 'sw.js' },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'sw.js'), `
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id || message.type !== 'download') return
      chrome.downloads.download({ url: message.url, filename: 'probe.bin' }).then(
        id => sendResponse({ id }),
        error => sendResponse({ error: error.message }))
      return true
    })
  `)
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>dl</title><body>dl</body>')

  const server = await startSlowServer()
  const port = server.address().port
  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { extensionPath, origin, downloadDir }) => {
      const out = { steps: [] }
      const pageSession = session.fromPartition('persist:bao-downloads-probe')
      const extension = await pageSession.extensions.loadExtension(extensionPath)

      // 让下载直接落到临时目录，不弹保存框。
      pageSession.on('will-download', (event, item) => {
        if (item.getURL() === `${origin}/blocked.bin`) {
          event.preventDefault()
          return
        }
        item.setSavePath(`${downloadDir}\\${item.getFilename() || 'probe.bin'}`)
      })

      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true, nodeIntegration: false }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)

        // 命名空间与方法齐全性
        out.methods = await win.webContents.executeJavaScript(
          'Object.keys(chrome.downloads).filter(k => typeof chrome.downloads[k] === "function").sort()')

        // 采集 onChanged / onCreated / onErased
        await win.webContents.executeJavaScript(`
          globalThis.__events = { created: [], changed: [], erased: [] }
          chrome.downloads.onCreated.addListener((item) => globalThis.__events.created.push(item.id))
          chrome.downloads.onChanged.addListener((delta) => globalThis.__events.changed.push(delta))
          chrome.downloads.onErased.addListener((id) => globalThis.__events.erased.push(id))
          undefined
        `)

        out.blocked = await win.webContents.executeJavaScript(
          `chrome.downloads.download({ url: ${JSON.stringify(`${origin}/blocked.bin`)} })
            .then(id => ({ id }), error => ({ error: error.message }))`)

        const started = await win.webContents.executeJavaScript(
          `chrome.runtime.sendMessage({ type: 'download', url: ${JSON.stringify(`${origin}/file.bin`)} })`)
        if (!started || started.error) throw new Error(`后台下载启动失败：${JSON.stringify(started)}`)
        const downloadId = started.id
        out.downloadId = downloadId

        // 等 onChanged 报告 in_progress
        await new Promise((resolve) => setTimeout(resolve, 1200))

        // search 必须查得到，且带 state 与字节数
        const found = await win.webContents.executeJavaScript(
          `chrome.downloads.search({ id: ${downloadId} }).then(r => r.map(i => ({ id: i.id, state: i.state, totalBytes: i.totalBytes, filename: i.filename })))`)
        out.search = found

        // 取消
        await win.webContents.executeJavaScript(`chrome.downloads.cancel(${downloadId})`)
        await new Promise((resolve) => setTimeout(resolve, 800))
        out.afterCancel = await win.webContents.executeJavaScript(
          `chrome.downloads.search({ id: ${downloadId} }).then(r => r.map(i => i.state))`)

        // 暂停/恢复对已取消项必须报错（证明参数校验真的在跑）
        out.resumeCancelled = await win.webContents.executeJavaScript(
          `chrome.downloads.resume(${downloadId}).then(() => 'ACCEPTED', (e) => 'rejected: ' + e.message)`)

        // showDefaultFolder / setShelfEnabled 在 Chrome 里是同步 undefined，
        // 不是 Promise；单独断言它们不抛异常。
        out.syncCalls = await win.webContents.executeJavaScript(`
          (() => {
            const out = {}
            try { out.showDefaultFolder = String(chrome.downloads.showDefaultFolder()) } catch (e) { out.showDefaultFolder = 'throw: ' + e.message }
            try { out.setShelfEnabled = String(chrome.downloads.setShelfEnabled(false)) } catch (e) { out.setShelfEnabled = 'throw: ' + e.message }
            return out
          })()`)

        // erase 之后 search 应为空，且 onErased 触发
        out.erased = await win.webContents.executeJavaScript(
          `chrome.downloads.erase({ id: ${downloadId} }).then(r => r)`)
        await new Promise((resolve) => setTimeout(resolve, 600))
        out.afterErase = await win.webContents.executeJavaScript(
          `chrome.downloads.search({ id: ${downloadId} }).then(r => r.length)`)
        out.events = await win.webContents.executeJavaScript('globalThis.__events')

        // 非法 id 的错误文案
        out.invalidId = await win.webContents.executeJavaScript(
          `chrome.downloads.cancel(999999).then(() => 'ACCEPTED', (e) => 'rejected: ' + e.message)`)

        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, { extensionPath: dir, origin: `http://127.0.0.1:${port}`, downloadDir: root })

    console.log(JSON.stringify(result, null, 2))

    assert.deepEqual(result.blocked, { error: 'USER_CANCELED' })
    for (const name of ['download', 'search', 'pause', 'resume', 'cancel', 'getFileIcon',
      'open', 'show', 'showDefaultFolder', 'erase', 'removeFile', 'acceptDanger',
      'setShelfEnabled', 'setUiOptions']) {
      assert.ok(result.methods.includes(name), `缺少 chrome.downloads.${name}`)
    }
    assert.ok(typeof result.downloadId === 'number' && result.downloadId > 0,
      `download() 应返回 id：${JSON.stringify(result.downloadId)}`)
    assert.equal(result.search.length, 1, `search 应查到刚发起的下载：${JSON.stringify(result.search)}`)
    assert.ok(['in_progress', 'interrupted', 'complete'].includes(result.search[0].state),
      `state 非法：${result.search[0].state}`)
    assert.ok(result.search[0].totalBytes > 0, 'totalBytes 应大于 0')
    assert.ok(result.events.created.includes(result.downloadId), 'onCreated 未触发')
    assert.ok(result.events.changed.length > 0, 'onChanged 未触发')
    assert.deepEqual(result.afterCancel, ['interrupted'],
      `取消后 state 应为 interrupted：${JSON.stringify(result.afterCancel)}`)
    assert.match(result.resumeCancelled, /^rejected: /, '对已取消项 resume 必须被拒绝')
    assert.deepEqual(result.erased, [result.downloadId], 'erase 应返回被删的 id')
    assert.equal(result.afterErase, 0, 'erase 之后 search 必须为空')
    // 注意：resume() 会为同一个 URL 新建一个下载项，所以这里只断言本次的 id
    // 出现在 onErased 里，不断言「恰好一次」。
    assert.ok(result.events.erased.includes(result.downloadId),
      `onErased 未收到本次下载 id：${JSON.stringify(result.events.erased)}`)
    assert.match(result.invalidId, /Invalid downloadId/, `非法 id 文案应对齐 Chrome：${result.invalidId}`)
    assert.equal(result.syncCalls.showDefaultFolder, 'undefined',
      `showDefaultFolder 应同步返回 undefined：${result.syncCalls.showDefaultFolder}`)
    assert.equal(result.syncCalls.setShelfEnabled, 'undefined',
      `setShelfEnabled 应同步返回 undefined：${result.syncCalls.setShelfEnabled}`)

    console.log('chrome.downloads 行为级验收通过。')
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

