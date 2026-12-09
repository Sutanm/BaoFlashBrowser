const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

process.env.ELECTRON_EXEC_PATH ??= resolve(__dirname, '../.runtime/win-x64/electron.exe')
process.env.BAO_SMOKE_BACKGROUND ??= '1'

const { launchAppAt, page, startFixtureServer, waitFor, waitForTabLabel } = require('../tests/smoke/helpers.cjs')
const { openViolentmonkeySettings } = require('./probe-violentmonkey-settings.cjs')

const toolbarName = 'Violentmonkey 脚本管理'
const toggle = 'document.querySelector("#extensions-title").closest("section").querySelector("[role=switch]")'
const storageScript = `// ==UserScript==
// @name        Bao acceptance storage
// @namespace   bao-acceptance
// @match       http://127.0.0.1/top*
// @match       http://localhost/child*
// @inject-into content
// @run-at      document-end
// @grant       GM_getValue
// @grant       GM_setValue
// ==/UserScript==
globalThis.baoUserscriptPrivateMarker = true
if (window === window.top) GM_setValue('visits', GM_getValue('visits', 0) + 1)
document.documentElement.dataset.vmVisits = GM_getValue('visits', 0)
`
const timingScript = `// ==UserScript==
// @name        Bao acceptance document start
// @namespace   bao-acceptance
// @match       http://127.0.0.1/top*
// @match       http://localhost/child*
// @noframes
// @run-at      document-start
// @grant       none
// ==/UserScript==
const readyState = document.readyState
const mark = () => { document.documentElement.dataset.vmStart = readyState }
if (document.documentElement) mark()
else {
  const observer = new MutationObserver(() => {
    if (!document.documentElement) return
    observer.disconnect()
    mark()
  })
  observer.observe(document, { childList: true })
}
`

function inSettings(app, expression) {
  return app.evaluate(({ webContents }, expression) => {
    const settings = webContents.getAllWebContents().find(view => view.getURL().startsWith('bao://settings'))
    return settings?.executeJavaScript(expression)
  }, expression)
}

async function openExtensionSettings({ app, shell }) {
  await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
  await waitFor(() => inSettings(app, '!!document.querySelector("#extensions-title")'))
  await inSettings(app, `[...document.querySelectorAll('button')]
    .find(button => button.textContent.trim() === '扩展').click()`)
  await waitFor(() => inSettings(app, `!${toggle}.disabled`))
}

function command(app, dashboard, cmd, data) {
  return app.evaluate(({ webContents }, { dashboard, cmd, data }) => {
    const view = webContents.getAllWebContents().find(view => view.getURL() === dashboard)
    const message = JSON.stringify({ cmd, data })
    return view.executeJavaScript(`Promise.race([
      chrome.runtime.sendMessage(${message}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Worker response timed out')), 5000))
    ])`)
  }, { dashboard, cmd, data })
}

async function restrictNetwork({ app }) {
  await app.evaluate(({ session }) => session.fromPartition('persist:bao-next-pages').setProxy({
    mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '127.0.0.1,localhost'
  }))
}

async function navigate({ shell }, url) {
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(url)
  await address.press('Enter')
  await waitForTabLabel(shell, 'VM acceptance top', { timeout: 10000 })
}

function inspectFrames({ app }, url) {
  return app.evaluate(async ({ webContents }, url) => {
    const contents = webContents.getAllWebContents().find(view => view.getURL() === url)
    if (!contents) return null
    const source = `({
      visits: document.documentElement.dataset.vmVisits ?? null,
      start: document.documentElement.dataset.vmStart ?? null,
      atInline: document.documentElement.dataset.vmAtInline,
      privateInPage: typeof globalThis.baoUserscriptPrivateMarker
    })`
    const main = contents.mainFrame
    const child = main.frames.find(frame => frame.url.endsWith('/child'))
    const blocked = main.frames.find(frame => frame.url.endsWith('/blocked'))
    if (!child || !blocked) return null
    return {
      main: await main.executeJavaScript(source),
      child: await child.executeJavaScript(source),
      blocked: await blocked.executeJavaScript(source),
      oopif: main.processId !== child.processId
    }
  }, url)
}

async function checkNavigation(browser, url, visits, early = false) {
  await navigate(browser, url)
  let last
  const facts = await waitFor(async () => {
    last = await inspectFrames(browser, url)
    return last?.main.visits === String(visits) && last?.child.visits !== null ? last : null
  }, { timeout: 6000, message: `GM storage marker did not reach ${visits} at ${url}` }).catch(error => {
    throw new Error(`${error.message}\nLast frame state: ${JSON.stringify(last)}`, { cause: error })
  })
  assert.equal(facts.oopif, true)
  assert.equal(facts.main.privateInPage, 'undefined')
  assert.equal(facts.child.privateInPage, 'undefined')
  assert.equal(facts.child.start, null)
  assert.equal(facts.blocked.visits, null)
  assert.equal(facts.blocked.start, null)
  if (early) {
    assert.equal(facts.main.start, 'loading')
    assert.equal(facts.main.atInline, 'loading')
  }
  return facts
}

function runningWorker(app, dashboard) {
  return app.evaluate(({ session }, prefix) => {
    const workers = session.fromPartition('persist:bao-next-pages').serviceWorkers.getAllRunning()
    return Object.entries(workers).find(([, worker]) => worker.scriptUrl.startsWith(prefix))?.[0]
  }, dashboard.slice(0, dashboard.indexOf('/options/')) + '/')
}

async function stopWorker(app, dashboard) {
  const versionId = await waitFor(() => runningWorker(app, dashboard))
  await app.evaluate(async ({ webContents }, { dashboard, versionId }) => {
    const view = webContents.getAllWebContents().find(view => view.getURL() === dashboard)
    view.debugger.attach('1.3')
    try {
      await view.debugger.sendCommand('ServiceWorker.enable')
      await view.debugger.sendCommand('ServiceWorker.stopWorker', { versionId })
    } finally {
      view.debugger.detach()
    }
  }, { dashboard, versionId })
  await waitFor(async () => !(await runningWorker(app, dashboard)))
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-vm-acceptance-'))
  let browser
  let top
  let child
  try {
    const markAtInline = '<script>document.documentElement.dataset.vmAtInline = document.documentElement.dataset.vmStart ?? "absent"</script>'
    child = await startFixtureServer({
      '/child': page('VM acceptance child', markAtInline),
      '/blocked': page('VM acceptance excluded', markAtInline)
    })
    const childUrl = child.baseUrl.replace('127.0.0.1', 'localhost')
    top = await startFixtureServer({
      '/top': page('VM acceptance top', markAtInline +
        `<iframe src="${childUrl}/child"></iframe><iframe src="${childUrl}/blocked"></iframe>`),
      '/idle': page('VM acceptance idle')
    })
    const url = index => top.baseUrl + '/top?' + index
    browser = await launchAppAt(root)
    await restrictNetwork(browser)
    await openExtensionSettings(browser)
    await inSettings(browser.app, `${toggle}.click()`)
    await waitFor(() => inSettings(browser.app, `${toggle}.getAttribute("aria-checked") === "true"`))
    const dashboard = await openViolentmonkeySettings(browser.app, browser.shell)
    await waitFor(async () => {
      const [, options] = await command(browser.app, dashboard, 'GetAllOptions')
      if (options.ffInject) return true
      await command(browser.app, dashboard, 'SetOptions', { ffInject: true })
      return false
    }, { timeout: 8000, message: 'Violentmonkey fast injection setting did not apply' })
    assert.equal((await command(browser.app, dashboard, 'GetInjectorError')) ?? null, null)
    for (const code of [storageScript, timingScript]) {
      const imported = await command(browser.app, dashboard, 'ParseScript', { code, config: { enabled: 1 } })
      assert.equal(imported.isNew, true)
      assert.deepEqual(imported.errors ?? [], [])
    }
    const first = await checkNavigation(browser, url(1), 1, true)

    await stopWorker(browser.app, dashboard)
    assert.equal((await command(browser.app, dashboard, 'GetData', { sizes: false })).scripts.length, 2)
    assert.ok(await waitFor(() => runningWorker(browser.app, dashboard)))
    const afterWorkerRestart = await checkNavigation(browser, url(2), 2)

    const address = browser.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(top.baseUrl + '/idle')
    await address.press('Enter')
    await waitForTabLabel(browser.shell, 'VM acceptance idle', { timeout: 10000 })
    await browser.close()
    browser = await launchAppAt(root)
    await restrictNetwork(browser)
    const restored = await openViolentmonkeySettings(browser.app, browser.shell)
    assert.equal((await command(browser.app, restored, 'GetData', { sizes: false })).scripts.length, 2)
    const afterAppRestart = await checkNavigation(browser, url(3), 3)

    const { scripts } = await command(browser.app, restored, 'GetData', { sizes: false })
    const stored = scripts.find(script => script.meta.name === 'Bao acceptance storage')
    assert.ok(stored)
    await command(browser.app, restored, 'UpdateScriptInfo', { id: stored.props.id, config: { enabled: 0 } })
    await navigate(browser, url(4))
    const afterScriptDisable = await waitFor(async () => {
      const frames = await inspectFrames(browser, url(4))
      return frames?.main.start ? frames : null
    })
    assert.equal(afterScriptDisable.main.visits, null)
    assert.equal(afterScriptDisable.child.visits, null)
    await command(browser.app, restored, 'UpdateScriptInfo', { id: stored.props.id, config: { enabled: 1 } })
    const afterScriptEnable = await checkNavigation(browser, url(5), 4)

    await openExtensionSettings(browser)
    await inSettings(browser.app, `${toggle}.click()`)
    await waitFor(() => inSettings(browser.app, `${toggle}.getAttribute("aria-checked") === "false"`))
    await browser.shell.getByRole('button', { name: toolbarName }).waitFor({ state: 'detached' })
    await navigate(browser, url(6))
    const afterDisable = await waitFor(() => inspectFrames(browser, url(6)))
    assert.equal(afterDisable.main.visits, null)
    assert.equal(afterDisable.main.start, null)
    assert.equal(afterDisable.child.visits, null)
    console.log(JSON.stringify({
      first, afterWorkerRestart, afterAppRestart, afterScriptDisable, afterScriptEnable, afterDisable
    }, null, 2))
  } finally {
    await browser?.close()
    await top?.close()
    await child?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
