// 设置页「扩展快捷键」分区验收。
//
// 走真实 UI 路径：设置页 → 扩展分区 → 点组合键按钮 → 按下按键 → 落库 →
// 真实按键触发 commands.onCommand。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp, waitFor } = require('../tests/smoke/helpers.cjs')

const CMD_ONE = 'probe-one'

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-cmdui-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Commands UI',
    version: '1.0',
    manifest_version: 3,
    permissions: [],
    commands: {
      [CMD_ONE]: { suggested_key: { default: 'Ctrl+Shift+Y' }, description: 'Probe one' }
    },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>cmd</title>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session, webContents }, { extensionPath, CMD_ONE }) => {
      const out = {}
      const appWindow = BrowserWindow.getAllWindows()[0]
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)

      // 扩展自己的页面：挂 onCommand 监听
      const extWin = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      // 设置页走内部会话
      try {
        await extWin.loadURL(`chrome-extension://${extension.id}/page.html`)
        await extWin.webContents.executeJavaScript(`
          globalThis.__cmds = []
          chrome.commands.onCommand.addListener((c) => globalThis.__cmds.push(c))
          undefined`)

        // 设置页由主进程按自己的路径打开（内部协议已绑定），不自己造 BrowserWindow。
        await appWindow.webContents.executeJavaScript(`window.baoBrowser.run({ type: 'open-settings' })`)
        const settingsId = await new Promise((resolve, reject) => {
          const deadline = Date.now() + 20000
          const tick = () => {
            const found = webContents.getAllWebContents()
              .find((c) => (c.getURL() ?? '').startsWith('bao://settings'))
            if (found) return resolve(found.id)
            if (Date.now() > deadline) return reject(new Error('设置页没有打开'))
            setTimeout(tick, 200)
          }
          tick()
        })
        const settingsWin = webContents.fromId(settingsId)
        if (!settingsWin) throw new Error('设置页已销毁')
        const settingsEvaluate = (code) => settingsWin.executeJavaScript(code)

        // 切到「扩展」分区
        const switched = await settingsEvaluate(`
          (() => {
            const btn = document.querySelector('[data-section="extensions"]')
              || [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '扩展')
            if (!btn) return false
            btn.click()
            return true
          })()`)
        out.switched = switched
        await new Promise((r) => setTimeout(r, 800))

        // 分区里应能读到扩展命令
        out.cardPresent = await settingsEvaluate(
          `!!document.querySelector('.shortcut-heading')`)
        out.rows = await settingsEvaluate(
          `document.querySelectorAll('.shortcut-row').length`)
        out.initialLabel = await settingsEvaluate(
          `document.querySelector('.shortcut-input')?.textContent?.trim() ?? null`)

        // 点进去录制 → 派发 Ctrl+Shift+K
        await settingsEvaluate(
          `document.querySelector('.shortcut-input')?.click(); undefined`)
        await new Promise((r) => setTimeout(r, 300))
        out.recordingLabel = await settingsEvaluate(
          `document.querySelector('.shortcut-input')?.textContent?.trim() ?? null`)

        await settingsEvaluate(`
          (() => {
            const el = document.querySelector('.shortcut-input')
            if (!el) return
            el.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'k', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true
            }))
          })()`)
        await new Promise((r) => setTimeout(r, 900))
        out.afterSaveLabel = await settingsEvaluate(
          `document.querySelector('.shortcut-input')?.textContent?.trim() ?? null`)

        // 真实按键：新组合应触发，旧组合不应
        const press = async (keyCode, modifiers) => {
          extWin.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
          extWin.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
          await new Promise((r) => setTimeout(r, 400))
        }
        await press('Y', ['control', 'shift'])
        out.oldFired = await extWin.webContents.executeJavaScript('globalThis.__cmds')
        await press('K', ['control', 'shift'])
        out.newFired = await extWin.webContents.executeJavaScript('globalThis.__cmds')

        return out
      } finally {
        if (!extWin.isDestroyed()) extWin.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, { extensionPath: dir, CMD_ONE })

    console.log(JSON.stringify(result, null, 2))

    assert.equal(result.switched, true, '设置页应能切到「扩展」分区')
    assert.equal(result.cardPresent, true, '「扩展快捷键」卡片应存在')
    assert.equal(result.rows, 1, `应列出 1 条命令：${result.rows}`)
    assert.equal(result.initialLabel?.toLowerCase(), 'ctrl+shift+y',
      `初始应显示清单默认：${result.initialLabel}`)
    assert.match(result.recordingLabel, /按下组合键/, `点击后应进入录制态：${result.recordingLabel}`)
    assert.equal(result.afterSaveLabel?.toLowerCase(), 'ctrl+shift+k',
      `保存后应显示新组合：${result.afterSaveLabel}`)

    assert.deepEqual(result.oldFired, [], `改绑后旧组合不该再触发：${JSON.stringify(result.oldFired)}`)
    assert.deepEqual(result.newFired, [CMD_ONE], `改绑后新组合应触发：${JSON.stringify(result.newFired)}`)

    console.log('设置页「扩展快捷键」验收通过（UI 改绑 → 真实按键生效）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
