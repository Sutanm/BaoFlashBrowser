const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function writeExtension(root, name, permitted) {
  const path = join(root, name)
  await mkdir(path)
  await Promise.all([
    writeFile(join(path, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name,
      version: '1.0',
      permissions: permitted ? ['notifications'] : []
    })),
    writeFile(join(path, 'probe.html'), '<!doctype html><title>Notifications probe</title>'),
    writeFile(join(path, 'icon.png'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQDT8AAAGxAS3ILdGIAAAAAElFTkSuQmCC',
      'base64'
    ))
  ])
  return path
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-notifications-probe-'))
  let browser
  try {
    const paths = await Promise.all([
      writeExtension(root, 'Notifications A', true),
      writeExtension(root, 'Notifications B', true),
      writeExtension(root, 'Notifications denied', false)
    ])
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, paths) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const extensions = []
      const windows = []
      try {
        for (const path of paths) {
          const extension = await partition.extensions.loadExtension(path)
          extensions.push(extension)
          const window = new BrowserWindow({
            show: false,
            webPreferences: { session: partition, contextIsolation: true, sandbox: true }
          })
          windows.push(window)
          await window.loadURL(`chrome-extension://${extension.id}/probe.html`)
        }
        const [first, second, denied] = windows.map(window =>
          source => window.webContents.executeJavaScript(source))
        for (const run of [first, second]) {
          await run(`(() => {
            globalThis.notificationCloseEvents = []
            chrome.notifications.onClosed.addListener((...args) => notificationCloseEvents.push(args))
          })()`)
        }
        const options = JSON.stringify({
          type: 'basic', title: 'BaoFlash compatibility probe', message: 'Local test',
          silent: true, iconUrl: '/icon.png'
        })
        const firstId = await first(`chrome.notifications.create('shared', ${options})`)
        const secondId = await second(`new Promise((resolve, reject) => {
          chrome.notifications.create('shared', ${options}, id => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
            else resolve(id)
          })
        })`)
        const sameIdReplacement = await first(`chrome.notifications.create('shared', ${options})`)
        const beforeClear = await first('notificationCloseEvents')
        const firstCleared = await first("chrome.notifications.clear('shared')")
        const waitForClose = `(async () => {
          const deadline = Date.now() + 3000
          while (!notificationCloseEvents.length && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20))
          }
          return notificationCloseEvents
        })()`
        const firstEvents = await first(waitForClose)
        const secondBeforeClear = await second('notificationCloseEvents')
        const secondCleared = await second(`new Promise(resolve =>
          chrome.notifications.clear('shared', resolve))`)
        const secondEvents = await second(waitForClose)
        const alreadyCleared = await first("chrome.notifications.clear('shared')")
        const generated = await first(`(async () => {
          const id = await chrome.notifications.create(${options})
          return { id, cleared: await chrome.notifications.clear(id) }
        })()`)
        const unsupported = await first(`(async () => {
          try {
            await chrome.notifications.create({ ...${options}, type: 'list' })
            return null
          } catch (error) {
            return error.message
          }
        })()`)
        return {
          firstId, secondId, sameIdReplacement, beforeClear,
          firstCleared, secondCleared, alreadyCleared,
          firstEvents, secondBeforeClear, secondEvents, generated, unsupported,
          denied: await denied('typeof chrome.notifications'),
          clickedListener: await first('typeof chrome.notifications.onClicked.addListener')
        }
      } finally {
        for (const window of windows) window.destroy()
        for (const extension of extensions) partition.extensions.removeExtension(extension.id)
      }
    }, paths)
    console.log(JSON.stringify(result, null, 2))
    assert.deepEqual(result.firstEvents, [['shared', false]])
    assert.deepEqual(result.secondBeforeClear, [])
    assert.deepEqual(result.secondEvents, [['shared', false]])
    assert.equal(result.firstId, 'shared')
    assert.equal(result.secondId, 'shared')
    assert.equal(result.sameIdReplacement, 'shared')
    assert.deepEqual(result.beforeClear, [])
    assert.equal(result.firstCleared, true)
    assert.equal(result.secondCleared, true)
    assert.equal(result.alreadyCleared, false)
    assert.match(result.generated.id, /^[0-9a-f-]{36}$/)
    assert.equal(result.generated.cleared, true)
    assert.match(result.unsupported, /Only basic notifications/)
    assert.equal(result.denied, 'undefined')
    assert.equal(result.clickedListener, 'function')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
