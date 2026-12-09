const assert = require('node:assert/strict')
const { launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('../tests/smoke/helpers.cjs')

function inSettings(app, expression) {
  return app.evaluate(({ webContents }, code) => {
    const settings = webContents.getAllWebContents().find((view) => view.getURL().startsWith('bao://settings'))
    return settings?.executeJavaScript(code)
  }, expression)
}

async function main() {
  const { app, shell, close } = await launchApp({ packaged: process.argv.includes('--packaged') })
  let fixture
  try {
    await app.evaluate(({ dialog, session }) => {
      globalThis.extensionPickerCalls = 0
      dialog.showOpenDialog = async () => {
        globalThis.extensionPickerCalls += 1
        return { canceled: true, filePaths: [] }
      }
      return session.fromPartition('persist:bao-next-pages').setProxy({
        mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1'
      })
    })
    await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
    await waitFor(() => inSettings(app, '!!document.querySelector("#extensions-title")'))
    await inSettings(app, `
      [...document.querySelectorAll('button')].find(button => button.textContent.trim() === '扩展').click()
    `)
    const toggle = 'document.querySelector("#extensions-title").closest("section").querySelector("[role=switch]")'
    await waitFor(() => inSettings(app, `!${toggle}.disabled`))
    assert.equal(await inSettings(app, `${toggle}.getAttribute("aria-checked")`), 'false')
    await waitFor(() => inSettings(app, 'document.querySelector(".extension-icon")?.naturalWidth === 48'))
    assert.equal(await inSettings(app, `(() => {
      const toggle = ${toggle}
      const row = toggle.closest('.toggle-row').getBoundingClientRect()
      const control = toggle.getBoundingClientRect()
      const icon = document.querySelector('.extension-icon').getBoundingClientRect()
      return control.left > icon.right && Math.abs(row.right - control.right) < 16 &&
        Math.abs(row.top + row.height / 2 - control.top - control.height / 2) < 1
    })()`), true)
    await inSettings(app, `${toggle}.click()`)
    await waitFor(() => inSettings(app, `${toggle}.getAttribute("aria-checked") === "true"`))
    assert.equal(await app.evaluate(() => globalThis.extensionPickerCalls), 0)

    const toolbar = shell.getByRole('button', { name: 'Violentmonkey 脚本管理' })
    await toolbar.waitFor()
    await waitFor(() => toolbar.locator('img').evaluate((icon) => icon.naturalWidth > 0))
    fixture = await startFixtureServer({ '/vm': page('Violentmonkey popup test') })
    const fixtureUrl = fixture.baseUrl + '/vm'
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(fixtureUrl)
    await address.press('Enter')
    await waitForTabLabel(shell, 'Violentmonkey popup test')
    const dashboardUrl = await openViolentmonkeySettings(app, shell, fixtureUrl, 'menu')
    assert.ok(dashboardUrl)
    assert.deepEqual(await app.evaluate(async ({ webContents }, url) => {
      const page = webContents.getAllWebContents().find(contents => contents.getURL() === url)
      return page.executeJavaScript(`({
        settingsBridge: typeof window.baoExtensionSettings,
        locale: chrome.i18n.getUILanguage(), title: chrome.i18n.getMessage('extName')
      })`)
    }, dashboardUrl), { settingsBridge: 'undefined', locale: 'zh-CN', title: '暴力猴' })

    const listUrl = dashboardUrl.replace(/#settings$/, '#scripts')
    await app.evaluate(({ webContents }, url) => {
      const view = webContents.getAllWebContents().find(contents => contents.getURL() === url)
      return view.executeJavaScript('document.querySelector(\'a[href="#scripts"]\').click()')
    }, dashboardUrl)
    for (const url of ['https://openuserjs.org/', 'https://greasyfork.org/scripts']) {
      await shell.locator('.tab').filter({ hasText: '暴力猴' }).click()
      await waitFor(() => runInExtensionPage(app, listUrl,
        '!!document.querySelector(\'a.btn-ghost[tabindex="0"] svg\')'))
      await runInExtensionPage(app, listUrl,
        'document.querySelector(\'a.btn-ghost[tabindex="0"] svg\').closest("a").click()')
      await verifyExternalLink(app, listUrl, `a[href="${url}"]`)
    }
    await shell.locator('.tab').filter({ hasText: '暴力猴' }).click()
    await runInExtensionPage(app, listUrl, 'location.hash = "#settings"; undefined')

    await toolbar.click()
    await waitFor(() => inPopup(app, `(() => {
      const reason = document.querySelector('.page-popup.noninjectable > .failure-reason')
      return reason?.textContent.includes('无法在当前页面执行用户脚本') &&
        Math.abs(innerWidth - document.body.getBoundingClientRect().width) < 2
    })()`), { timeout: 8000, message: 'Popup notice or fitted width did not render' })
    await inPopup(app, 'document.querySelector(".menu-buttons > .menu-area:last-child").click()')
    await inPopup(app, `Array.from(document.querySelectorAll('.extras-menu div'))
      .find(el => el.textContent === chrome.i18n.getMessage('popupSettings')).click()`)
    assert.equal(await inPopup(app, `(() => {
      const settings = document.querySelector('.page-popup > .settings')
      const notice = document.querySelector('.page-popup > .failure-reason')
      return settings?.getBoundingClientRect().height > 0 && getComputedStyle(notice).display === 'none'
    })()`), true)
    await inPopup(app, `Array.from(document.querySelectorAll('.settings button'))
      .find(el => el.textContent === chrome.i18n.getMessage('buttonClose')).click()`)
    await waitFor(() => inPopup(app, `!document.querySelector('.settings') &&
       getComputedStyle(document.querySelector('.failure-reason')).display !== 'none'`),
    { timeout: 5000, message: 'The page notice did not return after closing popup settings' })

    await inPopup(app, `Array.from(document.querySelectorAll('.menu-buttons [data-message]'))
      .find(el => el.dataset.message === chrome.i18n.getMessage('menuNewScript')).click()`)
    await waitFor(() => app.evaluate(async ({ webContents }) => {
      const editor = webContents.getAllWebContents().find(view => view.getURL().includes('#scripts/_new/'))
      return editor?.executeJavaScript('!!document.querySelector(".CodeMirror")')
    }), { timeout: 10000, message: 'The plus button did not open the script editor' })
    await waitFor(() => app.evaluate(({ webContents }) => !webContents.getAllWebContents()
      .some(view => view.getURL().endsWith('/popup/index.html'))))
    const editorUrl = await app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .find(view => view.getURL().includes('#scripts/_new/')).getURL())
    await verifyExternalLink(app, editorUrl, 'a[href*="your-favorite-editor"]')

    await toolbar.click()
    await waitFor(() => inPopup(app, '!!document.querySelector("footer a[href]")'))
    await inPopup(app, 'document.querySelector("footer a[href]").click()')
    await waitFor(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .some(view => view.getURL() === 'https://violentmonkey.github.io/')),
    { timeout: 10000, message: 'The popup homepage link did not open a browser tab' })

    await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
    await inSettings(app, `${toggle}.click()`)
    await waitFor(() => inSettings(app, `${toggle}.getAttribute("aria-checked") === "false"`))
    await toolbar.waitFor({ state: 'detached' })
    assert.equal(await app.evaluate(({ webContents, session }, url) => {
      const extensions = session.fromPartition('persist:bao-next-pages').extensions
      return extensions.getAllExtensions().some(({ name }) => /Violentmonkey/i.test(name)) ||
        webContents.getAllWebContents().some(contents => contents.getURL() === url)
    }, dashboardUrl), false)

    await inSettings(app, `${toggle}.click()`)
    await toolbar.click()
    await waitFor(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .some(contents => contents.getURL().endsWith('/popup/index.html'))))
    const ownerClose = await app.evaluate(async ({ BrowserWindow, webContents }) => {
      const owner = BrowserWindow.getAllWindows().find(window =>
        window.webContents.getURL().includes('/out/renderer/index.html'))
      const popup = webContents.getAllWebContents()
        .find(contents => contents.getURL().endsWith('/popup/index.html'))
      const errors = []
      const record = (error) => errors.push(error.message)
      process.on('uncaughtExceptionMonitor', record)
      // Keep the main process alive long enough to observe deferred cleanup.
      new BrowserWindow({ show: false })
      try {
        const destroyed = new Promise(resolve => popup.once('destroyed', () => resolve(true)))
        owner.destroy()
        const closed = await Promise.race([destroyed, new Promise(resolve => setTimeout(() => resolve(false), 3000))])
        return { errors, popupLeft: !closed }
      } finally {
        process.off('uncaughtExceptionMonitor', record)
      }
    })
    assert.deepEqual(ownerClose, { errors: [], popupLeft: false })
    console.log('Verified popup actions, script directory links, editor help link and owner close.')
  } finally {
    await close()
    await fixture?.close()
  }
}

function runInExtensionPage(app, url, source) {
  return app.evaluate(({ webContents }, { url, source }) => {
    const view = webContents.getAllWebContents().find(contents => contents.getURL() === url)
    return view?.executeJavaScript(source, true)
  }, { url, source })
}

async function verifyExternalLink(app, ownerUrl, selector) {
  const getLink = `document.querySelector(${JSON.stringify(selector)})`
  const url = await waitFor(() => runInExtensionPage(app, ownerUrl, `${getLink}?.href`),
    { timeout: 5000, message: `Extension link ${selector} did not render` })
  const opened = () => app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
    .some(view => view.getURL() === url), url)
  assert.equal(await opened(), false)
  await runInExtensionPage(app, ownerUrl, `${getLink}.click()`)
  await waitFor(opened, { timeout: 5000, message: `Extension link did not open ${url} in a new tab` })
  assert.equal(await runInExtensionPage(app, ownerUrl, 'location.href'), ownerUrl)
}

function inPopup(app, source) {
  return app.evaluate(({ webContents }, source) => {
    const view = webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/popup/index.html'))
    return view?.executeJavaScript(source)
  }, source)
}

async function openViolentmonkeySettings(app, shell, activeUrl, entry = 'gear') {
  const toolbar = shell.getByRole('button', { name: 'Violentmonkey 脚本管理' })
  const windowsBefore = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  await toolbar.click()
  let lastPopup
  const popup = await waitFor(async () => {
    lastPopup = await app.evaluate(async ({ BrowserWindow, webContents }) => {
    const view = webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/popup/index.html'))
    if (!view) return null
    const info = await view.executeJavaScript(`(() => {
      const label = chrome.i18n.getMessage('menuDashboard')
      const ready = Array.from(document.querySelectorAll('.menu-area')).some(el => el.dataset.message.startsWith(label))
      return { ready, locale: chrome.i18n.getUILanguage(), text: document.body.innerText }
    })()`)
      return { ...info, windows: BrowserWindow.getAllWindows().length }
    })
    return lastPopup?.ready && lastPopup
  }, { timeout: 9000 }).catch(error => {
    throw new Error(`Violentmonkey popup state: ${JSON.stringify(lastPopup)}\n${error.message}`)
  })
  assert.equal(popup.windows, windowsBefore)
  assert.equal(popup.locale, 'zh-CN')
  assert.match(popup.text, /暴力猴/)
  if (activeUrl) {
    const active = await app.evaluate(({ webContents }) => {
      const view = webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/popup/index.html'))
      return view.executeJavaScript(`chrome.tabs.query({ currentWindow: true, active: true })
        .then(tabs => tabs.map(tab => tab.url))`)
    })
    assert.deepEqual(active, [activeUrl])
  }
  if (entry === 'menu') {
    await inPopup(app, 'document.querySelector(".menu-buttons > .menu-area:last-child").click()')
    await inPopup(app, `Array.from(document.querySelectorAll('.extras-menu > div'))
      .find(el => el.textContent === chrome.i18n.getMessage('labelSettings')).click()`)
  } else {
    await inPopup(app, `Array.from(document.querySelectorAll('.menu-area[data-message]'))
      .find(el => el.dataset.message.startsWith(chrome.i18n.getMessage('menuDashboard'))).click()`)
  }
  const url = await waitFor(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
    .map(contents => contents.getURL()).find(url => url.endsWith('/options/index.html#settings'))),
  { timeout: 5000, message: `Violentmonkey settings did not open via ${entry}` })
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), windowsBefore)
  await waitFor(() => shell.locator('.tab').filter({ hasText: '暴力猴' }).count())
  return url
}

module.exports = { openViolentmonkeySettings }
if (require.main === module) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
