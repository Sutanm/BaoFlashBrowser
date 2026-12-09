const { mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('../tests/smoke/helpers.cjs')

const manifest = {
  manifest_version: 3,
  name: 'Bao Userscript Platform Probe',
  version: '1.0.0',
  permissions: ['storage', 'scripting', 'userScripts'],
  host_permissions: ['http://127.0.0.1/*', 'http://localhost/*'],
  background: { service_worker: 'worker.js' },
  content_scripts: [{
    matches: ['http://127.0.0.1/*', 'http://localhost/*'],
    js: ['content.js'],
    all_frames: true,
    run_at: 'document_start'
  }]
}

function inspectFrames(app, childUrl) {
  return app.evaluate(async ({ webContents }, url) => {
    const tab = globalThis.__baoEngineDiagnostics()[0].tabs[0]
    const contents = webContents.fromId(tab.viewId)
    if (contents.isLoading()) return null
    const main = contents.mainFrame
    const child = main.framesInSubtree.find((frame) => frame.url === url)
    if (!child) return null
    const inspect = (frame) => frame.executeJavaScript(`({
      contentScriptAt: document.documentElement.getAttribute('data-bao-probe-content'),
      dynamicScriptAt: document.documentElement.getAttribute('data-bao-probe-dynamic'),
      isolatedGlobalVisible: Object.hasOwn(globalThis, 'baoProbeIsolated')
    })`)
    return {
      main: await inspect(main),
      child: { ...await inspect(child), separateProcess: child.processId !== main.processId }
    }
  }, childUrl)
}

async function main() {
  const sources = await mkdtemp(join(tmpdir(), 'bao-userscript-probe-'))
  let child
  let site
  let browser
  try {
    await Promise.all(Object.entries({
      'manifest.json': JSON.stringify(manifest),
      'probe.html': '<!doctype html><title>Userscript platform probe</title>',
      'worker.js': `
        chrome.runtime.onMessage.addListener((_, __, reply) => {
          const api = chrome.userScripts
          reply({ userScripts: typeof api, register: typeof api?.register })
        })
      `,
      'content.js': `
        globalThis.baoProbeIsolated = true
        document.documentElement.setAttribute('data-bao-probe-content', document.readyState)
      `,
      'dynamic.js': `
        document.documentElement.setAttribute('data-bao-probe-dynamic', document.readyState)
      `
    }).map(([name, contents]) => writeFile(join(sources, name), contents)))

    child = await startFixtureServer({ '/child': page('Userscript probe child') })
    const childUrl = child.baseUrl.replace('127.0.0.1', 'localhost') + '/child'
    site = await startFixtureServer({
      '/parent': page('Userscript probe parent', `<iframe src="${childUrl}"></iframe>`)
    })
    browser = await launchApp({ args: ['--site-per-process'] })
    const { app, shell } = browser
    const extension = await app.evaluate(async ({ session }, path) => {
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(path)
      return { id: extension.id }
    }, sources)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(site.baseUrl + '/parent')
    await address.press('Enter')
    await waitForTabLabel(shell, 'Userscript probe parent')
    const beforeUnload = await waitFor(() => inspectFrames(app, childUrl))
    const result = await app.evaluate(async ({ BrowserWindow, session }, id) => {
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const probe = new BrowserWindow({ show: false, webPreferences: { session: pageSession } })
      try {
        await probe.loadURL(`chrome-extension://${id}/probe.html`)
        const extensionContext = await probe.webContents.executeJavaScript(`(async () => {
          const api = chrome.userScripts
          const result = { userScripts: typeof api, register: typeof api?.register }
          try {
            await chrome.scripting.registerContentScripts([{
              id: 'bao-probe-dynamic',
              matches: ['http://127.0.0.1/*', 'http://localhost/*'],
              js: ['dynamic.js'],
              runAt: 'document_start',
              allFrames: true
            }])
            result.dynamicRegistration = (await chrome.scripting.getRegisteredContentScripts())
              .some(({ id }) => id === 'bao-probe-dynamic')
          } catch (error) {
            result.dynamicRegistrationError = error.message
          }
          let timer
          try {
            const worker = await Promise.race([
              chrome.runtime.sendMessage({ probe: true }),
              new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2500) })
            ])
            return { ...result, worker }
          } catch (error) {
            return { ...result, workerError: error.message }
          } finally {
            clearTimeout(timer)
          }
        })()`)
        return { versions: { electron: process.versions.electron, chromium: process.versions.chrome },
          extensionContext }
      } finally {
        if (!probe.isDestroyed()) probe.destroy()
      }
    }, extension.id)
    let afterRegistration = null
    if (result.extensionContext.dynamicRegistration) {
      await shell.evaluate(() => window.baoBrowser.run({ type: 'reload' }))
      afterRegistration = await waitFor(async () => {
        const frames = await inspectFrames(app, childUrl)
        return frames?.main.dynamicScriptAt && frames.child.dynamicScriptAt ? frames : null
      })
    }
    await app.evaluate(({ session }, id) =>
      session.fromPartition('persist:bao-next-pages').extensions.removeExtension(id), extension.id)
    await shell.evaluate(() => window.baoBrowser.run({ type: 'reload' }))
    const afterUnload = await waitFor(async () => {
      const frames = await inspectFrames(app, childUrl)
      return frames && !frames.main.contentScriptAt && !frames.child.contentScriptAt &&
        !frames.main.dynamicScriptAt && !frames.child.dynamicScriptAt ? frames : null
    })
    console.log(JSON.stringify({ ...result, beforeUnload, afterRegistration, afterUnload }, null, 2))
  } finally {
    await browser?.close()
    await Promise.all([site?.close(), child?.close()])
    await rm(sources, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
