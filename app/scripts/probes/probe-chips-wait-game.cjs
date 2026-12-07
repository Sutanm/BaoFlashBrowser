/**
 * 等待并确认：去掉遮罩后，游戏是否真的能进。
 *
 * 上一张截图停在"正在进入奥奇传说，可能需要 1-2 分钟"——那是站点自己的加载页。
 * 本探针隔一段时间连拍几张，看它会不会走到真正的游戏画面。
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const OUT_DIR = resolve(APP_DIR, '.tmp')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH

const done = (code) => { try { process.exit(code) } catch {} }
setTimeout(() => { console.log('[w] 超时兜底'); done(2) }, 240000).unref?.()

async function main() {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-chips-wait-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env },
    timeout: 30_000
  })

  const { writeFileSync } = require('node:fs')

  const shoot = async (name) => {
    const base64 = await app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
      if (!page) return null
      const image = await page.capturePage()
      return image.toPNG().toString('base64')
    })
    if (!base64) return null
    const target = join(OUT_DIR, name)
    writeFileSync(target, Buffer.from(base64, 'base64'))
    return target
  }

  const state = () => app.evaluate(async ({ webContents }) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
    if (!page) return { error: 'no page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('100bt'))
    const text = frame
      ? await frame.executeJavaScript('document.body ? document.body.innerText.slice(0, 160) : ""').catch(() => '')
      : ''
    return {
      frameUrl: frame ? frame.url : null,
      bodyText: text,
      overlay: frame
        ? await frame.executeJavaScript('!!document.querySelector(".eject-play-html-btn")').catch(() => null)
        : null
    }
  })

  try {
    const shell = app.windows().find((p) => (p.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill('https://news.4399.com/aoqi/')
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')
    console.log('[w] 已导航')

    for (const [index, waitMs] of [[1, 8000], [2, 15000], [3, 20000]]) {
      await new Promise((r) => setTimeout(r, waitMs))
      const facts = await state()
      const shot = await shoot(`chips-enter-${index}.png`)
      console.log(`[w] 第 ${index} 次观察（+${waitMs}ms） = ` + JSON.stringify({
        overlay: facts.overlay,
        frameUrl: facts.frameUrl,
        text: String(facts.bodyText || '').replace(/\s+/g, ' ').slice(0, 100),
        shot
      }))
    }
  } finally {
    await app.close().catch(() => {})
  }
}

main().then(() => done(0)).catch((e) => { console.error('[w] 失败：' + e.message); done(1) })
