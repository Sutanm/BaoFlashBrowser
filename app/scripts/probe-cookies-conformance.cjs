// D1/D2/D3 三项鉴别的行为级验证。
//
// D1：不传 sameSite 时必须存成 UNSPECIFIED（回读 sameSite="unspecified"），
//     而不是被我们写成 SameSite=Lax。
// D2：未知 storeId 必须像 Chrome 一样被拒绝；getAllCookieStores 只有 "0"。
// D3：getPartitionKey 无参必须报错（Chrome 语义），给 tabId 必须返回真实
//     顶层站点；分区 cookie 回读时必须带 partitionKey。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdir, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp, page, startFixtureServer } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-d1d2d3-'))
  const dir = join(root, 'vm')
  let browser
  let server
  try {
    await mkdir(dir, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', dir], { windowsHide: true })
    server = await startFixtureServer({ '/p': page('D probe') })
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { path, origin }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const extension = await partition.extensions.loadExtension(path)
      partition.extensions.setUserScriptsAllowed?.(extension.id, true)
      const window = new BrowserWindow({ show: false, webPreferences: {
        session: partition, sandbox: true, contextIsolation: true
      } })
      try {
        await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        const surface = await window.webContents.executeJavaScript(`(async () => {
          const url = ${JSON.stringify(origin)} + '/p'
          const future = Math.floor(Date.now() / 1000) + 3600
          const out = {}
          const run = async (label, fn) => {
            try { out[label] = { ok: true, value: await fn() } }
            catch (error) { out[label] = { ok: false, error: error.message } }
          }

          // D1：不传 sameSite
          await run('setDefault', async () => {
            const c = await chrome.cookies.set({ url, name: 'd1default', value: 'v', path: '/', expirationDate: future })
            return c && c.sameSite
          })
          await run('getDefault', async () => {
            const c = await chrome.cookies.get({ url, name: 'd1default' })
            return c && c.sameSite
          })
          // D1 对照：显式 lax 仍应是 lax
          await run('setExplicitLax', async () => {
            const c = await chrome.cookies.set({ url, name: 'd1lax', value: 'v', path: '/', sameSite: 'lax', expirationDate: future })
            return c && c.sameSite
          })

          // D2：未知 storeId 必须被拒
          await run('unknownStore', async () => {
            try {
              await chrome.cookies.getAll({ url, storeId: '0-default' })
              return 'ALLOWED'
            } catch (error) { return 'rejected: ' + error.message }
          })
          await run('stores', () => chrome.cookies.getAllCookieStores())

          // D3：无参必须报错
          await run('partitionKeyNoArgs', async () => {
            try {
              const r = await chrome.cookies.getPartitionKey({})
              return 'returned: ' + JSON.stringify(r)
            } catch (error) { return 'rejected: ' + error.message }
          })
          // D3 正向：分区 cookie 的写入、隔离与精确查询
          await run('setPartitioned', async () => {
            const c = await chrome.cookies.set({
              url, name: 'd3part', value: 'p', path: '/', secure: true,
              sameSite: 'no_restriction', expirationDate: future,
              partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: true }
            })
            return c && c.partitionKey
          })
          await run('namesUnpartitioned', async () =>
            (await chrome.cookies.getAll({ url })).map(c => c.name + '|' +
              (c.partitionKey ? c.partitionKey.topLevelSite : 'unpart')))
          await run('namesWithKey', async () =>
            (await chrome.cookies.getAll({ url,
              partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: true } }))
              .map(c => c.name + '|' + (c.partitionKey ? c.partitionKey.topLevelSite : 'unpart')))
          await run('namesWithSiteOnly', async () =>
            (await chrome.cookies.getAll({ url,
              partitionKey: { topLevelSite: 'https://example.com' } })).map(c => c.name))

          return out
        })()`)
        return surface
      } finally {
        window.destroy()
        partition.extensions.removeExtension(extension.id)
      }
    }, { path: dir, origin: server.baseUrl })

    console.log(JSON.stringify(result, null, 2))

    // D1
    assert.equal(result.setDefault.ok, true, `D1 set 失败：${JSON.stringify(result.setDefault)}`)
    assert.equal(result.setDefault.value, 'unspecified',
      `D1 未传 sameSite 应存成 unspecified，实际 ${result.setDefault.value}`)
    assert.equal(result.getDefault.value, 'unspecified', 'D1 回读应为 unspecified')
    assert.equal(result.setExplicitLax.value, 'lax', 'D1 显式 lax 必须保持 lax')

    // D2
    assert.equal(result.stores.ok, true)
    assert.deepEqual(result.stores.value, [{ id: '0', tabIds: [] }])
    assert.match(result.unknownStore.value, /^rejected: /, 'D2 未知 storeId 必须被拒')
    assert.match(result.unknownStore.value, /No cookie store exists/,
      `D2 拒绝理由应与 Chrome 一致：${result.unknownStore.value}`)

    // D3
    assert.match(result.partitionKeyNoArgs.value, /^rejected: /,
      `D3 无参必须报错，实际 ${result.partitionKeyNoArgs.value}`)
    assert.match(result.partitionKeyNoArgs.value, /Either `documentId` or `tabId`/,
      `D3 报错文案应对齐 Chrome：${result.partitionKeyNoArgs.value}`)

    // D3 正向
    assert.deepEqual(result.setPartitioned.value,
      { hasCrossSiteAncestor: true, topLevelSite: 'https://example.com' },
      'D3 partitionKey 必须被真正写入而不是静默丢弃')
    assert.ok(!result.namesUnpartitioned.value.some((n) => n.startsWith('d3part')),
      `D3 未指定 partitionKey 时不得返回分区 cookie：${JSON.stringify(result.namesUnpartitioned.value)}`)
    assert.deepEqual(result.namesWithKey.value, ['d3part|https://example.com'],
      `D3 精确分区键只应命中该分区的 cookie：${JSON.stringify(result.namesWithKey.value)}`)
    assert.deepEqual(result.namesWithSiteOnly.value, ['d3part'],
      'D3 只给 topLevelSite 时应匹配该站点下任意祖先位的分区')

    console.log('D1/D2/D3 鉴别验证通过。')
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
