const { existsSync, mkdirSync, readdirSync, rmSync, statSync } = require('node:fs')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { _electron: electron } = require('playwright')

/**
 * 把真实页面**整份存到本地**（HTML + 资源），供离线复现与二分定位。
 *
 * 用我们自己的 `webContents.savePage(path, 'HTMLComplete')` —— 它走 Chromium 自己的 "网页，全部"，
 * 相对路径、内联与外部资源都由它摆好，比手工爬稳。
 *
 * 用法：
 *   $env:ELECTRON_EXEC_PATH = "<abs>\electron.exe"
 *   node scripts/probe-save-page.cjs                       # 默认 https://www.4399.com/ → .cache/4399/
 *   node scripts/probe-save-page.cjs --url=<url> --out=<dir>
 *
 * 产物是一整个目录：`index.html` + `index_files/`。之后用静态服务器把它喂给
 * `probe-white-edge.cjs --url=<本地地址>` 就能离线复现白边，再逐条删 CSS/JS 找触发条件。
 */
function argValue(name, fallback) {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? fallback : hit.slice(prefix.length)
}

const url = argValue('url', 'https://www.4399.com/')
const outDir = resolve(argValue('out', join(__dirname, '..', '.cache', '4399')))
const executablePath = process.env.ELECTRON_EXEC_PATH
if (!executablePath) throw new Error('请设置 ELECTRON_EXEC_PATH')

const appPath = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'bao-save-page-'))

async function main() {
  if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const target = join(outDir, 'index.html')

  const app = await electron.launch({
    executablePath,
    args: [appPath, `--user-data-dir=${profile}`],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    timeout: 30_000
  })
  try {
    const shell = app.windows().find((page) => (page.url() ?? '').endsWith('/out/renderer/index.html')) ??
      await app.waitForEvent('window', {
        predicate: (page) => (page.url() ?? '').endsWith('/out/renderer/index.html'), timeout: 15_000
      })
    shell.setDefaultTimeout(20_000)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')

    // 等页面真的加载完（快照的 loading 在 did-start-loading 之前就为假，不能只看它）。
    const deadline = Date.now() + 90_000
    let viewId = -1
    while (Date.now() < deadline) {
      viewId = await (async () => {
        const handle = await app.browserWindow(shell)
        return handle.evaluate((window) => {
          const view = window.contentView.children
            .filter((child) => child.webContents && child.webContents !== window.webContents)
            .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
          return view ? view.webContents.id : -1
        })
      })()
      if (viewId > 0) {
        const ready = await app.evaluate(({ webContents }, id) => {
          const contents = webContents.fromId(id)
          return Boolean(contents && !contents.isDestroyed() && !contents.isLoading() &&
            (contents.getURL() ?? '').startsWith('http'))
        }, viewId)
        if (ready) break
      }
      await new Promise((done) => setTimeout(done, 300))
    }
    if (viewId <= 0) throw new Error('页面视图没有出现')
    // 广告/图片再等 3 s，确保 savePage 抓到的是"看得见的那一版"。
    await new Promise((done) => setTimeout(done, 3_000))

    await app.evaluate(async ({ webContents }, payload) => {
      const contents = webContents.fromId(payload.id)
      if (!contents || contents.isDestroyed()) throw new Error('页面视图已销毁')
      await contents.savePage(payload.path, 'HTMLComplete')
    }, { id: viewId, path: target })

    if (!existsSync(target)) throw new Error(`savePage 没有产出 ${target}`)
    const files = readdirSync(outDir)
    const assets = existsSync(join(outDir, 'index_files')) ? statSync(join(outDir, 'index_files')).isDirectory() : false
    console.log(`[save] 页面已保存：${target}`)
    console.log(`[save] 目录内容：${files.join(' , ')}${assets ? '（含 index_files/）' : '（无 index_files/）'}`)
    console.log('[save] 下一步：起一个静态服务器指向该目录，然后：')
    console.log(`[save]   node scripts/probe-white-edge.cjs --url=http://127.0.0.1:<port>/index.html`)
  } finally {
    await app.close().catch(() => {})
    rmSync(profile, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('[save] 失败：', error)
  process.exit(1)
})
