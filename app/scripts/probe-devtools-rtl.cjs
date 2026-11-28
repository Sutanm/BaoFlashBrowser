const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { _electron: electron } = require('playwright')

/**
 * RTL 下「0010/0011 行为差异」的实测探针。
 *
 * 背景：0010 把 `--bao-devtools-dock-right` 加在 WCO 保护的**外层**条件上，于是 RTL 下
 * `left → undocked` 的保护也被跳过；0011 把放行范围收窄到 `right`。本机界面是 zh-CN（LTR），
 * 平时跑不出来，所以要用 `--lang=ar` 把 Chromium 的 UI 语言切成 RTL 才观测得到。
 *
 * 判据（不依赖任何私有接口）：
 * - **0011 行为**：RTL + 偏好 left → 内核把 left 改成 undocked → DevTools 是独立窗口，
 *   页面 `innerWidth` **不变**；
 * - **0010 行为**：RTL + 偏好 left → 开关放行 → 真的停靠左侧 → 页面 `innerWidth` **变窄**。
 *
 * 用法（切换内核就是换 ELECTRON_EXEC_PATH）：
 *   $env:ELECTRON_EXEC_PATH = "<abs>\electron.exe"
 *   node scripts/probe-devtools-rtl.cjs                       # 期望：undocked（0011）
 *   node scripts/probe-devtools-rtl.cjs --dock=right          # 对照组：right 仍应停靠（0011 只放行 right）
 *   node scripts/probe-devtools-rtl.cjs --lang=zh-CN          # 对照组：LTR 下 left 应正常停靠
 *
 * **2026-11-28 实测：伪造 RTL 不可行。** `--lang=ar` 与 `--force-ui-direction=rtl` 都**不会**
 * 让 `app.getLocale()` / `IsAppRTL()` 变真（两种情况下 `left` 都照常停靠），所以这个探针只能在
 * **真的 RTL 语言环境**里给出结论（Windows 显示语言改成阿拉伯语/希伯来语，需重新登录）。
 * 另外：`--dock=left` 的 A/B 需要把备份内核**拷回 `.runtime/win-x64/`**——`backup/` 里是裸 exe，
 * 缺 DLL/pak 起不来。
 */
function argValue(name, fallback) {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? fallback : hit.slice(prefix.length)
}

const dock = argValue('dock', 'left')
const lang = argValue('lang', 'ar')
const forceRtl = argValue('force-rtl', '') === '1'
const executablePath = process.env.ELECTRON_EXEC_PATH
if (!executablePath) throw new Error('请设置 ELECTRON_EXEC_PATH')

const appPath = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'bao-rtl-'))
const prefsFile = join(profile, 'Partitions', 'bao-next-pages', 'Preferences')
mkdirSync(dirname(prefsFile), { recursive: true })
writeFileSync(prefsFile, JSON.stringify({
  electron: { devtools: { preferences: { currentDockState: JSON.stringify(dock) } } }
}))

const FIXTURE = '<!doctype html><meta charset="utf-8"><title>rtl</title>' +
  '<style>body{margin:0}div{width:2400px;height:900px;background:linear-gradient(90deg,#123,#48c)}</style><div></div>'

/**
 * RTL 需要**对应的语言包**（`locales/<lang>.pak`）。
 *
 * 踩过的坑（2026-11-28）：运行时里只有 `en-US.pak` / `zh-CN.pak`（electron-builder 只保留这两种），
 * 于是 `--lang=ar` 被**静默忽略** —— `app.getLocale()` 仍返回 zh-CN，左侧停靠照常生效，
 * 看起来像"开关没生效"，其实是语言根本没切过去。实测 `--lang=en-US`（有 pak）正常，
 * `--lang=ar`（缺 pak）回落，补上 pak 后立刻变 `ar`。
 *
 * 所以这里从 `node_modules/electron/dist/locales` 临时补一条，测完删掉 —— 运行时目录保持干净。
 */
function ensureLocalePak(lang) {
  const runtime = resolve(__dirname, '..', '.runtime', 'win-x64', 'locales')
  const target = join(runtime, `${lang}.pak`)
  if (require('node:fs').existsSync(target)) return { added: false, path: target }
  const stock = resolve(__dirname, '..', 'node_modules', 'electron', 'dist', 'locales', `${lang}.pak`)
  if (!require('node:fs').existsSync(stock)) {
    throw new Error(`既没有 ${target} 也没有随 npm 装的 ${stock}；RTL 需要这条语言包`)
  }
  require('node:fs').mkdirSync(runtime, { recursive: true })
  require('node:fs').copyFileSync(stock, target)
  console.log(`[rtl] 临时补入语言包 ${target}（测完删除）`)
  return { added: true, path: target }
}

async function main() {
  const pak = ensureLocalePak(lang)
  const { createServer } = require('node:http')
  const server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(FIXTURE))
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}/`

  const app = await electron.launch({
    executablePath,
    args: [appPath, `--user-data-dir=${profile}`, `--lang=${lang}`],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    timeout: 30_000
  })
  try {
    const shell = app.windows().find((page) => (page.url() ?? '').endsWith('/out/renderer/index.html')) ??
      await app.waitForEvent('window', { predicate: (page) => (page.url() ?? '').endsWith('/out/renderer/index.html'), timeout: 15_000 })
    const handle = await app.browserWindow(shell)
    const locale = await app.evaluate(({ app: electronApp }) => ({
      locale: electronApp.getLocale(),
      systemLocale: electronApp.getSystemLocale(),
      preferred: electronApp.getPreferredSystemLanguages()
    }))
    console.log(`[rtl] --lang=${lang} force-rtl=${forceRtl} → app.getLocale()=${locale.locale} system=${locale.systemLocale}`)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(url)
    await address.press('Enter')
    await new Promise((done) => setTimeout(done, 2_000))
    await handle.evaluate((window) => window.setBounds({ width: 1100, height: 760 }))
    await new Promise((done) => setTimeout(done, 800))

    const viewId = () => handle.evaluate((window) => {
      const view = window.contentView.children
        .filter((child) => child.webContents && child.webContents !== window.webContents)
        .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
      return view ? view.webContents.id : -1
    })
    const innerWidth = (id) => app.evaluate(async ({ webContents }, target) =>
      webContents.fromId(target).executeJavaScript('innerWidth'), id)

    const id = await viewId()
    const before = await innerWidth(id)
    await app.evaluate(({ webContents }, target) => {
      webContents.fromId(target).sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
    }, id)
    await new Promise((done) => setTimeout(done, 3_000))
    const after = await innerWidth(id)
    const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)

    const docked = after < before - 100
    console.log(`[rtl] dock=${dock}  innerWidth ${before} → ${after}  窗口数 ${windowCount}  → ` +
      `${docked ? `**停靠了**（${dock} 侧被接受）` : '**没停靠**（被改成 undocked / 独立窗口）'}`)
    console.log('[rtl] 期望：RTL + left → 没停靠（0011）｜RTL + right → 停靠（0011 只为 right 开了口子）｜LTR + left → 停靠')
  } finally {
    await app.close().catch(() => {})
    server.close()
    rmSync(profile, { recursive: true, force: true })
    if (pak.added) rmSync(pak.path, { force: true })
  }
}

main().catch((error) => {
  console.error('[rtl] 失败：', error)
  process.exit(1)
})
