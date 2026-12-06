const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, pressShortcut, startFixtureServer, waitFor, waitForTabLabel } = require('./helpers.cjs')

async function snapshot(shell) {
  const result = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
  assert.equal(result.ok, true)
  return result.state
}

async function navigate(shell, url, title) {
  const address = shell.getByRole('textbox', { name: '地址栏' })
  await address.waitFor()
  await address.fill(url)
  await address.press('Enter')
  await waitForTabLabel(shell, title)
}

async function addTab(shell) {
  const before = await shell.locator('.tab').count()
  await shell.getByRole('button', { name: '新建标签页', exact: true }).click()
  await waitFor(async () => (await shell.locator('.tab').count()) === before + 1, { message: '未新增标签。' })
}

test('标签排序、关闭按钮可见性与鼠标手势', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({
    '/one': page('第一个页面'),
    '/two': page('第二个页面'),
    '/three': page('第三个页面')
  })
  const { app, shell, close } = await launchApp()
  try {
    const labels = shell.locator('.tab .tab-label')
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/three`, '第三个页面')
    assert.deepEqual(await labels.allTextContents(), ['第一个页面', '第二个页面', '第三个页面'])

    // 排序：第三个标签移到最前，选中关系不丢。
    const before = await snapshot(shell)
    const third = before.tabs[2]
    await shell.evaluate(({ id }) => window.baoBrowser.run({ type: 'move', id, index: 0 }), { id: third.id })
    await waitFor(async () => (await labels.allTextContents())[0] === '第三个页面', { message: '排序未生效。' })
    assert.deepEqual(await labels.allTextContents(), ['第三个页面', '第一个页面', '第二个页面'])
    assert.equal((await snapshot(shell)).activeId, third.id)

    // 关闭按钮常驻：未选中的标签上也不隐藏（2026-11-28 反馈：非活跃标签的 × 不该被藏起来）。
    const closeButton = shell.getByRole('button', { name: '关闭标签页：第一个页面' })
    assert.equal(await closeButton.evaluate((element) => getComputedStyle(element).opacity), '1')
    await closeButton.hover()
    assert.equal(await closeButton.evaluate((element) => getComputedStyle(element).opacity), '1')

    // 中键关闭。
    await shell.locator('.tab').nth(1).click({ button: 'middle' })
    await waitFor(async () => (await labels.allTextContents()).length === 2, { message: '中键未关闭标签。' })
    assert.deepEqual(await labels.allTextContents(), ['第三个页面', '第二个页面'])

    // 双击标签栏空白处新建。
    await shell.locator('.tabs').dispatchEvent('dblclick')
    await waitFor(async () => (await labels.allTextContents()).length === 3, { message: '双击标签栏未新建标签。' })
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 标签的焦点环（2026-12-06，用户报告"打开 DevTools 后标签页多了两条浅紫色竖条"）。
 *
 * 现象的本质是**两条被裁掉一半的焦点环**：鼠标点过标签后，焦点留在 `.tab-title` 这颗按钮上；
 * 开关 DevTools 时外壳会经历一次 `focusout`/`focusin`，`:focus-visible` 因此变真，
 * 而环画在撑满标签高度的按钮上、`outline-offset: 1px` 越过 `overflow-x: auto` 的标签栏
 * 上下边界，左右两条竖边被裁掉，只剩首尾两截。
 *
 * 两条判据，缺一不可：
 * 1. **鼠标点标签不夺焦点**（对齐 Chromium 的 `Tab::SetFocusBehavior(ACCESSIBLE_ONLY)`，
 *    `tab.cc:295`）：点完 `document.activeElement` 不该落在 `.tab` 里；
 * 2. **键盘聚焦时环画在 `.tab` 上、向内收**：这样它完整落在滚动口内，不会被裁成竖条。
 *
 * 第 1 条用真实 pointer 序列（Playwright 的 click 就是），第 2 条用键盘 Tab。
 * 注意不能用 `element.focus()` 造焦点：程序化聚焦在"尚无用户交互"时会匹配
 * `:focus-visible`，判据就退化成"只要有环就红"（见 docs/reports/2026-11-24-focus-ring-research.md §3）。
 */
test('标签焦点环：鼠标点标签不夺焦点，键盘聚焦时环完整不被裁切', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/': page('焦点环测试页') })
  const { app, shell, close } = await launchApp()
  try {
    await navigate(shell, server.baseUrl, '焦点环测试页')

    // ① 鼠标点标签：焦点**不能**落进标签（否则 DevTools 开关一次就把环画出来）。
    await shell.locator('.tab.selected .tab-title').click()
    const afterClick = await shell.evaluate(() => {
      const tab = document.querySelector('.tab.selected')
      return {
        insideTab: Boolean(document.activeElement?.closest('.tab')),
        titleFocusVisible: tab?.querySelector('.tab-title')?.matches(':focus-visible') ?? null,
        tabOutline: getComputedStyle(tab).outlineStyle
      }
    })
    assert.equal(afterClick.insideTab, false,
      '鼠标点标签把焦点交给了标签按钮（Chromium 的标签只在无障碍模式下接受焦点）')
    assert.equal(afterClick.titleFocusVisible, false, '鼠标点标签后标签标题匹配了 :focus-visible')
    assert.equal(afterClick.tabOutline, 'none', `鼠标点标签后标签上出现了焦点环：${JSON.stringify(afterClick)}`)

    // ② 键盘 Tab 到标签标题：环必须存在，并且画在 `.tab` 上、向内收（不会被滚动口裁掉）。
    //    先把焦点交回外壳（点标题栏空白 → `body`），再从标签栏方向 Tab 回去。
    await shell.mouse.click(600, 25)
    let tabbed
    for (let attempt = 0; attempt < 8 && !tabbed; attempt += 1) {
      await shell.keyboard.press('Tab')
      const state = await shell.evaluate(() => {
        const strip = document.querySelector('.tabs').getBoundingClientRect()
        const tab = document.querySelector('.tab.selected')
        const title = tab?.querySelector('.tab-title')
        const style = getComputedStyle(tab)
        const rect = tab.getBoundingClientRect()
        return {
          focused: document.activeElement === title,
          focusVisible: Boolean(title?.matches(':focus-visible')),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineOffset: style.outlineOffset,
          // 环的纵向范围必须落在标签栏的滚动口里，否则左右竖边会被裁掉。
          fitsInsideStrip: rect.top >= strip.top && rect.bottom <= strip.bottom
        }
      })
      if (state.focusVisible) tabbed = state
    }
    assert.ok(tabbed, '键盘 Tab 到标签后没有焦点环（a11y 回退）')
    assert.equal(tabbed.outlineStyle, 'solid', `标签的键盘焦点环没有画出来：${JSON.stringify(tabbed)}`)
    assert.equal(tabbed.outlineWidth, '2px')
    // 负 offset = 向内画：环落在标签盒内部，才不会被 `overflow-x: auto` 的标签栏裁掉。
    assert.ok(Number.parseFloat(tabbed.outlineOffset) <= 0,
      `标签焦点环画在了盒子外侧（offset=${tabbed.outlineOffset}），会被标签栏裁成竖条`)
    assert.equal(tabbed.fitsInsideStrip, true, '标签盒超出标签栏滚动口，焦点环的竖边会被裁掉')
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 通过外壳**真实的 pointer 事件**拖动标签：`pointerdown/pointermove/pointerup` →
 * 渲染层 `dropIndex`（插槽 → 最终索引换算）→ `move` IPC → 主进程重排。
 *
 * 坐标由窗口位置 + 客户区坐标反推（`dropIndex` 里正好相减），隐藏冒烟下也成立。
 */
async function dragTab(shell, fromTitle, toTitle, side) {
  await shell.evaluate(({ fromTitle, toTitle, side }) => {
    const find = (title) => [...document.querySelectorAll('.tab')].find(
      (tab) => tab.querySelector('.tab-title')?.getAttribute('title') === title)
    const dragged = find(fromTitle)
    const target = find(toTitle)
    if (!dragged || !target) throw new Error(`找不到标签：${fromTitle} → ${toTitle}`)
    // 上一次落位的位移动画（200ms）若还在跑，量到的坐标是动画中间态。真实用户不会
    // 在上一次动画没走完时立刻抓下一个标签，测试里连发三次拖动则会 —— 先让它收尾。
    // 跳过无限循环动画：`finish()` 对 `Infinity` 的 endTime 会抛 InvalidStateError
    // （156 起的过渡/加载动画会进 getAnimations()，142 不会，2026-12-05 迁移时踩到）。
    for (const animation of document.getAnimations()) {
      try { if (Number.isFinite(animation.effect?.getComputedTiming()?.endTime ?? Infinity)) animation.finish() } catch { /* 不可 finish 的动画忽略 */ }
    }
    const strip = document.querySelector('.tabs').getBoundingClientRect()
    const from = dragged.getBoundingClientRect()
    const to = target.getBoundingClientRect()
    const startX = window.screenX + from.left + from.width / 2
    const startY = window.screenY + strip.top + strip.height / 2
    const dropX = window.screenX + (side === 'left' ? to.left + to.width * 0.25 : to.left + to.width * 0.75)
    // 纵向留在标签栏里：dropIndex 任一轴越界都会交给 tearoff 判定。
    const dropY = startY
    const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' }
    const fire = (type, screenX, screenY) => dragged.dispatchEvent(new PointerEvent(type, {
      ...init, screenX, screenY, clientX: screenX - window.screenX, clientY: screenY - window.screenY
    }))
    fire('pointerdown', startX, startY)
    fire('pointermove', dropX, dropY)
    fire('pointerup', dropX, dropY)
  }, { fromTitle, toTitle, side })
}

/** 等主进程的标签顺序变成期望值；超时会把当前顺序带进报错。 */
async function waitForOrder(shell, expected) {
  return waitFor(async () => {
    const current = (await snapshot(shell)).tabs.map((tab) => tab.title)
    return current.join('|') === expected.join('|') ? current : null
  }, { message: `标签顺序应为 ${expected.join('|')}` })
}

async function pinByTitle(shell, title) {
  const tab = (await snapshot(shell)).tabs.find((item) => item.title === title)
  assert.ok(tab, `找不到标签 ${title}`)
  const result = await shell.evaluate((id) => window.baoBrowser.run({ type: 'pin', id }), tab.id)
  assert.equal(result.ok, true, `固定标签失败：${result.code ?? ''}`)
  return tab.id
}

test('横向拖拽按「移除被拖项后的最终索引」落位，固定前缀不被跨越', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({
    '/one': page('第一个页面'),
    '/two': page('第二个页面'),
    '/three': page('第三个页面')
  })
  const { app, shell, close } = await launchApp()
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/three`, '第三个页面')
    await waitForOrder(shell, ['第一个页面', '第二个页面', '第三个页面'])

    // 向右拖：落点在第二个标签右半（插槽 2）。最终索引必须是 1，否则会多移一位、
    // 把第三个标签吞到最左（本次回归点）。
    await dragTab(shell, '第一个页面', '第二个页面', 'right')
    await waitForOrder(shell, ['第二个页面', '第一个页面', '第三个页面'])

    // 相邻项中线左侧：不越过。
    await dragTab(shell, '第一个页面', '第二个页面', 'left')
    await waitForOrder(shell, ['第一个页面', '第二个页面', '第三个页面'])

    // 向左跨两项：插槽与最终索引相同。
    await dragTab(shell, '第三个页面', '第一个页面', 'left')
    await waitForOrder(shell, ['第三个页面', '第一个页面', '第二个页面'])

    // 固定分组边界：固定第一个页面后，固定标签始终占最左前缀。
    const pinnedId = await pinByTitle(shell, '第一个页面')
    await waitForOrder(shell, ['第一个页面', '第三个页面', '第二个页面'])

    // 未固定标签拖到固定标签左侧：夹到固定组之后，但仍在未固定组里移动。
    await dragTab(shell, '第二个页面', '第一个页面', 'left')
    await waitForOrder(shell, ['第一个页面', '第二个页面', '第三个页面'])

    // 固定标签拖向未固定组：不允许越过固定前缀，顺序不变。
    // 这里不睡固定时长断言"没变化"：紧接一次**可观察**的普通排序，IPC 同通道按序处理，
    // 等到它的结果落定就说明上一条 move 也已经被主进程处理过了。
    await dragTab(shell, '第一个页面', '第三个页面', 'right')
    await dragTab(shell, '第三个页面', '第二个页面', 'left')
    await waitForOrder(shell, ['第一个页面', '第三个页面', '第二个页面'])
    const final = await snapshot(shell)
    assert.equal(final.tabs[0].id, pinnedId, '固定标签应保持在最左前缀')
    assert.equal(final.tabs[0].pinned, true)
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 拖到指定的窗口内横坐标：用于"换位边界""+ 号区域"这类必须精确落点的用例。
 * 抓点固定在标签中心（与真实操作一致），纵向留在标签栏里。
 */
async function dragTabToClientX(shell, fromTitle, clientX, yOffset = 0) {
  await shell.evaluate(({ fromTitle, clientX, yOffset }) => {
    const find = (title) => [...document.querySelectorAll('.tab')].find(
      (tab) => tab.querySelector('.tab-title')?.getAttribute('title') === title)
    const dragged = find(fromTitle)
    if (!dragged) throw new Error(`找不到标签：${fromTitle}`)
    // 上一次落位的位移动画若还在跑，量到的坐标是动画中间态。
    // 跳过无限循环动画：`finish()` 对 `Infinity` 的 endTime 会抛 InvalidStateError
    // （156 起的过渡/加载动画会进 getAnimations()，142 不会，2026-12-05 迁移时踩到）。
    for (const animation of document.getAnimations()) {
      try { if (Number.isFinite(animation.effect?.getComputedTiming()?.endTime ?? Infinity)) animation.finish() } catch { /* 不可 finish 的动画忽略 */ }
    }
    const strip = document.querySelector('.tabs').getBoundingClientRect()
    const from = dragged.getBoundingClientRect()
    const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' }
    const fire = (type, screenX, screenY) => dragged.dispatchEvent(new PointerEvent(type, {
      ...init, screenX, screenY, clientX: screenX - window.screenX, clientY: screenY - window.screenY
    }))
    const y = window.screenY + strip.top + strip.height / 2 + yOffset
    fire('pointerdown', window.screenX + from.left + from.width / 2, y)
    fire('pointermove', window.screenX + clientX, y)
    fire('pointerup', window.screenX + clientX, y)
  }, { fromTitle, clientX, yOffset })
}

/**
 * 按一条路径拖动：`points` 里每一项是 `{ x, yOffset }`（窗口内坐标 + 相对标签栏中线的纵向偏移）。
 * 松手落在最后一个点上。用于"先拖进页面区、再拖回标签栏"这类必须多段移动的用例。
 *
 * `options.release === false` 时不发 `pointerup`，把派发能力留在页面上交给
 * `dragTabMove` / `releaseDragPath`：用于验证"左键仍按住"时的中间状态。
 */
async function dragTabPath(shell, fromTitle, points, options = {}) {
  await shell.evaluate(({ fromTitle, points, release }) => {
    const find = (title) => [...document.querySelectorAll('.tab')].find(
      (tab) => tab.querySelector('.tab-title')?.getAttribute('title') === title)
    const dragged = find(fromTitle)
    if (!dragged) throw new Error(`找不到标签：${fromTitle}`)
    // 跳过无限循环动画：`finish()` 对 `Infinity` 的 endTime 会抛 InvalidStateError
    // （156 起的过渡/加载动画会进 getAnimations()，142 不会，2026-12-05 迁移时踩到）。
    for (const animation of document.getAnimations()) {
      try { if (Number.isFinite(animation.effect?.getComputedTiming()?.endTime ?? Infinity)) animation.finish() } catch { /* 不可 finish 的动画忽略 */ }
    }
    const stripEl = document.querySelector('.tabs')
    const strip = stripEl.getBoundingClientRect()
    const from = dragged.getBoundingClientRect()
    const centreY = window.screenY + strip.top + strip.height / 2
    const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' }
    /*
     * move/up 派发在**标签栏容器**上，不是在标签元素上：detach 之后那个元素会从 DOM 消失，
     * 派发给它的事件既不会冒泡到容器、也不对应真实指针捕获的行为（真实情况下捕获在容器上，
     * 事件就落在容器上）。
     */
    const fire = (type, x, y) => stripEl.dispatchEvent(new PointerEvent(type, {
      ...init, screenX: window.screenX + x, screenY: y, clientX: x, clientY: y - window.screenY
    }))
    dragged.dispatchEvent(new PointerEvent('pointerdown', {
      ...init, screenX: window.screenX + from.left + from.width / 2, screenY: centreY,
      clientX: from.left + from.width / 2, clientY: centreY - window.screenY
    }))
    for (const point of points) fire('pointermove', point.x, centreY + point.yOffset)
    const last = points[points.length - 1]
    if (release) {
      fire('pointerup', last.x, centreY + last.yOffset)
      return
    }
    // 不松手：后续由 `dragTabMove` / `releaseDragPath` 继续派发。
    window.__baoDragFire = fire
    window.__baoDragCentreY = centreY
    window.__baoDragLast = { x: last.x, y: centreY + last.yOffset }
  }, { fromTitle, points, release: options.release !== false })
}

/** 左键仍按住时再走一步（配合 `dragTabPath` 的 `release: false`）。 */
async function dragTabMove(shell, x, yOffset = 0) {
  await shell.evaluate(({ x, yOffset }) => {
    if (!window.__baoDragFire) throw new Error('没有按住中的拖动路径')
    const y = window.__baoDragCentreY + yOffset
    window.__baoDragFire('pointermove', x, y)
    window.__baoDragLast = { x, y }
  }, { x, yOffset })
}

/** 松手：以最后一次位置为释放点，并清掉挂在页面上的派发能力。 */
async function releaseDragPath(shell) {
  await shell.evaluate(() => {
    const fire = window.__baoDragFire
    const last = window.__baoDragLast
    if (!fire || !last) throw new Error('没有待松手的拖动路径')
    delete window.__baoDragFire
    delete window.__baoDragCentreY
    delete window.__baoDragLast
    fire('pointerup', last.x, last.y)
  })
}

/**
 * 换位判据与 Chromium 对齐的回归：**被拖标签的左缘越过「相邻候选槽的中点」才换位**。
 *
 * Chromium 的判据是"取离被拖矩形最近的候选槽"（`tab_strip.cc:976` `min_distance`），
 * 所以分界就是两个候选左缘的中点，不是指针坐标、也不是邻居中线。
 *
 * 候选槽按"被拖项已从布局里摘掉"来算（`CalculateIdealX` 里
 * `ideal_x -= dragged_bounds.width() - tab_overlap`，`tab_strip.cc:1094`）。
 * 三个标签、盒宽 256、压盖 18（步进 238）时：
 *
 *   原布局：  tab0 @12        tab1 @250       tab2 @488
 *   摘掉 tab0 后：tab1 → 12   tab2 → 250
 *   候选槽左缘：k=0 → 12      k=1 → 250       （中点 = 131）
 *
 * 抓点在标签中心 → 被拖左缘 = 指针 − 128。所以指针 259 对应左缘 131（平手，仍取靠前），
 * 指针 260 对应 132 → 换位。压盖前的步进是 256，同样的判据会落在 140，差 9 = 压盖/2。
 */
test('拖拽换位按「与目标槽重叠一半」判定，落在 + 号区域仍是排序', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({
    '/one': page('第一个页面'),
    '/two': page('第二个页面'),
    '/three': page('第三个页面')
  })
  const { app, shell, close } = await launchApp()
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/three`, '第三个页面')
    await waitForOrder(shell, ['第一个页面', '第二个页面', '第三个页面'])

    const boxes = await shell.evaluate(() => {
      const box = (element) => {
        const rect = element.getBoundingClientRect()
        return { left: rect.left, width: rect.width }
      }
      const tabs = [...document.querySelectorAll('.tab')]
      // 实际压盖 = 盒宽 − 相邻左缘间距；候选槽中点 = 第一个候选左缘 + 步进/2。
      const step = tabs[1].getBoundingClientRect().left - tabs[0].getBoundingClientRect().left
      const first = tabs[0].getBoundingClientRect()
      return {
        second: box(tabs[1]),
        plus: box(document.querySelector('.add-tab-slot')),
        step,
        // 被拖标签左缘的分界（源码里的中点判据）。
        boundary: first.left + step / 2,
        grabOffset: first.width / 2
      }
    })

    // 差 1px：被拖左缘还没到中点 → 顺序不变。
    await dragTabToClientX(shell, '第一个页面', boxes.grabOffset + boxes.boundary - 1)
    // 这里断言的是"没发生变化"，只能等一次落定再读。
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(
      (await snapshot(shell)).tabs.map((tab) => tab.title),
      ['第一个页面', '第二个页面', '第三个页面'],
      '未越过半格就换了位（判据退化回"指针压中线"）'
    )

    // 越过 1px：与第二个换位。
    await dragTabToClientX(shell, '第一个页面', boxes.grabOffset + boxes.boundary + 1)
    await waitForOrder(shell, ['第二个页面', '第一个页面', '第三个页面'])

    // 指针压在 + 号上松手：仍按排序处理（落到末尾），且不会拖出窗口。
    await dragTabToClientX(shell, '第一个页面', boxes.plus.left + 4)
    await waitForOrder(shell, ['第二个页面', '第三个页面', '第一个页面'])
    assert.equal((await snapshot(shell)).tabs.length, 3, '+ 号区域松手不该把标签拖出窗口')

    // 指针还在 41px 的标签栏带里（只是偏下）：仍算排序。
    await dragTabToClientX(shell, '第一个页面', boxes.grabOffset + boxes.boundary - 1, 12)
    await waitForOrder(shell, ['第一个页面', '第二个页面', '第三个页面'])
    assert.equal((await snapshot(shell)).tabs.length, 3, '标签栏带内松手不该走 tearoff')

    // 落到工具栏（`chrome` 分区）：取消 —— 顺序不变，也不建新窗。
    // 落点特意取"如果按排序处理就会换位"的位置（越过候选槽中点），才能区分二者。
    await dragTabToClientX(shell, '第一个页面', boxes.grabOffset + boxes.boundary + 20, 40)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(
      (await snapshot(shell)).tabs.map((tab) => tab.title),
      ['第一个页面', '第二个页面', '第三个页面'],
      '工具栏落点应取消：既不排序也不拖出'
    )

    // 落到页面区（`content` 分区）：拖出 —— 源窗口少一个标签，标签去新窗口。
    await dragTabToClientX(shell, '第一个页面', boxes.plus.left + 4, 120)
    await waitFor(async () => (await snapshot(shell)).tabs.length === 2, {
      message: '落到页面区应把标签拖出窗口'
    })
    assert.ok(
      !(await snapshot(shell)).tabs.some((tab) => tab.title === '第一个页面'),
      '被拖出的标签不应留在源窗口'
    )
  } finally {
    await close()
    await server.close()
  }
})

test('快捷键与撤销关闭恢复导航栈', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/one': page('第一个页面'), '/two': page('第二个页面') })
  const { app, shell, close } = await launchApp()
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    assert.equal((await snapshot(shell)).tabs[0].canGoBack, true)

    // Ctrl+W 关闭唯一标签：自动补一个空白标签，并进入可撤销状态。
    await pressShortcut(app, 'w', ['control'])
    await waitFor(async () => (await snapshot(shell)).undoCount === 1, { message: '关闭标签后未进入可撤销状态。' })
    assert.equal((await snapshot(shell)).tabs.length, 1)

    // Ctrl+Shift+T 撤销关闭：恢复原地址与导航栈。
    await pressShortcut(app, 'T', ['control', 'shift'])
    const restored = await waitFor(async () => {
      const state = await snapshot(shell)
      return state.tabs.find((tab) => tab.address.endsWith('/two') && tab.canGoBack) ?? null
    }, { message: '撤销关闭未恢复导航栈。' })
    assert.ok(restored)
    assert.equal((await snapshot(shell)).undoCount, 0)

    // 没有可撤销项时返回稳定错误码。
    const empty = await shell.evaluate(() => window.baoBrowser.run({ type: 'undo-close' }))
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'nothing-to-undo')

    // Ctrl+T 新建、Ctrl+Tab 切换。
    const beforeAdd = (await snapshot(shell)).tabs.length
    await pressShortcut(app, 't', ['control'])
    await waitFor(async () => (await snapshot(shell)).tabs.length === beforeAdd + 1, { message: 'Ctrl+T 未新建标签。' })
    const activeBefore = (await snapshot(shell)).activeId
    await pressShortcut(app, 'Tab', ['control'])
    await waitFor(async () => (await snapshot(shell)).activeId !== activeBefore, { message: 'Ctrl+Tab 未切换标签。' })
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 拖动期跟随窗口（Chromium 的 detach）：离开标签栏带就把标签摘进一个新窗口，
 * 松手定位置；中途拖回标签栏带则回挂源窗口。
 *
 * 窗口数必须用主进程的事实（`BrowserWindow.getAllWindows()`）—— Playwright 的
 * `app.windows()` 看不到 primary 后来新建的窗口。
 */
test('拖动中摘到跟随窗口：落在页面区留下窗口，拖回标签栏则回挂', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/one': page('第一个页面'), '/two': page('第二个页面') })
  const { app, shell, close } = await launchApp()
  const windowsInMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const titles = async () => (await snapshot(shell)).tabs.map((tab) => tab.title)
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    await waitForOrder(shell, ['第一个页面', '第二个页面'])

    // 拖进页面区再拖回标签栏：跟随窗口必须被收掉，标签回到原位，一切都当没发生。
    const before = await windowsInMain()
    await dragTabPath(shell, '第一个页面', [{ x: 400, yOffset: 120 }, { x: 120, yOffset: 0 }])
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.deepEqual(
      { titles: await titles(), windows: await windowsInMain() },
      { titles: ['第一个页面', '第二个页面'], windows: before },
      '拖回标签栏后应回挂源窗口，且不留下跟随窗口'
    )

    // 拖进页面区松手：跟随窗口就地落定，源窗口少一个标签。
    await dragTabPath(shell, '第一个页面', [{ x: 400, yOffset: 120 }])
    await waitFor(async () => {
      const list = await titles()
      return list.join('|') === '第二个页面' ? true : null
    }, { message: '在页面区松手应把标签留在跟随窗口里' })
    assert.equal(await windowsInMain(), before + 1, '页面区松手后应多出一个窗口')
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 用户口径的回归：发生 tearoff 后**左键仍按住**，把指针指回标签栏带就应立刻取消，
 * 不等松手（Chromium 的 reattach）。分三段验证：先确认跟随窗口真的建出来了，
 * 再在不发 `pointerup` 的前提下指回标签栏，最后才松手 —— 避免"什么都没发生"被误判成通过。
 */
test('按住左键指回标签栏立即取消 tearoff，不等松手', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/one': page('第一个页面'), '/two': page('第二个页面') })
  const { app, shell, close } = await launchApp()
  const windowsInMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const titles = async () => (await snapshot(shell)).tabs.map((tab) => tab.title)
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    await waitForOrder(shell, ['第一个页面', '第二个页面'])

    const before = await windowsInMain()
    // 只拖进页面区，先不松手：等跟随窗口真的出现。
    await dragTabPath(shell, '第一个页面', [{ x: 400, yOffset: 120 }], { release: false })
    await waitFor(async () => (await windowsInMain()) === before + 1, {
      message: '拖进页面区应先把标签摘进跟随窗口'
    })

    // 左键仍按住、指回标签栏带：跟随窗口当场收掉，标签回到源窗口原位。
    await dragTabMove(shell, 120, 0)
    await waitFor(async () => (await windowsInMain()) === before, {
      message: '按住左键指回标签栏后应立即取消 tearoff 并收掉跟随窗口'
    })
    assert.deepEqual(await titles(), ['第一个页面', '第二个页面'], '指回标签栏后标签应立即回挂原位')

    // 回挂之后活动标签必须还是原来那个（被拖的是后台标签，Chromium 不会因此换选中）。
    const afterReattach = await snapshot(shell)
    assert.equal(
      afterReattach.tabs.find((tab) => tab.id === afterReattach.activeId)?.title,
      '第二个页面',
      '回挂不该把被拖的后台标签变成活动标签'
    )

    /*
     * 不松手继续往下拖：必须能**再摘一次**。这是用户口径的回归 —— 早先在"指回标签栏"
     * 那一步就把手势结束了（`tabDrag = undefined`），第二段拖动完全没反应。
     */
    await dragTabMove(shell, 400, 120)
    await waitFor(async () => (await windowsInMain()) === before + 1, {
      message: '回挂之后不松手再拖出去，应能重新摘进跟随窗口'
    })
    assert.deepEqual(await titles(), ['第二个页面'], '第二次摘出后源窗口应只剩另一个标签')

    await releaseDragPath(shell)
    await waitFor(async () => (await windowsInMain()) === before + 1, {
      message: '第二次拖出的落点应就地留下跟随窗口'
    })
    assert.deepEqual(await titles(), ['第二个页面'], '松手后标签应留在跟随窗口里')
  } finally {
    await close()
    await server.close()
  }
})

/** 主进程里的全部窗口矩形（DIP）：Playwright 的 `app.windows()` 看不到后来新建的窗口。 */
function allWindows(app) {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => ({ id: win.id, ...win.getBounds() })))
}

/**
 * 跟随窗口**不随指针变大**，并且落在"指针 − 抓取偏移"这个锚点上。
 *
 * 两个都是真机才暴露的缺陷（150% 缩放）：
 * 1. 只调 `setPosition` 时，DIP ↔ 物理像素来回取整会在每条边上多 1 px，一帧一帧累积，
 *    真机实测一次拖动从 1100×760 长到 1517×1177；
 * 2. `placeWindow` 默认还会往左上挪 120/16（"别盖住落点"），跟随窗口于是跳一下且再也不对齐。
 *
 * 用合成指针事件也能覆盖：这两条都在主进程的几何账上，与输入来源无关。
 */
test('跟随窗口跟手时尺寸不涨、落点锚在指针上', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/one': page('第一个页面'), '/two': page('第二个页面') })
  const { app, shell, close } = await launchApp()
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    await addTab(shell)
    await navigate(shell, `${server.baseUrl}/two`, '第二个页面')
    await waitForOrder(shell, ['第一个页面', '第二个页面'])

    const source = (await allWindows(app))[0]
    assert.ok(source, '应只有一个源窗口')
    // 先摘出去（不松手），拿到跟随窗口的初始矩形。
    await dragTabPath(shell, '第一个页面', [{ x: 400, yOffset: 120 }], { release: false })
    const follow = await waitFor(async () => {
      const list = await allWindows(app)
      return list.length === 2 ? list.find((win) => win.id !== source.id) ?? null : null
    }, { message: '拖进页面区应先摘出跟随窗口' })

    /*
     * 指针在页面区里走一段（每步都换坐标，模拟真实拖动）。尺寸必须原地不动：
     * 松手前的每一步都会让窗口跟手一次，只调 `setPosition` 时每步都会涨 1–2 px。
     */
    const widths = [follow.width]
    const heights = [follow.height]
    for (let step = 0; step < 8; step += 1) {
      await dragTabMove(shell, 360 + step * 12, 120 + step * 8)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const now = (await allWindows(app)).find((win) => win.id === follow.id)
      assert.ok(now, '跟随窗口不应在拖动中消失')
      widths.push(now.width)
      heights.push(now.height)
    }
    const spread = (values) => Math.max(...values) - Math.min(...values)
    assert.ok(
      spread(widths) <= 3 && spread(heights) <= 3,
      `跟随窗口在拖动中胀了：宽 ${widths.join(',')} 高 ${heights.join(',')}（真机就绪的窗口应当原地不动）`
    )

    /*
     * 锚点：跟随窗口左上角 = 指针 − (160, 20)。
     *
     * `__baoDragLast` 的 x 是**客户区**坐标、y 是**屏幕**坐标（见 `dragTabPath` 的 fire），
     * 这里换成屏幕坐标再比。
     */
    const pointer = await shell.evaluate(() => ({
      screenX: window.screenX + window.__baoDragLast.x,
      screenY: window.__baoDragLast.y
    }))
    /*
     * 轮询而不是立刻断言：`drag-move` 是一次 IPC，主进程处理完才改窗口矩形；并发跑冒烟时
     * 排队会明显一点。这里要证明的是"最终跟到锚点上"，不是"在同一毫秒内"。
     */
    const settled = await waitFor(async () => {
      const now = (await allWindows(app)).find((win) => win.id === follow.id)
      if (!now) return null
      const okX = Math.abs(now.x - (pointer.screenX - 160)) <= 3
      const okY = Math.abs(now.y - (pointer.screenY - 20)) <= 3
      return okX && okY ? now : null
    }, {
      message: `跟随窗口没跟到锚点：期望 (${pointer.screenX - 160}, ${pointer.screenY - 20})，` +
        `实际 ${JSON.stringify((await allWindows(app)).find((win) => win.id === follow.id))}`
    })
    assert.equal(settled.id, follow.id)

    await releaseDragPath(shell)
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 按**绝对屏幕坐标**派发指针事件。
 *
 * 整窗拖动时窗口会跟着指针一起动，而 `dragTabPath` 是按"窗口原点 + 客户区坐标"算
 * `screenX` 的 —— 窗口一动它就漂了。真机的指针位置是屏幕绝对坐标，与窗口在哪无关，
 * 所以这里直接把增量加在按下点（绝对坐标）上。
 */
/**
 * 造一条拖动指针路径。
 *
 * **坐标系必须与判据同源**（2026-12-05 修正）：外壳用 `window.screenX` 算起点，
 * 而断言用主进程 `BrowserWindow.getBounds().x` 当终点——这两个值在 156 / 150% 下**不再相等**：
 *
 * | 内核 | `getBounds().x` | `window.screenX` | 差 |
 * |---|---|---|---|
 * | 142 / E39 | 300 | 300 | 0 |
 * | 156 / E45 | 300 | **293** | **−7** |
 *
 * 156 起无边框窗口的 `screenX` 报的是**客户区原点**，而 `getBounds()` 报的是窗口矩形。
 * 两者相差的不是常数（跟边框/缩放取整有关），所以「用 A 当起点、用 B 当终点」必然差固定值。
 *
 * 修法：把**窗口原点的权威值**一并传进来（`origin`），DOM 只负责算标签相对窗口的偏移。
 * 这样起点与终点同源，位移判据才是真的在测「窗口有没有跟着指针走」。
 */
async function windowDragPath(shell, points, options = {}) {
  await shell.evaluate(({ points, release, origin }) => {
    const dragged = document.querySelector('.tab')
    if (!dragged) throw new Error('找不到标签')
    // 跳过无限循环动画：`finish()` 对 `Infinity` 的 endTime 会抛 InvalidStateError
    // （156 起的过渡/加载动画会进 getAnimations()，142 不会，2026-12-05 迁移时踩到）。
    for (const animation of document.getAnimations()) {
      try { if (Number.isFinite(animation.effect?.getComputedTiming()?.endTime ?? Infinity)) animation.finish() } catch { /* 不可 finish 的动画忽略 */ }
    }
    const box = dragged.getBoundingClientRect()
    // origin = 主进程视角的窗口左上角（getBounds 语义）；无 origin 时退回 screenX
    const winX = origin?.x ?? window.screenX
    const winY = origin?.y ?? window.screenY
    const startX = winX + box.left + box.width / 2
    const startY = winY + box.top + box.height / 2
    const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, pointerType: 'mouse' }
    const fire = (target, type, screenX, screenY) => target.dispatchEvent(new PointerEvent(type, {
      ...init, screenX, screenY, clientX: screenX - window.screenX, clientY: screenY - window.screenY
    }))
    // pointerdown 落在标签上（拖动从标签开始），move/up 落在 document（真机上指针捕获在容器）。
    fire(dragged, 'pointerdown', startX, startY)
    for (const point of points) fire(document, 'pointermove', startX + point.dx, startY + point.dy)
    if (release) {
      const last = points[points.length - 1]
      fire(document, 'pointerup', startX + last.dx, startY + last.dy)
    }
  }, { points, release: options.release !== false, origin: options.origin })
}

/**
 * 单标签：按住标签拖的是**整扇窗口**（Chromium 的 `TabStrip` 语义）。
 *
 * 三个约束一起断言，缺一个就会退回旧行为：
 * 1. 窗口按指针位移移动，尺寸不变（`setPosition` 的老毛病：每帧涨 1–2 px）；
 * 2. 标签**不进入拖动视觉**（不进 `.dragging`、不带 transform）—— 拖的是窗口，不是标签；
 * 3. 不摘跟随窗口、不开新窗口；命令通道回 `tearoff-last-tab`。
 */
test('单标签：按住拖动移动整扇窗口，不摘出也不动标签', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/one': page('第一个页面') })
  const { app, shell, close } = await launchApp()
  const windowsInMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  try {
    await navigate(shell, `${server.baseUrl}/one`, '第一个页面')
    assert.equal((await snapshot(shell)).tabs.length, 1, '前置：只有一个标签')
    assert.equal(await windowsInMain(), 1)

    const origin = (await allWindows(app))[0]
    const delta = { dx: 80, dy: 60 }
    // 把主进程视角的窗口原点传进去，让指针起点与下面的判据同源（见 windowDragPath 注释）。
    await windowDragPath(shell, [{ dx: 30, dy: 20 }, { dx: 55, dy: 40 }, delta],
      { origin: { x: origin.x, y: origin.y } })

    const moved = await waitFor(async () => {
      const now = (await allWindows(app))[0]
      if (!now) return null
      return Math.abs(now.x - (origin.x + delta.dx)) <= 3 && Math.abs(now.y - (origin.y + delta.dy)) <= 3 ? now : null
    }, {
      message: `窗口没跟着指针走：期望 (${origin.x + delta.dx}, ${origin.y + delta.dy})，` +
        `实际 ${JSON.stringify((await allWindows(app))[0])}`
    })
    assert.ok(
      Math.abs(moved.width - origin.width) <= 2 && Math.abs(moved.height - origin.height) <= 2,
      `拖动整窗时尺寸变了：${origin.width}x${origin.height} → ${moved.width}x${moved.height}`
    )
    assert.equal(await windowsInMain(), 1, '拖整窗不该摘出跟随窗口')

    // 拖的是窗口，标签本身不能有拖动反馈（`dragging` 类会连带出现让位/位移）。
    const visuals = await shell.evaluate(() => {
      const tab = document.querySelector('.tab')
      return { dragging: document.querySelectorAll('.tab.dragging').length, transform: getComputedStyle(tab).transform }
    })
    assert.equal(visuals.dragging, 0, '单标签拖动不该让标签进入拖动状态')
    assert.ok(
      visuals.transform === 'none' || visuals.transform === 'matrix(1, 0, 0, 1, 0, 0)',
      `单标签拖动时标签带了位移：${visuals.transform}`
    )
    assert.deepEqual(
      (await snapshot(shell)).tabs.map((tab) => tab.title),
      ['第一个页面'],
      '标签应原样留在窗口里'
    )

    // 命令通道：同一道守卫，稳定错误码（自动化/将来"移到新窗口"入口共用）。
    const tabId = (await snapshot(shell)).tabs[0].id
    const refused = await shell.evaluate(({ id }) =>
      window.baoBrowser.run({ type: 'tearoff', id, screenX: -5000, screenY: -5000, zone: 'content' }), { id: tabId })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'tearoff-last-tab')
    assert.equal(await windowsInMain(), 1, '命令被拒绝后也不该开窗')
  } finally {
    await close()
    await server.close()
  }
})
/**
 * 代际栅栏：**子 frame 的页内导航不推进主文档代际**（2026-11-28 审计 P2）。
 *
 * `did-navigate-in-page` 对子 frame 也会发。广告位、播放器、第三方统计在自己 frame 里做
 * `location.hash` / `pushState` 极其常见；旧实现让这些事件推进主文档代际，于是引擎切换在
 * 提交阶段（比对 `navigationId`）把自己判成"用户已经导航过"而取消——表现为"切引擎偶尔失败"。
 *
 * 主帧仍然必须推进（否则提交会把用户刚导航到的页面换回旧快照）。
 */
test('页内导航：子 frame 的 hash 变化不推进主文档代际，主帧仍推进', { timeout: 120_000 }, async () => {
  const subframe = [
    '<!doctype html><meta charset="utf-8"><title>subframe</title>',
    '<iframe id="f" src="/frame" style="width:320px;height:120px"></iframe>',
    '<script>',
    '  let n = 0',
    '  setInterval(() => {',
    '    try { document.getElementById("f").contentWindow.location.hash = "h" + (++n) } catch {}',
    '  }, 120)',
    '</script>'
  ].join('\n')
  const server = await startFixtureServer({
    '/subframe': subframe,
    '/frame': '<!doctype html><meta charset="utf-8"><title>frame</title><p>frame</p>'
  })
  const { app, shell, close } = await launchApp()
  try {
    await navigate(shell, `${server.baseUrl}/subframe`, 'subframe')
    const tabId = (await snapshot(shell)).tabs[0].id
    const navigationOfTab = () => app.evaluate(async (_electron, id) => {
      const read = globalThis.__baoEngineDiagnostics
      if (typeof read !== 'function') return null
      for (const entry of read()) {
        const tab = entry.tabs.find((item) => item.id === id)
        if (tab) return tab.navigation
      }
      return null
    }, tabId)

    const before = await waitFor(async () => {
      const value = await navigationOfTab()
      return typeof value === 'number' ? value : null
    }, { message: '取不到主文档导航代际' })

    // 让子 frame 跳几次 hash（每次都是一次真实页内导航）。
    await new Promise((done) => setTimeout(done, 900))
    const afterSubframe = await navigationOfTab()
    assert.equal(afterSubframe, before, '子 frame 的 hash 导航推进了主文档代际（会把引擎切换误判成用户导航过）')

    // 主帧的 pushState 必须推进：这是"用户真的换页了"的信号，引擎切换要据此取消。
    const viewId = await app.evaluate(async (_electron, id) => {
      for (const entry of globalThis.__baoEngineDiagnostics()) {
        const tab = entry.tabs.find((item) => item.id === id)
        if (tab) return tab.viewId ?? null
      }
      return null
    }, tabId)
    assert.ok(viewId, '取不到页面视图 id')
    await app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      if (!contents) throw new Error('页面视图不存在')
      return contents.executeJavaScript('history.pushState({}, "", location.pathname + "#main")')
    }, viewId)
    await waitFor(async () => {
      const value = await navigationOfTab()
      return typeof value === 'number' && value > before ? true : null
    }, { message: '主帧的 pushState 没有推进主文档代际' })
  } finally {
    await close()
    await server.close()
  }
})
