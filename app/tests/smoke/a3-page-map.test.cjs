/**
 * A3 Page Map 的**端到端**验证（契约 §5.2 / H26 / H27 / H28 / H30）。
 *
 * 单测已经用假 port 验过接线与算法。这里验的是**真内核上的完整链路**：
 *
 *   页面脚本（isolated world）→ 候选 rect
 *     → 探测点（交集中心 + 视口校正）
 *     → DOM.getNodeForLocation → backendNodeId
 *     → Accessibility.getPartialAXTree(fetchRelatives:true) → 祖先链
 *     → 最近交互型祖先 → 按目标去重 → 紧凑 DSL
 *
 * 同时记录候选数 / 目标数 / 耗时 / DSL 体积——D5 的预算目前还是估的，
 * 这些数字是校准它的第一批真实数据。
 */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, startFixtureServer, waitForTabLabel } = require('./helpers.cjs')

/** 页面里刻意放几种形态：普通按钮、带内联子元素的按钮、链接、被遮挡的按钮、纯文本。 */
const BODY = `
<div id="plain">这是一段纯文本，没有交互语义。</div>
<button id="b1">普通按钮</button>
<button id="b2"><span><b>带内联子元素的按钮</b></span></button>
<a id="a1" href="#x">一个链接</a>
<div style="position:relative;height:44px;margin:12px">
  <button id="covered">被遮挡的按钮</button>
  <div style="position:absolute;inset:0;background:rgba(220,38,38,.25);z-index:9"></div>
</div>
<button id="b3" style="display:none">隐藏的按钮</button>
`

test('A3 Page Map：真内核端到端', { timeout: 180_000 }, async (context) => {
  const server = await startFixtureServer({ '/pagemap': page('Page Map', BODY) })
  const launched = await launchApp()
  const { app, shell } = launched
  context.after(async () => {
    await launched.close()
    await server.close()
  })

  // 必须走地址栏：直接对视图 loadURL 会绕开应用的标签绑定，
  // `resolveCdpPage` 随后拿不到内容（表现为 CdpHubError: unavailable）。
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(server.baseUrl + '/pagemap')
  await address.press('Enter')
  await waitForTabLabel(shell, 'Page Map')

  const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
  assert.ok(tab, '应当能取到标签')

  const result = await app.evaluate(async (_electron, tabId) =>
    globalThis.__baoObservePageMap(tabId), tab.id)

  // ---- 结构断言 ----
  assert.equal(result.map.entries.length > 0, true, '应当解析出至少一个目标')
  assert.equal(typeof result.dsl, 'string')
  assert.ok(result.dsl.length > 0, 'DSL 不应为空')

  // 短引用（A3 地址模型）：与地图等长、同序，且带完整文档身份
  assert.equal(result.refs.length, result.map.entries.length, 'refs 必须与 entries 等长')
  assert.deepEqual(
    result.refs.map((ref) => ref.targetId),
    result.map.entries.map((entry) => String(entry.target)),
    'refs 必须与 entries 同序'
  )
  for (const ref of result.refs) {
    assert.equal(ref.kind, 'ax')
    assert.equal(ref.producedBy, 'agent')
    assert.equal(ref.observationId, result.observationId)
    assert.equal(ref.tabId, result.identity.tabId)
    assert.equal(ref.bindingId, result.identity.bindingId)
    assert.equal(ref.navigationId, result.identity.navigationId)
  }

  // 每个条目必须带身份、角色、几何
  for (const entry of result.map.entries) {
    assert.equal(typeof entry.target, 'number', 'target 必须是 backendNodeId')
    assert.ok(entry.role.length > 0, '角色不应为空（空角色说明 AX 没取到）')
    assert.equal(entry.rect.length, 4)
    assert.ok(entry.collapsedFrom >= 1)
  }

  // 视觉上可见的按钮/链接应当被找到
  const names = result.map.entries.map((entry) => entry.name)
  assert.ok(
    names.some((name) => name.includes('普通按钮')),
    `应当找到「普通按钮」，实际名字: ${JSON.stringify(names)}`
  )
  assert.ok(
    names.some((name) => name.includes('带内联子元素')),
    `应当找到带内联子元素的按钮（验证命中子节点后能沿 AX 祖先链回到按钮），实际: ${JSON.stringify(names)}`
  )

  // display:none 的按钮不应出现。
  assert.ok(!names.some((name) => name.includes('隐藏')), 'display:none 的按钮不应进地图')

  // 注意：`notRendered` 在这里必然是 0——观察脚本**自带零面积预过滤**
  // （`if (r.width > 0 && r.height > 0)`），零面积元素根本不会成为候选。
  // `planProbes` 仍保留 not-rendered 分类，是为了覆盖"扫描到探测之间变成零面积"的竞态，
  // 以及将来可能接入的非脚本候选来源。这条断言把这个事实钉住，避免以后误以为预过滤丢了东西。
  assert.equal(result.map.dropped.notRendered, 0, '脚本预过滤零面积元素，notRendered 应为 0')

  // 折叠：带内联子元素的按钮内部有 span/b，候选多于目标时会出现折叠
  if (result.map.collapsed > 0) {
    assert.ok(
      result.map.entries.some((entry) => entry.collapsedFrom > 1),
      '有折叠时应当至少有一条 collapsedFrom > 1'
    )
  }

  // 几何：所有目标都应当落在视口内（探测点本来就只取视口内的）
  for (const entry of result.map.entries) {
    assert.ok(entry.rect[0] >= -50 && entry.rect[0] <= 1000, `目标 x 超出预期: ${entry.rect[0]}`)
    assert.ok(entry.rect[1] >= -50 && entry.rect[1] <= 700, `目标 y 超出预期: ${entry.rect[1]}`)
  }

  // ---- 记录真实数据（用于校准 D5 预算）----
  console.log(`[A3] 候选 ${result.stats.candidates} / 探测 ${result.stats.planned} / 目标 ${result.stats.targets}`)
  console.log(`[A3] 脚本 ${result.stats.scriptMs} ms / 探测 ${result.stats.probeMs} ms / 单次最大 ${result.stats.maxCallMs} ms`)
  console.log(`[A3] DSL ${Buffer.byteLength(result.dsl, 'utf8')} 字节 / ${result.map.entries.length} 行`)
  console.log(`[A3] 丢弃 notRendered=${result.map.dropped.notRendered} outOfViewport=${result.map.dropped.outOfViewport} probeFailed=${result.map.dropped.probeFailed} axTruncated=${result.map.dropped.axTruncated}`)
  console.log('[A3] DSL 前 5 行:\n' + result.dsl.split('\n').slice(0, 5).join('\n'))
})





