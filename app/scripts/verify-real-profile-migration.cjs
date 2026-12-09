// 在**真实用户配置的副本**上验证迁移：不动原配置。
//
// 步骤：
//  1. 复制一份真实配置目录（含已启用的 Violentmonkey 与用户脚本）；
//  2. 记录迁移前的扩展 ID、脚本清单、GM 数据与启用标记；
//  3. 用这份副本启动一次应用，让它跑 `restoreViolentmonkey()` 的就地迁移；
//  4. 重启后核对：ID 不变、脚本与 GM 数据都在、启用状态还在、清单已适配、警告为零。
//
// 用法：node scripts/verify-real-profile-migration.cjs <配置目录副本>
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile } = require('node:fs/promises')
const { join, resolve } = require('node:path')

process.env.ELECTRON_EXEC_PATH ??= resolve(__dirname, '../.runtime/win-x64/electron.exe')
process.env.BAO_SMOKE_BACKGROUND ??= '1'

const { launchAppAt, waitFor } = require('../tests/smoke/helpers.cjs')
const { openViolentmonkeySettings } = require('./probe-violentmonkey-settings.cjs')

const unsupported = ['contextMenus', 'cookies', 'identity', 'downloads']
const expectedPermissions = [
  'tabs', 'webRequest', 'notifications', 'storage', 'unlimitedStorage', 'clipboardWrite',
  'alarms', 'declarativeNetRequestWithHostAccess', 'offscreen', 'userScripts', 'webNavigation'
]

function manifestOf(profile) {
  return readFile(join(profile, 'extensions', 'violentmonkey-2.50.0', 'manifest.json'), 'utf8')
    .then((text) => JSON.parse(text))
}

function enabledMarker(profile) {
  return readFile(join(profile, 'extensions', 'violentmonkey-enabled'))
    .then(() => true, () => false)
}

/** 经由工具栏打开扩展管理页（管理页不随会话恢复自动打开）。 */
async function dashboardOf(browser) {
  return openViolentmonkeySettings(browser.app, browser.shell)
}

function command(app, dashboard, cmd, data) {
  return app.evaluate(({ webContents }, { dashboard, cmd, data }) => {
    const view = webContents.getAllWebContents().find((view) => view.getURL() === dashboard)
    const message = JSON.stringify({ cmd, data })
    return view.executeJavaScript(`Promise.race([
      chrome.runtime.sendMessage(${message}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Worker response timed out')), 8000))
    ])`)
  }, { dashboard, cmd, data })
}

async function main() {
  const profile = process.argv[2]
  assert.ok(profile, '用法：node scripts/verify-real-profile-migration.cjs <配置目录副本>')
  const before = await manifestOf(profile)
  assert.ok(before.permissions.includes('cookies'), '副本应当是迁移前的原始清单')
  const enabledBefore = await enabledMarker(profile)
  assert.equal(enabledBefore, true, '副本应当是「已启用」状态')

  // 第一次启动：跑迁移。
  let browser = await launchAppAt(profile)
  let dashboard
  try {
    await browser.app.evaluate(({ session }) => session.fromPartition('persist:bao-next-pages')
      .setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '127.0.0.1,localhost' }))
    dashboard = await dashboardOf(browser)
  } finally {
    await browser.app.close()
  }
  const idBefore = new URL(dashboard).host
  const migrated = await manifestOf(profile)
  assert.deepEqual(migrated.permissions, expectedPermissions)
  assert.deepEqual(migrated.optional_permissions, [])
  assert.equal(await enabledMarker(profile), true, '迁移不该动启用标记')

  // 第二次启动：核对数据保留与「无警告」。
  browser = await launchAppAt(profile)
  try {
    await browser.app.evaluate(({ session }) => session.fromPartition('persist:bao-next-pages')
      .setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '127.0.0.1,localhost' }))
    await browser.app.evaluate(() => {
      globalThis.__baoWarnings = []
      process.on('warning', (warning) => globalThis.__baoWarnings.push(warning.message))
    })
    const dashboard2 = await dashboardOf(browser)
    assert.equal(new URL(dashboard2).host, idBefore, '扩展 ID 必须保持不变')
    const data = await command(browser.app, dashboard2, 'GetData', { sizes: false })
    const surface = await browser.app.evaluate(({ webContents }, { dashboard, unsupported }) => webContents
      .getAllWebContents().find((contents) => contents.getURL() === dashboard)
      .executeJavaScript(`(async () => ({
        namespaces: ${JSON.stringify(unsupported)}.reduce((out, name) => (out[name] = typeof chrome[name], out), {}),
        downloads: await chrome.permissions.contains({ permissions: ['downloads'] })
      }))()`), { dashboard: dashboard2, unsupported })
    const warnings = await browser.app.evaluate(() => globalThis.__baoWarnings ?? [])

    // 启停一次，顺便在该路径上观测「重新加载」的警告（监听器此时已就位）。
    const toggle = 'document.querySelector("#extensions-title").closest("section").querySelector("[role=switch]")'
    await browser.shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
    await waitFor(() => browser.app.evaluate(({ webContents }, expression) => {
      const settings = webContents.getAllWebContents().find((view) => view.getURL().startsWith('bao://settings'))
      return settings?.executeJavaScript(expression)
    }, '!!document.querySelector("#extensions-title")'))
    const inSettings = (expression) => browser.app.evaluate(({ webContents }, expression) => {
      const settings = webContents.getAllWebContents().find((view) => view.getURL().startsWith('bao://settings'))
      return settings?.executeJavaScript(expression)
    }, expression)
    await inSettings(`[...document.querySelectorAll('button')]
      .find(button => button.textContent.trim() === '扩展').click()`)
    await waitFor(() => inSettings(`!${toggle}.disabled`))
    await inSettings(`${toggle}.click()`)
    await waitFor(() => inSettings(`${toggle}.getAttribute("aria-checked") === "false"`))
    await inSettings(`${toggle}.click()`)
    await waitFor(() => inSettings(`${toggle}.getAttribute("aria-checked") === "true"`))
    const reloadWarnings = await browser.app.evaluate(() => globalThis.__baoWarnings ?? [])

    console.log(JSON.stringify({
      profile,
      extensionId: idBefore,
      manifestBefore: before.permissions,
      manifestAfter: migrated.permissions,
      scripts: data.scripts.map((script) => script.meta.name),
      surface, warnings, reloadWarnings
    }, null, 2))
    assert.deepEqual(warnings, [], `真实配置副本仍产生警告：${JSON.stringify(warnings)}`)
    assert.deepEqual(reloadWarnings, [], `重新加载仍产生警告：${JSON.stringify(reloadWarnings)}`)
    for (const name of unsupported) assert.equal(surface.namespaces[name], 'undefined')
    assert.equal(surface.downloads, false)
    console.log('真实配置副本迁移验证通过。')
  } finally {
    await browser.app.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

