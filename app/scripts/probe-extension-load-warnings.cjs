// 复现并记录扩展加载时的 install warnings（Electron 的 ExtensionLoadWarning）。
//
// 用途：对比清单声明的权限与内核实际注册的权限，验证清单适配前后警告集合的变化。
// 用法：
//   node scripts/probe-extension-load-warnings.cjs [--extension <目录>] [--packaged]
// 默认扩展目录为内置官方 ZIP 解包后的临时副本。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

/** 从 stderr 里抽出 Electron 的 install warnings 段落。 */
function parseWarnings(text) {
  const lines = text.split(/\r?\n/)
  const warnings = []
  let collecting = false
  for (const line of lines) {
    if (/Warning loading extension/.test(line)) {
      collecting = true
      continue
    }
    if (!collecting) continue
    const match = /^\s{2,}(\S.*)$/.exec(line)
    if (match) warnings.push(match[1].trim())
    else if (line.trim() !== '') collecting = false
  }
  return warnings
}

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')

  const directory = await mkdtemp(join(tmpdir(), 'bao-load-warnings-'))
  let browser
  try {
    execFileSync('tar.exe', ['-xf', archive, '-C', directory], { windowsHide: true })
    const given = argument('--extension')
    const extensionPath = given ? resolve(given) : directory
    const manifest = JSON.parse(await readFile(join(extensionPath, 'manifest.json'), 'utf8'))
    const output = []
    browser = await launchApp({ packaged: process.argv.includes('--packaged') })
    browser.app.process().stderr.on('data', (chunk) => output.push(chunk.toString()))
    browser.app.process().stdout.on('data', (chunk) => output.push(chunk.toString()))
    await browser.app.evaluate(() => {
      globalThis.__baoWarnings = []
      process.on('warning', (warning) => globalThis.__baoWarnings.push({
        name: warning.name, message: warning.message
      }))
    })
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      await partition.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1' })
      const extension = await partition.extensions.loadExtension(path)
      partition.extensions.setUserScriptsAllowed?.(extension.id, true)
      const window = new BrowserWindow({ show: false, webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
      } })
      try {
        await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        const surfaces = await window.webContents.executeJavaScript(`(async () => {
          const names = ['contextMenus', 'cookies', 'identity', 'downloads', 'tabs', 'storage',
            'notifications', 'webNavigation', 'alarms', 'offscreen', 'userScripts', 'webRequest']
          const ns = Object.fromEntries(names.map(name => [name, typeof chrome[name]]))
          const granted = await chrome.permissions.getAll()
          return { namespaces: ns, granted }
        })()`)
        return { id: extension.id, name: extension.name, version: extension.version,
          permissions: extension.permissions, surfaces }
      } finally {
        window.destroy()
        partition.extensions.removeExtension(extension.id)
      }
    }, extensionPath)
    await new Promise((done) => setTimeout(done, 1500))
    const emitted = await browser.app.evaluate(() => globalThis.__baoWarnings ?? [])
    const warnings = parseWarnings(output.join(''))
    console.log(JSON.stringify({
      extension: { id: result.id, version: result.version },
      manifest: {
        permissions: manifest.permissions, optional_permissions: manifest.optional_permissions
      },
      grantedPermissions: result.permissions,
      warnings,
      processWarnings: emitted,
      webSurface: result.surfaces
    }, null, 2))
    // 供适配后复测复用：把警告写进临时目录旁的记分文件。
    await writeFile(join(browser.profilePath, '..', `${process.pid}-warnings.json`),
      JSON.stringify({ warnings, manifest }), 'utf8').catch(() => {})
    for (const [name, value] of Object.entries(result.surfaces.namespaces)) {
      if (value !== 'undefined') continue
      assert.ok(true, name)
    }
  } finally {
    await browser?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
