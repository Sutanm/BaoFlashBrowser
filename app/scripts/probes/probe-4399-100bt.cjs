/**
 * 用 CDP `Input.dispatchMouseEvent` 点 iframe 里的【开始】。
 *
 * 为什么不用 `webContents.sendInputEvent`：实测它能把 mousedown 送到顶层文档，
 * 但**进不了跨进程子帧**（帧内计数器恒 0）。CDP 的 Input 域走的是浏览器完整输入管线
 * （含 OOPIF 命中路由），与真实鼠标最接近，是这台机器上能做的最强证据。
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH
const TRUST = process.env.PROBE_TRUST_GESTURE ?? '0'

async function main() {
  if (!EXECUTABLE) throw new Error('请先设置 ELECTRON_EXEC_PATH')
  delete process.env.ELECTRON_RUN_AS_NODE
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-100bt-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env, BAO_SMOKE_TRUST_GESTURE: TRUST },
    timeout: 30_000
  })
  app.process().stdout?.on('data', (chunk) => process.stdout.write('[main] ' + chunk))

  try {
    const shell = app.windows().find((page) => (page.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill('https://news.4399.com/aoqi/')
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')

    const findPage = () => app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('news.4399.com'))
      if (!page) return null
      const frame = page.mainFrame.frames.find((f) => (f.url ?? '').includes('aoqi.100bt.com'))
      return { pageId: page.id, frameUrl: frame?.url ?? null }
    })
    let info = null
    for (let i = 0; i < 25 && !info?.frameUrl; i += 1) {
      info = await findPage()
      if (!info?.frameUrl) await new Promise((r) => setTimeout(r, 1000))
    }
    if (!info?.frameUrl) throw new Error('没有等到 aoqi.100bt.com 帧')
    console.log('[probe] 帧：' + info.frameUrl + ' / trust=' + TRUST)

    // 找到【开始】按钮（无手势那一臂应该能看到引导图）
    let box = null
    for (let i = 0; i < 20 && !box; i += 1) {
      box = await app.evaluate(async ({ webContents }, id) => {
        const page = webContents.fromId(id)
        const frame = page.mainFrame.frames.find((f) => (f.url ?? '').includes('aoqi.100bt.com'))
        return frame.executeJavaScript(`(() => {
          const node = document.querySelector('.eject-play-html-btn')
          if (!node) return null
          const b = node.getBoundingClientRect()
          return b.width > 0 ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null
        })()`).catch(() => null)
      }, info.pageId)
      if (!box) await new Promise((r) => setTimeout(r, 1000))
    }
    if (!box) throw new Error('没有找到【开始】按钮')
    const offset = await app.evaluate(async ({ webContents }, id) => {
      const page = webContents.fromId(id)
      return page.executeJavaScript(`(() => {
        const f = document.querySelector('iframe[src*="aoqi.100bt.com"]')
        const b = f.getBoundingClientRect()
        return { x: b.left, y: b.top }
      })()`)
    }, info.pageId)
    const point = { x: Math.round(offset.x + box.x), y: Math.round(offset.y + box.y) }
    console.log('[probe] 点击坐标：' + JSON.stringify(point))

    const before = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.show(); w.focus() })
    await app.evaluate(async ({ webContents }, payload) => {
      const page = webContents.fromId(payload.pageId)
      page.debugger.attach('1.3')
      try {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await page.debugger.sendCommand('Input.dispatchMouseEvent', {
            type,
            x: payload.x,
            y: payload.y,
            button: type === 'mouseMoved' ? 'none' : 'left',
            clickCount: 1
          })
          await new Promise((r) => setTimeout(r, 120))
        }
      } finally {
        page.debugger.detach()
      }
    }, { pageId: info.pageId, ...point })

    await new Promise((r) => setTimeout(r, 4000))
    const after = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    console.log('[probe] 窗口 ' + before + ' → ' + after + (after > before ? '  PASS' : '  FAIL'))
  } finally {
    await app.close().catch(() => {})
  }
}

main().catch((error) => {
  console.error('[probe] 失败：' + error.message)
  process.exitCode = 1
})
