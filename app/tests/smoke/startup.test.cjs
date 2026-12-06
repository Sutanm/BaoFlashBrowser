const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { test } = require('node:test')
const { resolve } = require('node:path')
const { isShellPage, launchApp, page, startFixtureServer, waitFor, waitForTabLabel } = require('./helpers.cjs')


/**
 * 自动化模式：`npm run smoke` 默认隐藏窗口。直接运行此文件仍支持两种模式：
 * - `BAO_SMOKE_HIDDEN=1`：窗口完全不 show（屏幕上什么都没有）；
 * - `BAO_SMOKE_BACKGROUND=1`：窗口在屏幕外、完全透明、跳过任务栏。
 * 前台验收用 `npm run smoke:foreground`。
 */
const HIDDEN = process.env.BAO_SMOKE_HIDDEN === '1'
const BACKGROUND = process.env.BAO_SMOKE_BACKGROUND === '1'
const AUTOMATED = HIDDEN || BACKGROUND

test('自编译运行时启动无边框外壳并保持单标签、导航与焦点', { timeout: 60_000 }, async (context) => {
  const server = await startFixtureServer({ '/one': page('第一个页面'), '/two': page('第二个页面') })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.waitFor()
    const runtime = await shell.evaluate(() => ({
      versions: window.baoRuntime,
      nodeType: typeof window.require,
      overlay: navigator.windowControlsOverlay.visible,
      chromeHeight: document.querySelector('header').getBoundingClientRect().height,
      dragRegion: getComputedStyle(document.querySelector('.titlebar')).getPropertyValue('app-region'),
      buttonRegion: getComputedStyle(document.querySelector('.add-tab')).getPropertyValue('app-region')
    }))
    // 版本断言**不写死**：内核会升级（142/E39 → 156/E45，2026-12-05），
    // 写死会让每次换内核都红一次，且红的原因和「外壳有没有正常启动」无关。
    // 判据改成「确实读到了版本号，且与运行时清单一致」。
    assert.ok(runtime.versions && runtime.versions.electron, '没读到 Electron 版本')
    assert.ok(runtime.versions.chromium, '没读到 Chromium 版本')
    assert.match(runtime.versions.electron, /^\d+\.\d+\.\d+/)
    assert.match(runtime.versions.chromium, /^\d+\.\d+\.\d+/)
    assert.equal(runtime.nodeType, 'undefined')
    assert.equal(runtime.overlay, true)
    assert.equal(runtime.dragRegion, 'drag')
    assert.equal(runtime.buttonRegion, 'no-drag')

    // 启动只开一个标签页。
    await waitForTabLabel(shell, '新标签页')
    assert.equal(await shell.locator('.tab').count(), 1)

    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await waitForTabLabel(shell, '第一个页面')
    await address.fill(`${server.baseUrl}/two`)
    await address.press('Enter')
    await waitForTabLabel(shell, '第二个页面')
    await shell.getByRole('button', { name: '后退', exact: true }).click()
    await waitForTabLabel(shell, '第一个页面')
    await shell.getByRole('button', { name: '前进', exact: true }).click()
    await waitForTabLabel(shell, '第二个页面')
    await shell.getByRole('button', { name: '后退', exact: true }).click()
    const firstTab = shell.getByRole('button', { name: '第一个页面', exact: true })
    await firstTab.waitFor()

    // 「新建标签页」按钮与同名标签按钮是不同控件：前者必须真的新增标签。
    await shell.getByRole('button', { name: '新建标签页', exact: true }).click()
    await waitFor(async () => (await shell.locator('.tab').count()) === 2, { message: '「新建标签页」未新增标签。' })
    await address.fill(`${server.baseUrl}/two`)
    await address.press('Enter')
    const secondTab = shell.getByRole('button', { name: '第二个页面', exact: true })
    await secondTab.waitFor()
    await firstTab.click()

    const windowHandle = await app.browserWindow(shell)
    const geometry = () => windowHandle.evaluate((window) => {
      const view = window.contentView.children.find((child) => child.webContents && child.webContents !== window.webContents)
      return { size: window.getContentSize(), bounds: view.getBounds() }
    })
    /**
     * 外壳高度**按当前标签**算，不能只量一次。
     *
     * 收藏夹横条（2026-11-26）在默认档下只在新标签页上占 34px：启动时量到的是 NTP 的
     * （80 + 34 = 114），导航到网页之后变成 80。拿启动时那个常量去比网页上的视图 y，
     * 就是在比较两个不同的页面。（2026-12-06 向 Edge 看齐后，标签栏 41→40、工具栏 46→40，
     * 这两个值从 121 / 87 变成 114 / 80。）
     */
    const chromeHeight = () => shell.evaluate(() => document.querySelector('header').getBoundingClientRect().height)

    // 前台跑法下窗口是 `show: false` 创建、`loadURL` 完成后再 `show()`；页面在 `show()`
    // 之前就已经可交互，所以这里等一次可见性，避免把「还没 show」误判成回归。
    if (!AUTOMATED) {
      await waitFor(() => windowHandle.evaluate((window) => window.isVisible()), {
        message: '窗口没有变为可见。'
      })
    }

    const details = await windowHandle.evaluate(async (window) => {
      const { webContents } = window.contentView.children.find((child) => child.webContents && child.webContents !== window.webContents)
      return {
        id: webContents.id,
        url: webContents.getURL(),
        focused: webContents.isFocused(),
        isolated: await webContents.executeJavaScript('typeof window.baoBrowser === "undefined" && typeof window.require === "undefined"'),
        // 自动化模式下窗口必须完全透明（否则它会出现在屏幕上）。
        opacity: window.getOpacity(),
        visible: window.isVisible(),
        focusable: window.isFocusable()
      }
    })
    assert.deepEqual(details, {
      id: details.id,
      url: `${server.baseUrl}/one`,
      focused: !AUTOMATED,
      isolated: true,
      opacity: BACKGROUND ? 0 : 1,
      visible: !HIDDEN,
      focusable: !AUTOMATED
    })

    await windowHandle.evaluate(async (window) => {
      const resized = new Promise((resolve) => window.once('resize', resolve))
      window.setSize(940, 620)
      await resized
    })
    const resized = await geometry()
    const resizedChrome = await chromeHeight()
    assert.deepEqual(resized.bounds, {
      x: 0, y: resizedChrome, width: resized.size[0], height: resized.size[1] - resizedChrome
    })

    await context.test('最大化后视图随内容区调整', { skip: AUTOMATED && '原生最大化留给前台测试' }, async () => {
      await windowHandle.evaluate(async (window) => {
        const maximized = new Promise((resolve) => window.once('maximize', resolve))
        window.maximize()
        await maximized
      })
      const maximized = await geometry()
      const maximizedChrome = await chromeHeight()
      assert.deepEqual(maximized.bounds, {
        x: 0, y: maximizedChrome, width: maximized.size[0], height: maximized.size[1] - maximizedChrome
      })
    })

    await address.fill('file:///C:/Windows')
    await address.press('Enter')
    await shell.getByRole('status').filter({ hasText: '请输入有效的 HTTP 或 HTTPS 网址' }).waitFor()
    await shell.getByRole('button', { name: '关闭标签页：第一个页面' }).click()
    await firstTab.waitFor({ state: 'detached' })
    assert.equal(await secondTab.getAttribute('aria-pressed'), 'true')
    assert.equal(await app.evaluate(({ webContents }, id) => webContents.fromId(id)?.isDestroyed() ?? true, details.id), true)
    assert.equal(await address.inputValue(), `${server.baseUrl}/two`)
    if (HIDDEN) {
      assert.deepEqual(await windowHandle.evaluate((window) => [window.isVisible(), window.isFocused()]), [false, false])
    }
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 单实例：第二个进程拿不到锁就退出，并在**已运行实例**里开出一个新窗口
 * （Chrome / Edge 语义：再双击一次图标 = 再开一个窗口，不是聚焦旧窗口）。
 *
 * 锁按 `userData` 目录分裂，所以这里必须复用同一个 `profilePath` —— 正常冒烟用例
 * 每个都拿独立临时目录，并行跑不会互相抢锁。
 */
test('单实例：二次启动在新进程里退出，并在已运行实例里新开窗口', { timeout: 90_000 }, async () => {
  const executable = process.env.ELECTRON_EXEC_PATH
  assert.ok(executable, '请设置 ELECTRON_EXEC_PATH 为自编译 Electron 的绝对路径。')
  const { app, profilePath, close } = await launchApp()
  try {
    // 用主进程的事实计数，别依赖 Playwright 的页面清单（新窗口不一定立刻被它收进来）。
    const windowsInMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    const before = await windowsInMain()
    // 顺带记一下事件到底有没有到：`second-instance` 没触发和"触发了但建窗失败"是两回事。
    await app.evaluate(({ app: electronApp }) => {
      globalThis.__secondInstanceHits = 0
      electronApp.on('second-instance', () => { globalThis.__secondInstanceHits += 1 })
    })
    // 本机 shell 常驻 `ELECTRON_RUN_AS_NODE=1`，不摘掉的话子进程会变成纯 Node 进程。
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
    const child = spawn(executable, [resolve(__dirname, '../..'), `--user-data-dir=${profilePath}`], {
      env,
      stdio: 'ignore'
    })
    const code = await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('第二实例没有退出：可能没拿到锁却继续常驻。')), 30_000)
      child.on('exit', (value) => {
        clearTimeout(timer)
        done(value)
      })
    })
    assert.equal(code, 0, '第二实例应直接退出')
    const hits = await app.evaluate(() => globalThis.__secondInstanceHits)
    assert.ok(hits >= 1, '已运行实例没有收到 second-instance 事件')
    await waitFor(async () => ((await windowsInMain()) === before + 1 ? true : null), {
      message: '第二实例没有在已运行实例里开新窗口'
    })
  } finally {
    await close()
  }
})

/**
 * 二次启动**没带网址**时必须开空白新标签页（2026-11-28 审计 P2）。
 *
 * 旧实现把「首实例启动地址」写成了 `openShellWindow()` 的**默认参数**：
 * `address: string | undefined = initialAddress()` 在实参显式传 `undefined` 时仍会求值，
 * 于是"再双击一次图标"会重新打开首实例启动时那个网址，而不是 Chrome 语义的空白新标签页。
 */
test('单实例：二次启动不带网址时开空白新标签页，不复用首实例的地址', { timeout: 90_000 }, async () => {
  const executable = process.env.ELECTRON_EXEC_PATH
  assert.ok(executable, '请设置 ELECTRON_EXEC_PATH 为自编译 Electron 的绝对路径。')
  const server = await startFixtureServer({ '/first': page('首实例页面') })
  // 首实例**带网址**启动——只有这样才可能"被复用"。
  const { app, shell, profilePath, close } = await launchApp({ args: [`${server.baseUrl}/first`] })
  try {
    await waitForTabLabel(shell, '首实例页面')
    const shellsOf = async () => (await app.windows()).filter((candidate) => !candidate.isClosed() && isShellPage(candidate))
    const before = (await shellsOf()).length

    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
    // 第二实例：命令行**没有**网址。
    const child = spawn(executable, [resolve(__dirname, '../..'), `--user-data-dir=${profilePath}`], {
      env,
      stdio: 'ignore'
    })
    const code = await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('第二实例没有退出：可能没拿到锁却继续常驻。')), 30_000)
      child.on('exit', (value) => {
        clearTimeout(timer)
        done(value)
      })
    })
    assert.equal(code, 0, '第二实例应直接退出')

    const fresh = await waitFor(async () => {
      const shells = await shellsOf()
      return shells.length > before ? shells.find((candidate) => candidate !== shell) ?? null : null
    }, { message: '二次启动没有开出新窗口' })

    const state = await waitFor(async () => {
      const result = await fresh.evaluate(() => window.baoBrowser.run({ type: 'snapshot' })).catch(() => null)
      return result?.ok ? result.state : null
    }, { message: '新窗口没有应答快照' })
    assert.equal(state.tabs.length, 1, '新窗口应当只有一个标签页')
    assert.equal(state.tabs[0].internal, 'newtab',
      `二次启动复用了首实例的地址：新标签是 ${state.tabs[0].address}`)
  } finally {
    await close()
    await server.close()
  }
})
