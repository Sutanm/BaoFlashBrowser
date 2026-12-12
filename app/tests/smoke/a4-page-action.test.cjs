/**
 * A4 第一刀的**端到端**验证：observe → click → 断言 DOM 真的变了。
 *
 * 走的是**真实能力链路**：`__baoPageAction` → `runCapability`（策略 + 调用记录）
 * → `validateTargetRef` → `performPageAction` → 动作前检查 → `sendInputEvent`。
 *
 * 同时验证"可驱动性"：CLI 探针只读 `__baoDescribeActions()` 就能知道
 * 每个动作要什么参数、会回什么字段——这是"先能力后 UI 不会漏"的判据。
 */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('./helpers.cjs')

const BODY = `
<button id="hit" onclick="this.textContent='已点击'; this.dataset.clicked='1'">点我</button>
<input id="field" type="text" value="">
<button id="disabled" disabled>禁用的按钮</button>
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('A4 页面动作：观察、点击、回执与失败可分辨', async (t) => {
  const server = await startFixtureServer({ '/a4': page('A4 动作', BODY) })
  const launched = await launchApp()
  t.after(async () => {
    await launched.close()
    await server.close()
  })
  const { app, shell } = launched
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(server.baseUrl + '/a4')
  await address.press('Enter')
  await sleep(1500)

  const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
  assert.ok(tab, '应当能取到标签')

  /* ---------- ① 观察拿到短引用 ---------- */
  const observed = await app.evaluate(async (_electron, tabId) => {
    const result = await globalThis.__baoPageAction({
      context: { actor: 'agent', profileId: 'shared' },
      target: { tabId },
      action: { name: 'page.observe' }
    })
    return result.ok ? { observationId: result.observation.observationId, refs: result.observation.refs, map: result.observation.map } : { error: result }
  }, tab.id)
  assert.ok(observed.refs?.length > 0, '观察应当产出短引用')

  const hitEntry = observed.map.entries.find((entry) => entry.name === '点我')
  assert.ok(hitEntry, '地图里应当有"点我"这个按钮')
  const hitRef = observed.refs[observed.map.entries.indexOf(hitEntry)]

  /* ---------- ② 描述符驱动：UI 需要的字段都在 ---------- */
  const descriptors = await app.evaluate(() => globalThis.__baoDescribeActions())
  const clickDescriptor = descriptors.find((item) => item.name === 'page.click')
  assert.ok(clickDescriptor, 'page.click 必须有描述符')
  assert.equal(clickDescriptor.targetKind, 'target-ref', '点击必须吃短引用')
  assert.equal(clickDescriptor.danger, 'write')
  for (const code of ['not-found', 'not-visible', 'not-receiving', 'no-effect']) {
    const failure = clickDescriptor.failures.find((item) => item.code === code)
    assert.ok(failure, `缺少失败码 ${code}`)
    assert.ok(failure.text.length > 0, `${code} 缺文案`)
    assert.equal(typeof failure.retriable, 'boolean', `${code} 缺 retriable`)
  }

  /* ---------- ③ 点击：真的点到了 ---------- */
  const clicked = await app.evaluate(async (_electron, payload) => {
    const result = await globalThis.__baoPageAction({
      context: { actor: 'agent', profileId: 'shared' },
      target: payload.ref,
      action: { name: 'page.click' }
    })
    return result.ok ? result.receipt : { error: result }
  }, { ref: hitRef })
  assert.equal(clicked.error, undefined, `点击不该被拒：${JSON.stringify(clicked.error)}`)
  assert.equal(clicked.effective, true, `点击应当生效：${JSON.stringify(clicked)}`)
  assert.ok(clicked.passedChecks.includes('visible'), '应当记录通过了 visible')
  assert.ok(clicked.point, '回执应当带点击点')

  // DOM 真的变了（这是"点了有反应"的唯一证据）
  await waitFor(async () => {
    const text = await app.evaluate(({ webContents }, viewId) => {
      return webContents.fromId(viewId).executeJavaScript('document.getElementById("hit").textContent')
    }, tab.viewId)
    return text === '已点击'
  }, { message: '按钮文本应当变成「已点击」' })

  /* ---------- ④ 失败可分辨：失效的短引用被拒 ---------- */
  const stale = await app.evaluate(async (_electron, payload) => {
    const result = await globalThis.__baoPageAction({
      context: { actor: 'agent', profileId: 'shared' },
      target: { ...payload.ref, observationId: 'obs:does-not-exist' },
      action: { name: 'page.click' }
    })
    return result.ok ? { accepted: true } : { code: result.code }
  }, { ref: hitRef })
  assert.equal(stale.accepted, undefined, '失效的短引用不该被接受')
  assert.equal(stale.code, 'capability-denied', `失效短引用应当被拒：${JSON.stringify(stale)}`)

  /* ---------- ⑤ 禁用元素：动作层给 not-enabled，而不是静默成功 ---------- */
  const disabledEntry = observed.map.entries.find((entry) => entry.name === '禁用的按钮')
  if (disabledEntry) {
    const disabledRef = observed.refs[observed.map.entries.indexOf(disabledEntry)]
    const disabled = await app.evaluate(async (_electron, payload) => {
      const result = await globalThis.__baoPageAction({
        context: { actor: 'agent', profileId: 'shared' },
        target: payload.ref,
        action: { name: 'page.click' }
      })
      return result.ok ? { receipt: result.receipt } : { error: result }
    }, { ref: disabledRef })
    if (disabled.receipt) {
      assert.equal(disabled.receipt.effective, false, '禁用元素不该被判成功')
      assert.equal(disabled.receipt.failure.code, 'not-enabled')
    }
  }
})

