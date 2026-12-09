// 逐个权限验证：清单里声明 → 警告出现；不声明 → 警告消失，但 contains() 语义不变。
//
// 用来区分两件事：
//  1. 内核把名字注册成「内部权限」（0023 的做法）**不会**消除警告——内部权限在清单解析里
//     同样落进 unhandled，于是照样报 "Permission 'x' is unknown."。
//  2. 真正消除警告的是**不声明**；而 downloads 的 contains() 仍然返回 false（未列出的 API）。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { cp, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'
const unsupported = ['contextMenus', 'cookies', 'identity', 'downloads']

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')
  const root = await mkdtemp(join(tmpdir(), 'bao-permission-matrix-'))
  let browser
  try {
    const base = join(root, 'base')
    await mkdir(base, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', base], { windowsHide: true })
    const original = JSON.parse(await readFile(join(base, 'manifest.json'), 'utf8'))

    // 每个变体：只从清单里去掉其中一个名字，其余保持原样。
    const variants = []
    for (const name of unsupported) {
      const directory = join(root, `without-${name}`)
      await cp(base, directory, { recursive: true })
      const manifest = structuredClone(original)
      manifest.permissions = manifest.permissions.filter((item) => item !== name)
      manifest.optional_permissions = (manifest.optional_permissions ?? []).filter((item) => item !== name)
      if (name !== 'downloads') {
        // downloads 原本在 optional_permissions；其余三项在 permissions。
        manifest.permissions = manifest.permissions
      }
      await writeFile(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      variants.push({ name, directory })
    }

    browser = await launchApp()
    const results = []
    for (const variant of variants) {
      const result = await browser.app.evaluate(async ({ BrowserWindow, session }, path) => {
        const partition = session.fromPartition('persist:bao-next-pages')
        const warnings = []
        const record = (warning) => warnings.push(warning.message)
        process.on('warning', record)
        try {
          // 加载会产生 warning；先等一个 tick 让 warning 事件派发。
          const extension = await partition.extensions.loadExtension(path)
          await new Promise((done) => setTimeout(done, 300))
          const window = new BrowserWindow({ show: false, webPreferences: {
            session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
          } })
          try {
            await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
            const surface = await window.webContents.executeJavaScript(`(async () => {
              const out = {}
              for (const name of ['contextMenus', 'cookies', 'identity', 'downloads']) {
                try {
                  out[name] = await chrome.permissions.contains({ permissions: [name] })
                } catch (error) { out[name] = 'error: ' + error.message }
              }
              out.namespaces = {
                contextMenus: typeof chrome.contextMenus,
                cookies: typeof chrome.cookies,
                identity: typeof chrome.identity,
                downloads: typeof chrome.downloads
              }
              return out
            })()`)
            return { id: extension.id, warnings, surface }
          } finally {
            window.destroy()
          }
        } finally {
          process.off('warning', record)
          const remaining = await session.fromPartition('persist:bao-next-pages')
            .extensions.getAllExtensions()
          for (const extension of remaining) {
            session.fromPartition('persist:bao-next-pages').extensions.removeExtension(extension.id)
          }
        }
      }, variant.directory)
      results.push({ removed: variant.name, ...result })
    }
    console.log(JSON.stringify(results, null, 2))
    // 断言：没有 downloads（0023 已注册为内部权限）也不在清单里时，contains 仍为 false 而不是报错。
    const withoutDownloads = results.find((item) => item.removed === 'downloads')
    assert.equal(withoutDownloads.surface.downloads, false)
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
