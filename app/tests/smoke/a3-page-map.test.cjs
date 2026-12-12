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
const { writeFile, readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { test } = require('node:test')
const { launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('./helpers.cjs')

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

async function verifyKernelCommands(app, tab) {
  const probes = await app.evaluate(async ({ webContents }, tab) => {
    const session = await globalThis.__baoOpenCdpSession(tab.id)
    const view = webContents.fromId(tab.viewId)
    const [x, y] = await view.executeJavaScript(`(() => {
      const r = document.querySelector('button').getBoundingClientRect();
      return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
    })()`)
    const checks = []
    const probe = async (name, fallback, check) => {
      try {
        const value = await check()
        checks.push({ name, available: Boolean(value), fallback })
        return value
      } catch {
        checks.push({ name, available: false, fallback })
      }
    }
    try {
      await probe('DOMSnapshot.captureSnapshot', '缺失布局、遮挡和 surface 证据，停止 Page Map 验收', async () => {
        const data = await session.send('DOMSnapshot.captureSnapshot', {
          computedStyles: ['opacity'], includePaintOrder: true
        })
        const layout = data.documents[0]?.layout
        return layout?.bounds?.length > 0 && layout?.paintOrders?.length > 0 && layout?.styles?.length > 0
      })
      const hit = await probe('DOM.getNodeForLocation', '指针可达性未知，短引用重查显式失效', () => session.withDomain('DOM', async () => {
        const result = await session.send('DOM.getNodeForLocation', { x, y })
        return result.frameId && result.backendNodeId
      }))
      const child = await probe('Target.setAutoAttach / OOPIF', '仅当前 target 可用，跨进程子帧无法寻址', async () =>
        session.children().find(target => target.type === 'iframe' || target.type === 'page'))
      await probe('DOM.getFrameOwner', '保留帧内矩形，省略未验证的顶层矩形', () => session.withDomain('DOM', async () => {
        if (!child) return false
        return (await session.send('DOM.getFrameOwner', { frameId: child.targetId })).backendNodeId
      }))
      await probe('DOM.getContentQuads', '实时目标几何缺失，短引用重查显式失效', () => session.withDomain('DOM', async () => {
        if (!hit) return false
        return (await session.send('DOM.getContentQuads', { backendNodeId: hit })).quads?.some(quad => quad.length === 8)
      }))
      await probe('Accessibility.getAXNodeAndAncestors', '缺失 AX 身份，不能将候选确认为目标', () =>
        session.withDomain('Accessibility', async () => {
          if (!hit) return false
          return (await session.send('Accessibility.getAXNodeAndAncestors', { backendNodeId: hit })).nodes
            ?.some(node => node.backendDOMNodeId === hit)
        }))
      return { electron: process.versions.electron, chrome: process.versions.chrome, checks }
    } finally {
      await session.close()
    }
  }, tab)
  console.log(`[A3 基线] Electron ${probes.electron} / Chromium ${probes.chrome}`)
  for (const probe of probes.checks) {
    console.log(`[A3 基线] ${probe.name} ${probe.available ? '可用' : '不可用'}。不可用影响：${probe.fallback}`)
  }
  assert.ok(probes.checks.every(probe => probe.available), '目标内核缺少 A3 CDP 能力')
}

test('A3 Page Map：真内核端到端', { timeout: 180_000 }, async (context) => {
  const server = await startFixtureServer({
    '/pagemap': page('Page Map', BODY),
    '/next': page('Page Map next', '<button id="b1">新文档按钮</button>')
  })
  const launched = await launchApp()
  const { app, shell, profilePath } = launched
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
  assert.equal(await app.evaluate(() => globalThis.__baoCapabilityCalls().at(-1).action), 'page.observe')
  const ref = result.refs[0]
  const validate = (target) => app.evaluate((_electron, target) => globalThis.__baoValidateObservedTarget(target), target)
  const recheck = (target) => app.evaluate((_electron, target) => globalThis.__baoRecheckObservedTarget(target), target)
  const resolveRecipe = (recipe) => app.evaluate((_electron, { tabId, recipe }) =>
    globalThis.__baoResolveDurablePageTarget(tabId, recipe), { tabId: tab.id, recipe })
  assert.deepEqual(await validate(ref), { ok: true, tabId: tab.id })
  assert.equal((await validate({ ...ref, targetId: '9999999' })).code, 'invalid-target')
  const buttonRef = result.refs[result.map.entries.findIndex(entry => entry.name === '普通按钮')]
  const linkRef = result.refs[result.map.entries.findIndex(entry => entry.name === '一个链接')]
  const edit = (code) => app.evaluate(({ webContents }, { viewId, code }) =>
    webContents.fromId(viewId).executeJavaScript(code), { viewId: tab.viewId, code })
  const recipeFile = join(profilePath, 'a3-durable-target.json')
  await writeFile(recipeFile, JSON.stringify({
    version: 1, kind: 'dom', origin: server.baseUrl, locator: { by: 'id', value: 'b1' }
  }), 'utf8')
  const recipe = JSON.parse(await readFile(recipeFile, 'utf8'))
  assert.deepEqual(await recheck(buttonRef), { ok: true, targetId: buttonRef.targetId })
  assert.equal((await resolveRecipe(recipe)).ref.targetId, buttonRef.targetId)
  await edit(`document.body.appendChild(document.querySelector('#b1').cloneNode(true))`)
  assert.equal((await resolveRecipe(recipe)).code, 'ambiguous')
  await edit(`document.querySelectorAll('#b1')[1].remove()`)

  const assertNoDrift = outcome => assert.ok(outcome.ok ? outcome.targetId === buttonRef.targetId :
    ['not-resolved', 'not-visible', 'ambiguous'].includes(outcome.code), JSON.stringify(outcome))
  await edit('document.body.style.minHeight = "1800px"; window.scrollTo(0, 30)')
  assertNoDrift(await recheck(buttonRef))
  await edit('window.scrollTo(0, 0)')
  await app.evaluate(({ webContents }, id) => webContents.fromId(id).setZoomFactor(1.25), tab.viewId)
  assertNoDrift(await recheck(buttonRef))
  await app.evaluate(({ webContents }, id) => webContents.fromId(id).setZoomFactor(1), tab.viewId)
  const window = await app.browserWindow(shell)
  const size = await window.evaluate(win => win.getSize())
  await window.evaluate((win, [w, h]) => win.setSize(w - 80, h - 60), size)
  assertNoDrift(await recheck(buttonRef))
  await window.evaluate((win, [w, h]) => win.setSize(w, h), size)
  await edit('document.querySelector("#a1").remove()')
  assert.ok(['not-resolved', 'not-visible'].includes((await recheck(linkRef)).code))
  await edit('const button = document.querySelector("#b1"); button.replaceWith(button.cloneNode(true))')
  assert.ok(['not-resolved', 'not-visible', 'ambiguous'].includes((await recheck(buttonRef)).code))

  // 每个条目必须带身份、角色、几何
  for (const entry of result.map.entries) {
    assert.equal(typeof entry.target, 'number', 'target 必须是 backendNodeId')
    assert.ok(entry.role.length > 0, '角色不应为空（空角色说明 AX 没取到）')
    assert.equal(entry.rect.values.length, 4)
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
    assert.ok(entry.rect.values[0] >= -50 && entry.rect.values[0] <= 1000, `目标 x 超出预期: ${entry.rect.values[0]}`)
    assert.ok(entry.rect.values[1] >= -50 && entry.rect.values[1] <= 700, `目标 y 超出预期: ${entry.rect.values[1]}`)
  }

  // ---- 记录真实数据（用于校准 D5 预算）----
  console.log(`[A3] 候选 ${result.stats.candidates} / 探测 ${result.stats.planned} / 目标 ${result.stats.targets}`)
  console.log(`[A3] 脚本 ${result.stats.scriptMs} ms / 探测 ${result.stats.probeMs} ms / 单次最大 ${result.stats.maxCallMs} ms`)
  console.log(`[A3] DSL ${Buffer.byteLength(result.dsl, 'utf8')} 字节 / ${result.map.entries.length} 行`)
  console.log(`[A3] 丢弃 notRendered=${result.map.dropped.notRendered} outOfViewport=${result.map.dropped.outOfViewport} probeFailed=${result.map.dropped.probeFailed} axTruncated=${result.map.dropped.axTruncated}`)
  console.log('[A3] DSL 前 5 行:\n' + result.dsl.split('\n').slice(0, 5).join('\n'))

  await address.fill(server.baseUrl + '/next')
  await address.press('Enter')
  await waitForTabLabel(shell, 'Page Map next')
  assert.equal((await validate(ref)).code, 'navigation-stale')
  assert.equal((await recheck(ref)).code, 'navigation-stale')
  const restored = await resolveRecipe(JSON.parse(await readFile(recipeFile, 'utf8')))
  assert.ok(restored.ok, JSON.stringify(restored))
  assert.notEqual(restored.ref.navigationId, ref.navigationId)
  assert.notEqual(restored.ref.observationId, ref.observationId)
})

test('A3 Page Map：跨站子帧目标保留帧身份与自身几何', { timeout: 180_000 }, async (context) => {
  const child = await startFixtureServer({
    '/child': page('Child fixture', `<div style="height:80px"></div>
      <button style="width:180px;height:40px;text-align:left"><span>子帧按钮</span></button>
      <div style="height:200px"></div>`),
    '/next': page('Next child', '<button>新的子帧文档</button>')
  })
  const childUrl = child.baseUrl.replace('127.0.0.1', 'localhost') + '/child'
  const top = await startFixtureServer({ '/top': page('Frame fixture',
    `<button>主帧按钮</button><iframe src="${childUrl}" style="display:block;width:300px;height:100px"></iframe>`) })
  const launched = await launchApp()
  const { app, shell } = launched
  context.after(async () => {
    await launched.close()
    await top.close()
    await child.close()
  })

  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(top.baseUrl + '/top')
  await address.press('Enter')
  await waitForTabLabel(shell, 'Frame fixture')
  const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
  await waitFor(() => app.evaluate(async ({ webContents }, { viewId, childUrl }) => {
    const root = webContents.fromId(viewId)?.mainFrame
    const child = root?.frames.find(frame => frame.url === childUrl)
    return child && child.processId !== root.processId && await child.executeJavaScript('!!document.querySelector("button")')
  }, { viewId: tab.viewId, childUrl }))
  if (process.env.BAO_A3_KERNEL_REGRESSION === '1') await verifyKernelCommands(app, tab)

  const liveRect = await app.evaluate(({ webContents }, { viewId, childUrl }) => {
    const frame = webContents.fromId(viewId).mainFrame.frames.find(frame => frame.url === childUrl)
    return frame.executeJavaScript(`(() => {
      window.scrollTo(0, 60)
      const { x, y, width, height } = document.querySelector('button').getBoundingClientRect()
      return [x, y, width, height]
    })()`)
  }, { viewId: tab.viewId, childUrl })

  const result = await app.evaluate((_electron, id) => globalThis.__baoObservePageMap(id), tab.id)
  const index = result.map.entries.findIndex(entry => entry.name === '子帧按钮')
  assert.ok(index >= 0, '应收录跨进程子帧中的按钮')
  const entry = result.map.entries[index]
  const ref = result.refs[index]
  assert.ok(entry.frameId)
  assert.equal(ref.frameId, entry.frameId)
  assert.deepEqual(entry.rect.values.map(Math.round), liveRect.map(Math.round))
  if (entry.topRect) assert.deepEqual(entry.topRect.values.slice(2), entry.rect.values.slice(2))
  assert.match(result.dsl, new RegExp(`#${entry.frameId}:${entry.target} `))
  assert.deepEqual(await app.evaluate((_electron, target) => globalThis.__baoValidateObservedTarget(target), ref),
    { ok: true, tabId: tab.id })

  await app.evaluate(({ webContents }, { viewId, next }) => webContents.fromId(viewId)
    .executeJavaScript(`document.querySelector('iframe').src = ${JSON.stringify(next)}`),
  { viewId: tab.viewId, next: new URL('/next', childUrl).href })
  await waitFor(async () => (await app.evaluate((_electron, target) =>
    globalThis.__baoValidateObservedTarget(target), ref)).code === 'observation-stale')
})

test('A3 Page Map：closed shadow root 走 CDP，Canvas 标记为不可结构化', { timeout: 180_000 }, async (context) => {
  const fixture = await startFixtureServer({ '/coverage': page('Coverage fixture', `
    <div id="open"></div><div id="closed"></div>
    <button>Canvas 邻近按钮</button><canvas id="paint" width="200" height="80"></canvas>
    <script>
      document.querySelector('#open').attachShadow({ mode: 'open' }).innerHTML = '<button>开放根按钮</button>';
      document.querySelector('#closed').attachShadow({ mode: 'closed' }).innerHTML = '<button>封闭根按钮</button>';
      document.querySelector('#paint').getContext('2d').fillRect(0, 0, 200, 80);
    </script>` ) })
  const launched = await launchApp()
  const { app, shell } = launched
  context.after(async () => { await launched.close(); await fixture.close() })

  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(fixture.baseUrl + '/coverage')
  await address.press('Enter')
  await waitForTabLabel(shell, 'Coverage fixture')
  const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
  const pageJs = await app.evaluate(({ webContents }, id) => webContents.fromId(id).executeJavaScript(
    '({ open: !!document.querySelector("#open").shadowRoot, closed: !!document.querySelector("#closed").shadowRoot })'
  ), tab.viewId)
  assert.deepEqual(pageJs, { open: true, closed: false })

  const { map, refs } = await app.evaluate((_electron, id) => globalThis.__baoObservePageMap(id), tab.id)
  assert.ok(map.entries.some(entry => entry.name === '开放根按钮'))
  const closed = refs[map.entries.findIndex(entry => entry.name === '封闭根按钮')]
  assert.ok(closed, 'CDP should identify the button inside the closed root')
  assert.deepEqual(await app.evaluate((_electron, ref) => globalThis.__baoRecheckObservedTarget(ref), closed),
    { ok: true, targetId: closed.targetId })
  assert.ok(map.coverage.closedShadowNodes > 0)
  assert.ok(map.warnings.some(warning => warning.startsWith('page-js-degraded: closed-shadow-root')))
  assert.ok(map.entries.some(entry => entry.name === 'Canvas 邻近按钮'))
  assert.ok(map.coverage.surfaces.some(surface => surface.kind === 'canvas' && surface.reason === 'not-structurable'))
})

test('A3 执行证据：同帧语义校验与写入，真实指针派发与捕获回执', {
  timeout: 180_000,
  skip: process.env.BAO_A3_ACTION_EVIDENCE !== '1' && '使用 BAO_A3_ACTION_EVIDENCE=1 与可合成窗口运行'
}, async (context) => {
  const fixture = await startFixtureServer({
    '/input-proof': page('A3 input proof', `<canvas></canvas>
      <iframe style="display:block;position:absolute;top:30px;left:20px;width:300px;height:100px;border:0" src="/input-child"></iframe>`),
    '/input-child': page('A3 input child', `<input id="field" aria-label="测试字段">
      <button id="go">派发目标</button>`)
  })
  const launched = await launchApp()
  const { app, shell } = launched
  context.after(async () => { await launched.close(); await fixture.close() })
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.fill(fixture.baseUrl + '/input-proof')
  await address.press('Enter')
  await waitForTabLabel(shell, 'A3 input proof')
  const tab = await app.evaluate(() => globalThis.__baoEngineDiagnostics()[0].tabs[0])
  const runInChild = (source) => app.evaluate(({ webContents }, { viewId, source }) => {
    const child = webContents.fromId(viewId)?.mainFrame.frames.find(frame => frame.url.endsWith('/input-child'))
    return child?.executeJavaScript(source)
  }, { viewId: tab.viewId, source })
  await waitFor(() => runInChild('!!document.getElementById("go")'))
  const observation = await app.evaluate((_electron, id) => globalThis.__baoObservePageMap(id), tab.id)
  const field = observation.map.entries.find(entry => entry.name === '测试字段')
  const buttonIndex = observation.map.entries.findIndex(entry => entry.name === '派发目标')
  assert.ok(field?.frameId)
  assert.equal(observation.map.entries[buttonIndex].frameId, field.frameId)

  // Fixture-scoped proof: the frame rejects a failed predicate before the same execution can write.
  const fill = (name) => runInChild(`(() => {
    const matches = document.querySelectorAll('#field');
    const field = matches[0];
    if (matches.length !== 1 || field.getAttribute('aria-label') !== ${JSON.stringify(name)}) return false;
    field.value = '写入成功';
    return true;
  })()`)
  assert.equal(await fill('另一字段'), false)
  assert.equal(await runInChild('document.getElementById("field").value'), '')
  assert.equal(await fill('测试字段'), true)
  assert.equal(await runInChild('document.getElementById("field").value'), '写入成功')

  const ref = observation.refs[buttonIndex]
  assert.deepEqual(await app.evaluate((_electron, ref) => globalThis.__baoRecheckObservedTarget(ref), ref),
    { ok: true, targetId: ref.targetId })
  const installCapture = () => runInChild(`window.__a3Receipt = undefined;
  document.addEventListener('pointerdown', event => {
    window.__a3Receipt = {
      target: event.composedPath()[0].id, trusted: event.isTrusted, x: event.clientX, y: event.clientY
    };
  }, { capture: true, once: true });`)
  const dispatch = () => app.evaluate(async ({ webContents }, id) => {
    const view = webContents.fromId(id)
    const point = await view.executeJavaScript(`(() => {
      const frame = document.querySelector('iframe');
      const owner = frame.getBoundingClientRect();
      const button = frame.contentDocument.getElementById('go').getBoundingClientRect();
      const frameX = button.x + button.width / 2;
      const frameY = button.y + button.height / 2;
      return { x: Math.round(owner.x + frameX), y: Math.round(owner.y + frameY), frameX, frameY };
    })()`)
    const { x, y } = point
    view.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    view.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    return point
  }, tab.viewId)
  await installCapture()
  const expected = await dispatch()
  const actionReceipt = await waitFor(() => runInChild('window.__a3Receipt'), { timeout: 4000 })
  assert.equal(actionReceipt.target, 'go')
  assert.equal(actionReceipt.trusted, true)
  assert.ok(Math.abs(actionReceipt.x - expected.frameX) <= 0.5)
  assert.ok(Math.abs(actionReceipt.y - expected.frameY) <= 0.5)

  // The controlled fixture changes after validation, so the real receipt must expose the miss.
  await runInChild(`(() => {
    const cover = document.createElement('div');
    cover.id = 'cover';
    cover.style.cssText = 'position:fixed;inset:0;z-index:99';
    document.body.appendChild(cover);
  })()`)
  await installCapture()
  await dispatch()
  const miss = await waitFor(() => runInChild('window.__a3Receipt'), { timeout: 4000 })
  assert.equal(miss.target, 'cover')
  assert.equal(miss.trusted, true)
})





