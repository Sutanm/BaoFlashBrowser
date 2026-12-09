// 同一目录、清单改动前后，扩展 ID 是否保持不变。
//
// 这是「安装时清单适配」的可行性前提：用户脚本与 GM 数据按扩展 ID 存在分区里，
// 若改写 manifest.json 会让 ID 变化，迁移就必然丢数据。
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')
  const root = await mkdtemp(join(tmpdir(), 'bao-extension-id-same-'))
  const target = join(root, 'violentmonkey-2.50.0')
  let browser
  try {
    await mkdir(target, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', target], { windowsHide: true })
    browser = await launchApp()
    const original = await browser.app.evaluate(async ({ session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const extension = await partition.extensions.loadExtension(path)
      const info = { id: extension.id, permissions: extension.permissions }
      partition.extensions.removeExtension(extension.id)
      return info
    }, target)

    // 在**同一目录**上改写清单，去掉四项未实现的权限。
    const manifestPath = join(target, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    const removed = ['contextMenus', 'cookies', 'identity', 'downloads']
    manifest.permissions = manifest.permissions.filter((name) => !removed.includes(name))
    manifest.optional_permissions = (manifest.optional_permissions ?? []).filter((name) => !removed.includes(name))
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

    const adapted = await browser.app.evaluate(async ({ BrowserWindow, session }, path) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const warnings = []
      const record = (warning) => warnings.push({ name: warning.name, message: warning.message })
      process.on('warning', record)
      try {
        const extension = await partition.extensions.loadExtension(path)
        const window = new BrowserWindow({ show: false, webPreferences: {
          session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
        } })
        try {
          await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
          const surface = await window.webContents.executeJavaScript(`(async () => ({
            downloads: await chrome.permissions.contains({ permissions: ['downloads'] }),
            all: (await chrome.permissions.getAll()).permissions
          }))()`)
          return { id: extension.id, permissions: extension.permissions, surface, warnings }
        } finally {
          window.destroy()
          partition.extensions.removeExtension(extension.id)
        }
      } finally {
        process.off('warning', record)
      }
    }, target)
    console.log(JSON.stringify({ original, adapted }, null, 2))
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
