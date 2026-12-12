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
<style>
  @keyframes bao-slide { from { transform: translateX(0) } to { transform: translateX(160px) } }
</style>
<button id="hit" onclick="this.textContent='已点击'; this.dataset.clicked='1'">点我</button>
<input id="field" type="text" value="">
<button id="disabled" disabled>禁用的按钮</button>
<div inert><button id="inertBtn">inert 里的按钮</button></div>
<button id="moving" style="animation: bao-slide 0.6s linear infinite">一直在动的按钮</button>
<iframe src="/a4-inner" style="width:420px;height:140px;border:0"></iframe>
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('A4 页面动作：观察、点击、回执与失败可分辨', async (t) => {
  const innerBody = '<button id="innerBtn">子帧按钮</button><script>document.getElementById("innerBtn").onclick=function(){this.textContent="子帧已点击"}</script>'
  const server = await startFixtureServer({ '/a4': page('A4 动作', BODY), '/a4-inner': page('内层', innerBody) })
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
  // 注意：no-effect 尚未实现（需比较动作前后状态，属第二刀），因此**不在**声明里。
  for (const code of ['not-found', 'not-visible', 'not-receiving', 'address-stale']) {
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

  /* ---------- ⑥ inert 与 stable 是**真的**判出来了，不是恒真 ---------- */
  const tryByName = async (name) => {
    const entry = observed.map.entries.find((item) => item.name === name)
    if (!entry) return { skipped: true }
    const ref = observed.refs[observed.map.entries.indexOf(entry)]
    return app.evaluate(async (_electron, payload) => {
      const result = await globalThis.__baoPageAction({
        context: { actor: 'agent', profileId: 'shared' },
        target: payload.ref,
        action: { name: 'page.click' }
      })
      return result.ok ? { receipt: result.receipt } : { error: result.code }
    }, { ref })
  }

  const inertResult = await tryByName('inert 里的按钮')
  if (!inertResult.skipped) {
    assert.ok(inertResult.receipt, `inert 元素不该被拒：${JSON.stringify(inertResult.error)}`)
    assert.equal(inertResult.receipt.effective, false, 'inert 子树里的元素不该被判成功，实际回执=' + JSON.stringify(inertResult.receipt))
    assert.equal(inertResult.receipt.failure.code, 'not-inert', '应当报 not-inert：' + JSON.stringify(inertResult.receipt.failure))
  }

  /*
   * 动画元素：**已知局限**，这里只断言回执结构完整。
   *
   * transform 动画跑在合成器上，主线程的 `DOM.getContentQuads` 未必反映它
   * （实测：间隔 20ms 连续取样能看到变化，间隔一帧 16ms 时不稳）。
   * 所以 `stable` 目前只对「改布局的动画」可靠；合成器动画要靠 CDP 的 `Animation` 域
   * （事件驱动，带 backendNodeId）才能判准——留在第二刀补。
   *
   * 本条是**回归护栏**：第二刀补上之后，这里应改成断言 not-stable。
   */
  const movingResult = await tryByName('一直在动的按钮')
  if (!movingResult.skipped) {
    assert.ok(movingResult.receipt, '动画元素不该被拒：' + JSON.stringify(movingResult.error))
    assert.equal(typeof movingResult.receipt.effective, 'boolean', '回执必须给出 effective')
    assert.ok(Array.isArray(movingResult.receipt.passedChecks), '回执必须给出通过项')
    assert.equal(movingResult.receipt.effective, false, '动画中的元素不该被判成功，实际=' + JSON.stringify(movingResult.receipt))
    assert.equal(movingResult.receipt.failure.code, 'not-stable', '应当报 not-stable，实际=' + JSON.stringify(movingResult.receipt.failure))
  }

  /* ---------- ⑦ 子帧：坐标换算到顶层后真的点到了 iframe 里面 ---------- */
  const frameEntry = observed.map.entries.find((item) => item.name === '子帧按钮')
  assert.ok(frameEntry, '地图里应当有 iframe 里的按钮')
  assert.ok(frameEntry.frameId, '子帧条目必须带 frameId（否则消费方不知道坐标系）')
  const frameRef = observed.refs[observed.map.entries.indexOf(frameEntry)]
  const frameClick = await app.evaluate(async (_electron, payload) => {
    const result = await globalThis.__baoPageAction({
      context: { actor: 'agent', profileId: 'shared' },
      target: payload.ref,
      action: { name: 'page.click' }
    })
    return result.ok ? { receipt: result.receipt } : { error: result.code }
  }, { ref: frameRef })
  assert.ok(frameClick.receipt, '子帧点击不该被拒：' + JSON.stringify(frameClick.error))
  assert.equal(frameClick.receipt.effective, true, '子帧点击应当生效：' + JSON.stringify(frameClick.receipt) + ' ref=' + JSON.stringify(frameRef) + ' entry=' + JSON.stringify({rect: frameEntry.rect, topRect: frameEntry.topRect, frameId: frameEntry.frameId}))
  if (frameClick.receipt.topRect !== undefined) {
    assert.ok(frameClick.receipt.topRect, 'topRect 应当已换算到顶层')
  }
  await waitFor(async () => {
    const text = await app.evaluate(({ webContents }, viewId) => {
      return webContents.fromId(viewId).executeJavaScript(
        'document.querySelector("iframe").contentDocument.getElementById("innerBtn").textContent'
      )
    }, tab.viewId)
    return text === '子帧已点击'
  }, { message: 'iframe 里的按钮文本应当变成「子帧已点击」' })

  /* ---------- ⑧ type 走编辑命令 + 显式聚焦：中文能一次写入 ---------- */
  const fieldEntry = observed.map.entries.find((item) => item.role === 'textbox')
  if (fieldEntry) {
    const fieldRef = observed.refs[observed.map.entries.indexOf(fieldEntry)]
    const typed = await app.evaluate(async (_electron, payload) => {
      const result = await globalThis.__baoPageAction({
        context: { actor: 'agent', profileId: 'shared' },
        target: payload.ref,
        action: { name: 'page.type', text: '中文输入测试' }
      })
      return result.ok ? { receipt: result.receipt } : { error: result.code }
    }, { ref: fieldRef })
    assert.ok(typed.receipt, '输入不该被拒：' + JSON.stringify(typed.error))
    assert.equal(typed.receipt.effective, true, '输入应当生效：' + JSON.stringify(typed.receipt))
    const value = await app.evaluate(({ webContents }, viewId) => {
      return webContents.fromId(viewId).executeJavaScript('document.getElementById("field").value')
    }, tab.viewId)
    assert.equal(value, '中文输入测试', ' 中文应当被完整写入，实际=' + JSON.stringify(value))
  }
})






