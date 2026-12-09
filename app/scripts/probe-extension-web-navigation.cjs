const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp, page, startFixtureServer } = require('../tests/smoke/helpers.cjs')

async function writeExtension(root, name, permissions, hostPermissions) {
  const directory = join(root, name)
  await mkdir(directory)
  await Promise.all([
    writeFile(join(directory, 'manifest.json'), JSON.stringify({
      name, manifest_version: 3, version: '1.0',
      permissions, host_permissions: hostPermissions
    })),
    writeFile(join(directory, 'probe.html'), page('Navigation listener'))
  ])
  return directory
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-navigation-probe-'))
  let browser
  let fixture
  try {
    const paths = await Promise.all([
      writeExtension(root, 'allowed', ['webNavigation'], ['http://127.0.0.1/*']),
      writeExtension(root, 'no-host', ['webNavigation'], ['http://localhost/*']),
      writeExtension(root, 'no-api', [], ['http://127.0.0.1/*'])
    ])
    fixture = await startFixtureServer({
      '/observed-main': page('Navigation main', '<iframe src="/observed-child"></iframe>'),
      '/observed-child': page('Navigation child'),
      '/unfiltered': page('Unmatched URL'),
      '/observed-other-session': page('Other session')
    })
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { paths, url }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const windows = []
      const installed = []
      const newWindow = (targetSession) => {
        const window = new BrowserWindow({
          show: false,
          webPreferences: { session: targetSession, sandbox: true, contextIsolation: true }
        })
        windows.push(window)
        return window
      }
      try {
        const listeners = []
        for (const directory of paths) {
          const extension = await partition.extensions.loadExtension(directory)
          installed.push(extension)
          const window = newWindow(partition)
          await window.loadURL(`chrome-extension://${extension.id}/probe.html`)
          listeners.push(window.webContents)
        }
        const [allowed, noHost, noAPI] = listeners
        const setup = `(() => {
          globalThis.navigationEvents = []
          chrome.webNavigation.onCommitted.addListener(
            details => navigationEvents.push(details),
            { url: [{ pathPrefix: '/observed', schemes: ['http'] }] })
        })()`
        await allowed.executeJavaScript(setup)
        await noHost.executeJavaScript(setup)
        const page = newWindow(partition)
        await page.loadURL(url + '/observed-main')
        await allowed.executeJavaScript(`(async () => {
          const deadline = Date.now() + 3000
          while (navigationEvents.length < 2 && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 20))
        })()`)
        await page.webContents.executeJavaScript("location.hash = 'same-document'; undefined")
        await page.loadURL(url + '/unfiltered')
        await newWindow(session.fromPartition('persist:bao-other-navigation-probe'))
          .loadURL(url + '/observed-other-session')
        return {
          tabId: page.webContents.id,
          allowed: await allowed.executeJavaScript('navigationEvents'),
          noHost: await noHost.executeJavaScript('navigationEvents'),
          noAPI: await noAPI.executeJavaScript('typeof chrome.webNavigation')
        }
      } finally {
        for (const window of windows) window.destroy()
        for (const extension of installed) partition.extensions.removeExtension(extension.id)
      }
    }, { paths, url: fixture.baseUrl })
    console.log(JSON.stringify(result, null, 2))
    assert.deepEqual(result.noHost, [])
    assert.equal(result.noAPI, 'undefined')
    assert.equal(result.allowed.length, 2)
    const main = result.allowed.find(event => event.url.endsWith('/observed-main'))
    const child = result.allowed.find(event => event.url.endsWith('/observed-child'))
    assert.equal(main.tabId, result.tabId)
    assert.equal(main.frameId, 0)
    assert.equal(main.parentFrameId, -1)
    assert.equal(main.frameType, 'outermost_frame')
    assert.equal(main.documentLifecycle, 'active')
    assert.equal(child.tabId, result.tabId)
    assert.ok(child.frameId > 0)
    assert.equal(child.parentFrameId, 0)
    assert.equal(child.parentDocumentId, main.documentId)
    assert.notEqual(child.documentId, main.documentId)
    assert.equal(child.frameType, 'sub_frame')
  } finally {
    await browser?.close()
    await fixture?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
