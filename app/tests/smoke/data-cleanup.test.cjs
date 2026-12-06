const assert = require('node:assert/strict')
const { test } = require('node:test')
const { once } = require('node:events')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { launchAppAt, page, pressShortcut, sessionBubbleState, startFixtureServer, waitFor } = require('./helpers.cjs')

/**
 * 从设置页触发分类清理，并用实际数据库和重启后的界面验证结果。
 */

const dbFile = (profilePath) => join(profilePath, 'db', 'browser.sqlite3')

/** 直接读库（应用运行中也可以：WAL 允许并发读）。 */
function inspect(profilePath, sql, ...params) {
  const db = new DatabaseSync(dbFile(profilePath))
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

async function settingsViewId(app) {
  return app.evaluate(({ webContents }) => {
    const target = webContents.getAllWebContents().find((contents) => (contents.getURL() ?? '').startsWith('bao://settings'))
    return target ? target.id : null
  })
}

async function inSettings(app, code) {
  const id = await waitFor(() => settingsViewId(app), { timeout: 10_000, interval: 30, message: '没有找到设置页的 WebContents' })
  return app.evaluate(async ({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    if (!target) throw new Error('设置页已销毁')
    return target.executeJavaScript(payload.code)
  }, { id, code })
}

const snapshot = (shell) => shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' })).then((result) => result.state)

async function openPrivacy(running) {
  await pressShortcut(running.app, ',', ['control'])
  await waitFor(() => inSettings(running.app, `(() => {
    const button = [...document.querySelectorAll('.settings-nav button')]
      .find(element => element.textContent.trim() === '隐私、搜索和服务')
    if (!button) return false
    button.click()
    return true
  })()`), { message: '设置页没有隐私分区入口' })
}

function clickSetting(app, label, scope = 'document') {
  return inSettings(app, `(() => {
    const button = [...(${scope}?.querySelectorAll('button') ?? [])]
      .find(element => (element.getAttribute('aria-label') || element.textContent.trim()) === ${JSON.stringify(label)})
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
}

async function hardExit(running) {
  const process = running.app.process()
  const exited = once(process, 'exit')
  assert.equal(process.kill('SIGKILL'), true, '未能硬杀测试浏览器进程')
  await exited
  await running.close()
}

test('清理网页缓存保留登录数据，重置设置有确认和写失败保护，硬杀后默认设置仍生效', { timeout: 100_000 }, async () => {
  let assetRequests = 0
  const server = createServer((request, response) => {
    if (request.url === '/asset') {
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=600' })
      response.end('asset-' + ++assetRequests)
    } else if (request.url === '/download') {
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="keep.txt"'
      })
      response.end('keep download')
    } else {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'test-login=preserved; Path=/; Max-Age=600'
      })
      response.end(page('缓存样本', '<a href="/download">下载样本</a>'))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/home'
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-cache-reset-'))
  let running
  const site = (script, userGesture = false) => running.app.evaluate(({ webContents }, { url, script, userGesture }) =>
    webContents.getAllWebContents().find((view) => view.getURL() === url).executeJavaScript(script, userGesture),
  { url, script, userGesture })
  try {
    running = await launchAppAt(profilePath)
    const defaults = (await snapshot(running.shell)).settings
    const address = running.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await running.shell.getByRole('button', { name: '缓存样本', exact: true }).waitFor()
    assert.equal(await site('localStorage.setItem("account", "kept"); fetch("/asset").then(r => r.text())'), 'asset-1')
    assert.equal(await site('fetch("/asset").then(r => r.text())'), 'asset-1')
    assert.equal(assetRequests, 1, '测试资源应来自 HTTP 缓存')
    await openPrivacy(running)
    assert.equal(await clickSetting(running.app, '清除缓存'), true)
    await waitFor(() => inSettings(running.app, 'document.body.textContent.includes("已清除网页缓存。")'))
    assert.equal(await site('fetch("/asset").then(r => r.text())'), 'asset-2', '清理后应重新请求网页资源')
    assert.equal(await site('localStorage.getItem("account")'), 'kept')
    assert.match(await site('document.cookie'), /test-login=preserved/)

    await running.app.evaluate(async ({ dialog, webContents }, directory) => {
      const original = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
      try {
        const settings = webContents.getAllWebContents().find((view) => view.getURL() === 'bao://settings/')
        await settings.executeJavaScript('window.baoSettings.chooseDownloadDirectory()')
      } finally {
        dialog.showOpenDialog = original
      }
    }, profilePath)
    await site('document.querySelector("a").click()', true)
    await waitFor(() => inspect(profilePath, 'SELECT state FROM downloads WHERE name = ?', 'keep.txt')[0]?.state === 'completed')

    const changed = await inSettings(running.app, 'window.baoSettings.write("theme.mode", "dark")')
    assert.equal(changed.snapshot.settings.themeMode, 'dark')
    assert.equal(await clickSetting(running.app, '恢复默认设置'), true)
    const lock = new DatabaseSync(dbFile(profilePath))
    try {
      lock.exec('BEGIN IMMEDIATE')
      assert.equal(await clickSetting(running.app, '恢复默认设置', 'document.querySelector(".settings-reset-dialog")'), true)
      await waitFor(() => inSettings(running.app, 'document.querySelector(".settings-reset-dialog").textContent.includes("失败，已保留原设置")'))
      assert.equal((await snapshot(running.shell)).settings.themeMode, 'dark')
    } finally {
      lock.exec('ROLLBACK')
      lock.close()
    }
    assert.equal(await clickSetting(running.app, '取消', 'document.querySelector(".settings-reset-dialog")'), true)
    assert.equal(await clickSetting(running.app, '恢复默认设置'), true)
    assert.equal(await clickSetting(running.app, '恢复默认设置', 'document.querySelector(".settings-reset-dialog")'), true)
    await waitFor(() => inSettings(running.app, 'document.body.textContent.includes("已恢复默认设置。")'))
    assert.deepEqual((await snapshot(running.shell)).settings, defaults)
    assert.deepEqual(inspect(profilePath, 'SELECT key FROM settings'), [])
    assert.equal(await readFile(join(profilePath, 'keep.txt'), 'utf8'), 'keep download')
    assert.equal(inspect(profilePath, 'SELECT name FROM downloads WHERE name = ?', 'keep.txt').length, 1)
    assert.equal(inspect(profilePath, 'SELECT url FROM history_urls WHERE url = ?', url).length, 1)
    await hardExit(running)
    running = await launchAppAt(profilePath)
    assert.deepEqual((await snapshot(running.shell)).settings, defaults)
    assert.equal(inspect(profilePath, 'SELECT name FROM downloads WHERE name = ?', 'keep.txt').length, 1)
    assert.equal(inspect(profilePath, 'PRAGMA quick_check')[0].quick_check, 'ok')
  } finally {
    await running?.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('清理会话和历史后硬杀，旧记录不复现，新访问和收藏仍在', { timeout: 100_000 }, async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-clear-crash-'))
  const server = await startFixtureServer({ '/before': page('清除前'), '/after': page('清除后') })
  const before = server.baseUrl + '/before'
  const after = server.baseUrl + '/after'
  let running
  async function navigate(url, title) {
    const address = running.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await running.shell.getByRole('button', { name: title, exact: true }).waitFor()
  }
  try {
    running = await launchAppAt(profilePath)
    await navigate(before, '清除前')
    assert.equal((await running.shell.evaluate(() => window.baoBrowser.run({ type: 'bookmark-page' }))).ok, true)
    await waitFor(() => inspect(profilePath, 'SELECT payload FROM session')[0]?.payload.includes(before))
    await openPrivacy(running)
    assert.equal(await clickSetting(running.app, '清除全部历史记录'), true)
    await waitFor(() => inSettings(running.app, 'document.body.textContent.includes("已清除全部浏览历史记录。")'))
    assert.equal(await clickSetting(running.app, '清除已保存的会话'), true)
    await waitFor(() => inSettings(running.app, 'document.body.textContent.includes("下次启动恢复记录。") && document.querySelector("[role=status]")?.textContent.includes("已清除已保存")'))
    await navigate(after, '清除后')
    await waitFor(() => inspect(profilePath, 'SELECT url FROM history_urls WHERE url = ?', after).length === 1)
    // 让正常的 800ms 会话保存节流有机会执行，确认清理后的挂起仍生效。
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    assert.deepEqual(inspect(profilePath, 'SELECT payload FROM session'), [])
    await hardExit(running)
    running = await launchAppAt(profilePath)
    assert.equal((await snapshot(running.shell)).sessionPrompt, undefined)
    assert.equal(await sessionBubbleState(running.app), null)
    assert.deepEqual(inspect(profilePath, 'SELECT url FROM history_urls').map(({ url }) => url), [after])
    assert.equal(inspect(profilePath, 'SELECT url FROM bookmarks WHERE url = ?', before).length, 1)
    assert.equal(inspect(profilePath, 'PRAGMA quick_check')[0].quick_check, 'ok')
  } finally {
    await running?.close()
    await server.close()
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('设置页「隐私、搜索和服务 → 清除会话」：删掉会话与退出标记，本次不再记录，重启不提示恢复', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/one': page('清理测试页') })
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-cleanup-'))
  try {
    const first = await launchAppAt(profilePath)
    try {
      // 打开一个网页标签，让会话里确实有内容。
      const address = first.shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(`${server.baseUrl}/one`)
      await address.press('Enter')
      await first.shell.getByRole('button', { name: '清理测试页', exact: true }).waitFor()
      await waitFor(() => {
        const rows = inspect(profilePath, 'SELECT payload FROM session WHERE id = 0')
        return rows.length === 1
      }, { message: '会话没有落盘' })

      // Ctrl+, 打开设置页（当前标签是网页，所以会新建一个设置标签）。
      await pressShortcut(first.app, ',', ['control'])
      // 2026-11-26：清理入口在左侧导航的「隐私、搜索和服务」（照 Edge 的分法，真分区）。
      await waitFor(async () => inSettings(first.app, `(() => {
        const nav = [...document.querySelectorAll('.settings-nav button')].find((el) => el.textContent.trim() === '隐私、搜索和服务')
        if (!nav) return false
        nav.click()
        return true
      })()`), { message: '设置页没有「隐私、搜索和服务」分区入口' })
      const hasDataSection = await inSettings(first.app, `(() => {
        const button = document.querySelector('button[aria-label="清除已保存的会话"]')
        const section = document.getElementById('privacy-title')?.closest('.setting-section')
        return Boolean(button && section && !section.hidden)
      })()`)
      assert.equal(hasDataSection, true, '「隐私、搜索和服务」应包含「清除已保存的会话」按钮')

      const clicked = await inSettings(first.app, `(() => {
        const button = document.querySelector('button[aria-label="清除已保存的会话"]')
        if (!button) return false
        button.click()
        return true
      })()`)
      assert.equal(clicked, true)

      // 页面反馈：清除成功。
      const notice = await waitFor(() => inSettings(first.app, `(() => {
        const status = [...document.querySelectorAll('[role="status"]')].map((item) => item.textContent).join(' ')
        return status.includes('已清除') ? status : ''
      })()`), { message: '设置页没有显示清除结果' })
      assert.match(notice, /下次启动恢复记录/)

      // 真库断言：会话行与退出标记都没了。
      assert.deepEqual(inspect(profilePath, 'SELECT payload FROM session'), [], '会话载荷应被删除')
      assert.deepEqual(
        inspect(profilePath, 'SELECT value FROM meta WHERE key = ?', 'session.last-exit'), [],
        '退出标记应被删除')
    } finally {
      await first.close()
    }

    // 本次运行已停止记录：正常退出后库里仍然没有会话（不会把当前标签写回去）。
    assert.deepEqual(inspect(profilePath, 'SELECT payload FROM session'), [],
      '清除之后本次运行的退出写盘不应重新生成会话')

    // 重启：没有会话可恢复，也没有提示条。
    const second = await launchAppAt(profilePath)
    try {
      const state = await snapshot(second.shell)
      assert.equal(state.tabs.length, 1, '重启后只有新标签页')
      assert.equal(state.tabs[0].internal, 'newtab')
      assert.equal(state.sessionPrompt, undefined, '清除过的会话不应再触发恢复提示')
      assert.equal(await sessionBubbleState(second.app), null, '清除过的会话不应再出现恢复气泡')
    } finally {
      await second.close()
    }

    // 下次启动恢复正常记录：再逛一次并正常退出，会话应重新出现。
    const third = await launchAppAt(profilePath)
    try {
      const address = third.shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(`${server.baseUrl}/one`)
      await address.press('Enter')
      await third.shell.getByRole('button', { name: '清理测试页', exact: true }).waitFor()
      await waitFor(() => {
        const rows = inspect(profilePath, 'SELECT payload FROM session WHERE id = 0')
        return rows.length === 1
      }, { message: '重启后会话记录能力没有恢复' })
    } finally {
      await third.close()
    }
  } finally {
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
    await server.close()
  }
})
test('设置页「引擎 → 清除站点引擎规则」：规则真的删掉，新标签回到默认来源', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/site': page('规则站点') })
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-rules-'))
  try {
    const first = await launchAppAt(profilePath)
    try {
      const address = first.shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(`${server.baseUrl}/site`)
      await address.press('Enter')
      await first.shell.getByRole('button', { name: '规则站点', exact: true }).waitFor()

      // 造一条真实规则：切到 Ruffle 再「记住当前引擎」。
      assert.equal((await first.shell.evaluate(() =>
        window.baoBrowser.run({ type: 'set-engine', engine: 'ruffle' }))).ok, true)
      await waitFor(async () => {
        const state = await snapshot(first.shell)
        const tab = state.tabs.find((item) => item.address.endsWith('/site'))
        return tab && tab.engine === 'ruffle' && !tab.loading ? state : null
      }, { message: '标签没有切到 Ruffle' })
      assert.equal((await first.shell.evaluate(() =>
        window.baoBrowser.run({ type: 'remember-engine' }))).ok, true)
      const remembered = await waitFor(async () => {
        const state = await snapshot(first.shell)
        const tab = state.tabs.find((item) => item.address.endsWith('/site'))
        return tab && tab.engineSource === 'site-rule' ? state : null
      }, { message: '站点规则没有生效' })
      assert.equal(remembered.tabs.find((tab) => tab.address.endsWith('/site')).pinnedEngine, 'ruffle')
      assert.equal(inspect(profilePath, 'SELECT host, engine FROM engine_rules').length, 1, '规则应落库')

      // 设置页里点「清除站点引擎规则」（在「引擎」分区，与 Flash 卡片同一处）。
      await pressShortcut(first.app, ',', ['control'])
      await waitFor(async () => inSettings(first.app, `(() => {
        const nav = [...document.querySelectorAll('.settings-nav button')].find((el) => el.textContent.trim() === '引擎')
        if (!nav) return false
        nav.click()
        return true
      })()`), { message: '设置页没有「引擎」分区入口' })
      // 列表要真的把这一个站点渲染出来（host + 引擎 + 单条忘记），不只是"一个按钮"。
      const listed = await waitFor(async () => {
        const value = await inSettings(first.app, `(() => {
          const row = document.querySelector('.rule-row')
          if (!row) return null
          return {
            host: row.querySelector('.rule-host')?.textContent?.trim() ?? '',
            engine: row.querySelector('.rule-engine')?.textContent?.trim() ?? '',
            forget: row.querySelector('button.action')?.getAttribute('aria-label') ?? '',
            count: document.querySelectorAll('.rule-row').length
          }
        })()`)
        return value && value.host ? value : null
      }, { message: '设置页没有列出已记住的站点' })
      assert.equal(listed.count, 1, '应只列出一条规则')
      assert.equal(listed.host, '127.0.0.1', '规则的 host 不对')
      assert.equal(listed.engine, 'Ruffle', '规则应显示它记住的引擎')
      assert.equal(listed.forget, '忘记 127.0.0.1 的引擎规则', '每行都要有单条忘记按钮')

      // 规则可能很多（每站点一条）：列表必须自身封顶滚动，不能把整页拉长；
      // 少量规则时不要多一个过滤框（阈值 8，见 RULE_FILTER_THRESHOLD）。
      const layout = await inSettings(first.app, `(() => {
        const list = document.querySelector('.rule-list')
        if (!list) return null
        const style = getComputedStyle(list)
        return {
          maxHeight: style.maxHeight,
          overflowY: style.overflowY,
          filter: Boolean(document.querySelector('.rule-filter'))
        }
      })()`)
      assert.equal(layout.maxHeight, '264px', '规则列表必须封顶，否则几百条会把页面拉到几千像素')
      assert.equal(layout.overflowY, 'auto', '规则列表应自身滚动')
      assert.equal(layout.filter, false, '只有一条规则时不该出现过滤框')

      const clicked = await waitFor(async () => {
        const value = await inSettings(first.app, `(() => {
          const button = document.querySelector('button[aria-label="清除站点引擎规则"]')
          if (!button) return ''
          button.click()
          return 'clicked'
        })()`)
        return value === 'clicked' ? value : null
      }, { message: '没有找到「清除站点引擎规则」按钮' })
      assert.equal(clicked, 'clicked')

      const notice = await waitFor(() => inSettings(first.app, `(() => {
        const status = [...document.querySelectorAll('[role="status"]')].map((item) => item.textContent).join(' ')
        return status.includes('已清除站点引擎规则') ? status : ''
      })()`), { message: '设置页没有显示规则清理结果' })

      // 真库：规则表被清空。
      assert.deepEqual(inspect(profilePath, 'SELECT host FROM engine_rules'), [], '规则表应被清空')

      // 已打开的标签不重载，但来源不再是站点规则；新标签回到默认来源。
      const after = await snapshot(first.shell)
      const site = after.tabs.find((tab) => tab.address.endsWith('/site'))
      assert.equal(site.engine, 'ruffle', '已打开的标签不应被重载/换引擎')
      assert.equal(site.engineSource, 'default', '清除后来源应回到默认')
      assert.equal(site.pinnedEngine, undefined, '不应再有「已记住」标记')

      const reuse = await first.shell.evaluate((url) => window.baoBrowser.run({ type: 'navigate', address: url }), `${server.baseUrl}/site`)
      assert.equal(reuse.ok, true)
      await waitFor(async () => {
        const state = await snapshot(first.shell)
        const tab = state.tabs.find((item) => item.address.endsWith('/site') && !item.loading)
        return tab ? state : null
      }, { message: '再次导航没有完成' })
      assert.equal((await snapshot(first.shell)).tabs.some((tab) => tab.engineSource === 'site-rule'), false,
        '清除后不应再有站点规则来源')
    } finally {
      await first.close()
    }

    // 规则是真的删掉了：重启后依然是空的。
    assert.deepEqual(inspect(profilePath, 'SELECT host FROM engine_rules'), [], '重启后规则仍应为空')
    const second = await launchAppAt(profilePath)
    try {
      assert.equal((await snapshot(second.shell)).settings.sessionStartup !== undefined, true)
      assert.deepEqual(inspect(profilePath, 'SELECT host FROM engine_rules'), [])
    } finally {
      await second.close()
    }
  } finally {
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
    await server.close()
  }
})

test('设置页「引擎 → 单条忘记」：只删这一条，已打开的标签不重载', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/site': page('单条规则站点') })
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-rule-forget-'))
  try {
    const first = await launchAppAt(profilePath)
    try {
      const address = first.shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(`${server.baseUrl}/site`)
      await address.press('Enter')
      await first.shell.getByRole('button', { name: '单条规则站点', exact: true }).waitFor()

      assert.equal((await first.shell.evaluate(() =>
        window.baoBrowser.run({ type: 'set-engine', engine: 'ruffle' }))).ok, true)
      await waitFor(async () => {
        const state = await snapshot(first.shell)
        const tab = state.tabs.find((item) => item.address.endsWith('/site'))
        return tab && tab.engine === 'ruffle' && !tab.loading ? state : null
      }, { message: '标签没有切到 Ruffle' })
      assert.equal((await first.shell.evaluate(() =>
        window.baoBrowser.run({ type: 'remember-engine' }))).ok, true)
      await waitFor(async () => {
        const state = await snapshot(first.shell)
        return state.tabs.some((tab) => tab.engineSource === 'site-rule') ? state : null
      }, { message: '站点规则没有生效' })

      // 打开设置 → 引擎分区 → 点这一行的「忘记」。
      await pressShortcut(first.app, ',', ['control'])
      await waitFor(async () => inSettings(first.app, `(() => {
        const nav = [...document.querySelectorAll('.settings-nav button')].find((el) => el.textContent.trim() === '引擎')
        if (!nav) return false
        nav.click()
        return true
      })()`), { message: '设置页没有「引擎」分区入口' })
      const clicked = await waitFor(async () => {
        const value = await inSettings(first.app, `(() => {
          const button = document.querySelector('.rule-row button.action')
          if (!button) return ''
          const label = button.getAttribute('aria-label') ?? 'clicked'
          button.click()
          return label
        })()`)
        return value ? value : null
      }, { message: '没有找到单条「忘记」按钮' })
      assert.equal(clicked, '忘记 127.0.0.1 的引擎规则')

      const notice = await waitFor(() => inSettings(first.app, `(() => {
        const status = [...document.querySelectorAll('[role="status"]')].map((item) => item.textContent).join(' ')
        return status.includes('已忘记') ? status : ''
      })()`), { message: '设置页没有显示「已忘记」的结果' })
      assert.match(notice, /已忘记 127\.0\.0\.1/)

      // 真库为空；列表回到空状态；已打开的标签不重载、来源回到默认。
      assert.deepEqual(inspect(profilePath, 'SELECT host FROM engine_rules'), [], '规则表应被清空')
      const empty = await waitFor(async () => {
        const value = await inSettings(first.app, `(() => ({
          rows: document.querySelectorAll('.rule-row').length,
          empty: (document.querySelector('#rules-title')?.closest('.setting-section')?.innerText ?? '').includes('还没有记住的站点')
        }))()`)
        return value.rows === 0 && value.empty ? value : null
      }, { message: '忘掉最后一条后应回到空状态' })
      assert.equal(empty.rows, 0)
      const site = (await snapshot(first.shell)).tabs.find((tab) => tab.address.endsWith('/site'))
      assert.equal(site.engine, 'ruffle', '已打开的标签不应被重载')
      assert.equal(site.engineSource, 'default', '来源应回到默认')
    } finally {
      await first.close()
    }
    assert.deepEqual(inspect(profilePath, 'SELECT host FROM engine_rules'), [], '重启后规则仍应为空')
  } finally {
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
    await server.close()
  }
})

/**
 * 收藏夹管理页（`bao://favorites`）里的脚本执行：与 `inSettings` 同一套做法。
 *
 * 管理页是后台标签时它仍然活着（内部页用 `v-show`/视图切换，不销毁文档），
 * 所以主进程广播过来的新快照照常能被它渲染——这正是这条用例要证明的事。
 */
async function inFavorites(app, code) {
  const id = await waitFor(() => app.evaluate(({ webContents }) => {
    const target = webContents.getAllWebContents().find((contents) => (contents.getURL() ?? '').startsWith('bao://favorites'))
    return target ? target.id : null
  }), { timeout: 10_000, interval: 30, message: '没有找到收藏夹管理页的 WebContents' })
  return app.evaluate(async ({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    if (!target) throw new Error('管理页已销毁')
    return target.executeJavaScript(payload.code)
  }, { id, code })
}

test('设置页「浏览数据 → 清除收藏」：只清内容、保留两个根，管理页与投影跟着刷新', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/fav': page('收藏测试页') })
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-next-fav-clear-'))
  try {
    const first = await launchAppAt(profilePath)
    try {
      // 造两条真实数据：一条收藏 + 一个文件夹。
      const address = first.shell.getByRole('textbox', { name: '地址栏' })
      await address.fill(`${server.baseUrl}/fav`)
      await address.press('Enter')
      await first.shell.getByRole('button', { name: '收藏测试页', exact: true }).waitFor()
      assert.equal((await first.shell.evaluate(() => window.baoBrowser.run({ type: 'bookmark-page' }))).ok, true)
      assert.equal((await first.shell.evaluate(() =>
        window.baoBrowser.run({ type: 'create-bookmark-folder', title: '临时文件夹', parentId: 'bar' }))).ok, true)
      assert.equal(inspect(profilePath, 'SELECT id FROM bookmarks').length, 4, '两个根 + 一条收藏 + 一个文件夹')

      // 先打开管理页，确认它看到两行——清完之后要用同一个页面验证"界面跟着刷新"。
      await first.shell.evaluate(() => window.baoBrowser.run({ type: 'open-favorites' }))
      await waitFor(async () =>
        (await inFavorites(first.app, 'document.querySelectorAll(".fav-row").length')) === 2,
      { message: '管理页没有显示两条收藏' })

      // 打开设置页 →「隐私、搜索和服务」→ 点「清除全部收藏」。
      await first.shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
      await waitFor(async () => inSettings(first.app, `(() => {
        const nav = [...document.querySelectorAll('.settings-nav button')].find((el) => el.textContent.trim() === '隐私、搜索和服务')
        if (!nav) return false
        nav.click()
        return true
      })()`), { message: '设置页没有「隐私、搜索和服务」分区入口' })

      // 这一档必须在同一个「浏览数据」卡里（与会话清理并列），不是另起的入口。
      const placed = await inSettings(first.app, `(() => {
        const button = document.querySelector('button[aria-label="清除全部收藏"]')
        const section = document.getElementById('privacy-title')?.closest('.setting-section')
        const rows = [...(section?.querySelectorAll('.select-row') ?? [])]
          .map((row) => row.firstElementChild?.textContent?.trim() ?? '')
        return { found: Boolean(button), hidden: Boolean(section?.hidden), rows }
      })()`)
      assert.equal(placed.found, true, '「浏览数据」里没有「清除全部收藏」按钮')
      assert.equal(placed.hidden, false)
      assert.deepEqual(placed.rows, ['已保存的会话', '历史记录', '收藏夹', '网页缓存', '浏览器设置'],
        '所有浏览数据清理入口应并列在同一张卡里')

      const clicked = await waitFor(async () => {
        const value = await inSettings(first.app, `(() => {
          const button = document.querySelector('button[aria-label="清除全部收藏"]')
          if (!button) return ''
          button.click()
          return 'clicked'
        })()`)
        return value || null
      }, { message: '没有找到「清除全部收藏」按钮' })
      assert.equal(clicked, 'clicked')

      const notice = await waitFor(() => inSettings(first.app, `(() => {
        const status = [...document.querySelectorAll('[role="status"]')].map((item) => item.textContent).join(' ')
        return status.includes('已清除全部收藏内容') ? status : ''
      })()`), { message: '设置页没有显示收藏清理结果' })
      assert.match(notice, /收藏夹栏/, '提示要说清楚两个根保留')

      // 真库：只剩两个永久根。
      const left = inspect(profilePath, 'SELECT id FROM bookmarks ORDER BY id').map((row) => row.id).sort()
      assert.deepEqual(left, ['bar', 'other'], '清除后应只剩两个永久根')

      // 外壳投影立刻回到"空收藏夹"（星标/横条都吃这份数据）。
      const projected = await waitFor(async () => {
        const state = await snapshot(first.shell)
        return state.bookmarks.length === 2 ? state : null
      }, { message: '清除后外壳投影没有更新' })
      assert.deepEqual(projected.bookmarks.map((node) => node.id).sort(), ['bar', 'other'])

      // 已经打开的管理页也要跟着变空（主进程广播 → 页面替换快照）。
      const emptied = await waitFor(async () => {
        const facts = await inFavorites(first.app, `(() => ({
          rows: document.querySelectorAll('.fav-row').length,
          empty: Boolean(document.querySelector('.fav-empty')),
          tree: document.querySelectorAll('.tree-row').length,
          status: document.querySelector('.fav-status')?.textContent?.trim() ?? ''
        }))()`)
        return facts.rows === 0 && facts.empty ? facts : null
      }, { message: '管理页没有跟着刷新（还显示已经被清掉的收藏）' })
      assert.equal(emptied.tree, 2, '树里应只剩两个永久根')
      assert.equal(emptied.status, '', '后台刷新不该在状态区留下错误（不是用户操作失败）')
    } finally {
      await first.close()
    }
    // 重启后仍是空的（清除真的落盘，不是只改了内存）。
    assert.deepEqual(inspect(profilePath, 'SELECT id FROM bookmarks ORDER BY id').map((row) => row.id).sort(),
      ['bar', 'other'])
  } finally {
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
    await server.close()
  }
})
