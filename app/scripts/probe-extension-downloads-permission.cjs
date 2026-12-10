const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-downloads-permission-probe-'))
  let browser
  try {
    const paths = await Promise.all(['permissions', 'optional_permissions'].map(async key => {
      const directory = join(root, key)
      await mkdir(directory)
      await Promise.all([
        writeFile(join(directory, 'manifest.json'), JSON.stringify({
          name: key, version: '1.0', manifest_version: 3,
          permissions: key === 'permissions' ? ['storage', 'downloads'] : ['storage'],
          optional_permissions: key === 'optional_permissions' ? ['downloads'] : []
        })),
        writeFile(join(directory, 'probe.html'), '<!doctype html><title>Downloads permission</title>')
      ])
      return directory
    }))
    browser = await launchApp()
    const results = await browser.app.evaluate(async ({ BrowserWindow, session }, paths) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const results = []
      for (const path of paths) {
        const extension = await partition.extensions.loadExtension(path)
        const window = new BrowserWindow({
          show: false,
          webPreferences: { session: partition, sandbox: true, contextIsolation: true }
        })
        try {
          await window.loadURL(`chrome-extension://${extension.id}/probe.html`)
          results.push(await window.webContents.executeJavaScript(`(async () => {
            const check = (...permissions) => chrome.permissions.contains({ permissions })
            const requested = { permissions: ['downloads'] }
            const captureError = async action => {
              try { return await action() } catch (error) { return error.message }
            }
            return {
              required: await check('storage'),
              downloads: await check('downloads'),
              mixed: await check('storage', 'downloads'),
              unknown: await captureError(() => check('bao-probe-invalid-permission')),
              removed: await captureError(() => chrome.permissions.remove(requested)),
              active: (await chrome.permissions.getAll()).permissions,
              namespace: typeof chrome.downloads
            }
          })()`))
        } finally {
          window.destroy()
          partition.extensions.removeExtension(extension.id)
        }
      }
      return results
    }, paths)
    console.log(JSON.stringify(results, null, 2))
    // results 的顺序与上面 ['permissions', 'optional_permissions'] 一致。
    const [asRequired, asOptional] = results

    // 声明为**必需**权限：声明即可用——namespace 存在、contains 为真、
    // 且不允许被 remove（"You cannot remove required permissions."）。
    assert.equal(asRequired.required, true)
    assert.equal(asRequired.downloads, true, '必需声明的 downloads 应当已授予')
    assert.equal(asRequired.mixed, true)
    assert.equal(asRequired.removed, 'You cannot remove required permissions.')
    assert.ok(asRequired.active.includes('downloads'), '必需声明应出现在 getAll() 里')
    assert.equal(asRequired.namespace, 'object')

    // 声明为**可选**权限：未申请前不可用——namespace 不存在、contains 为假。
    assert.equal(asOptional.required, true)
    assert.equal(asOptional.downloads, false, '未申请的可选权限不应被授予')
    assert.equal(asOptional.mixed, false)
    assert.equal(asOptional.removed, true)
    assert.ok(!asOptional.active.includes('downloads'), '未申请的可选权限不应出现在 getAll() 里')
    assert.equal(asOptional.namespace, 'undefined')

    for (const result of results) {
      assert.match(result.unknown, /not a recognized permission/)
    }
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
