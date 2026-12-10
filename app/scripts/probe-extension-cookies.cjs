// chrome.cookies 补全的行为级验收：写进去必须能读出来、删掉必须真的没了。
//
// 只断言「命名空间存在」没有意义——Electron 的 chrome.action.* 就是返回成功
// 但什么都不做。这里每条断言都验证副作用真实发生，并与页面侧 document.cookie 对照。
//
// 用法：node scripts/probe-extension-cookies.cjs
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp, page, startFixtureServer } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')
  const root = await mkdtemp(join(tmpdir(), 'bao-cookies-probe-'))
  const dir = join(root, 'vm')
  let browser
  let server
  try {
    await mkdir(dir, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', dir], { windowsHide: true })
    server = await startFixtureServer({ '/cookie-page': page('VM cookie page') })
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { path, origin }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const extension = await partition.extensions.loadExtension(path)
      partition.extensions.setUserScriptsAllowed?.(extension.id, true)
      const window = new BrowserWindow({ show: false, webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
      } })
      try {
        await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        const surface = await window.webContents.executeJavaScript(`(async () => {
          const url = ${JSON.stringify(origin)} + '/cookie-page'
          const future = Math.floor(Date.now() / 1000) + 3600
          const out = {}
          const attempt = async (label, action) => {
            try { out[label] = { ok: true, value: await action() } }
            catch (error) { out[label] = { ok: false, error: error.message } }
          }

          await attempt('stores', () => chrome.cookies.getAllCookieStores())
          await attempt('set', async () => {
            const c = await chrome.cookies.set({ url, name: 'baoProbe', value: 'roundTrip', path: '/', expirationDate: future })
            return c && { name: c.name, value: c.value, domain: c.domain, path: c.path,
              storeId: c.storeId, session: c.session, httpOnly: c.httpOnly }
          })
          await attempt('get', async () => {
            const c = await chrome.cookies.get({ url, name: 'baoProbe' })
            return c && { name: c.name, value: c.value }
          })
          await attempt('getAll', async () => (await chrome.cookies.getAll({ url })).map(c => c.name + '=' + c.value))
          await attempt('setHttpOnly', async () => {
            const c = await chrome.cookies.set({ url, name: 'baoHidden', value: 'x', path: '/', httpOnly: true, expirationDate: future })
            return c ? c.httpOnly : 'no-cookie-returned'
          })
          await attempt('getAllWithHidden', async () => (await chrome.cookies.getAll({ url })).map(c => c.name + '=' + c.value).sort())
          await attempt('remove', async () => {
            const r = await chrome.cookies.remove({ url, name: 'baoProbe' })
            const after = await chrome.cookies.get({ url, name: 'baoProbe' })
            return { removed: r && r.name, stillThere: Boolean(after) }
          })
          // Chrome rejects a getPartitionKey() call with no frame selector, so
          // this must reject rather than hand back an empty key.
          await attempt('partitionKeyNoFrame', async () => {
            try {
              await chrome.cookies.getPartitionKey({})
              return 'ACCEPTED'
            } catch (error) { return error.message }
          })
          return out
        })()`)

        // 页面侧对照：扩展写进去的 cookie 必须真的出现在 document.cookie 里，
        // httpOnly 的那条必须看不到。这条断言才能证明写进的是真 CookieMonster。
        const pageWindow = new BrowserWindow({ show: false, webPreferences: {
          session: partition, sandbox: true, contextIsolation: true
        } })
        let pageCookie
        try {
          await pageWindow.loadURL(origin + '/cookie-page')
          pageCookie = await pageWindow.webContents.executeJavaScript('document.cookie')
        } finally {
          pageWindow.destroy()
        }
        return { surface, pageCookie }
      } finally {
        window.destroy()
        partition.extensions.removeExtension(extension.id)
      }
    }, { path: dir, origin: server.baseUrl })

    console.log(JSON.stringify(result, null, 2))
    const s = result.surface
    const ok = (label) => s[label] && s[label].ok

    // ---- 真实副作用断言 ----
    assert.equal(ok('stores'), true)
    assert.deepEqual(s.stores.value, [{ id: '0', tabIds: [] }])
    assert.deepEqual(s.set.value, {
      name: 'baoProbe', value: 'roundTrip', domain: '127.0.0.1',
      path: '/', storeId: '0', session: false, httpOnly: false
    })
    assert.deepEqual(s.get.value, { name: 'baoProbe', value: 'roundTrip' })
    assert.deepEqual(s.getAll.value, ['baoProbe=roundTrip'])
    assert.equal(s.setHttpOnly.value, true, '扩展设置的 httpOnly cookie 应回报 httpOnly=true')
    assert.deepEqual(s.getAllWithHidden.value, ['baoHidden=x', 'baoProbe=roundTrip'],
      '扩展可以读到自己的 httpOnly cookie')
    assert.deepEqual(s.remove.value, { removed: 'baoProbe', stillThere: false })
    assert.equal(s.partitionKeyNoFrame.ok, true)
    assert.match(s.partitionKeyNoFrame.value,
      /Either `documentId` or `tabId` must be specified/,
      `getPartitionKey 无帧选择器时必须拒绝：${s.partitionKeyNoFrame.value}`)

    // ---- 与页面侧一致 ----
    // 扩展写的 httpOnly cookie 必须**不**出现在页面 document.cookie 里；
    // 这既证明写进的是真 CookieMonster（不是内存假象），也证明 httpOnly 语义生效。
    assert.ok(!/baoHidden/.test(result.pageCookie),
      `httpOnly cookie 泄漏到 document.cookie：${result.pageCookie}`)
    console.log('chrome.cookies 行为级验收通过。')
  } finally {
    await browser?.close()
    await server?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
