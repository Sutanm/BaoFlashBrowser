const assert = require('node:assert/strict')
const { test } = require('node:test')
const { join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { internalEval, internalUrlOf, launchApp, overlayEval, pressShortcut, startFixtureServer, waitFor } = require('./helpers.cjs')

test('历史记录：提交导航入库、设置入口打开飞窗、Ctrl+H 打开完整页', { timeout: 120_000 }, async () => {
  const server = await startFixtureServer({
    '/visited': '<!doctype html><html><head><meta charset="utf-8"><title>历史样本页面</title>'
      + '<link rel="icon" type="image/svg+xml" href="/history-icon.svg"></head><body><h1>历史样本页面</h1></body></html>'
  })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/visited`)
    await address.press('Enter')
    await shell.getByRole('button', { name: '历史样本页面', exact: true }).waitFor({ timeout: 30_000 })

    const entry = await waitFor(() => shell.evaluate(async () => {
      const result = await window.baoHistory.query({ search: '历史样本', limit: 10 })
      return result.entries[0] ?? null
    }), { message: '成功提交的网页导航没有进入历史数据库' })
    assert.equal(entry.title, '历史样本页面')
    assert.match(entry.url, /\/visited$/)
    assert.ok(entry.visitIds.length >= 1)
    const entryWithIcon = await waitFor(() => shell.evaluate(async () => {
      const result = await window.baoHistory.query({ search: '历史样本', limit: 10 })
      return result.entries[0]?.favicon ? result.entries[0] : null
    }), { message: '历史记录没有保存页面 favicon' })
    assert.match(entryWithIcon.favicon, /^data:image\/svg\+xml;base64,/)

    await shell.getByRole('button', { name: '快捷设置', exact: true }).click()
    await waitFor(async () => {
      return overlayEval(app, `(() => {
        const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '历史记录')
        if (!button) return false
        button.click()
        return true
      })()`).catch(() => false)
    }, { message: '快捷设置里没有历史记录入口' })

    await shell.getByRole('button', { name: '历史记录', exact: true }).waitFor()
    const flyout = await waitFor(() => overlayEval(app, `(() => {
      const facts = {
        title: document.querySelector('.history-head h1')?.textContent.trim(),
        rows: [...document.querySelectorAll('.history-copy strong')].map((item) => item.textContent.trim()),
        search: document.querySelector('.history-search input')?.placeholder,
        favicon: document.querySelector('.site-mark img')?.getAttribute('src'),
        tabs: document.querySelector('.history-tabs')?.textContent ?? ''
      }
      return facts.rows.includes('历史样本页面') ? facts : null
    })()`), { message: '历史记录飞窗没有渲染访问条目' })
    assert.equal(flyout.title, '历史记录')
    assert.equal(flyout.search, '搜索历史记录')
    assert.ok(flyout.rows.includes('历史样本页面'))
    assert.match(flyout.favicon, /^data:image\/svg\+xml;base64,/, '历史行应显示站点 favicon')
    assert.equal(flyout.tabs, '', '未实现的“最近关闭/其他设备”不应作为占位显示')
    const visual = await waitFor(() => overlayEval(app, `(() => {
      const panel = document.querySelector('.history--flyout')
      const style = getComputedStyle(panel)
      const rect = panel.getBoundingClientRect()
      const facts = { width: Math.round(rect.width), radius: style.borderTopLeftRadius,
        border: style.borderTopWidth, shadow: style.boxShadow }
      return facts.width === 320 ? facts : null
    })()`), { message: '历史飞窗没有收敛到自己的宽度' })
    assert.equal(visual.width, 320, '历史飞窗应与快捷设置/收藏夹统一为 320px')
    assert.equal(visual.radius, '12px', '历史飞窗必须复用其它飞窗的 12px 圆角')
    assert.equal(visual.border, '0px', '历史飞窗不能另画一圈边框')
    assert.notEqual(visual.shadow, 'none', '历史飞窗必须复用共用卡片投影')
    const selected = await shell.evaluate(() => {
      const button = document.querySelector('.history-button')
      return button ? getComputedStyle(button).backgroundColor : ''
    })
    assert.notEqual(selected, 'rgba(0, 0, 0, 0)', '临时历史按钮打开时必须有选中底色')

    // 历史页的常驻 ResizeObserver 曾在切回设置后用隐藏高度覆盖视图，导致设置面板出现滚动条。
    await shell.getByRole('button', { name: '快捷设置', exact: true }).click()
    const settingsFit = await waitFor(() => overlayEval(app, `(() => {
      const panel = document.querySelector('#quick-settings')
      if (!panel || !panel.offsetParent) return null
      const facts = { scrollHeight: panel.scrollHeight, clientHeight: panel.clientHeight,
        overflowY: getComputedStyle(panel).overflowY }
      return facts.scrollHeight <= facts.clientHeight ? facts : null
    })()`), { message: '从历史切回设置后快捷设置没有显示' })
    assert.ok(settingsFit.scrollHeight <= settingsFit.clientHeight,
      `从历史切回设置后不应出现滚动条：${JSON.stringify(settingsFit)}`)

    // 再打开历史，保留下面对“关闭后临时按钮收起”的验证。
    await waitFor(async () => {
      return overlayEval(app, `(() => {
        const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '历史记录')
        if (!button) return false
        button.click()
        return true
      })()`).catch(() => false)
    }, { message: '快捷设置里没有历史记录入口' })
    await waitFor(() => overlayEval(app, `document.querySelector('.history--flyout')?.offsetParent ? true : null`),
      { message: '历史飞窗没有重新打开' })

    await overlayEval(app, `window.baoOverlay.closeQuick(true)`)
    await waitFor(async () => !(await shell.getByRole('button', { name: '历史记录', exact: true }).count()),
      { message: '关闭历史飞窗后临时工具栏按钮没有收起' })

    await pressShortcut(app, 'h', ['control'])
    await waitFor(() => internalUrlOf(app, 'bao://history/'), { message: 'Ctrl+H 没有打开 bao://history/' })
    const full = await internalEval(app, 'bao://history/', `(() => ({
      title: document.title,
      bridge: typeof window.baoHistory,
      shellBridge: typeof window.baoBrowser,
      rows: [...document.querySelectorAll('.history-copy strong')].map((item) => item.textContent.trim()),
      pageBackground: getComputedStyle(document.querySelector('.history-page-frame')).backgroundColor,
      listBackground: getComputedStyle(document.querySelector('.history-list')).backgroundColor,
      listRadius: getComputedStyle(document.querySelector('.history-list')).borderTopLeftRadius
    }))()`)
    assert.equal(full.title, '历史记录')
    assert.equal(full.bridge, 'object')
    assert.equal(full.shellBridge, 'undefined')
    assert.ok(full.rows.includes('历史样本页面'))
    assert.notEqual(full.pageBackground, full.listBackground, '完整页应使用页面底 + 工具栏色内容卡片的整体视觉层级')
    assert.equal(full.listRadius, '12px')

    await pressShortcut(app, ',', ['control'])
    await waitFor(() => internalUrlOf(app, 'bao://settings/'), { message: '没有打开设置页' })
    const openedFromSettings = await internalEval(app, 'bao://settings/', `(() => {
      const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '管理历史记录')
      if (!button) return false
      button.click()
      return true
    })()`)
    assert.equal(openedFromSettings, true, '设置页应提供进入历史记录管理页的入口')
    await waitFor(() => internalUrlOf(app, 'bao://history/'), { message: '设置页入口没有打开历史记录页' })
  } finally {
    await close()
    await server.close()
  }
})

test('历史记录：完整页可继续读取超过首页的记录', { timeout: 120_000 }, async () => {
  const { app, shell, profilePath, close } = await launchApp()
  try {
    // 直接向真库播种 205 个聚合行：用网页导航造数据会把用例变成数分钟。
    // 应用与外部连接同时使用 WAL，这里的提交对下一次历史查询立即可见。
    const db = new DatabaseSync(join(profilePath, 'db', 'browser.sqlite3'), { timeout: 2_000 })
    try {
      db.exec('BEGIN IMMEDIATE')
      const insertUrl = db.prepare(
        'INSERT INTO history_urls(url, title, visit_count, typed_count, last_visit_at) VALUES(?, ?, 1, 0, ?)')
      const insertVisit = db.prepare('INSERT INTO history_visits(url_id, visited_at) VALUES(?, ?)')
      const base = Date.now() - 10_000
      for (let index = 0; index < 205; index += 1) {
        const visitedAt = base - index * 1_000
        const inserted = insertUrl.run(`https://history-${index}.example/`, `分页历史 ${index}`, visitedAt)
        insertVisit.run(inserted.lastInsertRowid, visitedAt)
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    } finally {
      db.close()
    }

    await pressShortcut(app, 'h', ['control'])
    await waitFor(() => internalUrlOf(app, 'bao://history/'), { message: 'Ctrl+H 没有打开 bao://history/' })
    const first = await waitFor(() => internalEval(app, 'bao://history/', `(() => {
      const rows = document.querySelectorAll('.history-row').length
      const more = document.querySelector('.history-more button')
      return rows === 200 && more ? { rows, label: more.textContent.trim() } : null
    })()`), { message: '完整历史页没有按 200 条给出首页与继续加载入口' })
    assert.deepEqual(first, { rows: 200, label: '加载更多' })

    await internalEval(app, 'bao://history/', `document.querySelector('.history-more button').click()`)
    const completed = await waitFor(() => internalEval(app, 'bao://history/', `(() => ({
      rows: document.querySelectorAll('.history-row').length,
      more: Boolean(document.querySelector('.history-more button'))
    }))()`).then((facts) => facts.rows === 205 && !facts.more ? facts : null),
    { message: '第二页历史没有加载' })
    assert.deepEqual(completed, { rows: 205, more: false })
  } finally {
    await close()
  }
})

/**
 * 全量删除必须**总是**确认（2026-12-05 审计 P1）。
 *
 * 旧实现用 `entries.value.length` 决定要不再问一句，而 `entries` 是**当前搜索结果**：
 * 搜索一个不存在的词 → 列表为空 → 点「清除浏览数据」一句不问就删掉整库。
 *
 * `window.confirm` 在冒烟里弹不出来（Playwright 也接不到 Electron 的同步 confirm），
 * 所以这里把它换成一个**记录调用并返回 false** 的桩：判据是「点了清除之后有没有问」，
 * 以及「用户点了取消，库里是否一条没少」。这比断言"库被清空"更接近缺陷本身。
 */
test('历史记录：搜索无结果时点清除也必须确认，取消后一条不删', { timeout: 120_000 }, async () => {
  const { app, shell, profilePath, close } = await launchApp()
  try {
    const db = new DatabaseSync(join(profilePath, 'db', 'browser.sqlite3'), { timeout: 2_000 })
    try {
      db.exec('BEGIN IMMEDIATE')
      const insertUrl = db.prepare(
        'INSERT INTO history_urls(url, title, visit_count, typed_count, last_visit_at) VALUES(?, ?, 1, 0, ?)')
      const insertVisit = db.prepare('INSERT INTO history_visits(url_id, visited_at) VALUES(?, ?)')
      const visitedAt = Date.now() - 5_000
      const inserted = insertUrl.run('https://kept.example/', '保留的页面', visitedAt)
      insertVisit.run(inserted.lastInsertRowid, visitedAt)
      db.exec('COMMIT')
    } finally {
      db.close()
    }

    await waitFor(async () => {
      const result = await shell.evaluate(() => window.baoHistory.query({ limit: 10 }))
      return result.entries.some((entry) => entry.url.includes('kept.example')) ? true : null
    }, { message: '历史没有入库（前置条件不成立）' })

    // 打开完整历史页（Ctrl+H），并搜索一个**没有结果**的词。
    await pressShortcut(app, 'h', ['control'])
    await waitFor(() => internalUrlOf(app, 'bao://history/'), { message: 'Ctrl+H 没有打开 bao://history/' })
    await waitFor(() => internalEval(app, 'bao://history/', `(() => {
      const input = document.querySelector('.history-search input')
      if (!input) return false
      input.value = '绝对搜不到的词'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`), { message: '历史页没有搜索框' })
    await waitFor(() => internalEval(app, 'bao://history/', `(() => {
      const empty = document.querySelector('.history-empty')
      return empty && empty.textContent.includes('没有匹配') ? true : null
    })()`), { message: '搜索无结果的空状态没有出现（前置条件不成立）' })

    // 装一个"问了但用户点取消"的 confirm 桩，然后点清除。
    await internalEval(app, 'bao://history/', `(() => {
      window.__baoConfirmCalls = []
      window.confirm = (message) => { window.__baoConfirmCalls.push(message); return false }
      return true
    })()`)
    const clicked = await internalEval(app, 'bao://history/', `(() => {
      const button = document.querySelector('.history-actions button[aria-label="清除浏览数据"]')
      if (!button) return false
      button.click()
      return true
    })()`)
    assert.equal(clicked, true, '历史页里没有「清除浏览数据」按钮')
    const calls = await waitFor(async () => {
      const value = await internalEval(app, 'bao://history/', `window.__baoConfirmCalls.length`)
      return value > 0 ? value : null
    }, { message: '列表为空时点「清除浏览数据」**没有确认**就直接清了（审计 P1）' }).catch(() => 0)
    assert.ok(calls > 0, '列表为空时点「清除浏览数据」没有确认就清了整库')

    // 取消之后库里必须一条没少。
    const stillThere = await shell.evaluate(() => window.baoHistory.query({ limit: 10 }))
    assert.ok(stillThere.entries.some((entry) => entry.url.includes('kept.example')),
      '确认框点了取消，历史却被清掉了')
  } finally {
    await close()
  }
})
