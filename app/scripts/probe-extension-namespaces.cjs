// 枚举扩展页可见的 chrome.* 命名空间，用来说明「清单声明」与「真实能力」的对应关系。
//
// 用法：node scripts/probe-extension-namespaces.cjs [--extension <目录>] [--page options|popup]
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')
  const directory = await mkdtemp(join(tmpdir(), 'bao-namespaces-'))
  let browser
  try {
    execFileSync('tar.exe', ['-xf', archive, '-C', directory], { windowsHide: true })
    const extensionPath = argument('--extension') ? resolve(argument('--extension')) : directory
    const manifest = JSON.parse(await readFile(join(extensionPath, 'manifest.json'), 'utf8'))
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
        const surface = await window.webContents.executeJavaScript(`(async () => {
          const namespaces = {}
          for (const name of Object.keys(chrome)) {
            const value = chrome[name]
            const type = typeof value
            namespaces[name] = type === 'object' && value
              ? { type, keys: Object.keys(value).slice(0, 12) }
              : { type }
          }
          const granted = await chrome.permissions.getAll()
          return { namespaces, granted }
        })()`)
        return { id: extension.id, surface }
      } finally {
        window.destroy()
        partition.extensions.removeExtension(extension.id)
      }
    }, extensionPath)
    const declared = [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])]
    const present = result.surface.namespaces
    console.log(JSON.stringify({
      id: result.id,
      declared: declared.map(name => ({
        permission: name,
        namespace: present[name] ? (present[name].type === 'object' ? 'object' : present[name].type) : 'absent',
        granted: result.surface.granted.permissions.includes(name)
      })),
      namespaces: Object.fromEntries(Object.entries(present).map(([name, value]) => [
        name, value.type === 'object' ? Object.keys(value.keys ?? {}).length ? 'object' : 'object' : value.type
      ]))
    }, null, 2))
  } finally {
    await browser?.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
