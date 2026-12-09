const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { isAbsolute, join, relative } = require('node:path')
const { launchAppAt, page, startFixtureServer, waitFor, waitForTabLabel } = require('../tests/smoke/helpers.cjs')

const matches = ['http://127.0.0.1/*', 'http://localhost/*']
const marker = 'data-bao-native-userscript'
const workerSource = `
const script = {
  id: 'bao-native-probe',
  matches: ${JSON.stringify(matches)},
  allFrames: true,
  runAt: 'document_start',
  world: 'USER_SCRIPT',
  js: [{ code: ${JSON.stringify(`globalThis.baoNativeUserScript = true;
    document.documentElement.setAttribute('${marker}', document.readyState);
    chrome.runtime.sendMessage({ fixture: 'bao-native-probe' })
      .then(reply => document.documentElement.setAttribute('${marker}-message', reply?.fixture ?? 'none'))
      .catch(error => document.documentElement.setAttribute('${marker}-message', error.message));`)} }]
}
chrome.runtime.onUserScriptMessage?.addListener((request, sender, reply) => {
  if (request.fixture === script.id && script.matches.some(pattern =>
    sender.url?.startsWith(pattern.endsWith('localhost/*') ? 'http://localhost:' : 'http://127.0.0.1:'))) {
    reply({ fixture: script.id })
  }
})
chrome.runtime.onMessage.addListener(({ register }, _sender, reply) => {
  ;(async () => {
    const api = chrome.userScripts
    const result = { api: typeof api, messageEvent: typeof chrome.runtime.onUserScriptMessage }
    if (!api) return result
    try {
      result.registeredBefore = (await api.getScripts()).map(item => item.id)
      if (register) {
        await api.configureWorld({ messaging: true })
        await api.register([script])
      }
      result.registeredAfter = (await api.getScripts()).map(item => item.id)
    } catch (error) {
      result.error = error.message
    }
    return result
  })().then(reply)
  return true
})
`

async function writeProbeExtension(extensionPath, permissions = ['userScripts']) {
  const manifest = {
    manifest_version: 3, name: 'Bao Native Userscripts Probe', version: '1.0.0',
    permissions, host_permissions: matches, background: { service_worker: 'worker.js' }
  }
  await Promise.all(Object.entries({
    'manifest.json': JSON.stringify(manifest),
    'probe.html': '<!doctype html><title>Native userscripts probe</title>',
    'worker.js': workerSource
  }).map(([file, content]) => writeFile(join(extensionPath, file), content)))
}

function readProbeFrames(app, url, childUrl) {
  return app.evaluate(async ({ webContents }, { url, childUrl, marker }) => {
    const { viewId } = globalThis.__baoEngineDiagnostics()[0].tabs[0]
    const contents = webContents.fromId(viewId)
    if (!contents || contents.isLoading() || contents.getURL() !== url) return null
    const root = contents.mainFrame
    const child = root.framesInSubtree.find((frame) => frame.url === childUrl)
    if (!child) return null
    const inspect = (frame) => frame.executeJavaScript(`({
      executedAt: document.documentElement.getAttribute(${JSON.stringify(marker)}),
      workerReply: document.documentElement.getAttribute(${JSON.stringify(marker + '-message')}),
      visibleInMainWorld: Object.hasOwn(globalThis, 'baoNativeUserScript')
    })`)
    return { main: await inspect(root), child: await inspect(child), oopif: child.processId !== root.processId }
  }, { url, childUrl, marker })
}

async function readFixturePreference(profile, preferences, extensionId) {
  const pathWithinProfile = relative(profile, preferences)
  if (pathWithinProfile.startsWith('..') || isAbsolute(pathWithinProfile)) {
    throw new Error('Preferences must be inside the temporary profile')
  }
  if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('Invalid probe extension ID')
  const prefs = JSON.parse(await readFile(preferences, 'utf8'))
  const entry = prefs.extensions?.settings?.[extensionId]
  if (!entry) throw new Error('The temporary extension has no Chromium preferences entry')
  return { prefs, entry }
}

async function setFixtureConsent(profile, preferences, extensionId, enabled) {
  const { prefs, entry } = await readFixturePreference(profile, preferences, extensionId)
  // Simulate the Chrome per-extension switch while this disposable browser is closed.
  entry.user_scripts_enabled = enabled
  await writeFile(preferences, JSON.stringify(prefs))
}

async function observe(profile, extensionPath, url, childUrl, phase, register = false) {
  const { app, shell, close } = await launchAppAt(profile)
  let result
  try {
    const browser = await app.evaluate(async ({ BrowserWindow, session }, { path, register }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const ext = await partition.extensions.loadExtension(path)
      const window = new BrowserWindow({ show: false, webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
      } })
      try {
        await window.loadURL(`chrome-extension://${ext.id}/probe.html`)
        const worker = await window.webContents.executeJavaScript(`(async () => {
          let timer
          try {
            return await Promise.race([
              chrome.runtime.sendMessage({ register: ${register} }),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Worker response timed out')), 4000) })
            ])
          } finally {
            clearTimeout(timer)
          }
        })()`)
        return { id: ext.id, storagePath: partition.getStoragePath(), worker }
      } finally {
        window.destroy()
      }
    }, { path: extensionPath, register })

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await waitForTabLabel(shell, 'Native userscript parent')
    const readFrames = () => readProbeFrames(app, url, childUrl)
    let frames = await waitFor(readFrames)
    if (browser.worker.registeredAfter?.includes('bao-native-probe')) {
      await waitFor(async () => {
        const current = await readFrames()
        if (!current) return false
        frames = current
        return Boolean(frames.main.workerReply && frames.child.workerReply)
      }, { timeout: 4000 }).catch(() => { /* Keep negative evidence if the worker never replies. */ })
    }
    result = { phase, ...browser, frames }
  } finally {
    await close()
  }
  const { entry } = await readFixturePreference(profile, join(result.storagePath, 'Preferences'), result.id)
  return { ...result, persistedConsent: entry.user_scripts_enabled ?? null }
}

async function main() {
  const expectNative = process.argv[2] === '--expect-native'
  if (process.argv.length > (expectNative ? 3 : 2)) {
    throw new Error('Usage: node scripts/probe-native-userscripts.cjs [--expect-native]')
  }
  const profile = await mkdtemp(join(tmpdir(), 'bao-native-userscripts-profile-'))
  const extensionPath = await mkdtemp(join(tmpdir(), 'bao-native-userscripts-extension-'))
  let root
  let child
  try {
    await writeProbeExtension(extensionPath)
    child = await startFixtureServer({ '/child': page('Native userscript child') })
    const childUrl = child.baseUrl.replace('127.0.0.1', 'localhost') + '/child'
    root = await startFixtureServer({
      '/root': page('Native userscript parent', `<iframe src="${childUrl}"></iframe>`)
    })
    const url = root.baseUrl + '/root'
    const baseline = await observe(profile, extensionPath, url, childUrl, 'default')
    const preferences = join(baseline.storagePath, 'Preferences')
    await setFixtureConsent(profile, preferences, baseline.id, true)
    const enabled = await observe(profile, extensionPath, url, childUrl, 'enabled', true)
    const restarted = await observe(profile, extensionPath, url, childUrl, 'restarted')
    await setFixtureConsent(profile, preferences, baseline.id, false)
    const revoked = await observe(profile, extensionPath, url, childUrl, 'revoked')
    const phases = [baseline, enabled, restarted, revoked]
    if (phases.some(({ id }) => id !== baseline.id)) throw new Error('Probe extension ID changed across restarts')
    console.log(JSON.stringify(phases.map(({ storagePath: _, id, ...phase }) => phase), null, 2))
    if (expectNative) {
      const injected = ({ executedAt, workerReply, visibleInMainWorld }) =>
        executedAt === 'loading' && workerReply === 'bao-native-probe' && visibleInMainWorld === false
      const inactive = ({ worker, frames }) =>
        worker.api === 'undefined' && !frames.main.executedAt && !frames.child.executedAt
      if (!inactive(baseline) || !inactive(revoked) ||
        ![enabled, restarted].every(({ worker, frames, persistedConsent }) =>
          persistedConsent === true && worker.registeredAfter?.includes('bao-native-probe') &&
          frames.oopif && injected(frames.main) && injected(frames.child))) {
        throw new Error('Native userscripts failed the authorization, injection, restart, or revoke checks')
      }
    }
  } finally {
    await Promise.all([root?.close(), child?.close()])
    await Promise.all([profile, extensionPath].map((path) => rm(path, { recursive: true, force: true, maxRetries: 3 })))
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { writeProbeExtension, readProbeFrames }
