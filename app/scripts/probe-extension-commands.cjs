// chrome.commands 行为级验收。
//
// 关于「为什么不用 sendInputEvent 模拟按键」：扩展命令走的是 OS 级全局热键
// （Windows 上就是 RegisterHotKey），sendInputEvent 注入的是渲染进程输入，
// 根本到不了那层。所以这里用**真实可观测的副作用**验收：
//
//   1. 扩展加载后，globalShortcut.isRegistered() 必须为 true——证明这个组合键
//      真的被扩展占住了；
//   2. 同一个组合键再 globalShortcut.register() 必须失败——证明不是「看起来
//      注册了但实际没生效」；
//   3. 扩展卸载后必须变回 false——证明注销路径正确。
//
// onCommand 的派发本身是「查表 + DispatchEventToExtension」，
// 后者已由 contextMenus 端到端验收覆盖。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const SHORTCUT_ONE = 'Ctrl+Shift+Y'
const SHORTCUT_TWO = 'Ctrl+Shift+U'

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
      'probe-one': { suggested_key: { default: SHORTCUT_ONE }, description: 'Probe one' },
      'probe-two': { suggested_key: { default: SHORTCUT_TWO }, description: 'Probe two' },
      'probe-nokey': { description: 'No shortcut' }
    },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>cmd</title>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session, globalShortcut }, { extensionPath, SHORTCUT_ONE, SHORTCUT_TWO }) => {
      const out = {}
      const pageSession = session.fromPartition('persist:bao-next-pages')

      out.beforeLoad = globalShortcut.isRegistered(SHORTCUT_ONE)

      const extension = await pageSession.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pageSession, sandbox: true, contextIsolation: true }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)

        // 命名空间与 getAll()
        out.namespace = await win.webContents.executeJavaScript('typeof chrome.commands')
        out.getAll = await win.webContents.executeJavaScript('chrome.commands.getAll()')
        out.onCommandType = await win.webContents.executeJavaScript(
          'typeof chrome.commands.onCommand?.addListener')

        // 1) 扩展真的占住了这个组合键。
        //
        // 注意不能用 globalShortcut.isRegistered()：它只查 Electron 自己的
        // accelerator_callback_map_，而扩展走的是 ui::GlobalAcceleratorListener
        // 的全局表。真正可观测的证据是「应用再抢同一个键会失败」——
        // GlobalShortcut::RegisterAccelerator 与扩展共用同一张全局表。
        out.claimOne = globalShortcut.register(SHORTCUT_ONE, () => {})
        out.claimTwo = globalShortcut.register(SHORTCUT_TWO, () => {})
        if (out.claimOne) globalShortcut.unregister(SHORTCUT_ONE)
        if (out.claimTwo) globalShortcut.unregister(SHORTCUT_TWO)

        // 2) 卸载后必须释放：这时应用应该能抢到
        pageSession.extensions.removeExtension(extension.id)
        await new Promise((resolve) => setTimeout(resolve, 500))
        out.afterUnload = globalShortcut.register(SHORTCUT_ONE, () => {})
        if (out.afterUnload) globalShortcut.unregister(SHORTCUT_ONE)

        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
      }
    }, { extensionPath: dir, SHORTCUT_ONE, SHORTCUT_TWO })

    console.log(JSON.stringify(result, null, 2))

    assert.equal(result.namespace, 'object', 'chrome.commands 必须存在')
    assert.equal(result.onCommandType, 'function', 'commands.onCommand.addListener 必须存在')
    assert.equal(result.beforeLoad, false, '加载前该快捷键不应被占用')

    // getAll() 按清单顺序返回，且带 description / shortcut
    // 顺序不保证：base::DictValue 按 key 排序，Chrome 保持清单顺序。
    assert.deepEqual(result.getAll.map((c) => c.name).sort(),
      ['probe-nokey', 'probe-one', 'probe-two'],
      `getAll 名称不对：${JSON.stringify(result.getAll)}`)
    const byName = Object.fromEntries(result.getAll.map((c) => [c.name, c]))
    assert.equal(byName['probe-one'].shortcut?.toLowerCase(), SHORTCUT_ONE.toLowerCase())
    assert.equal(byName['probe-two'].shortcut?.toLowerCase(), SHORTCUT_TWO.toLowerCase())
    assert.equal(byName['probe-one'].description, 'Probe one')
    assert.equal(byName['probe-nokey'].shortcut, undefined, '没有快捷键的命令不该带 shortcut')

    assert.equal(result.claimOne, false,
      '扩展必须真的占住 Ctrl+Shift+Y（应用抢不到才算数）')
    assert.equal(result.claimTwo, false,
      '扩展必须真的占住 Ctrl+Shift+U（应用抢不到才算数）')
    assert.equal(result.afterUnload, true,
      '扩展卸载后必须释放快捷键（应用这时应该能抢到）')

    console.log('chrome.commands 行为级验收通过（注册 / 冲突 / 注销）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
