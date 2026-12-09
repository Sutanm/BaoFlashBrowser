const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')
const { writeProbeExtension } = require('./probe-native-userscripts.cjs')

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'bao-extension-windows-probe-'))
  let browser
  try {
    await writeProbeExtension(directory, [])
    browser = await launchApp()
    const shell = await browser.app.browserWindow(browser.shell)
    const shellId = await shell.evaluate((window) => window.id)
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { directory, shellId }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const native = partition.extensions
      const extension = await native.loadExtension(directory)
      const probe = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true } })
      const extra = new BrowserWindow({ show: false, width: 810, height: 610 })
      try {
        await probe.loadURL(`chrome-extension://${extension.id}/probe.html`)
        const query = (code) => probe.webContents.executeJavaScript(code)
        const before = await query(`(async () => ({
          windows: await chrome.windows.getAll(),
          popup: await chrome.windows.getAll({ windowTypes: ['popup'] }),
          populateError: await chrome.windows.getAll({ populate: true }).then(() => null, error => error.message)
        }))()`)
        await query(`(() => {
          globalThis.probeCreated = []
          chrome.windows.onCreated.addListener((window) => { globalThis.probeCreated.push(window) })
          return true
        })()`)
        const registered = native.registerBrowserWindow(extra.id)
        const repeated = native.registerBrowserWindow(extra.id)
        const after = await query(`(async () => ({
          windows: await new Promise(resolve => chrome.windows.getAll({ windowTypes: ['normal'] }, resolve)),
          created: globalThis.probeCreated
        }))()`)
        const extraId = extra.id
        extra.destroy()
        const closed = await query('chrome.windows.getAll()')
        return {
          shellId, probeId: probe.id, extraId, before, after, closed, registered, repeated,
          unknown: native.registerBrowserWindow(99999999)
        }
      } finally {
        if (!extra.isDestroyed()) extra.destroy()
        probe.destroy()
        native.removeExtension(extension.id)
      }
    }, { directory, shellId })
    console.log(JSON.stringify(result, null, 2))
    assert.deepEqual(result.before.windows.map(({ id }) => id), [result.shellId])
    assert.deepEqual(result.before.popup, [])
    assert.match(result.before.populateError, /does not support populate/)
    assert.equal(result.registered, true)
    assert.equal(result.repeated, true)
    assert.equal(result.unknown, false)
    assert.deepEqual(result.after.windows.map(({ id }) => id), [result.shellId, result.extraId])
    assert.deepEqual(result.after.created.map(({ id, type }) => ({ id, type })), [
      { id: result.extraId, type: 'normal' }
    ])
    assert.deepEqual(result.closed.map(({ id }) => id), [result.shellId])
  } finally {
    await browser?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
