/**
 * 最小化 → 还原 出帧探针（E39 / Chromium 142 自编译内核）。
 *
 * 目的：把「最小化再打开就白屏、切标签才恢复」拆成可测量的状态。
 *
 * 关键判据（不用 capturePage —— 它自己会强制出帧，把缺陷掩盖掉）：
 * 页面里 rAF 每帧自增一个计数器，**帧数不再增长 = 渲染停住了**。
 *
 * 被测变量（一次运行只变一个）：
 * - `--disable-features=CalculateNativeWinOcclusion`：Windows 原生遮挡跟踪，
 *   社区（VS Code 等）用它规避「窗口被遮挡/最小化后不出帧」；
 * - 应用侧现状：`window.on('resize', layout)` 会在最小化期间用
 *   `getContentSize()`（= 0×0）重设视图 bounds。
 *
 * 用法：
 *   Remove-Item Env:\ELECTRON_RUN_AS_NODE
 *   $exe = "$PWD\.runtime\win-x64\electron.exe"
 *   & $exe scripts\probe-minimize-render.cjs --out=$env:TEMP\r1.json
 *   & $exe scripts\probe-minimize-render.cjs --out=$env:TEMP\r2.json --disable-features=CalculateNativeWinOcclusion
 */
const { app, BrowserWindow, WebContentsView } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const outPath = arg('out', join(app.getPath('temp'), 'bao-minimize-probe.json'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const records = []

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;overflow:hidden}
  body{display:grid;place-items:center;font:600 40px/1.2 system-ui;color:#fff;background:#c2185b}
  #t{font-variant-numeric:tabular-nums}
</style></head><body><div id="t">0</div>
<script>
  let frames = 0
  const el = document.getElementById('t')
  function tick () { frames += 1; el.textContent = String(frames); requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  window.__probe = () => ({ frames, visibility: document.visibilityState, hidden: document.hidden,
                            size: [innerWidth, innerHeight] })
</script></body></html>`

class Probe {
  constructor () { this.win = null; this.view = null }

  /** 与产品一致：只有活动视图、bounds 来自 getContentSize()。 */
  layout () {
    const [width, height] = this.win.getContentSize()
    this.view.setBounds({ x: 0, y: 0, width, height: Math.max(0, height) })
  }

  async record (stage, extra = {}) {
    const { win, view } = this
    let page
    try {
      page = await view.webContents.executeJavaScript('window.__probe()')
    } catch (error) {
      page = { error: String(error && error.message) }
    }
    const entry = {
      stage,
      minimized: win.isMinimized(),
      visible: win.isVisible(),
      focused: win.isFocused(),
      contentSize: win.getContentSize(),
      viewBounds: view.getBounds(),
      viewVisible: view.getVisible(),
      page,
      ...extra
    }
    records.push(entry)
    console.log(`[probe] ${JSON.stringify(entry)}`)
    return entry
  }

  async run () {
    const win = new BrowserWindow({
      width: 900,
      height: 620,
      title: 'bao-minimize-probe',
      show: true,
      webPreferences: { sandbox: true, contextIsolation: true }
    })
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } })
    this.win = win
    this.view = view
    win.contentView.addChildView(view)
    this.layout()
    // 产品里就是这样：最小化期间的 resize 会用 0×0 重设 bounds。
    win.on('resize', () => this.layout())
    // 两个开关用来隔离变量：窗口是否被遮挡，决定 Chromium 的原生遮挡跟踪是否插手。
    if (process.env.BAO_PROBE_TOP !== '0') win.setAlwaysOnTop(true)
    if (process.env.BAO_PROBE_TOP !== '0') win.focus()
    await view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`)
    await sleep(1000)

    const baseline = await this.record('baseline')

    win.minimize()
    await sleep(1200)
    // 变体：最小化期间跑一次 layout()（产品里任何一次 overlay/横条/标签变化都会触发）。
    // 此时 getContentSize() = 0×0，于是视图被压成 0×0。
    if (process.env.BAO_PROBE_LAYOUT_WHILE_MINIMIZED === '1') {
      console.log(`[probe] layout during minimize -> contentSize=${JSON.stringify(win.getContentSize())}`)
      this.layout()
    }
    await this.record('minimized')

    const restoreStart = Date.now()
    win.restore()
    let minimizedFor = -1
    for (let i = 0; i < 60; i += 1) {
      if (!win.isMinimized()) { minimizedFor = Date.now() - restoreStart; break }
      await sleep(25)
    }
    await sleep(900)
    // 变体：还原后**立刻**做一次可见性转换（= 老项目的 refreshActiveViewAfterHostRestore）。
    if (process.env.BAO_PROBE_RESTORE_NUDGE === '1') {
      view.setVisible(false)
      await sleep(80)
      view.setVisible(true)
      this.layout()
    }
    const restored = await this.record('restored', { minimizedFor })
    await sleep(3000)
    const settled = await this.record('restored+4s')

    // 对照：还原后再做一次「隐藏 → 可见」转换（等价于切一次标签）。
    view.setVisible(false)
    await sleep(80)
    view.setVisible(true)
    this.layout()
    await sleep(800)
    const nudged = await this.record('nudged')

    const summary = {
      outPath,
      featureFlags: process.argv.filter((a) => a.startsWith('--')),
      minimizedFlagClearedAfterMs: minimizedFor,
      baselineFrames: baseline.page.frames,
      framesAfterRestore: restored.page.frames,
      framesSettled: settled.page.frames,
      framesAfterNudge: nudged.page.frames,
      /** 还原后 4 s 内帧数是否自己恢复（false = 需要外部可见性转换）。 */
      selfRecovered: settled.page.frames > restored.page.frames,
      /** 最小化期间 bounds 是否被 0×0 覆盖（true = 产品里那个 collapse 缺陷）。 */
      boundsCollapsedWhileMinimized:
        records.find((r) => r.stage === 'minimized').viewBounds.height === 0,
      contentSizeWhileMinimized: records.find((r) => r.stage === 'minimized').contentSize,
      viewBoundsWhileMinimized: records.find((r) => r.stage === 'minimized').viewBounds,
      viewBoundsAfterRestore: restored.viewBounds
    }
    console.log(`[probe] SUMMARY ${JSON.stringify(summary, null, 2)}`)
    writeFileSync(outPath, JSON.stringify({ summary, records }, null, 2), 'utf8')
    await sleep(Number(process.env.BAO_PROBE_HOLD_MS || 1500))
    app.quit()
  }
}

app.whenReady().then(() => new Probe().run()).catch((error) => {
  console.error('[probe] failed', error)
  app.exit(1)
})
