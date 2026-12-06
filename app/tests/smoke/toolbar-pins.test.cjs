const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { isShellPage, launchAppAt, waitFor } = require('./helpers.cjs')

const labels = ['下载', '历史记录']
const toolbarButton = (shell, name) => shell.getByRole('button', { name, exact: true })

function inFlyout(windowHandle, expression) {
  return windowHandle.evaluate((window, code) => {
    const view = window.contentView.children.find((child) => child.getVisible() &&
      child.webContents?.getURL().includes('baoOverlay=overlay'))
    return view?.webContents.executeJavaScript(code)
  }, expression)
}

function pinAction(windowHandle, pinned, click = false) {
  return waitFor(() => inFlyout(windowHandle, `(() => {
    const button = [...document.querySelectorAll('.toolbar-pin')]
      .find((element) => element.offsetWidth && !element.disabled)
    if (button?.getAttribute('aria-pressed') !== '${pinned}') return false
    if (${click}) button.click()
    return true
  })()`), { message: `没有看到可用的固定按钮（固定=${pinned}）` })
}

async function openFromSettings(shell, windowHandle, name) {
  await toolbarButton(shell, '快捷设置').click()
  await waitFor(() => inFlyout(windowHandle, `(() => {
    const button = [...document.querySelectorAll('#quick-settings button')]
      .find((element) => element.offsetWidth && element.textContent.trim() === ${JSON.stringify(name)})
    if (!button) return false
    button.click()
    return true
  })()`), { message: `快捷设置未显示「${name}」` })
  await toolbarButton(shell, name).waitFor({ state: 'visible' })
}

test('下载和历史可临时打开、跨窗口固定、重启保留并取消固定', { timeout: 120_000 }, async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-toolbar-pins-'))
  let running
  try {
    running = await launchAppAt(profilePath)
    const { app, shell } = running
    const windowHandle = await app.browserWindow(shell)
    await app.evaluate(({ app }) => app.emit('bao-next:open-window'))
    const second = await waitFor(() => app.windows().find((window) => window !== shell && isShellPage(window)),
      { message: '未打开第二个浏览器窗口' })

    for (const name of labels) {
      const button = toolbarButton(shell, name)
      const otherButton = toolbarButton(second, name)
      assert.equal(await button.count(), 0)
      assert.equal(await otherButton.count(), 0)
      await openFromSettings(shell, windowHandle, name)
      assert.equal(await otherButton.count(), 0, '临时图标只显示在打开飞窗的窗口')
      await button.click()
      await button.waitFor({ state: 'hidden' })

      await openFromSettings(shell, windowHandle, name)
      await pinAction(windowHandle, false, true)
      await pinAction(windowHandle, true)
      await otherButton.waitFor({ state: 'visible' })
      await button.click()
      await waitFor(async () => await button.getAttribute('aria-expanded') === 'false',
        { message: `点击已固定的「${name}」没有收起飞窗` })
      assert.equal(await button.isVisible(), true)
    }

    await running.close()
    running = await launchAppAt(profilePath)
    const restarted = running.shell
    const restartedWindow = await running.app.browserWindow(restarted)
    for (const name of labels) {
      const button = toolbarButton(restarted, name)
      await button.click()
      await pinAction(restartedWindow, true, true)
      await pinAction(restartedWindow, false)
      assert.equal(await button.isVisible(), true, '取消固定时，已打开的飞窗仍有临时入口')
      await button.click()
      await button.waitFor({ state: 'hidden' })
    }
    assert.equal(await toolbarButton(restarted, '快捷设置').evaluate((button) => button === document.activeElement), true)
  } finally {
    await running?.close()
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})
