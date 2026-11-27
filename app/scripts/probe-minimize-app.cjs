/**
 * 真机探针：最小化 → 还原后，页面视图是否还画得出来。
 *
 * 为什么不用 `capturePage` 判定：它自己会强制出帧，会把「表面丢了」这类缺陷掩盖掉
 * （老项目 `tabs.ts` 的注释实测过：自动化每 20 次/秒截图时白屏不出现）。
 * 所以这里只落**状态**，像素真相用 OS 级截图看（窗口保持可见，脚本负责停住）。
 *
 * 变量（env）：
 *   BAO_PROBE_URL                       要打开的地址（默认本地 HTML 色块页）
 *   BAO_PROBE_MINIMIZE_MS               最小化保持时长（默认 1500）
 *   BAO_PROBE_HOLD_AFTER_RESTORE_MS     还原后停住时长，给外部截图（默认 2000）
 *
 * 用法（前台，会真弹窗）：
 *   cd app
 *   Remove-Item Env:\ELECTRON_RUN_AS_NODE
 *   $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
 *   node scripts\probe-minimize-app.cjs
 */
const { launchApp, startFixtureServer } = require('../tests/smoke/helpers.cjs')

const PAGE = `<!doctype html><meta charset="utf-8"><title>probe-minimize</title>
<style>html,body{margin:0;height:100%;background:#c2185b;color:#fff;font:600 40px/1.2 system-ui;
display:grid;place-items:center}</style><div id="t">0</div>
<script>
  let frames = 0
  const el = document.getElementById('t')
  function tick () { frames += 1; el.textContent = String(frames); requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  window.__probe = () => ({ frames, visibility: document.visibilityState, hidden: document.hidden })
</script>`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const minimizeMs = Number(process.env.BAO_PROBE_MINIMIZE_MS || 1500)
const holdAfterRestoreMs = Number(process.env.BAO_PROBE_HOLD_AFTER_RESTORE_MS || 2000)
const stamp = () => new Date().toISOString().slice(11, 23)

async function snapshot (app, stage) {
  const windowState = await app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (!window) return { error: 'no-window' }
    const pageView = window.contentView.children.find(
      (child) => child.webContents && child.webContents !== window.webContents
    )
    const pageViewState = pageView
      ? { bounds: pageView.getBounds(), visible: pageView.getVisible(), id: pageView.webContents.id }
      : { bounds: null }
    return {
      minimized: window.isMinimized(),
      visible: window.isVisible(),
      contentSize: window.getContentSize(),
      pageView: pageViewState
    }
  })
  let page = { skipped: 'no-page-probe' }
  if (windowState.pageView && windowState.pageView.id) {
    try {
      page = await app.evaluate(async ({ webContents }, id) => {
        const contents = webContents.fromId(id)
        if (!contents || contents.isDestroyed()) return { error: 'contents-destroyed' }
        const has = await contents.executeJavaScript('typeof window.__probe === "function"')
        if (!has) return { skipped: 'plugin-document' }
        return contents.executeJavaScript('window.__probe()')
      }, windowState.pageView.id)
    } catch (error) {
      page = { error: String(error && error.message) }
    }
  }
  const entry = { at: stamp(), stage, ...windowState, page }
  console.log(`[probe] ${JSON.stringify(entry)}`)
  return entry
}

async function main () {
  const server = await startFixtureServer({ '/probe-minimize': PAGE })
  const session = await launchApp()
  const { app, shell } = session
  try {
    const address = shell.getByRole('textbox')
    const target = process.env.BAO_PROBE_URL || '/probe-minimize'
    await address.fill(target.startsWith('http') ? target : `${server.baseUrl}${target}`)
    await address.press('Enter')
    await sleep(3000)
    const before = await snapshot(app, 'before')
    const engine = await shell.evaluate(async () => {
      const result = await window.baoBrowser.run({ type: 'snapshot' })
      const state = result ? result.state : null
      const active = state ? state.tabs.find((tab) => tab.id === state.activeId) : null
      return active ? { engine: active.engine, url: active.url } : null
    })
    console.log(`[probe] engine=${JSON.stringify(engine)}`)

    if (minimizeMs > 0) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize())
      console.log('[probe] STAGE minimized')
      await sleep(minimizeMs)
      // 变体：最小化期间让页面自己导航一次（挂机游戏在后台登录跳转/广告/SPA 路由都会这样），
      // 用来验证「后台导航 → 横条 barHold 释放 → layout() → getContentSize()=0×0」这条路径。
      if (process.env.BAO_PROBE_NAV_WHILE_MINIMIZED === '1') {
        console.log('[probe] navigate while minimized')
        await app.evaluate(async ({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
          const pageView = window.contentView.children.find(
            (child) => child.webContents && child.webContents !== window.webContents
          )
          if (!pageView) return
          await pageView.webContents.executeJavaScript('location.href = location.href + "?nav=1"').catch(() => {})
        })
        await sleep(2500)
      }
    } else {
      console.log('[probe] STAGE minimized skipped (baseline run)')
    }
    const minimized = await snapshot(app, 'minimized')

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore())
    console.log('[probe] STAGE restored (screenshot window now)')
    await sleep(1200)
    const restored = await snapshot(app, 'restored')
    // 停住：这段时间由外部做 OS 级截图（窗口已可见）。
    console.log(`[probe] HOLD restored ${holdAfterRestoreMs}ms`)
    await sleep(holdAfterRestoreMs)
    const held = await snapshot(app, 'held')

    // 对照：还原后做一次「隐藏 → 可见」转换（= 切一次标签的动作），再看是否恢复。
    if (process.env.BAO_PROBE_NUDGE === '1') {
      await app.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
        const pageView = window.contentView.children.find(
          (child) => child.webContents && child.webContents !== window.webContents
        )
        if (!pageView) return
        pageView.setVisible(false)
        await new Promise((resolve) => setTimeout(resolve, 80))
        pageView.setVisible(true)
        const [width, height] = window.getContentSize()
        pageView.setBounds({ x: 0, y: 0, width, height })
      })
      console.log('[probe] STAGE nudged (screenshot window now)')
      await sleep(1500)
      await snapshot(app, 'nudged')
      console.log(`[probe] HOLD nudged ${holdAfterRestoreMs}ms`)
      await sleep(holdAfterRestoreMs)
      await snapshot(app, 'nudged+held')
    }

    const frames = (entry) => (entry.page && typeof entry.page.frames === 'number' ? entry.page.frames : null)
    console.log(`[probe] REPORT ${JSON.stringify({
      engine,
      minimizeMs,
      frames: { before: frames(before), restored: frames(restored), held: frames(held) },
      boundsBefore: before.pageView.bounds,
      boundsWhileMinimized: minimized.pageView.bounds,
      boundsAfterRestore: restored.pageView.bounds,
      contentSizeWhileMinimized: minimized.contentSize
    }, null, 2)}`)
  } finally {
    await session.close()
    await server.close()
  }
}

main().catch((error) => {
  console.error('[probe] failed', error)
  process.exitCode = 1
})
