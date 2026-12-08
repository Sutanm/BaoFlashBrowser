const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, launchAppAt, page, pressShortcut, startFixtureServer, waitFor } = require('./helpers.cjs')
const { internalEval, overlayEval } = require('./helpers.cjs')

/**
 * 页面缩放（Chromium 的 page zoom）合同验证。
 *
 * ① 标签页：`Ctrl+±/0` 键盘路径、命令通道（地址栏百分比 chip 的点击）、投影同步、
 *    预设档位（100 → 110 → 125，而不是 `level ± 1` 的 120/144）、同源共享
 *    （内核 `HostZoomMap` 按 host 共享，同站新标签自动跟随）。
 * ② 默认档与弹窗：设置项 `zoom.default` 生效、`Ctrl+0` 回默认档、弹窗的 `Ctrl+=` / `Ctrl+0`、
 *    跨窗口的同源共享。
 *
 * **滚轮不在这里覆盖**：`webContents.sendInputEvent({ type: 'mouseWheel' })` 直接走
 * `RenderWidgetHostImpl::ForwardWheelEvent`，不会经过平台视图给事件标 `event_action = kPageZoom`，
 * 因此合成滚轮永远收不到 `zoom-changed`。滚轮路径是**真实系统输入**实测的
 * （见 `docs/reports/2026-12-08-page-zoom.md` 的三组探针），与这里走的是同一个 `applyZoom()`。
 */

const snapshot = (shell) =>
  shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }).then((result) => result.state))

function activeTab(state) {
  return state.tabs.find((tab) => tab.id === state.activeId)
}

/** 页面视图（WebContentsView）上真实的缩放倍率；内核按 host 共享，所以这是权威值。 */
function pageFactor(app, prefix) {
  return app.evaluate(({ webContents }, urlPrefix) => {
    const target = webContents.getAllWebContents()
      .find((contents) => (contents.getURL() ?? '').startsWith(urlPrefix))
    return target && !target.isDestroyed() ? target.getZoomFactor() : null
  }, prefix)
}

test('页面缩放：Ctrl+±/0、命令通道、预设档位与同源共享', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/zoom': page('缩放测试页') })
  const { app, shell, close } = await launchApp()
  try {
    const url = `${server.baseUrl}/zoom`
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await shell.getByRole('button', { name: '缩放测试页', exact: true }).waitFor({ timeout: 30_000 })
    await waitFor(async () => (await pageFactor(app, url)) === 1, { message: '页面视图没有以 100% 启动' })

    // ① Ctrl+= 放大一档：Chrome 的预设档位是 110%（不是 level±1 的 120%）。
    await pressShortcut(app, '=', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1.1, { message: 'Ctrl+= 没有放大到 110%' })
    let state = await snapshot(shell)
    assert.equal(activeTab(state).zoomFactor, 1.1, '投影没有跟上页面缩放')
    assert.equal((await shell.locator('.zoom-chip').textContent()).trim(), '110%')

    // ② 再按一次 = 125%（档位表里 110 的下一档）。
    await pressShortcut(app, '=', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1.25, { message: '第二次 Ctrl+= 没有到 125%' })
    assert.equal((await shell.locator('.zoom-chip').textContent()).trim(), '125%')

    // ③ Ctrl+0 回 100%，chip 消失（100% 是默认态，不常驻）。
    await pressShortcut(app, '0', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1, { message: 'Ctrl+0 没有回到 100%' })
    await waitFor(async () => (await shell.locator('.zoom-chip').count()) === 0,
      { message: '100% 时不应显示百分比 chip' })

    // ④ 命令通道（地址栏 chip 的点击路径）：放大 → 点击 chip → 复位。
    await shell.evaluate(() => window.baoBrowser.run({ type: 'zoom', direction: 'in' }))
    await waitFor(async () => (await pageFactor(app, url)) === 1.1, { message: '命令通道没有放大' })
    await shell.locator('.zoom-chip').click()
    await waitFor(async () => (await pageFactor(app, url)) === 1, { message: '点击 chip 没有复位' })

    // ⑤ 同源共享：同站新标签自动跟随（`HostZoomMap` 按 host，不是按标签）。
    await pressShortcut(app, '=', ['control']) // 110%
    await pressShortcut(app, 't', ['control']) // 新标签页
    const nextAddress = shell.getByRole('textbox', { name: '地址栏' })
    await nextAddress.fill(url)
    await nextAddress.press('Enter')
    await waitFor(async () => {
      const current = await snapshot(shell)
      const tab = activeTab(current)
      return tab && tab.address === url && tab.zoomFactor === 1.1 ? tab : null
    }, { message: '同源新标签没有继承 110% 的缩放' })
  } finally {
    await close()
    await server.close()
  }
})

/** 在页面视图里执行脚本（弹窗/页面不是 BrowserWindow，Playwright 的 page 拿不到）。 */
async function viewEval(app, shell, code, userGesture = false) {
  const handle = await app.browserWindow(shell)
  return handle.evaluate((window, payload) => {
    const view = window.contentView.children
      .find((child) => child.webContents && child.webContents !== window.webContents)
    return view.webContents.executeJavaScript(payload.code, payload.userGesture)
  }, { code, userGesture })
}

function pageWithButton(title, openUrl) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
    <button id="open" style="margin:8px;padding:8px 16px">进入</button>
    <script>document.getElementById('open').onclick = () => window.open(${JSON.stringify(openUrl)}, '_blank', 'width=1024,height=768')</script>`
}

async function popupFactor(app, prefix) {
  return app.evaluate(({ webContents }, urlPrefix) => {
    const target = webContents.getAllWebContents()
      .find((contents) => (contents.getURL() ?? '').startsWith(urlPrefix))
    return target && !target.isDestroyed() ? target.getZoomFactor() : null
  }, prefix)
}

async function pressPopupShortcut(app, urlPrefix, keyCode) {
  const id = await app.evaluate(({ webContents }, prefix) => {
    const target = webContents.getAllWebContents()
      .find((contents) => (contents.getURL() ?? '').startsWith(prefix))
    return target ? target.id : null
  }, urlPrefix)
  assert.ok(id, '弹窗 WebContents 不存在')
  await app.evaluate(async ({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    target.sendInputEvent({ type: 'keyDown', keyCode: payload.keyCode, modifiers: ['control'] })
    target.sendInputEvent({ type: 'keyUp', keyCode: payload.keyCode, modifiers: ['control'] })
  }, { id, keyCode })
}

test('默认缩放：设置项生效、Ctrl+0 回默认档、弹窗同样可缩放', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({
    '/page': pageWithButton('缩放页', '/popup'),
    '/popup': page('弹窗页')
  })
  const launched = await launchApp()
  const { app, shell, close } = launched
  let restarted
  try {
    const url = `${server.baseUrl}/page`
    // 设置默认档 125%（只影响没有单独缩放过的站点）。
    const saved = await shell.evaluate(() =>
      window.baoBrowser.run({ type: 'set-setting', key: 'zoom.default', value: 1.25 }))
    assert.equal(saved.ok, true)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await waitFor(async () => (await pageFactor(app, url)) === 1.25, { message: '默认缩放 125% 没有生效' })
    // 默认档不显示百分比 chip（默认态不占位置）。
    assert.equal(await shell.locator('.zoom-chip').count(), 0)

    // 单独放大：125 → 150，chip 出现；Ctrl+0 回到**默认档 125%**（不是 100%）。
    await pressShortcut(app, '=', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1.5, { message: 'Ctrl+= 没有放大到 150%' })
    assert.equal((await shell.locator('.zoom-chip').textContent()).trim(), '150%')
    await pressShortcut(app, '0', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1.25, { message: 'Ctrl+0 没有回到默认档 125%' })
    assert.equal(await shell.locator('.zoom-chip').count(), 0)

    // 弹窗：真实点击打开，弹窗自己的 WebContents 接收 Ctrl+=（与标签页同一套 applyZoom）。
    await viewEval(app, shell, `document.getElementById('open').click()`, true)
    const popupUrl = `${server.baseUrl}/popup`
    await waitFor(async () => (await popupFactor(app, popupUrl)) === 1.25, { message: '弹窗没有按默认档 125% 打开' })
    await pressPopupShortcut(app, popupUrl, '=')
    await waitFor(async () => (await popupFactor(app, popupUrl)) === 1.5, { message: '弹窗 Ctrl+= 没有放大' })
    // 同 host 共享：弹窗放大后主页面也跟着变（内核 HostZoomMap 语义）。
    await waitFor(async () => (await pageFactor(app, url)) === 1.5, { message: '同源页面没有跟随弹窗缩放' })
    await pressPopupShortcut(app, popupUrl, '0')
    await waitFor(async () => (await popupFactor(app, popupUrl)) === 1.25, { message: '弹窗 Ctrl+0 没有回到默认档' })

    // 恢复所有站点缩放（内核补丁 0015 的 `session.clearZoomLevels()`）：
    // 先把站点缩到 150%，再从设置页清除 → 回到默认档 125%，chip 消失。
    await pressShortcut(app, '=', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1.5, { message: 'Ctrl+= 没有放大到 150%' })
    await pressShortcut(app, ',', ['control'])
    await waitFor(() => internalEval(app, 'bao://settings', 'true'), { message: '设置页没有打开' })
    // UI 入口必须真的存在（不是只有桥）：按钮文案由 i18n 提供。
    assert.equal(await internalEval(app, 'bao://settings',
      `Boolean(Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === '恢复所有站点缩放'))`),
    true, '设置页没有「恢复所有站点缩放」按钮')
    const cleared = await internalEval(app, 'bao://settings', 'window.baoSettings.clearZoomLevels()')
    assert.equal(cleared, true, '清除站点缩放失败（内核补丁 0015 未生效？）')
    await waitFor(async () => (await pageFactor(app, url)) === 1.25, { message: '清除站点缩放后没有回到默认档 125%' })
    await waitFor(async () => (await popupFactor(app, popupUrl)) === 1.25, { message: '同源弹窗没有跟随清除' })

    // ② 清除后默认档改为 150%：已打开、处于默认档的页面必须立刻跟随
    //    （2026-12-08 审计 P2-4：设置页写入原先只刷新投影，不更新页面）。
    const wrote = await internalEval(app, 'bao://settings',
      `window.baoSettings.write('zoom.default', 1.5)`)
    assert.equal(wrote?.ok, true, `设置页写入默认缩放失败：${JSON.stringify(wrote)}`)
    await waitFor(async () => (await pageFactor(app, url)) === 1.5,
      { message: '设置页改默认档后，已打开的页面没有跟随' })

    // ③ 重启后重访同一站点：应是新默认档 150%，而不是清除时被写回的 125%
    //    （2026-12-08 审计 P2-3：清除后逐页 setZoomLevel 会把当时的默认档写成站点覆盖）。
    //    用重启而不是关标签：覆盖落在分区 Preferences 里，关闭标签不会带走它。
    //    负样本：旧实现在清除时给本 host 写了 125% 覆盖，重启后仍会读到 125%。
    await app.close()
    restarted = await launchAppAt(launched.profilePath)
    const revisitAddress = restarted.shell.getByRole('textbox', { name: '地址栏' })
    await revisitAddress.fill(url)
    await revisitAddress.press('Enter')
    await waitFor(async () => (await pageFactor(restarted.app, url)) === 1.5,
      { message: '清除后重访旧站点没有使用新默认档 150%（站点被写回了旧默认档）' })
  } finally {
    await restarted?.close()
    await close()
    await server.close()
  }
})

test('快捷设置飞窗：缩放行改变当前标签缩放', { timeout: 180_000 }, async () => {
  const server = await startFixtureServer({ '/quick': page('快捷缩放页') })
  const { app, shell, close } = await launchApp()
  try {
    const url = `${server.baseUrl}/quick`
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await waitFor(async () => (await pageFactor(app, url)) === 1, { message: '页面没有以 100% 启动' })

    // 齿轮飞窗：缩放行显示当前活动标签的百分比。
    await shell.getByRole('button', { name: '快捷设置', exact: true }).click()
    await waitFor(() => overlayEval(app, `Boolean(document.querySelector('.quick-zoom-value'))`),
      { message: '快捷设置飞窗没有缩放行' })
    assert.equal((await overlayEval(app, `document.querySelector('.quick-zoom-value').textContent.trim()`)), '100%')

    // 「+」放大一档 → 110%，飞窗里的百分比跟着变。
    await overlayEval(app, `document.querySelectorAll('.quick-zoom-button')[1].click()`)
    await waitFor(async () => (await pageFactor(app, url)) === 1.1, { message: '飞窗 + 没有放大到 110%' })
    await waitFor(async () => (await overlayEval(app, `document.querySelector('.quick-zoom-value').textContent.trim()`)) === '110%',
      { message: '飞窗百分比没有更新' })

    // 飞窗里**没有**重置按钮（⤢ 会被读成 F11 全屏）；重置走 `Ctrl+0`，百分比跟着回 100%。
    assert.equal(await overlayEval(app, `document.querySelectorAll('.quick-zoom-button').length`), 2)
    await pressShortcut(app, '0', ['control'])
    await waitFor(async () => (await pageFactor(app, url)) === 1, { message: 'Ctrl+0 没有回到 100%' })
    await waitFor(async () => (await overlayEval(app, `document.querySelector('.quick-zoom-value').textContent.trim()`)) === '100%',
      { message: '飞窗百分比没有重置' })
  } finally {
    await close()
    await server.close()
  }
})
