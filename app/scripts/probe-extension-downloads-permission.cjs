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
    for (const result of results) {
      assert.equal(result.required, true)
      assert.equal(result.downloads, false)
      assert.equal(result.mixed, false)
      assert.match(result.unknown, /not a recognized permission/)
      assert.match(result.removed, /manifest/)
      assert.ok(!result.active.includes('downloads'))
      assert.equal(result.namespace, 'undefined')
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
