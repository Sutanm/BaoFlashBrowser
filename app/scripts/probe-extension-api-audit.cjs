// 排查「清单声明了但内核没实现、却**不产生警告**」的缺口。
//
// 与 probe-extension-namespaces.cjs 的区别：那个只看暴力猴清单里**声明的权限**
// （权限名认不出会报 `Permission 'x' is unknown.`）。这个查的是**清单键**与**方法级**缺口——
// 它们不进权限解析，因此完全没有警告：
//   * `commands`：清单键由 CommandsHandler 解析（合法，不报错），但 `chrome.commands`
//     这个 API 只在 Chrome 层实现，本内核里是 `undefined`；
//   * `tabs.create`：命名空间在，方法被 Electron 刻意拿掉（应用自己路由新标签）。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('archive hash mismatch')
  const root = await mkdtemp(join(tmpdir(), 'bao-api-audit-'))
  const dir = join(root, 'vm')
  let browser
  try {
    await mkdir(dir, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', dir], { windowsHide: true })
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const warnings = []
      const record = (warning) => warnings.push(warning.message)
      process.on('warning', record)
      try {
        const extension = await partition.extensions.loadExtension(path)
        partition.extensions.setUserScriptsAllowed?.(extension.id, true)
        await new Promise((done) => setTimeout(done, 300))
        const window = new BrowserWindow({ show: false, webPreferences: {
          session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
        } })
        try {
          await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
          const surface = await window.webContents.executeJavaScript(`(async () => {
            const used = ['commands', 'contextMenus', 'cookies', 'identity', 'downloads',
              'declarativeNetRequest', 'action', 'offscreen', 'userScripts', 'webNavigation',
              'windows', 'alarms', 'notifications', 'management', 'storage', 'webRequest',
              'tabs', 'extension', 'permissions', 'runtime', 'i18n']
            const namespaces = {}
            for (const name of used) {
              const value = chrome[name]
              namespaces[name] = value === undefined ? 'undefined' : 'object(' + Object.keys(value).length + ')'
            }
            const methods = {}
            const probe = (label, fn) => { methods[label] = typeof fn }
            probe('commands.getAll', chrome.commands?.getAll)
            probe('commands.onCommand.addListener', chrome.commands?.onCommand?.addListener)
            probe('tabs.create', chrome.tabs?.create)
            probe('tabs.query', chrome.tabs?.query)
            probe('tabs.sendMessage', chrome.tabs?.sendMessage)
            probe('tabs.update', chrome.tabs?.update)
            probe('tabs.remove', chrome.tabs?.remove)
            probe('tabs.reload', chrome.tabs?.reload)
            probe('declarativeNetRequest.updateSessionRules', chrome.declarativeNetRequest?.updateSessionRules)
            probe('declarativeNetRequest.getSessionRules', chrome.declarativeNetRequest?.getSessionRules)
            // 功能级探测：DNR 是暴力猴注入路径依赖的（updateSessionRules + getSessionRules）。
            let dnr = null
            try {
              await chrome.declarativeNetRequest.updateSessionRules({
                removeRuleIds: [9999],
                addRules: [{ id: 9999, condition: { urlFilter: '|https://bao-probe.invalid/', resourceTypes: ['main_frame'] },
                  action: { type: 'allow' } }]
              })
              const rules = await chrome.declarativeNetRequest.getSessionRules()
              dnr = { added: rules.some((rule) => rule.id === 9999), total: rules.length }
              await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [9999] })
            } catch (error) { dnr = { error: error.message } }
            return { namespaces, methods, dnr }
          })()`)
          return { id: extension.id, warnings, surface }
        } finally {
          window.destroy()
          partition.extensions.removeExtension(extension.id)
        }
      } finally {
        process.off('warning', record)
      }
    }, dir)

    const missingNamespaces = Object.entries(result.surface.namespaces)
      .filter(([, value]) => value === 'undefined').map(([name]) => name)
    const missingMethods = Object.entries(result.surface.methods)
      .filter(([, type]) => type === 'undefined').map(([name]) => name)
    const report = {
      manifestKeys: Object.keys(manifest),
      declaredCommands: Object.keys(manifest.commands ?? {}),
      commandsNamespace: result.surface.namespaces.commands,
      missingNamespaces,
      missingMethods,
      dnrSessionRules: result.surface.dnr,
      loadWarnings: result.warnings
    }
    console.log(JSON.stringify(report, null, 2))

    // 结论性断言：这几条都是「无警告但不可用」。
    // 注意这个探针解的是**官方原始清单**，所以四条权限警告必然还在——这正是对照基线。
    assert.equal(result.warnings.length, 1, '官方原始清单应当仍报一条 ExtensionLoadWarning')
    for (const name of ['contextMenus', 'cookies', 'identity', 'downloads']) {
      assert.match(result.warnings[0], new RegExp(`Permission '${name}' is unknown\\.`))
    }
    assert.equal(report.declaredCommands.length, 8, '清单声明了 8 条命令')
    assert.equal(report.commandsNamespace, 'undefined', 'commands 命名空间不存在，且不产生警告')
    assert.ok(missingMethods.includes('commands.getAll'))
    assert.ok(missingMethods.includes('tabs.create'), 'tabs.create 被内核拿掉（应用自己路由）')
    assert.ok(missingMethods.includes('tabs.remove'), 'tabs.remove 被内核拿掉（应用自己路由）')
    assert.equal(report.dnrSessionRules.added, true, 'DNR 会话规则实际可用')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
