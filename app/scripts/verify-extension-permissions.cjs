// Violentmonkey 权限警告的验收探针：首次启用 + 旧安装迁移。
//
// 断言四件事：
//  1. 首次启用（全新临时配置）不再产生 `ExtensionLoadWarning`；
//  2. 安装到配置目录的清单只声明内核真实提供的能力，官方 ZIP 与 SHA-256 未被改动；
//  3. 旧安装（清单里还留着四条未实现权限）在重启时被就地迁移，且**扩展 ID、已导入的
//     用户脚本、GM 数据与启用状态**全部保留；
//  4. 迁移后四条警告消失，而未实现的权限仍然不会被授予（`contains` 依旧 false、
//     命名空间仍然 `undefined`）。
//
// 用法：node scripts/verify-extension-permissions.cjs [--packaged]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { existsSync } = require('node:fs')
const { cp, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

process.env.ELECTRON_EXEC_PATH ??= resolve(__dirname, '../.runtime/win-x64/electron.exe')
process.env.BAO_SMOKE_BACKGROUND ??= '1'

const { launchApp, launchAppAt, page, startFixtureServer, waitFor, waitForTabLabel } =
  require('../tests/smoke/helpers.cjs')
const { openViolentmonkeySettings } = require('./probe-violentmonkey-settings.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const archiveHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'
const archiveSize = 720927
// cookies is implemented by kernel patch 0026, so it must now stay declared
// and be usable; the other three are still unavailable.
const unsupported = ['identity']
const toggle = 'document.querySelector("#extensions-title").closest("section").querySelector("[role=switch]")'
const expectedPermissions = [
  'tabs', 'webRequest', 'notifications', 'storage', 'unlimitedStorage', 'clipboardWrite',
  'contextMenus', 'cookies', 'alarms', 'declarativeNetRequestWithHostAccess', 'offscreen',
  'userScripts', 'webNavigation'
]
const script = `// ==UserScript==
// @name        Bao permission acceptance
// @namespace   bao-permission-acceptance
// @match       http://127.0.0.1/permission*
// @run-at      document-start
// @grant       GM_getValue
// @grant       GM_setValue
// ==/UserScript==
GM_setValue('runs', GM_getValue('runs', 0) + 1)
document.documentElement.dataset.vmRuns = GM_getValue('runs', 0)
`

function inSettings(app, expression) {
  return app.evaluate(({ webContents }, expression) => {
    const settings = webContents.getAllWebContents().find((view) => view.getURL().startsWith('bao://settings'))
    return settings?.executeJavaScript(expression)
  }, expression)
}

/** 收集主进程里派发的 Node 警告（Electron 的 ExtensionLoadWarning 走 `process.on('warning')`）。 */
async function captureWarnings(app) {
  await app.evaluate(() => {
    globalThis.__baoWarnings = []
    globalThis.__baoWarningListener ??= true
    process.on('warning', (warning) => {
      globalThis.__baoWarnings.push({ name: warning.name, message: warning.message })
    })
  })
  return () => app.evaluate(() => globalThis.__baoWarnings ?? [])
}

async function restrictNetwork(app) {
  await app.evaluate(({ session }) => session.fromPartition('persist:bao-next-pages').setProxy({
    mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1', proxyBypassRules: '127.0.0.1,localhost'
  }))
}

async function openExtensionSettings({ app, shell }) {
  await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
  await waitFor(() => inSettings(app, '!!document.querySelector("#extensions-title")'))
  await inSettings(app, `[...document.querySelectorAll('button')]
    .find(button => button.textContent.trim() === '扩展').click()`)
  await waitFor(() => inSettings(app, `!${toggle}.disabled`))
}

function command(app, dashboard, cmd, data) {
  return app.evaluate(({ webContents }, { dashboard, cmd, data }) => {
    const view = webContents.getAllWebContents().find((view) => view.getURL() === dashboard)
    const message = JSON.stringify({ cmd, data })
    return view.executeJavaScript(`Promise.race([
      chrome.runtime.sendMessage(${message}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Worker response timed out')), 5000))
    ])`)
  }, { dashboard, cmd, data })
}

/** 扩展页可见面：四个命名空间是否缺失、未实现权限是否仍然不可授予。 */
function permissionSurface(app, dashboard) {
  return app.evaluate(({ webContents }, { dashboard, unsupported }) => {
    const view = webContents.getAllWebContents().find((contents) => contents.getURL() === dashboard)
    return view.executeJavaScript(`(async () => {
      const names = ${JSON.stringify([...unsupported, 'cookies', 'contextMenus', 'downloads'])}
      const namespaces = {}
      for (const name of names) namespaces[name] = typeof chrome[name]
      const contains = {}
      for (const name of names) {
        try { contains[name] = await chrome.permissions.contains({ permissions: [name] }) }
        catch (error) { contains[name] = 'error: ' + error.message }
      }
      const { permissions } = await chrome.permissions.getAll()
      return { namespaces, contains, permissions }
    })()`)
  }, { dashboard, unsupported })
}

function installedManifest(profilePath) {
  return readFile(join(profilePath, 'extensions', 'violentmonkey-2.50.0', 'manifest.json'), 'utf8')
    .then((text) => JSON.parse(text))
}

async function extensionId(app, dashboard) {
  return new URL(dashboard).host
}

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  assert.equal(hash, archiveHash, '内置官方 ZIP 的 SHA-256 未被改动')

  const root = await mkdtemp(join(tmpdir(), 'bao-extension-permission-'))
  let browser
  let fixture
  try {
    fixture = await startFixtureServer({ '/permission': page('VM permission acceptance') })
    // ---------- 1. 首次启用 ----------
    browser = await launchApp({ packaged: process.argv.includes('--packaged') })
    const readWarnings = await captureWarnings(browser.app)
    await restrictNetwork(browser.app)
    await openExtensionSettings(browser)
    await inSettings(browser.app, `${toggle}.click()`)
    await waitFor(() => inSettings(browser.app, `${toggle}.getAttribute("aria-checked") === "true"`))
    const dashboard = await openViolentmonkeySettings(browser.app, browser.shell)
    const freshId = await extensionId(browser.app, dashboard)
    const freshWarnings = await readWarnings()
    assert.deepEqual(freshWarnings, [], `首次启用仍有 ExtensionLoadWarning：${JSON.stringify(freshWarnings)}`)

    const freshManifest = await installedManifest(browser.profilePath)
    assert.deepEqual(freshManifest.permissions, expectedPermissions)
    // downloads 已在 0028 实现，不再被剥离。
    assert.deepEqual(freshManifest.optional_permissions, ['downloads'])
    assert.equal(freshManifest.manifest_version, 3)
    assert.deepEqual(freshManifest.host_permissions, ['<all_urls>'])
    for (const name of unsupported) {
      assert.ok(!freshManifest.permissions.includes(name), `适配后的清单仍声明 ${name}`)
    }

    const freshSurface = await permissionSurface(browser.app, dashboard)
    for (const name of unsupported) {
      assert.equal(freshSurface.namespaces[name], 'undefined', `${name} 命名空间不该存在`)
    }
    assert.equal(freshSurface.contains.downloads, false, 'downloads 必须仍然返回 false（0023 的启动行为）')
    assert.ok(!freshSurface.permissions.includes('identity'))
    // cookies（0026）与 contextMenus（0027）由内核实现：必须被授予，且命名空间真实可用。
    assert.ok(freshSurface.permissions.includes('cookies'), 'cookies 应当已被授予')
    assert.equal(freshSurface.namespaces.cookies, 'object', 'chrome.cookies 应当存在')
    assert.ok(freshSurface.permissions.includes('contextMenus'), 'contextMenus 应当已被授予')
    assert.equal(freshSurface.namespaces.contextMenus, 'object', 'chrome.contextMenus 应当存在')
    // downloads 在暴力猴清单里是 optional_permissions：未请求前命名空间不出现，
    // 这正是 Chrome 的语义（API feature 依赖 permission:downloads）。
    // 必选权限下的可用性由 probe-extension-downloads.cjs 覆盖。
    assert.equal(freshSurface.namespaces.downloads, 'undefined',
      'optional 的 downloads 在请求前不应暴露命名空间')

    // 脚本导入 + 执行（权限适配不能伤到用户脚本通道）
    const imported = await command(browser.app, dashboard, 'ParseScript', { code: script, config: { enabled: 1 } })
    assert.equal(imported.isNew, true)
    assert.deepEqual(imported.errors ?? [], [])
    const address = browser.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(fixture.baseUrl + '/permission')
    await address.press('Enter')
    await waitForTabLabel(browser.shell, 'VM permission acceptance', { timeout: 10_000 })
    const first = await waitFor(() => browser.app.evaluate(async ({ webContents }, url) => {
      const contents = webContents.getAllWebContents().find((view) => view.getURL() === url)
      return contents?.executeJavaScript('document.documentElement.dataset.vmRuns ?? null')
    }, fixture.baseUrl + '/permission'), { timeout: 8000, message: '用户脚本没有执行' })
    assert.equal(first, '1', 'GM 数据与脚本执行在首次启用后就该生效')

    // ---------- 2. 制造「旧安装」：把已安装清单换回官方原始内容 ----------
    const installedDir = join(browser.profilePath, 'extensions', 'violentmonkey-2.50.0')
    // 用官方 ZIP 里那份原始清单覆盖（等价于改造前装进去的状态）。
    const { execFileSync } = require('node:child_process')
    const staging = join(root, 'official')
    require('node:fs').mkdirSync(staging, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', staging, 'manifest.json'], { windowsHide: true })
    const officialManifestText = await readFile(join(staging, 'manifest.json'), 'utf8')
    await writeFile(join(installedDir, 'manifest.json'), officialManifestText, 'utf8')
    assert.equal((await installedManifest(browser.profilePath)).permissions.includes('cookies'), true)
    // 记下停用前管理员看到的状态：启用标记、扩展 ID、已导入脚本
    assert.ok(existsSync(join(browser.profilePath, 'extensions', 'violentmonkey-enabled')))
    const scriptsBefore = (await command(browser.app, dashboard, 'GetData', { sizes: false })).scripts
    assert.equal(scriptsBefore.length, 1)
    // 只关进程、**保留配置目录**：下一步要用同一份配置重启（`launchApp()` 的 close() 会删目录）。
    await browser.app.close()

    // ---------- 3. 旧安装重启：应当就地迁移 ----------
    browser = await launchAppAt(browser.profilePath)
    await restrictNetwork(browser.app)
    await waitFor(() => browser.shell.getByRole('button', { name: 'Violentmonkey 脚本管理' }).isVisible())
    const restoredDashboard = await openViolentmonkeySettings(browser.app, browser.shell)
    const restoredId = await extensionId(browser.app, restoredDashboard)
    assert.equal(restoredId, freshId, '迁移后扩展 ID 必须保持不变')

    const migratedManifest = await installedManifest(browser.profilePath)
    assert.deepEqual(migratedManifest.permissions, expectedPermissions)
    // downloads 已在 0028 实现，不再被剥离。
    assert.deepEqual(migratedManifest.optional_permissions, ['downloads'])
    // 官方 ZIP 本体不受迁移影响
    assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), archiveHash)
    assert.equal((await readFile(archive)).length, archiveSize)

    // 用户脚本与 GM 数据保留
    const scriptsAfter = (await command(browser.app, restoredDashboard, 'GetData', { sizes: false })).scripts
    assert.equal(scriptsAfter.length, 1)
    assert.equal(scriptsAfter[0].meta.name, 'Bao permission acceptance')
    assert.equal(scriptsAfter[0].props.id, scriptsBefore[0].props.id)
    // 重启会恢复上一次的标签（这里是扩展设置页），所以显式再导航一次样本页。
    const restoredAddress = browser.shell.getByRole('textbox', { name: '地址栏' })
    await restoredAddress.fill(fixture.baseUrl + '/permission')
    await restoredAddress.press('Enter')
    await waitForTabLabel(browser.shell, 'VM permission acceptance', { timeout: 10_000 })
    const runs = await waitFor(() => browser.app.evaluate(async ({ webContents }, url) => {
      const contents = webContents.getAllWebContents().find((view) => view.getURL() === url)
      return contents?.executeJavaScript('document.documentElement.dataset.vmRuns ?? null')
    }, fixture.baseUrl + '/permission'), { timeout: 8000, message: '迁移后用户脚本没有执行' })
    assert.equal(runs, '2', 'GM 计数必须延续（说明 GM 数据没丢）')

    // 未实现权限仍然不被授予
    const migratedSurface = await permissionSurface(browser.app, restoredDashboard)
    for (const name of unsupported) {
      assert.equal(migratedSurface.namespaces[name], 'undefined')
    }
    assert.equal(migratedSurface.contains.downloads, false)

    // ---------- 4. 扩展启停回归 + 「重新加载」路径的警告观测 ----------
    //
    // 为什么在这一步观测而不是只靠重启：`restoreViolentmonkey()` 在 `app.whenReady()`
    // 里就跑完，早于 Playwright 挂上 `process.on('warning')` 的时刻（实测直接 spawn 内核时
    // stderr 也没有这条 Node 警告，Electron 只把它发给 `process` 的 warning 监听者）。
    // 关一次再开一次走的是**同一条** `enable()` → `loadExtension()` 路径，监听器此时已就位，
    // 于是「已安装目录是否还会报四条警告」变成可断言的。
    const readToggleWarnings = await captureWarnings(browser.app)
    await openExtensionSettings(browser)
    await inSettings(browser.app, `${toggle}.click()`)
    await waitFor(() => inSettings(browser.app, `${toggle}.getAttribute("aria-checked") === "false"`))
    await browser.shell.getByRole('button', { name: 'Violentmonkey 脚本管理' }).waitFor({ state: 'detached' })
    await inSettings(browser.app, `${toggle}.click()`)
    await waitFor(() => inSettings(browser.app, `${toggle}.getAttribute("aria-checked") === "true"`))
    await waitFor(() => browser.shell.getByRole('button', { name: 'Violentmonkey 脚本管理' }).isVisible())
    const reloadWarnings = await readToggleWarnings()
    assert.deepEqual(reloadWarnings, [],
      `重新加载已安装的扩展仍产生 ExtensionLoadWarning：${JSON.stringify(reloadWarnings)}`)

    /*
     * 对照组：把**同一份官方发行包**解到别处（清单未适配），用同样的监听器加载一次。
     *
     * 正式内核识别四个权限名。原始清单也不产生警告，内置清单仍按产品策略剔除 identity。
     *
     * 但这样一来对照组的警告就为空了，无法再证明「监听器确实挂着」。所以下面
     * 另加一个**合成扩展**（声明一个绝不存在的权限）来守住这条通道。
     */
    const control = join(root, 'control-official')
    await mkdir(control, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', control], { windowsHide: true })
    const controlWarnings = await browser.app.evaluate(async ({ session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const warnings = []
      const record = (warning) => warnings.push(warning.message)
      process.on('warning', record)
      try {
        const extension = await partition.extensions.loadExtension(path)
        await new Promise((done) => setTimeout(done, 400))
        return { warnings, id: extension.id }
      } finally {
        process.off('warning', record)
      }
    }, control)
    assert.deepEqual(controlWarnings.warnings, [],
      `内核已识别官方清单中的权限名：${JSON.stringify(controlWarnings.warnings)}`)

    // 守住告警通道：声明一个绝不存在的权限，必须照常报出来。
    const synthetic = join(root, 'control-synthetic')
    await mkdir(synthetic, { recursive: true })
    await writeFile(join(synthetic, 'manifest.json'), JSON.stringify({
      name: 'Warning channel probe', version: '1.0', manifest_version: 3,
      permissions: ['bao-not-a-real-permission']
    }))
    const syntheticWarnings = await browser.app.evaluate(async ({ session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const warnings = []
      const record = (warning) => warnings.push(warning.message)
      process.on('warning', record)
      try {
        await partition.extensions.loadExtension(path)
        await new Promise((done) => setTimeout(done, 400))
        return warnings
      } finally {
        process.off('warning', record)
      }
    }, synthetic)
    assert.equal(syntheticWarnings.length, 1,
      `告警通道失效了：${JSON.stringify(syntheticWarnings)}`)
    assert.match(syntheticWarnings[0], /Permission 'bao-not-a-real-permission' is unknown\./,
      `合成权限应被报为 unknown：${syntheticWarnings[0]}`)

    // 模拟旧版直接写清单时中断，验证从内置发行包恢复同一扩展身份和数据。
    await browser.app.close()
    await writeFile(join(installedDir, 'manifest.json'), '{"manifest_version":3,', 'utf8')
    browser = await launchAppAt(browser.profilePath)
    await restrictNetwork(browser.app)
    const recoveredDashboard = await openViolentmonkeySettings(browser.app, browser.shell)
    assert.equal(await extensionId(browser.app, recoveredDashboard), freshId)
    assert.deepEqual((await installedManifest(browser.profilePath)).permissions, expectedPermissions)
    const recoveredScripts = (await command(browser.app, recoveredDashboard, 'GetData', { sizes: false })).scripts
    assert.deepEqual(recoveredScripts.map(script => script.props.id), scriptsBefore.map(script => script.props.id))
    const recoveredAddress = browser.shell.getByRole('textbox', { name: '地址栏' })
    await recoveredAddress.fill(fixture.baseUrl + '/permission')
    await recoveredAddress.press('Enter')
    await waitForTabLabel(browser.shell, 'VM permission acceptance')
    const recoveredRuns = await waitFor(() => browser.app.evaluate(({ webContents }, url) => {
      const view = webContents.getAllWebContents().find(contents => contents.getURL() === url)
      return view?.executeJavaScript('document.documentElement.dataset.vmRuns ?? null')
    }, fixture.baseUrl + '/permission'))
    assert.ok(Number(recoveredRuns) > Number(runs), '恢复后 GM 计数应继续递增')

    console.log(JSON.stringify({
      fresh: { id: freshId, warnings: freshWarnings, manifest: freshManifest.permissions,
        contains: freshSurface.contains, runs: first },
      migrated: { id: restoredId, manifest: migratedManifest.permissions,
        contains: migratedSurface.contains, runs, scripts: scriptsAfter.length,
        reloadWarnings },
      recovered: { runs: recoveredRuns, scripts: recoveredScripts.length },
      control: { id: controlWarnings.id, warnings: controlWarnings.warnings }
    }, null, 2))
    console.log('扩展权限警告验收通过：首次启用、旧安装迁移与重新加载均无 ExtensionLoadWarning。')
  } finally {
    await browser?.close()
    await fixture?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
