const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, overlayEval, page, startFixtureServer, waitFor } = require('./helpers.cjs')

/**
 * 地址栏下拉（omnibox）：打开、几何、键盘、收起、筛选 chip、切换已有标签。
 *
 * 为什么这条用例必须存在（2026-12-07）：下拉住在**叠加层视图**里，外壳 DOM 断言不到它
 * （页面 `WebContentsView` 会把它压在下面）；而不进叠加层文档就看不见"行里写了什么、
 * 卡片贴在哪、点下去导不导航"。这四件事各自都在开发期错过一次：
 * ① `setOmnibox` 里塞了响应式 Proxy → 结构化克隆抛错 → 下拉永远不出现；
 * ② 点地址栏时按"当前地址"过滤 → 下拉里只剩当前这一页；
 * ③ 当前标签也被算成"切换"候选；
 * ④ chip 写设置后不下发新内容，界面停在上一次结果上。
 */

const address = (shell) => shell.getByRole('textbox', { name: '地址栏' })

/** 在叠加层文档里读下拉的可见状态。 */
function omniboxState(app) {
  return overlayEval(app, `(() => {
    const card = document.querySelector('.omnibox-card')
    if (!card || !card.offsetParent) return null
    return {
      rows: [...document.querySelectorAll('.omnibox-row')].map((row) => ({
        title: (row.querySelector('.omnibox-title')?.textContent ?? '').trim(),
        url: (row.querySelector('.omnibox-url')?.textContent ?? '').trim(),
        switching: Boolean(row.querySelector('.omnibox-switch')),
        // 选中态挂在 li 的 aria-selected 上（行本身是个按钮，样式在 .omnibox-line 上）。
        selected: row.closest('li')?.getAttribute('aria-selected') === 'true',
        deletable: Boolean(row.parentElement?.querySelector('.omnibox-forget')),
        hasFavicon: Boolean(row.querySelector('.omnibox-icon img'))
      })),
      chips: [...document.querySelectorAll('.omnibox-chip')].map((chip) => ({
        text: (chip.textContent ?? '').trim(),
        pressed: chip.getAttribute('aria-pressed') === 'true'
      })),
      clearLabel: document.querySelector('.omnibox-clear')?.textContent.trim() ?? null,
      empty: Boolean(document.querySelector('.omnibox-empty'))
    }
  })()`)
}

/** 叠加层视图的 bounds（验证卡片对齐地址栏，而不是对齐某颗按钮）。 */
function overlayBounds(app) {
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((item) =>
      (item.webContents.getURL() ?? '').endsWith('/out/renderer/index.html'))
    const view = window?.contentView.children.find((child) =>
      child.webContents && (child.webContents.getURL() ?? '').includes('baoOverlay=overlay'))
    return view ? { ...view.getBounds(), visible: view.getVisible() } : null
  })
}

async function openOmnibox(shell, app) {
  await address(shell).click()
  return waitFor(async () => await omniboxState(app), { message: '地址栏下拉没有出现' })
}

async function navigate(shell, url) {
  const field = address(shell)
  await field.click()
  await field.fill(url)
  await field.press('Enter')
  await waitFor(async () => {
    const state = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
    const tab = state.state.tabs.find((item) => item.id === state.state.activeId)
    return tab && !tab.loading && tab.address === url ? tab : null
  }, { message: `没有导航到 ${url}` })
}

test('地址栏下拉：打开、筛选、键盘与切标签', { timeout: 120_000 }, async () => {
  const server = await startFixtureServer({
    '/mole': page('摩尔庄园'),
    '/flash': page('4399 小游戏'),
    '/fav': page('收藏夹里的页面')
  })
  const running = await launchApp()
  const { app, shell, close } = running
  try {
    await navigate(shell, `${server.baseUrl}/mole`)
    await navigate(shell, `${server.baseUrl}/flash`)
    await navigate(shell, `${server.baseUrl}/fav`)
    // 收藏当前页：让「收藏夹」筛选有东西可筛。
    await shell.evaluate(() => window.baoBrowser.run({ type: 'bookmark-page' }))
    await waitFor(async () => {
      const state = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
      return state.state.bookmarks.some((node) => node.kind === 'url') ? true : null
    }, { message: '收藏没有落库' })

    // 1) 打开：空输入 → 常去/最近那一列，且不含当前页
    const opened = await openOmnibox(shell, app)
    assert.ok(opened.rows.length >= 2, `下拉行数不足：${JSON.stringify(opened)}`)
    assert.equal(new Set(opened.rows.map((row) => row.url)).size, opened.rows.length, '下拉里有重复网址')
    assert.ok(opened.rows.every((row) => !row.switching), `当前页不该出现「切换」候选：${JSON.stringify(opened.rows)}`)
    assert.equal(await address(shell).getAttribute('aria-expanded'), 'true')

    // 2) 几何：卡片左右缘与宽度对齐地址栏、顶边贴地址栏下沿
    const bar = await shell.evaluate(() => {
      const rect = document.querySelector('.address-bar').getBoundingClientRect()
      return { left: rect.left, bottom: rect.bottom, width: rect.width }
    })
    const bounds = await overlayBounds(app)
    assert.ok(bounds, '叠加层视图不存在')
    assert.equal(bounds.visible, true, '下拉可见但视图没显示')
    // 视图四周有一圈透明投影边距（`OVERLAY_GUTTER_X` = 6、底部 10，顶边不留）。
    assert.ok(Math.abs((bounds.x + 6) - Math.round(bar.left)) <= 1,
      `卡片左缘没对齐地址栏：view=${bounds.x} bar=${bar.left}`)
    assert.ok(Math.abs(bounds.y - Math.round(bar.bottom)) <= 1,
      `卡片顶边没贴地址栏下沿：view=${bounds.y} bar=${bar.bottom}`)
    assert.ok(Math.abs((bounds.width - 12) - Math.round(bar.width)) <= 1,
      `卡片宽度没对齐地址栏：view=${bounds.width} bar=${bar.width}`)

    // 3) 键盘：↓↓ 高亮第二行，Enter 采纳
    await address(shell).press('ArrowDown')
    await waitFor(async () => (await omniboxState(app)).rows[0].selected ? true : null,
      { message: '↓ 没有高亮第一行' })
    await address(shell).press('ArrowDown')
    await waitFor(async () => (await omniboxState(app)).rows[1].selected ? true : null,
      { message: '↓↓ 没有高亮第二行' })
    const picked = (await omniboxState(app)).rows[1]
    await address(shell).press('Enter')
    await waitFor(async () => await address(shell).inputValue() === `http://${picked.url}`,
      { message: `Enter 没有采纳高亮行（期望 http://${picked.url}）` })
    await waitFor(async () => await address(shell).getAttribute('aria-expanded') === 'false',
      { message: 'Enter 之后下拉没有收起' })

    // 4) Esc：收起并把地址栏还原成当前页
    const pageUrl = await address(shell).inputValue()
    await openOmnibox(shell, app)
    await address(shell).fill('不该留下')
    await address(shell).press('Escape')
    await waitFor(async () => await address(shell).getAttribute('aria-expanded') === 'false',
      { message: 'Esc 之后下拉没有收起' })
    assert.equal(await address(shell).inputValue(), pageUrl, 'Esc 没有把地址栏还原成当前页')

    // 5) 点页面：收起
    await openOmnibox(shell, app)
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        (item.webContents.getURL() ?? '').endsWith('/out/renderer/index.html'))
      const view = window.contentView.children.find((child) =>
        child.webContents && (child.webContents.getURL() ?? '').startsWith('http://127.0.0.1'))
      view.webContents.sendInputEvent({ type: 'mouseDown', x: 30, y: 30, button: 'left', clickCount: 1 })
      view.webContents.sendInputEvent({ type: 'mouseUp', x: 30, y: 30, button: 'left', clickCount: 1 })
    })
    await waitFor(async () => await address(shell).getAttribute('aria-expanded') === 'false',
      { message: '点页面之后下拉没有收起' })

    // 6) 筛选 chip：写设置 + 只剩该来源；再点一次回到「全部」
    await openOmnibox(shell, app)
    const bookmarksChip = () => overlayEval(app, `(() => {
      const chip = [...document.querySelectorAll('.omnibox-chip')]
        .find((element) => element.textContent.trim() === '收藏夹')
      if (!chip) return false
      chip.click()
      return true
    })()`)
    const scope = async () => {
      const state = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
      return state.state.settings.omniboxScope
    }
    await bookmarksChip()
    await waitFor(async () => (await scope()) === 'bookmarks' ? true : null,
      { message: 'chip 没有把档位写进设置' })
    const bookmarked = await waitFor(async () => {
      const state = await omniboxState(app)
      return state.chips.find((chip) => chip.text === '收藏夹')?.pressed ? state : null
    }, { message: 'chip 选中态没有跟上' })
    assert.equal(bookmarked.rows.length, 1, `收藏夹筛选后应只剩 1 行：${JSON.stringify(bookmarked.rows)}`)
    assert.equal(bookmarked.rows[0].title, '收藏夹里的页面')
    await bookmarksChip()
    await waitFor(async () => (await scope()) === 'all' ? true : null,
      { message: '再点同一颗 chip 没有回到「全部」' })

    // 7) 另一个标签：候选带「切换」，点它只切标签不新开
    const firstId = await shell.evaluate(async () => {
      const state = await window.baoBrowser.run({ type: 'snapshot' })
      return state.state.activeId
    })
    await shell.evaluate(() => window.baoBrowser.run({ type: 'add' }))
    await navigate(shell, `${server.baseUrl}/mole`)
    await shell.evaluate((id) => window.baoBrowser.run({ type: 'select', id }), firstId)
    await waitFor(async () => {
      const state = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
      return state.state.activeId === firstId ? true : null
    }, { message: '切回第一个标签失败' })
    const switching = await waitFor(async () => {
      await address(shell).click()
      const state = await omniboxState(app)
      return state?.rows.some((row) => row.switching) ? state : null
    }, { message: '其它标签没有出现「切换」候选' })
    const tabCount = await shell.evaluate(async () => {
      const state = await window.baoBrowser.run({ type: 'snapshot' })
      return state.state.tabs.length
    })
    await overlayEval(app, `(() => {
      const row = [...document.querySelectorAll('.omnibox-row')].find((item) => item.querySelector('.omnibox-switch'))
      if (!row) return false
      row.click()
      return true
    })()`)
    await waitFor(async () => {
      const state = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
      const tab = state.state.tabs.find((item) => item.id === state.state.activeId)
      return tab && tab.address.endsWith('/mole') ? true : null
    }, { message: '点「切换」没有切到那个标签' })
    assert.equal(await shell.evaluate(async () => {
      const state = await window.baoBrowser.run({ type: 'snapshot' })
      return state.state.tabs.length
    }), tabCount, '点「切换」不该新开标签')
    assert.ok(switching.rows.length >= 1)

    /* 8) 逐条删除（✕，Chromium 的 deletable 语义） */
    await openOmnibox(shell, app)
    const beforeForget = await omniboxState(app)
    const forgetIndex = beforeForget.rows.findIndex((row) => row.deletable)
    assert.ok(forgetIndex >= 0, `没有可删除的历史行：${JSON.stringify(beforeForget.rows)}`)
    await overlayEval(app, `(() => {
      const buttons = [...document.querySelectorAll('.omnibox-forget')]
      if (!buttons[${forgetIndex}]) return false
      buttons[${forgetIndex}].click()
      return true
    })()`)
    await waitFor(async () => {
      const state = await omniboxState(app)
      return state && state.rows.length === beforeForget.rows.length - 1 ? state : null
    }, { message: '点 ✕ 之后那一行没有从下拉里消失' })
    const afterForget = await omniboxState(app)
    assert.ok(!afterForget.rows.some((row) => row.title === beforeForget.rows[forgetIndex].title),
      '被删的那一条还在下拉里')

    /* 9) 底栏「清除搜索记录」：点两次才清（第一次只是变成确认） */
    const clearChip = () => overlayEval(app, `(() => {
      const chip = document.querySelector('.omnibox-clear')
      if (!chip || chip.disabled) return false
      chip.click()
      return true
    })()`)
    assert.equal(await clearChip(), true, '「清除搜索记录」按钮不可用')
    await waitFor(async () => (await omniboxState(app))?.clearLabel?.includes('清除？') ? true : null,
      { message: '第一次点击没有进入确认态' })
    assert.ok((await omniboxState(app)).rows.length > 0, '确认态之前就把列表清空了')
    const secondClick = await clearChip()
    assert.equal(secondClick, true, '第二次点击没有点到「清除」')
    /**
     * 清完剩下什么：历史行全没了（`deletable` 全为 false），但**收藏夹与标签候选必须还在**——
     * 「清除搜索记录」清的是建议来源里的历史，不是用户存的收藏，也不是开着的标签
     * （Chromium 的"清除浏览数据"同样不动书签）。空态只在真的一个候选都没有时出现。
     */
    await waitFor(async () => {
      const state = await omniboxState(app)
      return state && state.rows.every((row) => !row.deletable) ? state : null
    }, { message: '清除之后下拉里还有可删除的历史行' })
    // 历史页也应该空了（同一条数据）。
    const historyLeft = await shell.evaluate(() => window.baoHistory.query({ limit: 5 }).then((result) => result.entries.length))
    assert.equal(historyLeft, 0, '「清除搜索记录」没有清掉历史数据')
    const leftover = await omniboxState(app)
    assert.ok(leftover.rows.every((row) => !row.deletable), `清除后仍有历史行：${JSON.stringify(leftover.rows)}`)
  } finally {
    await close()
    await server.close()
  }
})


