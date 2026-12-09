const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('../tests/smoke/helpers.cjs')
const { writeProbeExtension, readProbeFrames } = require('./probe-native-userscripts.cjs')

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'bao-live-userscripts-probe-'))
  let child
  let site
  let browser
  try {
    const eligible = join(directory, 'eligible')
    const ineligible = join(directory, 'ineligible')
    await Promise.all([mkdir(eligible), mkdir(ineligible)])
    await Promise.all([writeProbeExtension(eligible), writeProbeExtension(ineligible, [])])
    child = await startFixtureServer({ '/child': page('Native userscript child') })
    const childUrl = child.baseUrl.replace('127.0.0.1', 'localhost') + '/child'
    site = await startFixtureServer({
      '/root': page('Native userscript parent', `<iframe src="${childUrl}"></iframe>`)
    })
    browser = await launchApp({ args: ['--site-per-process'] })
    const { app, shell } = browser
    const setup = await app.evaluate(async ({ session }, { eligible, ineligible }) => {
      const extensions = session.fromPartition('persist:bao-next-pages').extensions
      if (typeof extensions.setUserScriptsAllowed !== 'function') throw new Error('Live authorization API is absent')
      const main = await extensions.loadExtension(eligible)
      const other = await extensions.loadExtension(ineligible)
      return {
        id: main.id,
        unexpectedGrant: extensions.setUserScriptsAllowed(other.id, true),
        unknownGrant: extensions.setUserScriptsAllowed('a'.repeat(32), true),
        temporaryGrant: session.fromPartition('bao-userscript-temporary').extensions
          .setUserScriptsAllowed(main.id, true)
      }
    }, { eligible, ineligible })
    assert.equal(setup.unexpectedGrant, false)
    assert.equal(setup.unknownGrant, false)
    assert.equal(setup.temporaryGrant, false)

    const observe = async (phase, allowed) => {
      const worker = await app.evaluate(async ({ BrowserWindow, session }, { id, allowed }) => {
        const partition = session.fromPartition('persist:bao-next-pages')
        if (allowed !== undefined && !partition.extensions.setUserScriptsAllowed(id, allowed)) {
          throw new Error('The current extension did not accept the authorization change')
        }
        const probe = new BrowserWindow({ show: false, webPreferences: {
          session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
        } })
        try {
          await probe.loadURL(`chrome-extension://${id}/probe.html`)
          return await probe.webContents.executeJavaScript(`(async () => {
            let timer
            try {
              return await Promise.race([
                chrome.runtime.sendMessage({ register: ${allowed === true} }),
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error('Worker response timed out')), 4000)
                })
              ])
            } finally {
              clearTimeout(timer)
            }
          })()`)
        } finally {
          probe.destroy()
        }
      }, { id: setup.id, allowed })
      const url = site.baseUrl + '/root?' + phase
      const address = shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(url)
      await address.press('Enter')
      await waitForTabLabel(shell, 'Native userscript parent')
      const frames = await waitFor(async () => {
        const result = await readProbeFrames(app, url, childUrl)
        if (allowed && (!result?.main.workerReply || !result.child.workerReply)) return null
        return result
      })
      return { phase, worker, frames }
    }

    const before = await observe('default')
    const enabled = await observe('enabled', true)
    const revoked = await observe('revoked', false)
    console.log(JSON.stringify({ setup, before, enabled, revoked }, null, 2))

    assert.equal(before.worker.api, 'undefined')
    assert.ok(enabled.worker.registeredAfter.includes('bao-native-probe'))
    assert.ok(enabled.frames.oopif)
    for (const frame of [enabled.frames.main, enabled.frames.child]) {
      assert.equal(frame.executedAt, 'loading')
      assert.equal(frame.workerReply, 'bao-native-probe')
      assert.equal(frame.visibleInMainWorld, false)
    }
    assert.ok(revoked.worker.api === 'undefined' ||
      (revoked.worker.error && revoked.worker.registeredAfter === undefined))
    for (const frame of [before.frames.main, before.frames.child, revoked.frames.main, revoked.frames.child]) {
      assert.equal(frame.executedAt, null)
    }
  } finally {
    await browser?.close()
    await Promise.all([site?.close(), child?.close()])
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
