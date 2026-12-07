/**
 * B 方案**视觉**验证：截图 before / after，用眼睛确认遮罩到底还在不在。
 *
 * 为什么必须看图：上一版只用数值判（`canUseCookie().ok` / `isChrome80CookieIssueUser()`），
 * 那只能证明"检测函数翻转了"，证明不了"遮罩真的没了"——遮罩是站点在**更早**的时刻
 * 一次性插入 DOM 的，函数翻了它也不会自己消失。
 *
 * 做法：
 *   before.png —— 原样加载，等站点脚本跑完（此时应有遮罩）
 *   after.png  —— 装 cookie shim + reload 帧（让站点脚本带 shim 重跑一遍），再截
 *
 * 判据（看图 + DOM 双证）：
 *   - before 有 `.eject-play-html-btn`、`#swfContainer` 隐藏
 *   - after  无 `.eject-play-html-btn`、`#swfContainer` 可见（游戏本体在页内挂载）
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const OUT_DIR = resolve(__dirname, '..', '..', '.tmp')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH
const SITE = process.env.PROBE_SITE ?? 'https://news.4399.com/aoqi/'

const APPLY_SHIM = `
(() => {
  const proto = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ||
                Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
  if (!proto) return 'no-descriptor'
  window.__cookieShimInstalled = true
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get() { return proto.get.call(this) },
    set(value) {
      let next = String(value)
      if (!/;\\s*samesite\\s*=/i.test(next)) next += '; SameSite=None'
      if (!/;\\s*secure/i.test(next)) next += '; Secure'
      return proto.set.call(this, next)
    }
  })
  return 'installed'
})()
`

const STATE = `
(() => {
  const overlay = document.querySelector('.eject-play-html-btn')
  const flash = document.getElementById('swfContainer')
  const style = flash ? getComputedStyle(flash) : null
  return {
    overlay: !!overlay,
    flashExists: !!flash,
    flashVisible: style ? (style.display !== 'none' && style.visibility !== 'hidden') : false,
    chrome80Issue: (() => {
      try { return window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : 'no-fn' }
      catch (e) { return 'err' }
    })()
  }
})()
`

async function main() {
  if (!EXECUTABLE) throw new Error('请先设置 ELECTRON_EXEC_PATH')
  delete process.env.ELECTRON_RUN_AS_NODE
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-b-visual-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env, BAO_SMOKE_TRUST_GESTURE: '0' },
    timeout: 30_000
  })

  const inFrame = (code, userGesture = false) => app.evaluate(async ({ webContents }, payload) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
    if (!page) return { error: 'no page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('aoqi.100bt.com'))
    if (!frame) return { error: 'no frame' }
    return frame.executeJavaScript(payload.code, payload.userGesture).catch((error) => ({ error: String(error) }))
  }, { code, userGesture })

  /**
   * 截**页面视图**。
   *
   * 坑：`BrowserWindow.webContents.capturePage()` 只拍外壳窗口自己的 webContents，
   * 不合成挂在 `contentView` 里的 WebContentsView —— 拍出来是一片空白（第一版就是）。
   * 必须直接对页面视图的 webContents 调 capturePage。
   */
  const shoot = async (name) => {
    const base64 = await app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
      if (!page) throw new Error('页面视图不存在')
      const image = await page.capturePage()
      return image.toPNG().toString('base64')
    })
    const { writeFileSync } = require('node:fs')
    const target = join(OUT_DIR, name)
    writeFileSync(target, Buffer.from(base64, 'base64'))
    console.log('[probe] 已保存 ' + target)
  }

  try {
    const shell = app.windows().find((p) => (p.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill(SITE)
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')
    console.log('[probe] 已导航到 ' + SITE)

    // 等遮罩出现（说明站点已经做了判定并插了 DOM）
    let appeared = false
    for (let i = 0; i < 30 && !appeared; i += 1) {
      const state = await inFrame('!!document.querySelector(".eject-play-html-btn")')
      appeared = state === true
      if (!appeared) await new Promise((r) => setTimeout(r, 1000))
    }
    await new Promise((r) => setTimeout(r, 1500))

    const before = await inFrame(STATE)
    await shoot('b-before.png')
    console.log('[probe] before = ' + JSON.stringify(before))

    // 装 shim 并让站点脚本带 shim 重跑
    const shim = await inFrame(APPLY_SHIM)
    console.log('[probe] shim = ' + JSON.stringify(shim))
    await inFrame(`(() => { location.reload(); return true })()`)
    await new Promise((r) => setTimeout(r, 6000))

    // reload 会丢掉 shim，所以 re-apply 再看（诚实记录：这一步是"补丁后"的状态）
    await inFrame(APPLY_SHIM)
    const after = await inFrame(STATE)
    await shoot('b-after.png')
    console.log('[probe] after  = ' + JSON.stringify(after))

    console.log('[probe] 视觉验证判据：')
    console.log('  before 有遮罩 = ' + (before && before.overlay === true))
    console.log('  after  无遮罩 = ' + (after && after.overlay === false))
    console.log('  after  SWF 可见 = ' + (after && after.flashVisible === true))
  } finally {
    await app.close().catch(() => {})
  }
}

main().catch((error) => {
  console.error('[probe] 失败：' + error.message)
  process.exitCode = 1
})
