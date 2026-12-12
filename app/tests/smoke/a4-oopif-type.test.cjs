/**
 * OOPIF 键盘输入：端到端验证（A4 §10.16）。
 *
 * 为什么这条值得单独一个 smoke：它是**唯一**被证明可行的跨站点 iframe 输入通道，
 * 而且失败方式是"静默的"——回执说成功、文字没进去。所以必须有断言盯住
 * "文字真的落进去了"，不能只看 `effective: true`。
 *
 * fixture：外层在 `127.0.0.1`，内层用 `localhost`（host 不同 ⇒ 真 OOPIF）。
 * 跨源读不到内层 DOM，所以内层在 `input` 事件里 `postMessage` 把值传回外层。
 */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, startFixtureServer } = require('./helpers.cjs')

const INNER = [
  '<!doctype html><meta charset="utf-8"><body style="margin:0">',
  '<input id="f" type="text" value="" style="margin:40px 0 0 40px;width:240px">',
  '<script>',
  'document.getElementById("f").addEventListener("input", function () {',
  '  parent.postMessage("typed:" + this.value, "*")',
  '})',
  '</script>',
  '</body>'
].join('\n')

const outer = (port) => [
  '<!doctype html><meta charset="utf-8"><body style="margin:0">',
  '<button id="ob">主帧按钮</button>',
  '<script>',
  'window.addEventListener("message", function (e) {',
  '  var data = String(e.data)',
  '  if (data.indexOf("typed:") === 0) window.__oopifTyped = data.slice(6)',
  '})',
  '</script>',
  '<iframe src="http://localhost:' + port + '/inner" style="width:520px;height:220px;border:0"></iframe>',
  '</body>'
].join('\n')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('OOPIF 键盘：文字真的落进跨站点 iframe 的输入框', async (t) => {
  const inner = await startFixtureServer({ '/inner': INNER })
  const port = Number(new URL(inner.baseUrl).port)
  const outerServer = await startFixtureServer({ '/outer': outer(port) })
  const launched = await launchApp()
  t.after(async () => {
    await launched.close()
    await inner.close()
    await outerServer.close()
  })
  const { app, shell } = launched
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(outerServer.baseUrl + '/outer')
  await address.press('Enter')
  await sleep(2500)

  const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])

  const result = await app.evaluate(async (_electron, tabId) => {
    const session = await globalThis.__baoOpenCdpSession(tabId)
    const children = session.children().length
    await session.close()
    if (children === 0) return { oopif: false }

    const observed = await globalThis.__baoPageAction({
      context: { actor: 'agent', profileId: 'shared' },
      target: { tabId },
      action: { name: 'page.observe' }
    })
    if (!observed.ok) return { observeFailed: observed.code }
    const map = observed.observation.map
    const refs = observed.observation.refs
    const index = map.entries.findIndex((entry) => entry.frameId !== undefined)
    if (index < 0) return { noSubframe: true }

    const typed = await globalThis.__baoPageAction({
      context: { actor: 'agent', profileId: 'shared' },
      target: refs[index],
      action: { name: 'page.type', text: 'hello-oopif' }
    })

    const contents = _electron.webContents.getAllWebContents().find((wc) => wc.getURL().includes('/outer'))
    let innerValue = null
    for (let i = 0; i < 20 && innerValue === null; i++) {
      innerValue = await contents.executeJavaScript('window.__oopifTyped || null')
      if (innerValue === null) await new Promise((r) => setTimeout(r, 50))
    }
    return { oopif: true, ok: typed.ok, receipt: typed.ok ? typed.receipt : { code: typed.code }, innerValue }
  }, tab.id)

  assert.equal(result.oopif, true, '内层应当被隔离成 OOPIF（localhost vs 127.0.0.1）')
  assert.ok(result.receipt, '输入不该被拒：' + JSON.stringify(result.observeFailed || result.noSubframe))
  assert.equal(result.receipt.effective, true, '输入应当生效：' + JSON.stringify(result.receipt))
  assert.equal(result.receipt.skippedChecks.includes('receives-events'), true, 'OOPIF 的遮挡判定应如实跳过')
  // **关键断言**：不是看 effective，而是看内层真的收到了文本。
  assert.equal(result.innerValue, 'hello-oopif', '文字必须真的落进 iframe 的输入框，实际=' + JSON.stringify(result.innerValue))
})
