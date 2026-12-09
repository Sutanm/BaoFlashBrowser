// 逐项验证「已声明且内核声称支持」的 API 是否真的能用（方法级 + 行为级）。
//
// 目的：区分三种状态——
//   A. 已实现且可用（有方法、真能做事）
//   B. 已实现但受限（方法在，某些参数/模式被拒）
//   C. 未实现（命名空间或方法缺失）
// 只看命名空间存在与否会把 B/C 混为一谈。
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
  const root = await mkdtemp(join(tmpdir(), 'bao-live-api-'))
  const dir = join(root, 'vm')
  let browser
  try {
    await mkdir(dir, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', dir], { windowsHide: true })
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const extension = await partition.extensions.loadExtension(path)
      partition.extensions.setUserScriptsAllowed?.(extension.id, true)
      const window = new BrowserWindow({ show: false, webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
      } })
      try {
        await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        return await window.webContents.executeJavaScript(`(async () => {
          const attempt = async (label, action) => {
            try { return { label, ok: true, value: await action() } }
            catch (error) { return { label, ok: false, error: error.message } }
          }
          const checks = []
          // storage：local / session / sync 三区，暴力猴都会用。
          checks.push(await attempt('storage.local.set+get', async () => {
            await chrome.storage.local.set({ baoProbe: 42 })
            return (await chrome.storage.local.get('baoProbe')).baoProbe
          }))
          checks.push(await attempt('storage.session.set+get', async () => {
            await chrome.storage.session.set({ baoProbeS: 7 })
            return (await chrome.storage.session.get('baoProbeS')).baoProbeS
          }))
          checks.push(await attempt('storage.sync.get', async () => (await chrome.storage.sync.get('nope'))) )
          // alarms
          checks.push(await attempt('alarms.create+getAll', async () => {
            chrome.alarms.create('baoProbe', { delayInMinutes: 10 })
            return (await chrome.alarms.getAll()).map((alarm) => alarm.name)
          }))
          // offscreen: createDocument 单独测（不走 getContexts，后者会崩主进程）
          checks.push(await attempt('offscreen.createDocument', async () => {
            await chrome.offscreen.createDocument({
              url: chrome.runtime.getURL('offscreen/index.html'),
              justification: 'bao probe', reasons: ['BLOBS', 'CLIPBOARD', 'WORKERS']
            })
            return 'created'
          }))
          // action（工具栏）
          checks.push(await attempt('action.setBadgeText', async () => {
            await chrome.action.setBadgeText({ text: '1' })
            return await chrome.action.getBadgeText({})
          }))
          // windows（0020）
          checks.push(await attempt('windows.getAll', async () => (await chrome.windows.getAll()).length))
          checks.push(await attempt('windows.getCurrent', async () => (await chrome.windows.getCurrent()).id))
          // tabs：query 可用，create/remove 被拿掉（0025 之后由应用路由）
          checks.push(await attempt('tabs.query', async () => (await chrome.tabs.query({})).length))
          checks.push(await attempt('tabs.create', async () => (await chrome.tabs.create({ url: 'about:blank' })).id))
          // notifications（0021）
          checks.push(await attempt('notifications.create', async () =>
            chrome.notifications.create('bao-probe', { type: 'basic', title: 't', message: 'm', iconUrl: 'public/images/icon48.png' })))
          // userScripts（0017/0018）
          checks.push(await attempt('userScripts.getScripts', async () => (await chrome.userScripts.getScripts()).length))
          // DNR（暴力猴注入路径）
          checks.push(await attempt('declarativeNetRequest.updateSessionRules', async () => {
            await chrome.declarativeNetRequest.updateSessionRules({
              removeRuleIds: [9998],
              addRules: [{ id: 9998, condition: { urlFilter: '|https://bao.invalid/', resourceTypes: ['main_frame'] },
                action: { type: 'allow' } }]
            })
            const rules = await chrome.declarativeNetRequest.getSessionRules()
            await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [9998] })
            return rules.length
          }))
          // extension 访问查询（0019）
          checks.push(await attempt('extension.isAllowedIncognitoAccess', async () =>
            chrome.extension.isAllowedIncognitoAccess()))
          checks.push(await attempt('extension.isAllowedFileSchemeAccess', async () =>
            chrome.extension.isAllowedFileSchemeAccess()))
          // permissions（0023 的 downloads 行为）
          checks.push(await attempt('permissions.contains(storage)', async () =>
            chrome.permissions.contains({ permissions: ['storage'] })))
          checks.push(await attempt('commands.getAll', async () => (await chrome.commands.getAll()).length))
          return checks
        })()`)
      } finally {
        window.destroy()
        partition.extensions.removeExtension(extension.id)
      }
    }, dir)
    const broken = result.filter((check) => !check.ok)
    console.log(JSON.stringify({
      usable: result.filter((check) => check.ok).map((check) => `${check.label} = ${JSON.stringify(check.value)}`),
      broken: broken.map((check) => `${check.label} → ${check.error}`)
    }, null, 2))
    assert.ok(result.some((check) => check.label === 'commands.getAll' && !check.ok))
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

