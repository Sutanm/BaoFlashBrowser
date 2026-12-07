const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, setEngine, startFixtureServer, waitFor } = require('./helpers.cjs')

/**
 * 弹窗闸门（2026-12-07 裁决，`docs/discussions/2026-12-07-popup-policy-plan.md`）。
 *
 * 判据已从「同站」换成「用户手势 + 站点级开关」（`src/main/popup-policy.ts`）：
 * - **有手势 + 带 features** → 真窗口（跨站也放行：4399 频道页 → 100bt 游戏、银行 → 支付网关）；
 * - **无手势** → 拦截（连无 features 的 `window.open` 也拦，对齐 Chromium）；
 * - 非 http(s) → 始终拒绝。
 *
 * 冒烟怎么"造手势"：默认隐藏窗口里 `sendInputEvent` 的鼠标事件**不会**产生真实点击
 * （实测：未显示的窗口不上屏，命中测试不跑），所以点击一律走
 * `executeJavaScript(code, true)`——渲染侧的 transient activation 是真手势，页面调用合法。
 * 但主进程收不到 `input-event`，因此冒烟默认开 `BAO_SMOKE_TRUST_GESTURE=1`（等价于内核补丁
 * 0014 到位后的 `details.userGesture === true`）；判「无手势真被拦」的那条用例显式关掉它跑。
 */

async function viewEval(app, shell, code, userGesture = false) {
  const handle = await app.browserWindow(shell)
  return handle.evaluate((window, payload) => {
    const view = window.contentView.children
      .find((child) => child.webContents && child.webContents !== window.webContents)
    return view.webContents.executeJavaScript(payload.code, payload.userGesture)
  }, { code, userGesture })
}

async function assertHiddenPopup(app, page) {
  if (process.env.BAO_SMOKE_HIDDEN !== '1') return
  const window = await app.browserWindow(page)
  assert.deepEqual(await window.evaluate((win) => [win.isVisible(), win.isFocusable(), win.isFocused()]),
    [false, false, false], '测试弹窗必须从创建起就保持隐藏且不可聚焦')
}

async function snapshot(shell) {
  const result = await shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }))
  assert.equal(result.ok, true)
  return result.state
}

/** 原生窗口数：弹窗不进标签列表，负向断言必须直接看窗口被不被创建。 */
async function windowCount(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
}

/**
 * 弹窗（带 features 的 `window.open`）。
 *
 * 2026-11-24 起「没有 features 的 window.open / target=_blank」按 Chrome 语义开**新标签**，
 * 只有带 features 的才算弹窗（见 `docs/reports/2026-11-24-popup-vs-newtab.md`）。
 * 所以这里的按钮必须显式给 features —— 这也更接近 Flash 大厅→游戏的真实写法。
 */
function pageWithButton(title, openUrl) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
    <button id="open" style="margin:8px;padding:8px 16px">进入</button>
    <script>document.getElementById('open').onclick = () => window.open(${JSON.stringify(openUrl)}, '_blank', 'width=1024,height=768')</script>`
}

test('受控弹窗：同站开真实窗口、策略递归到子窗口、跨站与非 http(s) 拒绝', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({
    '/lobby': pageWithButton('大厅', '/game'),
    '/game': pageWithButton('游戏', '/client'),
    '/client': '<!doctype html><meta charset="utf-8"><title>客户端</title><h1>ok</h1>'
  })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/lobby`)
    await address.press('Enter')
    // 事件驱动：等外壳标签栏出现「大厅」这个标签，而不是靠可操作性检查 + 固定超时。
    // Playwright 的 getByRole(...).waitFor() 在网络/渲染卡顿时会先等 actionability，
    // 并行跑时容易把「慢」误判成「不存在」（2026-11-24 实测 30 s 超时）。
    await shell.waitForFunction(
      () => [...document.querySelectorAll('.tab .tab-label')].some((node) => node.textContent?.trim() === '大厅'),
      undefined,
      { timeout: 30_000, polling: 100 }
    )
    assert.equal((await snapshot(shell)).tabs.length, 1)
    const baseWindows = await windowCount(app)

    // 第一级：lobby → game。真实窗口承载，保留 window.opener。
    const [game] = await Promise.all([
      app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/game'), timeout: 30_000 }),
      viewEval(app, shell, "document.getElementById('open').click()", true)
    ])
    await assertHiddenPopup(app, game)
    const openerFacts = await game.evaluate(() => ({
      hasOpener: Boolean(window.opener),
      openerUrl: window.opener?.location?.href ?? null
    }))
    assert.equal(openerFacts.hasOpener, true, '弹窗窗口丢失了 window.opener')
    assert.ok(String(openerFacts.openerUrl).endsWith('/lobby'), `opener 指向异常：${openerFacts.openerUrl}`)
    assert.equal(await windowCount(app), baseWindows + 1)
    assert.equal((await snapshot(shell)).tabs.length, 1, '弹窗不应变成外壳里的新标签')

    // 第二级：弹窗再弹窗（策略必须递归到子窗口）。
    const [client] = await Promise.all([
      app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/client'), timeout: 30_000 }),
      game.evaluate(() => document.getElementById('open').click())
    ])
    await assertHiddenPopup(app, client)
    assert.ok((await client.evaluate(() => Boolean(window.opener))), '二级弹窗丢失 window.opener')
    assert.equal(await windowCount(app), baseWindows + 2)

    // 跨站 + 有手势：**放行**（4399 频道页 → 100bt 游戏、银行 → 支付网关都是这条）。
    // 这里用真实的 fixture 地址而不是 example.invalid，才能等到真窗口。
    // 注意 `window.open` 放行后返回 WindowProxy（不可结构化克隆），所以包一层再回 true。
    const [crossSite] = await Promise.all([
      app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/game'), timeout: 30_000 }),
      viewEval(app, shell,
        `(() => { window.open('${server.baseUrl}/game', '_blank', 'width=400,height=300'); return true })()`, true)
    ])
    assert.ok(await crossSite.evaluate(() => Boolean(window.opener)), '跨站弹窗丢失了 window.opener')
    assert.equal(await windowCount(app), baseWindows + 3, '跨站 + 有手势应放行')

    // 跨站：从**子窗口**发起同样按手势判定（策略递归到每一级）。
    const [crossFromChild] = await Promise.all([
      app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/client'), timeout: 30_000 }),
      client.evaluate((url) => {
        window.open(url, '_blank', 'width=400,height=300')
      }, `${server.baseUrl}/client`)
    ])
    assert.ok(await crossFromChild.evaluate(() => Boolean(window.opener)), '二级跨站弹窗丢失了 window.opener')
    assert.equal(await windowCount(app), baseWindows + 4, '子窗口的跨站弹窗应放行')

    // 非 http(s)：外壳与子窗口都拒绝（不需要手势参与，scheme 是第一道闸）。
    await viewEval(app, shell,
      "(() => { window.open('file:///C:/Windows', '_blank', 'width=400,height=300'); return true })()", true)
    await new Promise((done) => setTimeout(done, 800))
    assert.equal(await windowCount(app), baseWindows + 4, 'file: 弹窗被放行（外壳）')
    await client.evaluate(() => {
      window.open('file:///C:/Windows', '_blank', 'width=400,height=300')
    })
    await new Promise((done) => setTimeout(done, 800))
    assert.equal(await windowCount(app), baseWindows + 4, 'file: 弹窗被放行（子窗口）')

    // 引擎继承：切到 Ruffle 后，弹窗窗口同样注入 Ruffle 引导。
    await setEngine(shell, 'ruffle')
    await waitFor(async () => {
      const state = await snapshot(shell)
      return state.tabs.find((tab) => tab.id === state.activeId)?.engine === 'ruffle' ? state : null
    }, { message: '未切到 Ruffle 引擎。' })
    const [rufflePopup] = await Promise.all([
      app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/game'), timeout: 30_000 }),
      viewEval(app, shell, "document.getElementById('open').click()", true)
    ])
    await assertHiddenPopup(app, rufflePopup)
    const inherited = await waitFor(async () => {
      const value = await rufflePopup.evaluate(() => typeof window.RufflePlayer?.newest)
      return value === 'function' ? value : null
    }, { message: 'Ruffle 引擎下的弹窗没有继承 Ruffle 引导。' })
    assert.equal(inherited, 'function')
  } finally {
    await close()
    await server.close()
  }
})
test('弹窗使用自绘 chrome：无原生边框，控制簇可用', { timeout: 120_000 }, async () => {
  const server = await startFixtureServer({
    '/lobby': pageWithButton('大厅', '/game'),
    '/game': '<!doctype html><meta charset="utf-8"><title>游戏</title><h1>game</h1>'
  })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/lobby`)
    await address.press('Enter')
    // 事件驱动：等外壳标签栏出现「大厅」这个标签，而不是靠可操作性检查 + 固定超时。
    // Playwright 的 getByRole(...).waitFor() 在网络/渲染卡顿时会先等 actionability，
    // 并行跑时容易把「慢」误判成「不存在」（2026-11-24 实测 30 s 超时）。
    await shell.waitForFunction(
      () => [...document.querySelectorAll('.tab .tab-label')].some((node) => node.textContent?.trim() === '大厅'),
      undefined,
      { timeout: 30_000, polling: 100 }
    )
    const baseWindows = await windowCount(app)

    const [popup] = await Promise.all([
      app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/game'), timeout: 30_000 }),
      viewEval(app, shell, "document.getElementById('open').click()", true)
    ])

    await assertHiddenPopup(app, popup)

    const frames = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => ({
      url: window.webContents.getURL(),
      bounds: window.getBounds(),
      content: window.getContentBounds()
    })))
    const popupFrame = frames.find((item) => item.url.endsWith('/game'))
    assert.ok(popupFrame, '未找到弹窗窗口')
    /*
     * 1) 无原生标题栏：内容区尺寸应等于请求值（有标题栏时高度会被吃掉约 32px）。
     *
     * **判定用容差，不用精确相等**（2026-12-05）：Windows 上可调整的无边框窗口本身带
     * 1–2 px 边框，且这个差额随内核版本/缩放的取整方式变化——156 上实测 768 请求回来 770，
     * 142 上正好 768。精确相等会让换内核时红一条与本意无关的用例。
     * 真正要判的是"没有被原生标题栏吃掉 32px"，所以容差按 4px 给（远小于 32）。
     */
    const FRAME_TOLERANCE = 4
    assert.ok(Math.abs(popupFrame.content.width - 1024) <= FRAME_TOLERANCE,
      `弹窗内容宽度 ${popupFrame.content.width} 偏离请求值 1024 超过 ${FRAME_TOLERANCE}px`)
    assert.ok(Math.abs(popupFrame.content.height - 768) <= FRAME_TOLERANCE,
      `弹窗仍带原生标题栏（内容高度 ${popupFrame.content.height}，请求 768，差额超过 ${FRAME_TOLERANCE}px）`)
    assert.ok(popupFrame.bounds.width - popupFrame.content.width <= 2, '弹窗边框过宽（可能是原生帧）')
    assert.ok(popupFrame.bounds.height - popupFrame.content.height <= 2, '弹窗边框过宽（可能是原生帧）')

    const popupWindow = await app.browserWindow(popup)
    const controls = async (theme) => {
      await app.evaluate(({ nativeTheme }, value) => { nativeTheme.themeSource = value }, theme)
      return waitFor(async () => {
        const value = await popupWindow.evaluate(async (win) => {
          const view = win.contentView.children.find((child) => child.webContents?.getURL().startsWith('data:text/html'))
          if (!view || view.webContents.isLoading()) return null
          return view.webContents.executeJavaScript(`(() => {
            const grip = document.querySelector('.grip')
            return {
              theme: document.documentElement.dataset.theme,
              surface: getComputedStyle(document.body).backgroundColor,
              gripRegion: getComputedStyle(grip).getPropertyValue('-webkit-app-region'),
              buttons: Array.from(document.querySelectorAll('button'), (button) => {
                const { x, y, width, height } = button.getBoundingClientRect()
                const center = { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) }
                return { x, width, height, center, hit: document.elementFromPoint(center.x, center.y) === button }
              })
            }
          })()`)
        })
        return value?.theme === theme ? value : null
      }, { message: `弹窗控制条未显示${theme}配色` })
    }
    const light = await controls('light')
    const dark = await controls('dark')
    assert.notEqual(light.surface, dark.surface, '弹窗控制条应跟随应用主题')
    assert.equal(dark.gripRegion.trim(), 'drag')
    assert.equal(dark.buttons.length, 2)
    const [minimize, closeButton] = dark.buttons
    assert.ok(Math.abs(minimize.x + minimize.width - closeButton.x) < 0.5, '最小化和关闭应并排相接')
    for (const button of dark.buttons) {
      assert.ok(button.width >= 32 && button.height >= 28 && button.hit, '按钮的中心应可点击，并有足够的点击区域')
    }

    // 用指针事件验证关闭按钮的命中与 IPC，避免 DOM click 绕过布局。
    await Promise.all([
      popup.waitForEvent('close', { timeout: 10_000 }),
      popupWindow.evaluate((win, center) => {
        const view = win.contentView.children.find((child) => child.webContents?.getURL().startsWith('data:text/html'))
        view.webContents.sendInputEvent({ type: 'mouseDown', ...center, button: 'left', clickCount: 1 })
        view.webContents.sendInputEvent({ type: 'mouseUp', ...center, button: 'left', clickCount: 1 })
      }, closeButton.center)
    ])
    const closed = await waitFor(async () => {
      const count = await windowCount(app)
      return count === baseWindows ? count : null
    }, { message: '自绘关闭按钮没有关闭弹窗' })
    assert.equal(closed, baseWindows)
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 无手势 = 拦。这一条**必须关掉** `BAO_SMOKE_TRUST_GESTURE`，否则测的是"信任开关"而不是闸门。
 *
 * 它同时钉住两条：① 带 features 的自动 `window.open` 不开窗口（对齐 Chromium 的
 * `kNoGesture`）；② 无 features 的自动 `window.open` **也不开标签**——Chrome 的拦截器
 * 把 `NEW_FOREGROUND_TAB` 一并算进拦截范围（`popup_blocker.cc:96`），这也是 2026-12-07
 * 裁决「一起拦」的落点。
 *
 * 造"无手势"：页面 `load` 之后用 `setTimeout` 自己开窗，全程没有任何 input 事件；
 * 脚本侧也不传 `userGesture`（`executeJavaScript(code)` 默认 false）。
 */
test('无手势的窗口请求一律拦截：不建窗口、也不开标签', { timeout: 120_000 }, async () => {
  const server = await startFixtureServer({
    '/auto': `<!doctype html><meta charset="utf-8"><title>自动弹窗</title>
      <script>
        // 页面自己开，没有任何用户输入 → 无手势
        window.addEventListener('load', () => {
          setTimeout(() => {
            window.open('/auto-popup', '_blank', 'width=320,height=240')
            window.open('/auto-plain', '_blank')
          }, 50)
        })
      </script>`,
    '/auto-popup': '<!doctype html><meta charset="utf-8"><title>不该出现A</title><h1>a</h1>',
    '/auto-plain': '<!doctype html><meta charset="utf-8"><title>不该出现B</title><h1>b</h1>'
  })
  // 关键：关掉信任开关，走真实的手势判定（此刻没有任何 input 事件 → 无手势）
  const { app, shell, close } = await launchApp({ env: { BAO_SMOKE_TRUST_GESTURE: '0' } })
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/auto`)
    await address.press('Enter')
    await waitFor(async () => {
      const state = await snapshot(shell)
      return state.tabs.some((tab) => tab.title === '自动弹窗' && !tab.loading) ? state : null
    }, { message: '自动弹窗页没有加载完' })
    const baseWindows = await windowCount(app)

    // 给页面的 setTimeout 足够时间跑完（50 ms + 余量）。
    await new Promise((done) => setTimeout(done, 1500))

    assert.equal(await windowCount(app), baseWindows, '无手势的 window.open 不应创建窗口')
    const state = await snapshot(shell)
    assert.equal(state.tabs.length, 1, '无手势的 window.open 不应开标签')
    assert.ok(!state.tabs.some((tab) => tab.title === '不该出现A' || tab.title === '不该出现B'))
  } finally {
    await close()
    await server.close()
  }
})
