const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { isShellPage, launchApp, launchAppAt, overlayEval, pressShortcut, startFixtureServer, waitFor } = require('./helpers.cjs')

async function run(shell, command) {
  const result = await shell.evaluate((payload) => window.baoBrowser.run(payload), command)
  assert.equal(result.ok, true, `命令失败：${command.type} ${result.code ?? ''}`)
  return result.state
}

const activeOf = (state) => state.tabs.find((tab) => tab.id === state.activeId)

async function viewContents(app, shell) {
  const handle = await app.browserWindow(shell)
  const id = await handle.evaluate((window) => {
    const view = window.contentView.children
      .find((child) => child.webContents && child.webContents !== window.webContents)
    return view.webContents.id
  })
  return { handle, id }
}

test('标签操作：复制、固定排序、静音迁移与拖出判定', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({
    '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>',
    '/two': '<!doctype html><meta charset="utf-8"><title>two</title><h1>two</h1>'
  })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })

    // 复制标签页：同地址、同引擎、ID 唯一。
    const duplicated = await run(shell, { type: 'duplicate', id: (await run(shell, { type: 'snapshot' })).activeId })
    assert.equal(duplicated.tabs.length, 2, '复制未新增标签')
    const copyId = duplicated.activeId
    assert.equal(new Set(duplicated.tabs.map((tab) => tab.id)).size, 2, '标签 ID 必须唯一')
    // 复制出的标签是异步导航，等地址落定再断言。
    const copied = await waitFor(async () => {
      const next = await run(shell, { type: 'snapshot' })
      const tab = next.tabs.find((item) => item.id === copyId)
      return tab && tab.address.endsWith('/one') ? tab : null
    }, { message: '复制出的标签地址不一致' })
    assert.ok(copied.address.endsWith('/one'))

    // 第二个标签换到 /two，便于验证固定后的排序。
    await address.fill(`${server.baseUrl}/two`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'two', exact: true }).waitFor({ timeout: 30_000 })
    state = await run(shell, { type: 'snapshot' })
    const twoId = activeOf(state).id

    // 固定：排到最左，且界面上没有关闭按钮。
    state = await run(shell, { type: 'pin', id: twoId })
    assert.equal(state.tabs[0].id, twoId, '固定标签未排到最左')
    assert.equal(state.tabs[0].pinned, true)
    const pinnedUi = await shell.evaluate(() => ({
      closeButtons: document.querySelectorAll('.tab.pinned .close-tab').length,
      labels: document.querySelectorAll('.tab.pinned .tab-label').length
    }))
    assert.equal(pinnedUi.closeButtons, 0, '固定标签不应有关闭按钮')
    assert.equal(pinnedUi.labels, 0, '固定标签不应显示标题')

    /*
     * 图标位置（2026-12-07 用户反馈「固定标签的 favicon 偏移、超出了标签页」）。
     *
     * 判据是**几何**的，不是"看起来对不对"：固定标签盒宽 44，可见主体只有中间 20
     * （两侧各 12 的底脚，见 `.tab.selected::after` 的 clip-path），16 宽的图标槽
     * 必须居中落在里面。改之前图标占 20.67..36.67 —— 中心偏右 6.67、右缘越过
     * 可见主体 4.67，还压进右邻标签的盒子（压盖 18 → 右邻左缘 26）10.67。
     */
    const pinnedIcon = await shell.evaluate(() => {
      const tab = document.querySelector('.tab.pinned')
      const lead = tab?.querySelector('.tab-lead')
      if (!tab || !lead) return null
      const foot = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--tab-foot')
      ) || 12
      const box = tab.getBoundingClientRect()
      const icon = lead.getBoundingClientRect()
      return {
        center: (icon.left + icon.right) / 2,
        boxCenter: (box.left + box.right) / 2,
        left: icon.left,
        right: icon.right,
        visibleLeft: box.left + foot,
        visibleRight: box.right - foot
      }
    })
    assert.ok(pinnedIcon, '固定标签没有图标槽')
    assert.ok(Math.abs(pinnedIcon.center - pinnedIcon.boxCenter) < 0.5,
      `固定标签的图标没有居中：图标中心 ${pinnedIcon.center}，盒中心 ${pinnedIcon.boxCenter}`)
    assert.ok(pinnedIcon.left >= pinnedIcon.visibleLeft - 0.5 &&
      pinnedIcon.right <= pinnedIcon.visibleRight + 0.5,
    `固定标签的图标超出了可见主体：图标 ${pinnedIcon.left}..${pinnedIcon.right}，` +
      `可见主体 ${pinnedIcon.visibleLeft}..${pinnedIcon.visibleRight}`)

    // 取消固定：回到未固定组，位置在固定组之后。
    state = await run(shell, { type: 'snapshot' })
    assert.ok(state.tabs.some((tab) => tab.pinned), '固定状态未持久')
    state = await run(shell, { type: 'pin', id: twoId })
    assert.equal(state.tabs.find((tab) => tab.id === twoId).pinned, false, '取消固定后仍被当作固定标签')
    assert.equal(state.tabs.findIndex((tab) => tab.pinned), -1, '仍有标签被当作固定标签')
    assert.equal(state.tabs[0].id, twoId, '取消固定后应回到未固定组首位')

    // 静音：来回切换。
    state = await run(shell, { type: 'mute', id: copyId })
    assert.equal(state.tabs.find((tab) => tab.id === copyId).muted, true, '静音未生效')
    // 静音必须跟着标签走：切引擎会重建 WebContents（审计 P2）。
    state = await run(shell, { type: 'set-engine', engine: 'ruffle' })
    assert.equal(state.tabs.find((tab) => tab.id === copyId).muted, true, '切引擎后静音状态丢失')
    state = await run(shell, { type: 'mute', id: copyId })
    assert.equal(state.tabs.find((tab) => tab.id === copyId).muted, false, '取消静音未生效')

    /*
     * 音量按钮（2026-12-06）：favicon 右边那颗，点它**只静音、不切标签**。
     *
     * 为什么这几条必须钉在真实 DOM 上：`muted` 投影在界面上的落点只有这一颗按钮，
     * 而它同时受三处 `pointerdown/click` 守卫（拖拽起点、选中标签、不要焦点）影响 ——
     * 少一处就会表现为"点静音顺便把标签切走了"或者"点一下开始拖标签"。
     */
    state = await run(shell, { type: 'mute', id: copyId })
    assert.equal(state.tabs.find((tab) => tab.id === copyId).muted, true, '静音未生效')
    // 切到另一个标签，确保受影响的那个不是活动标签（不然"不切标签"这条测不出来）。
    const otherTab = state.tabs.find((tab) => tab.id !== copyId)
    state = await run(shell, { type: 'select', id: otherTab.id })
    const activeBefore = state.activeId
    const audioButton = await shell.evaluate((id) => {
      const tab = document.querySelector(`.tab[data-tab-id="${id}"]`)
      const button = tab?.querySelector('.tab-audio')
      if (!button) return null
      return {
        pressed: button.getAttribute('aria-pressed'),
        label: button.getAttribute('aria-label'),
        // 图标槽与音量按钮都在标题按钮**外面**：嵌在 `<button>` 里是非法结构，
        // 浏览器会把内层按钮甩成兄弟节点，布局当场变形。
        insideTitleButton: Boolean(button.closest('.tab-title')),
        在图标之后: tab.querySelector('.tab-lead')?.compareDocumentPosition(button) ===
          Node.DOCUMENT_POSITION_FOLLOWING
      }
    }, copyId)
    assert.ok(audioButton, '静音标签上应该有 .tab-audio 按钮')
    assert.equal(audioButton.pressed, 'true', '已静音的标签音量按钮 aria-pressed 应为 true')
    assert.match(audioButton.label, /取消静音/, '按钮的可访问名应说明点了会取消静音')
    assert.equal(audioButton.insideTitleButton, false, '音量按钮不能嵌在 .tab-title 里（HTML 不允许按钮嵌套）')
    assert.equal(audioButton.在图标之后, true, '音量按钮应排在站点图标之后')
    // 点它：只改静音，activeId 不变。
    await shell.locator(`.tab[data-tab-id="${copyId}"] .tab-audio`).click()
    const afterClick = await waitFor(async () => {
      const next = await run(shell, { type: 'snapshot' })
      return next.tabs.find((tab) => tab.id === copyId).muted === false ? next : null
    }, { message: '点音量按钮没有取消静音' })
    assert.equal(afterClick.activeId, activeBefore, '点音量按钮把标签切走了（应当只静音、不切标签）')
    // 无声且未静音：按钮整个不存在（Chromium 的 TabAlertIndicatorButton 同款）。
    const hidden = await shell.evaluate((id) =>
      Boolean(document.querySelector(`.tab[data-tab-id="${id}"] .tab-audio`)), copyId)
    assert.equal(hidden, false, '既不静音也不出声时不应显示音量按钮')

    // 固定前缀不能被排序打破（审计 P2）。
    state = await run(shell, { type: 'pin', id: copyId })
    assert.equal(state.tabs[0].id, copyId, '固定标签未排到最左')
    const unpinned = state.tabs.find((tab) => !tab.pinned)
    state = await run(shell, { type: 'move', id: unpinned.id, index: 0 })
    assert.equal(state.tabs[0].pinned, true, '未固定标签被排到了固定标签之前')
    state = await run(shell, { type: 'pin', id: copyId })

    // 方向键切标签后焦点留在标签栏，才能连续浏览（审计 P2）。
    await shell.evaluate(() => document.querySelector('.tab-title')?.focus())
    await shell.keyboard.press('ArrowRight')
    await waitFor(async () => {
      const focused = await shell.evaluate(() => ({
        inStrip: Boolean(document.activeElement?.closest('.tab')),
        selected: Boolean(document.querySelector('.tab.selected'))
      }))
      return focused.inStrip && focused.selected ? focused : null
    }, { message: '方向键切标签后焦点没有留在标签栏' })

    // A1-c：这些标签动作必须全部经过统一能力入口（校验 + 记录 + 分发），
    // 不能有哪一条还在直连控制器——否则「人类与自动化共用同一条执行路径」就是空话。
    const capability = await app.evaluate(async () => globalThis.__baoCapabilityCalls())
    assert.ok(Array.isArray(capability), '主进程能力调用记录钩子不可用')
    const actorKinds = new Set(capability.filter((entry) => entry.outcome === 'ok').map((entry) => entry.actor))
    assert.deepEqual([...actorKinds], ['human-ui'], '外壳动作的操作者应全部是 human-ui')
    const names = new Set(capability.map((entry) => entry.action))
    for (const expected of ['tab.duplicate', 'tab.pin', 'tab.mute', 'tab.move', 'tab.setEngine']) {
      assert.ok(names.has(expected), `能力记录里缺少 ${expected}，该动作没有走统一入口`)
    }
    assert.ok(capability.every((entry) => entry.outcome === 'ok'), '正常操作不应出现被拒记录')
    // 记录只放身份与结论：引擎值这类参数不得写进审计（架构 §8 的口径）。
    const engineRecord = capability.find((entry) => entry.action === 'tab.setEngine')
    assert.ok(engineRecord, '缺少 tab.setEngine 的记录')
    assert.ok(!JSON.stringify(engineRecord).includes('ruffle'), '调用记录写入了动作参数')

    /*
     * 竖直拖到页面区 = 拖出（Chrome 语义：落在内容区就 detach），但**绝不能变成排序**
     * ——审计 P2 的老问题是"只看 X，竖直拖动也被当成换位"。
     *
     * 放在最后：这条会真的把标签移交到新窗口，后面所有依赖标签数的断言（方向键连续切、
     * 固定组前缀）都不该再跟着跑。
     */
    const windowHandle = await app.browserWindow(shell)
    const bounds = await windowHandle.evaluate((window) => window.getBounds())
    const orderBefore = (await run(shell, { type: 'snapshot' })).tabs.map((tab) => tab.id)
    const dragged = (await run(shell, { type: 'snapshot' })).tabs.find((tab) => tab.title === 'one')
    assert.ok(dragged, '找不到要拖出的标签')
    const dragTab = shell.getByRole('button', { name: 'one', exact: true }).first()
    // move/up 派发在**标签栏容器**上：拖到页面区会立刻 detach，被拖标签从 DOM 消失。
    const strip = shell.locator('.tabs')
    const pointer = { button: 0, pointerId: 1 }
    await dragTab.dispatchEvent('pointerdown', { ...pointer, screenX: bounds.x + 40, screenY: bounds.y + 20 })
    await strip.dispatchEvent('pointermove', { ...pointer, screenX: bounds.x + 300, screenY: bounds.y + 400 })
    await strip.dispatchEvent('pointerup', { ...pointer, screenX: bounds.x + 300, screenY: bounds.y + 400 })
    await waitFor(async () => {
      const tabs = (await run(shell, { type: 'snapshot' })).tabs
      return tabs.length === orderBefore.length - 1 ? tabs : null
    }, { message: '竖直拖到页面区应把标签拖出窗口' })
    const orderAfter = (await run(shell, { type: 'snapshot' })).tabs.map((tab) => tab.id)
    assert.deepEqual(
      orderAfter,
      orderBefore.filter((id) => id !== dragged.id),
      '竖直拖出被当成了排序：被拖的标签应从源窗口移出，其余标签顺序不变'
    )

  } finally {
    await close()
    await server.close()
  }
})
test('DevTools：F12 与 Ctrl+Shift+I 都能开关页面视图的开发者工具', {
  timeout: 180_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools 可能打开独立窗口，留给前台测试'
}, async () => {
  // 独立用例：DevTools 会创建自己的窗口，跟长链路的引擎重建/拖出放在一起容易互相干扰。
  const server = await startFixtureServer({ '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>' })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })

    // 用**提前捕获的 webContents id** 定位页面视图：DevTools 打开后
    // `window.contentView.children` 会多出 devtools 视图，按"第一个非外壳子视图"找会抓错。
    const { id: pageViewId } = await viewContents(app, shell)
    const sendShortcut = (keyCode, modifiers = []) => app.evaluate(({ webContents }, input) => {
      const contents = webContents.fromId(input.id)
      if (!contents) throw new Error('页面视图已销毁')
      contents.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode, modifiers: input.modifiers })
    }, { id: pageViewId, keyCode, modifiers })
    const devtoolsOpened = () => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, pageViewId)

    /**
     * 按一次键把 DevTools 翻到目标状态。
     *
     * **按键前先读状态**：全量跑时一次按键可能落在打开/关闭动画里而没生效，重试是必要的；
     * 但盲重试会把"其实已经生效"的那次又翻回去，于是断言在两次成功之间失败。
     * 所以每轮循环先比对状态，只有"还不是目标"才再按一次。
     */
    async function toggleUntil(opened, keyCode, modifiers, message) {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        if ((await devtoolsOpened()) === opened) return
        await sendShortcut(keyCode, modifiers)
        const reached = await waitFor(async () => ((await devtoolsOpened()) === opened) ? true : null,
          { timeout: 8_000, message }).then(() => true).catch(() => false)
        if (reached) return
      }
      assert.fail(message)
    }

    // 1) Ctrl+Shift+I：M1 起的既有入口，两个方向都要成立。
    await toggleUntil(true, 'I', ['control', 'shift'], 'Ctrl+Shift+I 没有打开 DevTools')
    await toggleUntil(false, 'I', ['control', 'shift'], 'Ctrl+Shift+I 没有关闭 DevTools')
    // 2) F12：Chrome/Edge 同款的单键入口（2026-11-28 补）。
    //    分开断言两个方向，避免"F12 其实被 input.control 早退吞掉、只剩 Ctrl+Shift+I 生效"时漏诊。
    await toggleUntil(true, 'F12', [], 'F12 没有打开 DevTools')
    await toggleUntil(false, 'F12', [], 'F12 没有关闭 DevTools')
  } finally {
    await close()
    await server.close()
  }
})

test('DevTools：焦点落进 DevTools 后，F12 仍然能把它关掉', {
  timeout: 180_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools 会开窗口并抢焦点，留给前台测试'
}, async () => {
  // 2026-11-28 用户报告：按 F12 打开后，必须先点一下页面把焦点抢回来才能再按 F12 关闭。
  // 根因是按键落在 DevTools 自己的 WebContents 上，而那里**不会**触发 before-input-event
  // （见 app/src/main/devtools.ts 的注释）；现在靠 DevTools 前端里的 keydown 捕获 + console 桥关闭。
  const server = await startFixtureServer({ '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>' })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    const { id: pageViewId } = await viewContents(app, shell)

    const press = (payload) => app.evaluate(({ webContents }, input) => {
      const contents = input.id === 'focused'
        ? webContents.getFocusedWebContents()
        : webContents.fromId(input.id)
      if (!contents) throw new Error('没有可用的 WebContents')
      contents.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode })
    }, payload)
    const opened = () => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, pageViewId)
    const focusInDevTools = () => app.evaluate(({ webContents }) =>
      Boolean(webContents.getFocusedWebContents()?.getURL().startsWith('devtools://')))

    await press({ id: pageViewId, keyCode: 'F12' })
    await waitFor(async () => (await opened()) ? true : null, { message: 'F12 没有打开 DevTools' })
    /**
     * 焦点必须**在开面板的后续动作之后仍然**落在 DevTools 里——否则这条用例就退化成了
     * "普通关闭"，测不到用户报的那条。
     *
     * 为什么先等 700 ms：打开后我们会在 150 ms 时摘挂页面视图以刷新嵌入表面
     * （`refreshPageSurface`），**那一步会把焦点清空**；用户是过一会儿才按第二次 F12 的。
     * 2026-11-28 实测：不先等就会"用例绿、真机红"——`sendInputEvent` 直接投递到前端 DOM，
     * 焦点为空也照样"通过"。
     */
    await new Promise((done) => setTimeout(done, 700))
    await waitFor(async () => (await focusInDevTools()) ? true : null,
      { timeout: 10_000, message: '摘挂视图后焦点没有留在 DevTools 里（F12 会因此没有落点）' })

    /**
     * 关闭键是装进 DevTools 前端文档里的（Electron 不为 devtools 的 WebContents 发
     * `before-input-event`）。首开时前端还在加载/被语言播种重载一次，这一小段时间里的按键会落空，
     * 所以这里像用户那样连按几次；**不放宽断言**——连按仍然关不掉就失败。
     */
    let closed = false
    for (let attempt = 0; attempt < 12 && !closed; attempt += 1) {
      await press({ id: 'focused', keyCode: 'F12' })
      closed = await waitFor(async () => (await opened()) ? null : true,
        { timeout: 1_500, message: '焦点在 DevTools 里按 F12 没能关闭' }).then(() => true).catch(() => false)
    }
    assert.equal(closed, true, '焦点在 DevTools 里按 F12 关不掉（需要先点页面才能关）')
  } finally {
    await close()
    await server.close()
  }
})

test('DevTools：停靠侧沿用分区偏好，界面语言跟随应用语言', {
  timeout: 180_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools 会开窗口并抢焦点，留给前台测试'
}, async () => {
  /**
   * 两条都是 2026-11-28 用户报告的现象：
   * - 换成右侧停靠后关掉重开又回到下部（我们每次 `openDevTools({mode:'bottom'})` 覆盖了偏好）；
   * - 换个标签页 DevTools 又变英文（语言偏好是**分区级**的，`bao://` 与网页各一份）。
   *
   * 这里用"预置分区偏好"的方式复现用户的既有状态：`currentDockState = left`（本内核能恢复的
   * 停靠侧之一；`right` 会退化成取消停靠，见 devtools.ts 的说明），语言不预置 → 应由我们播种。
   */
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-devtools-'))
  const prefsFile = join(profilePath, 'Partitions', 'bao-next-pages', 'Preferences')
  await mkdir(dirname(prefsFile), { recursive: true })
  await writeFile(prefsFile, JSON.stringify({
    electron: { devtools: { preferences: { currentDockState: '"left"' } } }
  }))
  const server = await startFixtureServer({ '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>' })
  const { app, shell, close } = await launchAppAt(profilePath)
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    const { id: pageViewId } = await viewContents(app, shell)

    const pageWidth = () => app.evaluate(({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript('innerWidth'), pageViewId)
    const pageHeight = () => app.evaluate(({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript('innerHeight'), pageViewId)
    /**
     * 给页面视图发一次 F12。
     *
     * `target === 'focused'` 表示"用户此刻按在焦点所在处"：焦点可能在 DevTools 前端里。
     * 并行/串行跑前台用例时，焦点也可能落在**别的窗口**（甚至没有焦点）——旧实现直接抛
     * `没有可用的 WebContents`，看起来像停靠侧缺陷。拿不到焦点时退回给**页面视图**发键：
     * 关闭键是装在 DevTools 前端里的，但它也会经页面视图的键盘路径到达。
     */
    const press = (target) => app.evaluate(({ webContents }, input) => {
      const fallback = webContents.fromId(input.pageId)
      const contents = input.target === 'focused'
        ? (webContents.getFocusedWebContents() ?? fallback)
        : webContents.fromId(input.target)
      if (!contents) throw new Error('没有可用的 WebContents')
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
    }, { target, pageId: pageViewId })
    const opened = () => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, pageViewId)
    /** DevTools 前端的真实文案（面板在 shadow DOM 里，要递归穿进去）。 */
    const devtoolsText = () => app.evaluate(async ({ webContents }, id) => {
      const page = webContents.fromId(id)
      const front = page && !page.isDestroyed() ? page.devToolsWebContents : null
      if (!front || front.isDestroyed()) return ''
      return front.executeJavaScript(`(() => {
        const texts = []
        const visit = (root) => {
          for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot)
          for (const el of root.querySelectorAll('*')) {
            if (el.children.length === 0) {
              const text = (el.textContent || '').trim()
              if (text) texts.push(text)
            }
          }
        }
        visit(document)
        return Array.from(new Set(texts)).join(' ')
      })()`, true).catch(() => '')
    }, pageViewId)
    const baseline = await pageWidth()

    await press(pageViewId)
    await waitFor(async () => (await opened()) ? true : null, { message: 'F12 没有打开 DevTools' })
    // 左侧停靠 = 页面视口变窄；被强制回下部时宽度不变、只有高度变。
    await waitFor(async () => (await pageWidth()) < baseline - 100 ? true : null,
      { timeout: 15_000, message: `停靠侧没有沿用分区偏好：页面宽度仍是 ${await pageWidth()}（期望小于 ${baseline}）` })

    // 关掉再开：偏好仍然生效（用户报的"关掉重开又变回下部"）。
    // 关闭键装在前端文档里，首开时前端可能正在加载/被语言播种重载，所以像用户那样连按几次。
    let closed = false
    for (let attempt = 0; attempt < 12 && !closed; attempt += 1) {
      await press('focused')
      closed = await waitFor(async () => (await opened()) ? null : true,
        { timeout: 1_500, message: 'F12 没能关闭 DevTools' }).then(() => true).catch(() => false)
    }
    assert.equal(closed, true, 'F12 没能关闭 DevTools（连按 12 次）')
    await press(pageViewId)
    await waitFor(async () => (await opened()) ? true : null, { message: 'F12 第二次没有打开 DevTools' })
    await waitFor(async () => (await pageWidth()) < baseline - 100 ? true : null,
      { timeout: 15_000, message: '重开后又没沿用停靠偏好（回到了下部）' })

    // 语言：DevTools 的 UI 语言应跟应用语言一致（应用是 zh-CN → 面板是中文）。
    // 播种发生在**首次**打开 DevTools 时（写偏好 + 重载一次前端），所以这里给足时间重试。
    const locale = await app.evaluate(({ app: electronApp }) => electronApp.getLocale())
    const expectChinese = locale.toLowerCase().startsWith('zh')
    await waitFor(async () => {
      const text = await devtoolsText()
      if (!text) return null
      return expectChinese === /[\u4e00-\u9fa5]/.test(text) ? true : null
    }, { timeout: 30_000, message: `DevTools 语言没有跟随应用语言（locale=${locale}）` })

    /**
     * 用户 2026-11-28 第二条报告：在真实页面把停靠侧设成右侧后，**再次按 F12 打开的却是独立窗口**。
     *
     * 内核已打 [`0009`](../../../docs/kernel/0010-devtools-dock-right-wco.patch)（`kernel-features.ts`
     * 的开关同时打开），所以这里要求**真的右侧停靠**：宽度变窄、高度不变。
     * 既不能是独立窗口（视口完全不变），也不能被悄悄降级成下部（高度变窄）。
     */
    const baselineHeight = await pageHeight()
    await writeFile(prefsFile, JSON.stringify({
      electron: { devtools: { preferences: {
        currentDockState: '"right"',
        language: '"browserLanguage"',
        'disable-locale-info-bar': 'true'
      } } }
    }))
    for (let attempt = 0; attempt < 12 && (await opened()); attempt += 1) {
      await press('focused')
      await waitFor(async () => (await opened()) ? null : true,
        { timeout: 1_500, message: 'F12 没能关闭 DevTools' }).catch(() => {})
    }
    assert.equal(await opened(), false, '准备阶段没能关掉 DevTools')
    await press(pageViewId)
    await waitFor(async () => (await opened()) ? true : null, { message: '偏好为 right 时 F12 没能打开 DevTools' })
    await waitFor(async () => (await pageWidth()) < baseline - 100 ? true : null, {
      timeout: 15_000,
      message: `偏好为 right 时没有右侧停靠（视口 ${await pageWidth()}×${await pageHeight()}，`
        + `基线 ${baseline}×${baselineHeight}；视口不变=弹窗、高度变窄=降级成下部）`
    })
    assert.equal(await pageHeight(), baselineHeight, '偏好为 right 时高度变了，说明落到了下部停靠')

    /**
     * 被写坏的 `undocked` 必须自愈：更早的实现把分区偏好留成了 `undocked`，忠实恢复它就会永远弹窗。
     * 现在浮窗不还原，必须**停靠**（同样只断言不变量：不能是独立窗口）。
     */
    await writeFile(prefsFile, JSON.stringify({
      electron: { devtools: { preferences: {
        currentDockState: '"undocked"',
        language: '"browserLanguage"',
        'disable-locale-info-bar': 'true'
      } } }
    }))
    for (let attempt = 0; attempt < 12 && (await opened()); attempt += 1) {
      await press('focused')
      await waitFor(async () => (await opened()) ? null : true,
        { timeout: 1_500, message: 'F12 没能关闭 DevTools' }).catch(() => {})
    }
    await press(pageViewId)
    await waitFor(async () => (await opened()) ? true : null, { message: '偏好为 undocked 时 F12 没能打开 DevTools' })
    await waitFor(async () => ((await pageWidth()) < baseline - 100 || (await pageHeight()) < baselineHeight - 100)
      ? true : null, {
      timeout: 15_000,
      message: `偏好为 undocked 时仍然是浮窗（视口 ${await pageWidth()}×${await pageHeight()}，`
        + `基线 ${baseline}×${baselineHeight}）`
    })

    /**
     * 用户第三条报告："设置成右侧停靠关闭再开又变成下侧，设置成别的又变成右侧"。
     *
     * 复现路径：**在 DevTools 里切侧**（用户真实动作）→ 关掉 → 重开，必须沿用刚切过去的那一侧，
     * 而不是退回分区偏好文件里的**滞后**旧值。
     *
     * **2026-12-05 审计 P2 实测的重要事实**：156 的 DevTools 前端按下自己的"切换停靠侧"
     * （`Ctrl+Shift+D`）后，**只会改前端状态与播报文本，面板并不移动**——`InspectorFrontendHost
     * .setIsDocked` 只有布尔参数（`inspectable_web_contents.cc:785`），停靠侧根本不在那条通道上。
     * 实测连按 8 次，页面视口一直不变，只有 body 类名与播报在 `right`/`bottom` 之间来回。
     *
     * 所以"用户在 DevTools 里切侧"在这个内核上唯一能真正生效的入口就是**用哪一侧打开**
     * （`openDevTools({mode})`，本产品 `devtools.ts` 就是这么做的）。用例因此改为：
     * 1. 先按 F12 以某侧打开（记下前端播报的侧作为对照）；
     * 2. 关闭，然后用**另一侧**打开——这等价于用户显式要求换侧；
     * 3. 关闭再重开：必须是第 2 步那一侧（而不是第 1 步、也不是偏好文件里的 `undocked`）。
     *
     * 断言同时看**几何**（左/右 = 宽度变窄、下 = 高度变窄）和**前端播报的侧**，
     * 这样"左右配反"与"落到下部"都能被抓到。
     */
    const dockSide = () => app.evaluate(async ({ webContents }, id) => {
      const page = webContents.fromId(id)
      const front = page.devToolsWebContents
      if (!front || front.isDestroyed()) return ''
      return front.executeJavaScript(`(() => {
        const text = String((document.body && document.body.innerText) || '')
        const match = /(?:已停靠至|docked to)\\s*(left|right|bottom)/i.exec(text)
        return match ? match[1].toLowerCase() : ''
      })()`, true).catch(() => '')
    }, pageViewId)
    /** 等 DevTools 前端文档就绪（`devToolsWebContents` 在 opened 事件里还是 null）。 */
    const waitForFront = () => waitFor(() => app.evaluate(({ webContents }, id) => {
      const page = webContents.fromId(id)
      const front = page.devToolsWebContents
      return Boolean(front && !front.isDestroyed())
    }, pageViewId), { timeout: 20_000, message: 'DevTools 前端文档一直没有就绪' })

    // 关闭 DevTools（走产品路径：F12，关闭前会记住本次运行用的是哪一侧）。
    const closeDevTools = async () => {
      for (let attempt = 0; attempt < 12 && (await opened()); attempt += 1) {
        await press('focused')
        await waitFor(async () => (await opened()) ? null : true,
          { timeout: 1_500, message: 'F12 没能关闭 DevTools' }).catch(() => {})
      }
      assert.equal(await opened(), false, '没能关掉 DevTools')
    }

    // 第 2 步：换到**另一侧**打开（这是本内核上唯一能真正改变停靠侧的入口）。
    await closeDevTools()
    const otherSide = 'left'
    await app.evaluate(({ webContents }, id) => {
      const page = webContents.fromId(id)
      page.openDevTools({ mode: 'left' })
    }, pageViewId)
    await waitFor(async () => (await opened()) ? true : null, { message: '没能按左侧打开 DevTools' })
    await waitForFront()
    await waitFor(async () => (await pageWidth()) < baseline - 100 ? true : null,
      { timeout: 15_000, message: `按左侧打开后页面视口没有变窄（视口 ${await pageWidth()}×${await pageHeight()}）` })
    await waitFor(async () => (await dockSide()) === otherSide ? true : null,
      { timeout: 15_000, message: `按左侧打开后 DevTools 报的侧不是 ${otherSide}：${await dockSide()}` })

    // 第 3 步：关掉（走产品路径，记住上一侧）→ 重开，必须还是左侧。
    await closeDevTools()
    /**
     * 把分区偏好文件改回 `undocked`（= 会落到下部停靠）。
     *
     * 这一步是这条用例的关键：DevTools 前端自己也会把 `currentDockState` 写进偏好文件，
     * 若不强制造出"文件是旧值"的状态，重开时哪怕**记忆值根本没生效**、光靠文件也能通过
     * ——那就测不到"本次运行实测到的侧优先于滞后文件"这条。故意制造矛盾之后，只有
     * `observedSides` 真的被写入并优先使用，左侧才会被保住。
     */
    await writeFile(prefsFile, JSON.stringify({
      electron: { devtools: { preferences: {
        currentDockState: '"undocked"',
        language: '"browserLanguage"',
        'disable-locale-info-bar': 'true'
      } } }
    }))
    await press(pageViewId)
    await waitFor(async () => (await opened()) ? true : null, { message: '切侧后 F12 没能重新打开 DevTools' })
    await waitFor(async () => (await pageWidth()) < baseline - 100 ? true : null, {
      timeout: 15_000,
      message: `关掉重开没沿用刚切过去的 ${otherSide}（视口 ${await pageWidth()}×${await pageHeight()}，基线 ${baseline}×${baselineHeight}）`
    })
    // 高度不变排除"落到下部停靠"；前端报的侧一致排除"左右配反"。
    assert.equal(await pageHeight(), baselineHeight, '关掉重开后高度变了，说明落到了下部停靠')
    await waitForFront()
    assert.equal(await dockSide(), otherSide,
      '关掉重开后 DevTools 报的停靠侧与刚才切过去的那一侧不一致（回到了偏好文件里的旧值）')
  } finally {
    await close()
    await server.close()
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})

/* ------------------------------------------------------------------ *
 * DevTools 摘挂的归属守卫（2026-11-28 审计 P1）
 *
 * 两个用例分别盯住同一段代码的两条路径：
 * 1. **同一窗口内切标签**：150 ms 定时器必须发现「标签已经不活动了」而收手；
 * 2. **跨窗口移交**：监听器跟着 WebContents 走，但闭包捕获的是旧窗口——移交后旧闭包不能再动手，
 *    新窗口必须接上。第 2 条的时间窗是**无限**的（只要旧窗口还活着），所以它比第 1 条更严重。
 * ------------------------------------------------------------------ */

/** 窗口里当前挂着的**页面**视图（排除外壳自身与 DevTools 自己的视图）。 */
function pageViewsOf(windowHandle) {
  return windowHandle.evaluate((window) => window.contentView.children
    .filter((child) => child.webContents && child.webContents !== window.webContents)
    .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))
    .map((child) => child.webContents.id))
}

/** 在主进程里给某个页面视图按一次键（DevTools 的 F12 只认真实输入事件）。 */
function pressInPage(app, id, keyCode, modifiers = []) {
  return app.evaluate(({ webContents }, input) => {
    const contents = webContents.fromId(input.id)
    if (!contents) throw new Error('页面视图已销毁')
    contents.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode, modifiers: input.modifiers })
  }, { id, keyCode, modifiers })
}

test('DevTools：切走标签后，延迟重挂不会把旧视图挂回来', {
  timeout: 180_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools 会开窗口并抢焦点，留给前台测试'
}, async () => {
  const server = await startFixtureServer({
    '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>',
    '/two': '<!doctype html><meta charset="utf-8"><title>two</title><h1>two</h1>'
  })
  /**
   * 把重挂延迟放大到 1.5 s：正常是 150 ms，用例不可能稳定地"抢在定时器之前切标签"。
   * 这是测试专用旁路（`BAO_DEVTOOLS_REFRESH_MS`），默认不设时行为与生产完全一致。
   */
  const { app, shell, close } = await launchApp({ env: { BAO_DEVTOOLS_REFRESH_MS: '1500' } })
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    let state = await run(shell, { type: 'snapshot' })
    const oneId = activeOf(state).id

    // 复制出一个标签并导航到 /two：两个标签各自有独立的页面视图。
    await run(shell, { type: 'duplicate', id: oneId })
    await waitFor(async () => (await run(shell, { type: 'snapshot' })).tabs.length === 2,
      { message: '复制后应当有两个标签' })
    await address.fill(`${server.baseUrl}/two`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'two', exact: true }).waitFor({ timeout: 30_000 })
    state = await run(shell, { type: 'snapshot' })
    const twoId = activeOf(state).id
    assert.notEqual(twoId, oneId)

    const handle = await app.browserWindow(shell)
    // 视图 id 必须在打开 DevTools **之前**取：打开后 `children` 里会多出 devtools 视图。
    await run(shell, { type: 'select', id: oneId })
    const oneViewId = await waitFor(async () => {
      const ids = await pageViewsOf(handle)
      return ids.length === 1 ? ids[0] : null
    }, { message: '切到第一个标签后应只有它一个页面视图' })
    await run(shell, { type: 'select', id: twoId })
    const twoViewId = await waitFor(async () => {
      const ids = await pageViewsOf(handle)
      return ids.length === 1 && ids[0] !== oneViewId ? ids[0] : null
    }, { message: '切到第二个标签后应只有它一个页面视图' })

    // 回到 /one 并打开 DevTools；然后**立刻**切到 /two（远早于 1.5 s 的定时器）。
    await run(shell, { type: 'select', id: oneId })
    await pressInPage(app, oneViewId, 'F12')
    await waitFor(() => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, oneViewId), { message: 'F12 没有打开 DevTools' })
    await run(shell, { type: 'select', id: twoId })

    // 等过定时器：旧实现会在这一拍把 /one 的视图重新挂到窗口上（两个页面视图并存）。
    await new Promise((done) => setTimeout(done, 2_500))
    const mounted = await pageViewsOf(handle)
    assert.deepEqual(mounted, [twoViewId], `切走标签后仍挂着多余的页面视图：${mounted.join(', ')}（期望只有 ${twoViewId}）`)

    // 切回 /one：视图要能被正常挂回来（守卫不能把正常路径也挡掉）。
    await run(shell, { type: 'select', id: oneId })
    await waitFor(async () => {
      const ids = await pageViewsOf(handle)
      return ids.length === 1 && ids[0] === oneViewId ? true : null
    }, { message: '切回第一个标签后它的视图没有被挂回来' })
  } finally {
    await close()
    await server.close()
  }
})

test('DevTools：标签移到新窗口后，旧窗口不再抢页面、新窗口接管重挂', {
  timeout: 180_000,
  skip: (process.env.BAO_SMOKE_HIDDEN === '1' || process.env.BAO_SMOKE_BACKGROUND === '1') &&
    'DevTools 会开窗口并抢焦点，留给前台测试'
}, async () => {
  const server = await startFixtureServer({
    '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>',
    '/two': '<!doctype html><meta charset="utf-8"><title>two</title><h1>two</h1>'
  })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    let state = await run(shell, { type: 'snapshot' })
    const oneId = activeOf(state).id
    await run(shell, { type: 'add' })
    await address.fill(`${server.baseUrl}/two`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'two', exact: true }).waitFor({ timeout: 30_000 })
    state = await run(shell, { type: 'snapshot' })
    const twoId = activeOf(state).id

    const sourceHandle = await app.browserWindow(shell)
    await run(shell, { type: 'select', id: oneId })
    const oneViewId = await waitFor(async () => {
      const ids = await pageViewsOf(sourceHandle)
      return ids.length === 1 ? ids[0] : null
    }, { message: '第一个标签的页面视图没挂上' })
    await pressInPage(app, oneViewId, 'F12')
    await waitFor(() => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, oneViewId), { message: 'F12 没有打开 DevTools' })

    // 把带 DevTools 的标签拖出到新窗口。源窗口还剩 /two，所以不会因为"空窗口"被关掉——
    // 这正是"旧闭包仍能动手"的条件。
    const bounds = await sourceHandle.evaluate((window) => window.getBounds())
    const moved = await shell.evaluate(({ id, x, y }) =>
      window.baoBrowser.run({ type: 'tearoff', id, screenX: x, screenY: y }),
    { id: oneId, x: bounds.x + bounds.width + 300, y: bounds.y + 80 })
    assert.equal(moved.ok, true, `拖出失败：${moved.code ?? ''}`)

    const target = await waitFor(async () => {
      for (const candidate of await app.windows()) {
        if (candidate.isClosed() || candidate === shell) continue
        const result = await candidate.evaluate(() => window.baoBrowser.run({ type: 'snapshot' })).catch(() => null)
        if (result?.state?.tabs?.some((tab) => tab.id === oneId)) return candidate
      }
      return null
    }, { message: '没有找到接管该标签的新窗口' })
    const targetHandle = await app.browserWindow(target)

    // 移交后页面只能挂在新窗口里。
    await waitFor(async () => {
      const ids = await pageViewsOf(targetHandle)
      return ids.length === 1 && ids[0] === oneViewId ? true : null
    }, { message: '移交后新窗口没有挂上该页面视图' })

    // 在新窗口里关掉再打开 DevTools：旧实现在这里会把页面抢回源窗口。
    await pressInPage(app, oneViewId, 'F12')
    await waitFor(() => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && !contents.isDevToolsOpened())
    }, oneViewId), { message: '新窗口里 F12 没能关掉 DevTools' })
    await pressInPage(app, oneViewId, 'F12')
    await waitFor(() => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, oneViewId), { message: '新窗口里 F12 没能重新打开 DevTools' })
    await new Promise((done) => setTimeout(done, 600))

    const inTarget = await pageViewsOf(targetHandle)
    const inSource = await pageViewsOf(sourceHandle)
    assert.deepEqual(inTarget, [oneViewId], `移交后的页面应当留在新窗口：${inTarget.join(', ')}`)
    assert.ok(!inSource.includes(oneViewId), `页面被旧窗口抢回去了：源窗口挂载 ${inSource.join(', ')}`)
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 原生右键菜单的动作必须和能力入口是同一条路（2026-11-28 审计 P2）。
 *
 * 菜单是系统弹窗，Playwright 点不到；主进程在**未打包构建**里把模板留在
 * `__baoLastTabMenu` 上，用例直接调用某个菜单项的 `click`，然后看能力调用记录。
 * 旧实现是 `click: () => setPinned(tab, …)` 的直连，日志里一条都不会有。
 */
test('标签右键菜单：菜单项走能力入口，留下调用记录', { timeout: 120_000 }, async () => {
  const server = await startFixtureServer({ '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>' })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    const state = await run(shell, { type: 'snapshot' })
    const tabId = state.activeId

    // 弹出菜单（原生弹窗，不阻塞命令通道）。
    await run(shell, { type: 'tab-menu', id: tabId })
    const labels = await waitFor(async () => {
      const list = await app.evaluate(() => {
        const menu = globalThis.__baoLastTabMenu
        return Array.isArray(menu) ? menu.map((item) => item.label ?? item.type) : null
      })
      return list ?? null
    }, { message: '没有取到右键菜单模板' })
    assert.ok(labels.includes('固定标签页'), `菜单里没有「固定标签页」：${labels.join(', ')}`)

    const before = (await app.evaluate(() => globalThis.__baoCapabilityCalls())).length
    const invoked = await app.evaluate(() => {
      const menu = globalThis.__baoLastTabMenu
      const item = menu.find((entry) => entry.label === '固定标签页')
      if (!item || typeof item.click !== 'function') return false
      item.click()
      return true
    })
    assert.equal(invoked, true, '没能调用到菜单项的 click')

    await waitFor(async () => {
      const calls = await app.evaluate(() => globalThis.__baoCapabilityCalls())
      return calls.length > before && calls.some((call) => call.action === 'tab.pin' && call.outcome === 'ok')
        ? true : null
    }, { message: '菜单动作没有留下 tab.pin 的能力调用记录（说明它绕过了能力入口）' })

    // 行为也要真的生效。
    const pinned = await waitFor(async () => {
      const next = await run(shell, { type: 'snapshot' })
      const tab = next.tabs.find((entry) => entry.id === tabId)
      return tab?.pinned ? tab : null
    }, { message: '菜单里的「固定标签页」没有生效' })
    assert.equal(pinned.id, tabId)
  } finally {
    await close()
    await server.close()
  }
})

/** 读一次标签右键菜单的模板（原生菜单点不到，主进程在未打包构建里留了一份）。 */
async function readTabMenu(app, shell, tabId) {
  const opened = await shell.evaluate((id) => window.baoBrowser.run({ type: 'tab-menu', id }), tabId)
  assert.equal(opened.ok, true, `打开右键菜单失败：${opened.code ?? ''}`)
  return waitFor(async () => {
    const items = await app.evaluate(() => {
      const menu = globalThis.__baoLastTabMenu
      return Array.isArray(menu)
        ? menu.map((item) => ({ label: item.label ?? null, type: item.type ?? null, checked: item.checked ?? null }))
        : null
    })
    return items ?? null
  }, { message: '没有取到右键菜单模板' })
}

/**
 * 把「构建 + 弹出」换成"只记模板"。
 *
 * 原生菜单是挂在桌面上的系统弹窗：一次用例里连开四五次会留下同样多个仍在的弹窗，
 * 而这里要验的是**模板本身**（文案 / 勾选 / 点下去变成什么），不是菜单能不能弹出来。
 * `showTabMenu()` 仍然完整执行，只省略 `Menu.popup`。
 */
async function stubTabMenuPopup(app) {
  await app.evaluate(({ Menu }) => {
    const original = Menu.buildFromTemplate
    Menu.buildFromTemplate = (template) => {
      globalThis.__baoLastTabMenu = template
      return { popup() {} }
    }
    globalThis.__baoRestoreTabMenu = () => {
      Menu.buildFromTemplate = original
      delete globalThis.__baoRestoreTabMenu
    }
  })
}

async function restoreTabMenuPopup(app) {
  await app.evaluate(() => {
    globalThis.__baoRestoreTabMenu?.()
    delete globalThis.__baoLastTabMenu
    delete globalThis.__baoStashedTabMenu
  })
}

/** 执行某个菜单项的 click（等价于用户点它）。`stashed` 为真时点的是上一次 `stashTabMenu` 的快照。 */
async function clickTabMenuItem(app, label, stashed = false) {
  return app.evaluate((_electron, args) => {
    const menu = args.stashed ? globalThis.__baoStashedTabMenu : globalThis.__baoLastTabMenu
    const item = (menu ?? []).find((entry) => entry.label === args.label)
    if (!item || typeof item.click !== 'function') return false
    item.click()
    return true
  }, { label, stashed })
}

test('标签搜索和分组支持折叠组内定位、跨窗移交和会话恢复', { timeout: 90_000 }, async () => {
  const profile = await mkdtemp(join(tmpdir(), 'bao-tab-groups-'))
  const server = await startFixtureServer({
    '/requirements': '<title>项目需求</title>',
    '/test-environment': '<title>测试环境</title>',
    '/other': '<title>其他页面</title>'
  })
  let running
  try {
    running = await launchAppAt(profile)
    const { app, shell } = running
    async function open(path, title, add = false) {
      if (add) await run(shell, { type: 'add' })
      const address = shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(server.baseUrl + path)
      await address.press('Enter')
      await shell.getByRole('button', { name: title, exact: true }).waitFor()
      return (await run(shell, { type: 'snapshot' })).activeId
    }
    const first = await open('/requirements', '项目需求')
    const second = await open('/test-environment', '测试环境', true)
    const other = await open('/other', '其他页面', true)
    await stubTabMenuPopup(app)
    try {
      await readTabMenu(app, shell, first)
      assert.equal(await clickTabMenuItem(app, '添加到新组'), true)
      await readTabMenu(app, shell, second)
      assert.equal(await app.evaluate(() => {
        const item = globalThis.__baoLastTabMenu.find((entry) => entry.label === '移到已有组')
        if (!item?.submenu?.length) return false
        item.submenu[0].click()
        return true
      }), true)
    } finally {
      await restoreTabMenuPopup(app)
    }
    const group = (await run(shell, { type: 'snapshot' })).tabs.find((tab) => tab.id === first).group
    const chip = shell.locator('.tab-group-label')
    await chip.click({ button: 'right' })
    await waitFor(() => overlayEval(app, `(() => {
      const form = document.querySelector('.group-card')
      if (!form) return false
      const field = form.querySelector('input')
      field.value = '项目 A'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      form.querySelector('[aria-label="蓝色"]').click()
      form.querySelector('[type="submit"]').click()
      return true
    })()`), { message: '右键组名未打开编辑飞窗' })
    await shell.getByRole('button', { name: '项目 A', exact: true }).waitFor()
    await chip.click()
    await shell.getByRole('button', { name: '测试环境', exact: true }).waitFor({ state: 'detached' })
    // 标签搜索的按钮已从标签栏移除（2026-12-07）：入口改成 Ctrl+Shift+A。
    await pressShortcut(app, 'A', ['control', 'shift'])
    await waitFor(() => overlayEval(app, `(() => {
      const field = document.querySelector('.search-field input')
      if (!field || document.activeElement !== field) return false
      field.value = 'test-environment'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`), { message: '标签搜索输入框未打开' })
    await waitFor(() => overlayEval(app, `(() => {
      const results = document.querySelectorAll('.search-result')
      if (results.length !== 1 || !results[0].textContent.includes('测试环境')) return false
      document.querySelector('.search-field input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return true
    })()`), { message: '搜索没找到折叠组内的标签' })
    await waitFor(async () => (await run(shell, { type: 'snapshot' })).activeId === second)
    await shell.getByRole('button', { name: '测试环境', exact: true }).waitFor()
    await chip.click()

    const secondWindow = app.waitForEvent('window', { predicate: isShellPage })
    const frame = await (await app.browserWindow(shell)).evaluate((window) => window.getBounds())
    await run(shell, { type: 'tearoff', id: other, screenX: frame.x + frame.width + 30, screenY: frame.y + 40, zone: 'outside' })
    const destination = await secondWindow
    // 使用组名按钮产生的格式在目标标签栏上投放，走和跨窗拖拽相同的拖放处理。
    const data = await chip.evaluate((button) => {
      const payload = new DataTransfer()
      button.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: payload }))
      return payload.getData('application/x-bao-tab-group')
    })
    assert.equal(data, group.id)
    await destination.locator('.titlebar').evaluate((bar, id) => {
      const payload = new DataTransfer()
      payload.setData('application/x-bao-tab-group', id)
      bar.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: payload, clientX: bar.clientWidth }))
    }, data)
    const moved = await waitFor(async () => {
      const state = await run(destination, { type: 'snapshot' })
      return state.tabs.some((tab) => tab.id === second) && state
    }, { message: '组没有移到目标窗口' })
    const grouped = moved.tabs.filter((tab) => tab.group?.id === group.id)
    assert.deepEqual(grouped.map((tab) => tab.id), [first, second])
    assert.deepEqual(grouped[0].group, { id: group.id, name: '项目 A', color: 'blue', collapsed: true })
    await run(destination, { type: 'set-setting', key: 'session.startup', value: 'continue' })
    await running.close()
    running = await launchAppAt(profile)
    const restored = await run(running.shell, { type: 'snapshot' })
    const restoredGroup = restored.tabs.filter((tab) => tab.group?.id === group.id)
    // 活动页在首帧到达前可能暂时显示网址，按稳定的页面地址核对成员和顺序。
    assert.deepEqual(restoredGroup.map((tab) => tab.address), [server.baseUrl + '/requirements', server.baseUrl + '/test-environment'])
    assert.deepEqual(restoredGroup[0].group, grouped[0].group)
    await running.shell.locator('.tab-group-label[aria-expanded="false"]').waitFor()

    const existing = restoredGroup[0]
    const tearoff = running.app.waitForEvent('window', { predicate: isShellPage })
    await run(running.shell, { type: 'tearoff', id: existing.id, screenX: frame.x, screenY: frame.y + 40, zone: 'content' })
    const independent = await tearoff
    assert.equal((await run(independent, { type: 'snapshot' })).tabs[0].group, undefined, '单个标签跨窗时应离开原组')
  } finally {
    await running?.close()
    await server.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  }
})

/** 把当前模板整份留个影：之后重新弹出菜单会覆盖 `__baoLastTabMenu`，快照语义要另外验。 */
async function stashTabMenu(app) {
  await app.evaluate(() => {
    globalThis.__baoStashedTabMenu = globalThis.__baoLastTabMenu
  })
}

/**
 * 标签右键菜单的开关项只有一条约定（2026-12-06 用户反馈）：
 * **文案是状态名（恒定不翻转），对钩表示该状态此刻开着。**
 *
 * 旧实现里「保持活跃」是唯一的勾选项，文案却翻成对偶动作：勾着写「允许自动休眠」，
 * 于是同一行同时表达"现在是什么"和"点下去会变成什么"，用户只能二选一猜。
 * 现在三颗开关（固定 / 静音 / 保持活跃）都按这条画，本用例把它钉住：
 * 标签恒定、勾参与状态同步、点一下等于把勾取反。
 */
test('标签右键菜单：三个开关都是「状态名 + 对钩」，勾与状态同步', { timeout: 120_000 }, async () => {
  const server = await startFixtureServer({ '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>' })
  const { app, shell, close } = await launchApp()
  const switches = ['固定标签页', '静音标签页', '保持活跃']
  try {
    await stubTabMenuPopup(app)
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    const tabId = (await run(shell, { type: 'snapshot' })).activeId

    // 初始：三个开关都在，全是未勾的复选项，文案里没有任何"动作式"对偶词。
    const initial = await readTabMenu(app, shell, tabId)
    const labels = initial.filter((item) => item.label).map((item) => item.label)
    for (const name of switches) {
      const item = initial.find((entry) => entry.label === name)
      assert.ok(item, `菜单里没有「${name}」：${labels.join(' / ')}`)
      assert.equal(item.type, 'checkbox', `「${name}」应当是勾选项而不是普通命令项`)
      assert.equal(item.checked, false, `新打开的标签，「${name}」不应被勾上`)
    }
    for (const forbidden of ['允许自动休眠', '取消固定标签页', '取消静音']) {
      assert.ok(!labels.includes(forbidden), `文案不该随状态翻转，仍然出现了「${forbidden}」：${labels.join(' / ')}`)
    }

    // 弹出一次的模板要留影：后面重新弹菜单会覆盖 `__baoLastTabMenu`，快照语义另验。
    await stashTabMenu(app)

    // 勾上 → 生效；再弹一次菜单：同一行文案不变、对钩变真。这就是"勾=状态"的判据。
    assert.equal(await clickTabMenuItem(app, '保持活跃'), true, '没能点到「保持活跃」')
    await waitFor(async () => {
      const tab = (await run(shell, { type: 'snapshot' })).tabs.find((entry) => entry.id === tabId)
      return tab?.keepAwake ? tab : null
    }, { message: '勾上「保持活跃」没有生效' })
    const marked = await readTabMenu(app, shell, tabId)
    const kept = marked.find((entry) => entry.label === '保持活跃')
    assert.equal(kept?.checked, true, '保持活跃已生效，菜单里的「保持活跃」却是空的')
    assert.ok(!marked.some((entry) => entry.label === '允许自动休眠'), '文案仍在翻转：勾上时变成了「允许自动休眠」')

    // 菜单是弹出那一刻的快照：那份"未勾"的旧模板再点一次，结论仍是"要它活跃"（无变化），
    // 不会因为中途状态已变就翻成取消。变什么由快照决定，不是"翻转一下"。
    assert.equal(await clickTabMenuItem(app, '保持活跃', true), true)
    await new Promise((done) => setTimeout(done, 300))
    const stillMarked = (await run(shell, { type: 'snapshot' })).tabs.find((entry) => entry.id === tabId)
    assert.equal(stillMarked.keepAwake, true, '旧快照里的「保持活跃」把已生效的状态翻掉了')

    // 新弹出的菜单（对钩为真）点一下才是取消。
    assert.equal(await clickTabMenuItem(app, '保持活跃'), true)
    await waitFor(async () => {
      const tab = (await run(shell, { type: 'snapshot' })).tabs.find((entry) => entry.id === tabId)
      return tab && tab.keepAwake === false ? tab : null
    }, { message: '取消「保持活跃」没有生效' })

    // 另外两颗开关同样按这条约定：勾着 = 状态在。
    assert.equal(await clickTabMenuItem(app, '固定标签页'), true)
    assert.equal(await clickTabMenuItem(app, '静音标签页'), true)
    await waitFor(async () => {
      const tab = (await run(shell, { type: 'snapshot' })).tabs.find((entry) => entry.id === tabId)
      return tab?.pinned && tab.muted ? tab : null
    }, { message: '勾「固定标签页」/「静音标签页」没有生效' })
    const both = await readTabMenu(app, shell, tabId)
    assert.equal(both.find((entry) => entry.label === '固定标签页')?.checked, true, '已固定的标签，菜单里却没勾上')
    assert.equal(both.find((entry) => entry.label === '静音标签页')?.checked, true, '已静音的标签，菜单里却没勾上')
  } finally {
    await restoreTabMenuPopup(app)
    await close()
    await server.close()
  }
})
