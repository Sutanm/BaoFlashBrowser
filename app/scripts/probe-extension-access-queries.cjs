const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')
const { writeProbeExtension } = require('./probe-native-userscripts.cjs')

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'bao-extension-access-probe-'))
  let browser
  try {
    const defaultPath = join(directory, 'default')
    const allowedPath = join(directory, 'file-allowed')
    await Promise.all([mkdir(defaultPath), mkdir(allowedPath)])
    await Promise.all([writeProbeExtension(defaultPath, []), writeProbeExtension(allowedPath, [])])
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, paths) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const read = async (extensionPath, allowFileAccess) => {
        const extension = await partition.extensions.loadExtension(extensionPath, { allowFileAccess })
        const window = new BrowserWindow({
          show: false, webPreferences: { session: partition, contextIsolation: true, sandbox: true }
        })
        try {
          await window.loadURL(`chrome-extension://${extension.id}/probe.html`)
          return await window.webContents.executeJavaScript(`(async () => ({
            incognito: await chrome.extension.isAllowedIncognitoAccess(),
            file: await new Promise(resolve => chrome.extension.isAllowedFileSchemeAccess(resolve))
          }))()`)
        } finally {
          window.destroy()
          partition.extensions.removeExtension(extension.id)
        }
      }
      return {
        default: await read(paths.defaultPath, false),
        allowed: await read(paths.allowedPath, true)
      }
    }, { defaultPath, allowedPath })
    console.log(JSON.stringify(result, null, 2))
    assert.deepEqual(result, {
      default: { incognito: false, file: false },
      allowed: { incognito: false, file: true }
    })
  } finally {
    await browser?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
