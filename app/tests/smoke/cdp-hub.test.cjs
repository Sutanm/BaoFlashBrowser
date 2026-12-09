const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('./helpers.cjs')

test('CDP Hub shares the debugger and tracks child targets, detach, and engine changes',
  { timeout: 90_000 }, async () => {
  const childServer = await startFixtureServer({ '/child': page('CDP child') })
  const childUrl = childServer.baseUrl.replace('127.0.0.1', 'localhost') + '/child'
  const server = await startFixtureServer({
    '/root': page('CDP root', `<iframe src="${childUrl}"></iframe>
      <script>
        const workerScript = new Blob(['onmessage = () => {}'], { type: 'text/javascript' })
        window.fixtureWorker = new Worker(URL.createObjectURL(workerScript))
      </script>`),
    '/next': page('CDP next')
  })
  const { app, shell, close } = await launchApp({ args: ['--site-per-process'] })
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(server.baseUrl + '/root')
    await address.press('Enter')
    await waitForTabLabel(shell, 'CDP root')
    const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
    await app.evaluate(async (_electron, tabId) => {
      globalThis.cdpSessions = await Promise.all([
        globalThis.__baoOpenCdpSession(tabId),
        globalThis.__baoOpenCdpSession(tabId)
      ])
      globalThis.cdpNavigationCounts = [0, 0]
      await Promise.all(globalThis.cdpSessions.map((session, index) => session.watchPage((method) => {
        if (method === 'Page.frameNavigated') globalThis.cdpNavigationCounts[index]++
      })))
    }, tab.id)
    const child = await waitFor(() => app.evaluate(() =>
      globalThis.cdpSessions[0].children().find(({ type }) => type === 'iframe')), {
      message: 'CDP Hub 未自动附加跨站 iframe'
    })
    const tree = await app.evaluate((_electron, sessionId) =>
      globalThis.cdpSessions[1].getFrameTree(sessionId), child.sessionId)
    assert.equal(tree.frameTree.frame.url, childUrl)
    await waitFor(() => app.evaluate(() =>
      globalThis.cdpSessions[0].children().some(({ type }) => type === 'worker')), {
      message: 'CDP Hub 未登记测试页的 dedicated worker'
    })

    await address.fill(server.baseUrl + '/next')
    await address.press('Enter')
    await waitForTabLabel(shell, 'CDP next')
    await waitFor(() => app.evaluate(() => globalThis.cdpNavigationCounts.every((count) => count > 0)))
    await waitFor(() => app.evaluate(() => globalThis.cdpSessions[1].children().length === 0))

    const result = await app.evaluate(async ({ webContents }, { viewId, id }) => {
      const target = webContents.fromId(viewId)
      const [first, second] = globalThis.cdpSessions
      await first.close()
      const attachedAfterFirstClose = target.debugger.isAttached()
      target.debugger.detach()
      const secondError = await second.getFrameTree().then(() => null, (error) => error.code)
      const reopened = await globalThis.__baoOpenCdpSession(id)
      const newTree = await reopened.getFrameTree()
      await reopened.close()
      return { attachedAfterFirstClose, secondError, attachedAfterLastClose: target.debugger.isAttached(),
        url: newTree.frameTree.frame.url }
    }, tab)
    assert.deepEqual(result, {
      attachedAfterFirstClose: true, secondError: 'detached', attachedAfterLastClose: false,
      url: server.baseUrl + '/next'
    })

    await app.evaluate(async (_electron, id) => {
      globalThis.oldBindingSession = await globalThis.__baoOpenCdpSession(id)
    }, tab.id)
    const engine = tab.engine === 'ruffle' ? 'ppapi' : 'ruffle'
    const changed = await shell.evaluate((nextEngine) =>
      window.baoBrowser.run({ type: 'set-engine', engine: nextEngine }), engine)
    assert.equal(changed.ok, true)
    const rebound = await waitFor(() => app.evaluate((_electron, id) => {
      const current = globalThis.__baoEngineDiagnostics()[0].tabs.find((item) => item.id === id)
      return current?.viewAlive ? current : null
    }, tab.id).then((current) => current?.engine === engine && current.binding !== tab.binding ? current : null))
    assert.notEqual(rebound.viewId, tab.viewId)
    const afterSwitch = await app.evaluate(async (_electron, id) => {
      const oldError = await globalThis.oldBindingSession.getFrameTree().then(() => null, (error) => error.code)
      const newSession = await globalThis.__baoOpenCdpSession(id)
      const frameTree = await newSession.getFrameTree()
      await newSession.close()
      return { oldError, url: frameTree.frameTree.frame.url }
    }, tab.id)
    assert.deepEqual(afterSwitch, { oldError: 'binding-stale', url: server.baseUrl + '/next' })
  } finally {
    await close()
    await Promise.all([server.close(), childServer.close()])
  }
})

test('CDP Hub invalidates discarded, crashed and closed tab views and reconnects after rebuild', {
  timeout: 90_000
}, async () => {
  const server = await startFixtureServer({
    '/lifecycle': page('CDP lifecycle'),
    '/other': page('CDP other')
  })
  const { app, shell, close } = await launchApp({
    env: { BAO_DISCARD_TTL_MS: '3500', BAO_DISCARD_SWEEP_MS: '300' }
  })
  const command = (value) => shell.evaluate((input) => window.baoBrowser.run(input), value)
  const readState = () => command({ type: 'snapshot' }).then(({ state }) => state)
  const readView = (id) => app.evaluate((_electron, tabId) =>
    globalThis.__baoEngineDiagnostics()[0].tabs.find((tab) => tab.id === tabId), id)
  const openSession = (id) => app.evaluate(async (_electron, tabId) => {
    globalThis.lifecycleSession = await globalThis.__baoOpenCdpSession(tabId)
  }, id)
  const checkOldSession = () => app.evaluate(() =>
    globalThis.lifecycleSession.getFrameTree().then(() => 'live', (error) => error.code))
  const url = server.baseUrl + '/lifecycle'
  try {
    const initial = (await readState()).tabs[0]
    const internalFailure = await app.evaluate((_electron, tabId) =>
      globalThis.__baoReadTabFrameTree(tabId).then(() => 'live', (error) => error.code), initial.id)
    assert.equal(internalFailure, 'unavailable')

    await command({ type: 'navigate', address: url })
    await waitForTabLabel(shell, 'CDP lifecycle')
    const id = initial.id
    const first = await readView(id)
    await openSession(id)
    const read = await app.evaluate((_electron, tabId) => globalThis.__baoReadTabFrameTree(tabId), id)
    assert.equal(read.identity.bindingId, first.binding)
    assert.equal(read.identity.navigationId, first.navigation)
    assert.equal(read.tree.frameTree.frame.url, url)

    await command({ type: 'add' })
    await command({ type: 'navigate', address: server.baseUrl + '/other' })
    await waitForTabLabel(shell, 'CDP other')
    await waitFor(async () => (await readState()).tabs.find((tab) => tab.id === id)?.discarded)
    assert.equal(await checkOldSession(), 'binding-stale')
    assert.equal((await readView(id)).viewAlive, false)

    await command({ type: 'select', id })
    const revived = await waitFor(async () => {
      const tab = (await readState()).tabs.find((entry) => entry.id === id)
      return tab && !tab.discarded && !tab.loading && tab.title === 'CDP lifecycle' && readView(id)
    })
    assert.notEqual(revived.viewId, first.viewId)
    await openSession(id)
    await app.evaluate(({ webContents }, viewId) => {
      webContents.fromId(viewId).forcefullyCrashRenderer()
    }, revived.viewId)
    await waitFor(async () => (await readState()).tabs.find((tab) => tab.id === id)?.crashed)
    assert.equal(await checkOldSession(), 'unavailable')

    await command({ type: 'reload' })
    const rebuilt = await waitFor(async () => {
      const tab = (await readState()).tabs.find((entry) => entry.id === id)
      const view = await readView(id)
      return tab && !tab.crashed && !tab.loading && view?.viewAlive && view.viewId !== revived.viewId && view
    })
    const recovered = await app.evaluate((_electron, tabId) => globalThis.__baoReadTabFrameTree(tabId), id)
    assert.equal(recovered.identity.bindingId, rebuilt.binding)
    assert.equal(recovered.tree.frameTree.frame.url, url)
    await openSession(id)
    await command({ type: 'close', id })
    assert.equal(await checkOldSession(), 'binding-stale')
  } finally {
    await close()
    await server.close()
  }
})

test('CDP Hub observes DevTools coexistence and can reconnect after DevTools closes', {
  timeout: 90_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools opens a window and takes focus'
}, async (context) => {
  const server = await startFixtureServer({ '/devtools': page('CDP DevTools') })
  const { app, shell, close } = await launchApp()
  const url = server.baseUrl + '/devtools'
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await waitForTabLabel(shell, 'CDP DevTools')
    const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
    const capture = await app.evaluate(async ({ webContents }, { id, viewId }) => {
      const page = webContents.fromId(viewId)
      const { identity, image } = await globalThis.__baoCaptureTabPage(id)
      return { identity, size: image.getSize(), attached: page.debugger.isAttached() }
    }, tab)
    assert.equal(capture.identity.bindingId, tab.binding)
    assert.ok(capture.size.width > 0 && capture.size.height > 0)
    assert.equal(capture.attached, false)
    await app.evaluate(async ({ webContents }, { id, viewId }) => {
      globalThis.devToolsSession = await globalThis.__baoOpenCdpSession(id)
      webContents.fromId(viewId).openDevTools({ mode: 'right', activate: false })
    }, tab)
    await waitFor(() => app.evaluate(({ webContents }, viewId) =>
      webContents.fromId(viewId).isDevToolsOpened(), tab.viewId), {
      message: '页面 DevTools 未打开'
    })
    const devTools = await app.evaluate(async () =>
      globalThis.devToolsSession.getFrameTree().then(
        (tree) => ({ url: tree.frameTree.frame.url }),
        (error) => ({ error: error.code })
      ))
    if (devTools.error) assert.equal(devTools.error, 'detached')
    else assert.equal(devTools.url, url)
    context.diagnostic(devTools.error ? 'DevTools detached the Hub on this runtime' :
      'DevTools and the Hub coexisted on this runtime')
    await app.evaluate(async ({ webContents }, viewId) => {
      webContents.fromId(viewId).closeDevTools()
      await globalThis.devToolsSession.close()
    }, tab.viewId)
    await waitFor(() => app.evaluate(({ webContents }, viewId) =>
      !webContents.fromId(viewId).isDevToolsOpened(), tab.viewId))

    const finalUrl = await app.evaluate(async (_electron, id) => {
      const session = await globalThis.__baoOpenCdpSession(id)
      try {
        return (await session.getFrameTree()).frameTree.frame.url
      } finally {
        await session.close()
      }
    }, tab.id)
    assert.equal(finalUrl, url)
  } finally {
    await close()
    await server.close()
  }
})
