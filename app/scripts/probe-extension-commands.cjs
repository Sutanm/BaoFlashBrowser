// chrome.commands 行为级 + 端到端验收。
//
// 范围是「仅浏览器内」：快捷键从 content::WebContentsDelegate::HandleKeyboardEvent
// 匹配，不注册到 OS。所以这里可以用 sendInputEvent 走**真实按键路径**——
// 比「globalShortcut 抢不到」那种间接证据强得多。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const CMD_ONE = 'probe-one'
const CMD_TWO = 'probe-two'

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-commands-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Commands E2E',
    version: '1.0',
    manifest_version: 3,
    permissions: [],
    commands: {
      [CMD_ONE]: { suggested_key: { default: 'Ctrl+Shift+Y' }, description: 'Probe one' },
      [CMD_TWO]: { suggested_key: { default: 'Alt+Shift+U' }, description: 'Probe two' },
      'probe-nokey': { description: 'No shortcut' }
    },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>cmd</title>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { extensionPath, CMD_ONE, CMD_TWO }) => {
      const out = {}
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        await win.webContents.executeJavaScript(`
          globalThis.__cmds = []
          chrome.commands.onCommand.addListener((command, tab) => {
            globalThis.__cmds.push({ command, tabId: tab && tab.id })
          })
          undefined`)

        const press = async (keyCode, modifiers) => {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
          // 等事件走完 HandleKeyboardEvent → 派发 → 回调
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
        const fired = () => win.webContents.executeJavaScript('globalThis.__cmds')

        out.namespace = await win.webContents.executeJavaScript('typeof chrome.commands')
        out.onCommandType = await win.webContents.executeJavaScript(
          'typeof chrome.commands.onCommand?.addListener')
        out.getAll = await win.webContents.executeJavaScript('chrome.commands.getAll()')

        // 真实按键：两个已注册的组合各自触发
        await press('Y', ['control', 'shift'])
        out.afterFirst = await fired()
        await press('U', ['alt', 'shift'])
        out.afterSecond = await fired()

        // 未注册的组合必须不触发
        await press('Y', ['control'])
        out.afterUnbound = await fired()

        // 改绑后旧键失效、新键生效
        out.setShortcut = await pageSession.extensions.setCommandShortcut(
          extension.id, CMD_ONE, 'Ctrl+Shift+K')
        await press('Y', ['control', 'shift'])
        out.afterRebindOld = await fired()
        await press('K', ['control', 'shift'])
        out.afterRebindNew = await fired()

        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, { extensionPath: dir, CMD_ONE, CMD_TWO })

    console.log(JSON.stringify(result, null, 2))

    assert.equal(result.namespace, 'object', 'chrome.commands 必须存在')
    assert.equal(result.onCommandType, 'function', 'commands.onCommand.addListener 必须存在')

    // getAll()：有快捷键的带 shortcut，没有的不带
    const byName = Object.fromEntries(result.getAll.map((c) => [c.name, c]))
    assert.deepEqual(Object.keys(byName).sort(),
      [CMD_ONE, CMD_TWO, 'probe-nokey'].sort(),
      `getAll 名称不对：${JSON.stringify(result.getAll)}`)
    assert.equal(byName[CMD_ONE].shortcut?.toLowerCase(), 'ctrl+shift+y')
    assert.equal(byName[CMD_TWO].shortcut?.toLowerCase(), 'alt+shift+u')
    assert.equal(byName[CMD_ONE].description, 'Probe one')
    assert.equal(byName['probe-nokey'].shortcut, undefined, '没有快捷键的命令不该带 shortcut')

    // 真实按键触发
    assert.deepEqual(result.afterFirst.map((e) => e.command), [CMD_ONE],
      `Ctrl+Shift+Y 未触发 ${CMD_ONE}：${JSON.stringify(result.afterFirst)}`)
    assert.equal(typeof result.afterFirst[0].tabId, 'number',
      'onCommand 必须带 tab 参数')
    assert.deepEqual(result.afterSecond.map((e) => e.command), [CMD_ONE, CMD_TWO],
      `Alt+Shift+U 未触发 ${CMD_TWO}：${JSON.stringify(result.afterSecond)}`)

    // 未注册的组合不触发
    assert.equal(result.afterUnbound.length, 2,
      `未注册的 Ctrl+Y 不该触发命令：${JSON.stringify(result.afterUnbound)}`)

    // 改绑
    assert.equal(result.setShortcut, true, 'setCommandShortcut 应成功')
    assert.equal(result.afterRebindOld.length, 2,
      `改绑后旧键 Ctrl+Shift+Y 不该再触发：${JSON.stringify(result.afterRebindOld)}`)
    assert.deepEqual(result.afterRebindNew.map((e) => e.command), [CMD_ONE, CMD_TWO, CMD_ONE],
      `改绑后新键 Ctrl+Shift+K 应触发 ${CMD_ONE}：${JSON.stringify(result.afterRebindNew)}`)

    console.log('chrome.commands 端到端验收通过（真实按键 → onCommand 派发 → 改绑）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
