const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp, page, startFixtureServer, waitForTabLabel } = require('../tests/smoke/helpers.cjs')

const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'
const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const mode = process.argv[2] ?? 'official'
const injectionOptions = {
  'official-ready': {},
  'official-fast': { ffInject: true },
  'official-sync': { xhrInject: true },
  'official-fast-no-session-hook': { ffInject: true }
}
const modes = ['official', ...Object.keys(injectionOptions),
  'regular-profile', 'startup-check', 'downloads-diagnostic']
const script = `// ==UserScript==
// @name         Bao local compatibility probe
// @namespace    bao-next-probe
// @version      1.0.0
// @match        http://127.0.0.1/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
const stateAtStart = document.readyState
const mark = () => document.documentElement.setAttribute('data-bao-vm-probe', stateAtStart)
if (document.documentElement) {
  mark()
} else {
  const observer = new MutationObserver(() => {
    if (!document.documentElement) return
    observer.disconnect()
    mark()
  })
  observer.observe(document, { childList: true })
}
`

async function main() {
  if (!modes.includes(mode) || process.argv.length > 3) {
    throw new Error(`Usage: node scripts/probe-violentmonkey.cjs [${modes.join('|')}]`)
  }
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')

  const directory = await mkdtemp(join(tmpdir(), 'bao-violentmonkey-probe-'))
  let server
  let browser
  try {
    execFileSync('tar.exe', ['-xf', archive, '-C', directory], { windowsHide: true })
    if (!mode.startsWith('official')) {
      const workerPath = join(directory, 'sw.js')
      let worker = await readFile(workerPath, 'utf8')
      if (mode === 'downloads-diagnostic') {
        // Model an unavailable optional permission in this temporary copy.
        worker = replaceOnce(worker, 'Pi.contains({permissions:["downloads"]}).then(Ni)',
          'Promise.resolve(false).then(Ni)')
      } else {
        // This temporary probe uses a regular persistent session. Missing private access stays denied.
        worker = replaceOnce(worker, 'O.extension.isAllowedIncognitoAccess()',
          '(O.extension.isAllowedIncognitoAccess?.() ?? Promise.resolve(false))')
      }
      if (mode === 'startup-check') {
        // Only skip the optional window sample used to derive platform information.
        worker = replaceOnce(worker, 'Dt.getAll()]).then', '(Dt?.getAll?.() ?? [])]).then')
      }
      await writeFile(workerPath, worker, 'utf8')
    }
    server = await startFixtureServer({
      '/fixture': page('Violentmonkey fixture', `<script>
        document.documentElement.dataset.baoVmAtInline =
          document.documentElement.dataset.baoVmProbe ?? 'absent'
      </script>`)
    })
    browser = await launchApp()
    const { app, shell } = browser
    const result = await app.evaluate(async ({ BrowserWindow, session }, {
      directory, script, injectionOptions, removeSessionHook
    }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      // Keep external requests off the network without installing a session
      // webRequest listener, which would interfere with extension events.
      await partition.setProxy({
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:1',
        proxyBypassRules: '127.0.0.1,localhost'
      })
      if (removeSessionHook) partition.webRequest.onBeforeSendHeaders(null)
      const workerMessages = []
      partition.serviceWorkers.on('console-message', (_event, detail) => {
        if (workerMessages.length < 15) workerMessages.push(detail.message)
      })
      const extension = await partition.extensions.loadExtension(directory)
      const userScriptsAllowed =
        partition.extensions.setUserScriptsAllowed?.(extension.id, true) ?? false
      const window = new BrowserWindow({ show: false, webPreferences: { session: partition,
        sandbox: true, contextIsolation: true, nodeIntegration: false } })
      try {
        await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        const options = await window.webContents.executeJavaScript(`(async () => {
          const send = (cmd, data) => Promise.race([
            chrome.runtime.sendMessage({ cmd, data }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Worker response timed out')), 4000))
          ])
          const ask = async (cmd, data) => {
            try {
              const result = await send(cmd, data)
              return { replied: result != null, keys: Object.keys(result ?? {}), error: result?.error }
            } catch (error) {
              return { replied: false, error: error.message }
            }
          }
          const capabilities = {
            userScripts: typeof chrome.userScripts,
            offscreen: typeof chrome.offscreen?.createDocument,
            webNavigation: typeof chrome.webNavigation?.onCommitted?.addListener,
            listWindows: typeof chrome.windows?.getAll,
            notificationsClicked: typeof chrome.notifications?.onClicked?.addListener,
            incognitoAccessCheck: typeof chrome.extension?.isAllowedIncognitoAccess,
            fileAccessCheck: typeof chrome.extension?.isAllowedFileSchemeAccess,
            incognitoAllowed: await chrome.extension?.isAllowedIncognitoAccess?.(),
            fileAccessAllowed: await chrome.extension?.isAllowedFileSchemeAccess?.()
          }
          const dashboard = await ask('GetData', { sizes: false })
          let injectorError
          if (${JSON.stringify(Boolean(injectionOptions))}) {
            await ask('SetOptions', ${JSON.stringify(injectionOptions ?? {})})
            injectorError = await send('GetInjectorError') ?? null
          }
          const vmOptions = dashboard.replied ? (await send('GetAllOptions'))?.[1] : undefined
          const importResult = await ask('ParseScript', { code: ${JSON.stringify(script)}, config: { enabled: 1 } })
          const registered = await chrome.userScripts?.getScripts()
          return {
            capabilities, dashboard, importResult, title: document.title,
            injectionOptions: vmOptions && {
              fast: vmOptions.ffInject, synchronous: vmOptions.xhrInject
            },
            injectorError,
            registered: registered?.map(({ id, runAt }) => ({ id, runAt }))
          }
        })()`)
        const workers = Object.values(partition.serviceWorkers.getAllRunning())
          .filter(({ scriptUrl }) => scriptUrl?.startsWith(`chrome-extension://${extension.id}/`))
          .map(({ scriptUrl }) => new URL(scriptUrl).pathname)
        return {
          extension: { id: extension.id, version: extension.version },
          userScriptsAllowed, options, workers, workerMessages
        }
      } finally {
        window.destroy()
      }
    }, {
      directory, script, injectionOptions: injectionOptions[mode],
      removeSessionHook: mode === 'official-fast-no-session-hook'
    })

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(server.baseUrl + '/fixture')
    await address.press('Enter')
    await waitForTabLabel(shell, 'Violentmonkey fixture')
    const readFixture = async (reload) => app.evaluate(async ({ webContents }, reload) => {
      const { viewId } = globalThis.__baoEngineDiagnostics()[0].tabs[0]
      const contents = webContents.fromId(viewId)
      if (reload) {
        await new Promise((resolve, reject) => {
          const finished = () => {
            clearTimeout(timeout)
            resolve()
          }
          const timeout = setTimeout(() => {
            contents.removeListener('did-finish-load', finished)
            reject(new Error('Fixture reload timed out'))
          }, 5000)
          contents.once('did-finish-load', finished)
          contents.reload()
        })
      }
      return contents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 3000
        let readyState
        do {
          readyState = document.documentElement.getAttribute('data-bao-vm-probe')
          if (readyState !== null) break
          await new Promise(resolve => setTimeout(resolve, 30))
        } while (Date.now() < deadline)
        const atInline = document.documentElement.getAttribute('data-bao-vm-at-inline')
        return { readyState, atInline }
      })()`)
    }, reload)
    const firstNavigation = await readFixture(false)
    const reload = result.options.importResult.replied ? await readFixture(true) : null
    console.log(JSON.stringify({
      mode, ...result, localFixture: firstNavigation.readyState,
      timing: { firstNavigation, reload }
    }, null, 2))
  } finally {
    await browser?.close()
    await server?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

function replaceOnce(source, from, to) {
  if (source.split(from).length !== 2) throw new Error(`Expected exactly one worker call: ${from}`)
  return source.replace(from, to)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
