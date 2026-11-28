const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { _electron: electron } = require('playwright')

/**
 * 白边探针：把「基线 / 挤窄 / 关闭后 / 各种补救动作」的**页面视图位图**落盘 + 打印三套判据。
 *
 * 为什么需要它（2026-11-28 晚的教训）：白边的自动判据做过三版，**三版都会被 4399 骗**：
 * - A「上区最右边一个非白像素」→ 抓到的是页面右侧的**固定侧栏**（x≈1600），给出 0.998；
 * - B「最宽的实心同色横向带」→ 抓到的是**背景图/色带**，还会随页面内容换对象而漂；
 * - C「每列颜色丰富度」→ 4399 的**纹理背景**本身颜色就丰富，同样报满幅。
 * 所以这条 bug 目前**只能靠人眼对图**（`1-baseline.png` vs `3-closed.png`），这三套数字只作旁证。
 *
 * 用法：
 *   $env:ELECTRON_EXEC_PATH = "<abs>\electron.exe"
 *   node scripts/probe-white-edge.cjs                    # 真实站点（默认 4399）
 *   node scripts/probe-white-edge.cjs --fixture=1        # 本地 fixture（仿 4399 结构 + 跨源广告 iframe）
 *   node scripts/probe-white-edge.cjs --dock=left
 *   node scripts/probe-white-edge.cjs --hold=45000       # 收尾后停住，供 OS 级截图取证
 *
 * 产物：`<out>/*.png` 与 `metrics.json`（out 默认 `app/.cache/probe-white-edge`）。
 */
function argValue(name, fallback) {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? fallback : hit.slice(prefix.length)
}

const url = argValue('url', 'https://www.4399.com/')
const dock = argValue('dock', 'right')
const useFixture = argValue('fixture', '') === '1'
const holdMs = Number(argValue('hold', '0'))
const outDir = resolve(argValue('out', join(__dirname, '..', '.cache', 'probe-white-edge')))
const executablePath = process.env.ELECTRON_EXEC_PATH
if (!executablePath) throw new Error('请设置 ELECTRON_EXEC_PATH')

const appPath = resolve(__dirname, '..')
const profile = mkdtempSync(join(tmpdir(), 'bao-white-edge-'))
// 分区偏好决定 DevTools 打开时的停靠侧：不经过运行期 setDockSide，避免引入额外诱因。
const prefsFile = join(profile, 'Partitions', 'bao-next-pages', 'Preferences')
mkdirSync(dirname(prefsFile), { recursive: true })
writeFileSync(prefsFile, JSON.stringify({
  electron: { devtools: { preferences: { currentDockState: JSON.stringify(dock) } } }
}))
mkdirSync(outDir, { recursive: true })

/**
 * 仿 4399 的本地 fixture：固定顶栏 + 固定右侧栏 + 居中定宽 1000px 主列 + 横向溢出 +
 * **跨源广告 iframe**。最后一项是本地 fixture 与真实站点最大的结构差异之一，值得单列。
 */
const FIXTURE_TEMPLATE = `<!doctype html><meta charset="utf-8"><title>fixture</title>
<style>
  html,body{margin:0;height:100%;font:14px/1.4 sans-serif}
  body{background:#7a1f1f;}
  .topbar{position:fixed;top:0;left:0;right:0;height:40px;background:#1f5fbf;color:#fff;z-index:3}
  .rail{position:fixed;top:40px;right:0;width:90px;bottom:0;background:#f2f2f2;border-left:1px solid #bbb;z-index:3}
  .wrap{width:1000px;margin:40px auto 0;background:#fff}
  .hero{height:120px;background:linear-gradient(90deg,#0a7,#0a3)}
  .row{height:34px;border-bottom:1px solid #ddd}
  .wide{width:2400px;height:34px;background:repeating-linear-gradient(90deg,#333,#333 20px,#999 20px,#999 40px)}
</style>
<div class="topbar">固定顶栏（全宽）</div>
<div class="rail">固定右侧栏</div>
<div class="wrap">
  <iframe src="__AD__" style="width:1000px;height:120px;border:0"></iframe>
  <div class="hero"></div>
  <div class="wide"></div>
  ${'<div class="row">row</div>'.repeat(28)}
</div>`

function serveFixture() {
  let adUrl = ''
  const ad = createServer((_request, response) => response
    .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    .end('<!doctype html><meta charset="utf-8"><body style="margin:0">' +
      '<div style="width:2400px;height:120px;background:repeating-linear-gradient(90deg,#f80,#f80 20px,#fc0 20px,#fc0 40px)">ad</div>'))
  const main = createServer((request, response) => {
    if ((request.url ?? '/') === '/favicon.ico') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(FIXTURE_TEMPLATE.replace('__AD__', adUrl))
  })
  return new Promise((done) => {
    ad.listen(0, '127.0.0.1', () => {
      adUrl = `http://127.0.0.1:${ad.address().port}/ad`
      main.listen(0, '127.0.0.1', () => done({
        close: () => { main.close(); ad.close() },
        url: `http://127.0.0.1:${main.address().port}/page`
      }))
    })
  })
}

/** 页面视图（排除外壳与 DevTools 自己的视图）。 */
const pageViewId = (handle) => handle.evaluate((window) => {
  const view = window.contentView.children
    .filter((child) => child.webContents && child.webContents !== window.webContents)
    .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
  return view ? view.webContents.id : -1
})

/** DOM 几何：用来把"布局没恢复"和"布局正常但没重绘"分开。 */
const domSnapshot = (app, viewId) => app.evaluate(async ({ webContents }, id) => {
  const contents = webContents.fromId(id)
  if (!contents || contents.isDestroyed()) return null
  return contents.executeJavaScript(`(() => {
    const rects = [...document.body.children].slice(0, 6).map((node) => {
      const r = node.getBoundingClientRect()
      return { tag: node.tagName + (node.id ? '#' + node.id : ''), w: Math.round(r.width) }
    })
    return {
      innerWidth, innerHeight,
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      dpr: devicePixelRatio,
      rects
    }
  })()`)
}, viewId)

/** 落位图 + 三套判据（A 已知会被侧栏骗；B 会被背景带骗；C 会被纹理背景骗——都只作旁证）。 */
async function shoot(handle, name) {
  const shot = await handle.evaluate(async (window, label) => {
    const view = window.contentView.children
      .filter((child) => child.webContents && child.webContents !== window.webContents)
      .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
    if (!view) return null
    const image = await view.webContents.capturePage()
    const size = image.getSize()
    const bitmap = image.toBitmap()
    const rows = Math.max(1, Math.floor(size.height / 3))

    let rightmost = 0
    for (let y = 0; y < rows; y += 1) {
      for (let x = size.width - 1; x > rightmost; x -= 1) {
        const i = (y * size.width + x) * 4
        if (bitmap[i] < 245 || bitmap[i + 1] < 245 || bitmap[i + 2] < 245) { rightmost = x; break }
      }
    }

    let best = { length: 0, start: 0, end: 0, color: null }
    const near = (i, j, tolerance) =>
      Math.abs(bitmap[i] - bitmap[j]) <= tolerance &&
      Math.abs(bitmap[i + 1] - bitmap[j + 1]) <= tolerance &&
      Math.abs(bitmap[i + 2] - bitmap[j + 2]) <= tolerance
    for (let y = 0; y < rows; y += 1) {
      let runStart = 0
      for (let x = 1; x <= size.width; x += 1) {
        const same = x < size.width && near((y * size.width + x) * 4, (y * size.width + runStart) * 4, 6)
        if (same) continue
        const length = x - runStart
        const i = (y * size.width + runStart) * 4
        const blue = bitmap[i]
        const green = bitmap[i + 1]
        const red = bitmap[i + 2]
        const nearWhite = red > 235 && green > 235 && blue > 235
        const nearGray = Math.abs(red - green) < 6 && Math.abs(green - blue) < 6
        if (length >= 120 && !nearWhite && !nearGray && length > best.length) {
          best = { length, start: runStart, end: x - 1, color: [red, green, blue] }
        }
        runStart = x
      }
    }

    let contentEdge = 0
    for (let x = 0; x < size.width; x += 1) {
      const seen = new Set()
      for (let y = 0; y < rows; y += 1) {
        const i = (y * size.width + x) * 4
        seen.add(((bitmap[i] >> 3) << 10) | ((bitmap[i + 1] >> 3) << 5) | (bitmap[i + 2] >> 3))
      }
      if (seen.size >= 10) contentEdge = x
    }

    return {
      name: label,
      width: size.width,
      height: size.height,
      metricA: rightmost,
      metricBBand: best,
      metricC: contentEdge,
      png: image.toPNG().toString('base64')
    }
  }, name).catch((error) => {
    console.error('[probe] capturePage 失败：', error.message)
    return null
  })
  if (!shot) return null
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(shot.png, 'base64'))
  delete shot.png
  console.log(`[probe] ${name.padEnd(14)} A=${Math.round(shot.metricA)}  B=${shot.metricBBand.start}..${shot.metricBBand.end}  C=${Math.round(shot.metricC)}  (宽 ${shot.width})`)
  return shot
}

/** 在主进程里给页面视图发一次 F12。 */
const pressF12 = (app, viewId) => app.evaluate(({ webContents }, id) => {
  const contents = webContents.fromId(id)
  if (!contents || contents.isDestroyed()) throw new Error('页面视图不存在')
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'F12' })
}, viewId)

const devtoolsOpen = (app, viewId) => app.evaluate(({ webContents }, id) => {
  const contents = webContents.fromId(id)
  return Boolean(contents && !contents.isDestroyed() && contents.isDevToolsOpened())
}, viewId)

async function waitFor(predicate, message, timeout = 20_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((done) => setTimeout(done, 200))
  }
  throw new Error(message)
}

async function main() {
  const local = useFixture ? await serveFixture() : undefined
  const targetUrl = local ? local.url : url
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
    shell.setDefaultTimeout(15_000)
    const handle = await app.browserWindow(shell)

    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(targetUrl)
    await address.press('Enter')
    await waitFor(async () => {
      const id = await pageViewId(handle)
      if (id < 0) return false
      return app.evaluate(({ webContents }, target) => {
        const contents = webContents.fromId(target)
        return Boolean(contents && !contents.isDestroyed() && !contents.isLoading() &&
          (contents.getURL() ?? '').startsWith('http'))
      }, id)
    }, `页面没有加载完：${targetUrl}`, 90_000)

    const viewId = await pageViewId(handle)
    await handle.evaluate((window) => window.setBounds({ width: 1100, height: 760 }))
    await new Promise((done) => setTimeout(done, 1_200))

    console.log(`[probe] url=${targetUrl} dock=${dock}`)
    const baseline = await shoot(handle, '1-baseline')
    const domBaseline = await domSnapshot(app, viewId)

    await pressF12(app, viewId)
    await waitFor(() => devtoolsOpen(app, viewId), 'F12 没有打开 DevTools')
    await new Promise((done) => setTimeout(done, 1_200))
    const squeezed = await shoot(handle, '2-squeezed')
    const domSqueezed = await domSnapshot(app, viewId)

    await pressF12(app, viewId)
    await waitFor(async () => !(await devtoolsOpen(app, viewId)), 'F12 没能关闭 DevTools')
    await new Promise((done) => setTimeout(done, 4_000))
    const closed = await shoot(handle, '3-closed')
    const domClosed = await domSnapshot(app, viewId)

    // 补救动作 1：滚动微扰（让新暴露区域重新栅格化）
    await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      if (contents && !contents.isDestroyed()) await contents.executeJavaScript('window.scrollBy(0, 2); window.scrollBy(0, -2)')
    }, viewId)
    await new Promise((done) => setTimeout(done, 1_000))
    const nudged = await shoot(handle, '4-scroll-nudge')

    // 补救动作 2：重新加载（老结论说"刷新才恢复"，这里直接验证）
    await app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      if (contents && !contents.isDestroyed()) contents.reload()
    }, viewId)
    await new Promise((done) => setTimeout(done, 4_000))
    const reloaded = await shoot(handle, '5-reloaded')

    // 补救动作 3：视图级 1px 微扰（窗口级试过无效，视图自己先缩再放没试过）
    await handle.evaluate(async (window) => {
      const view = window.contentView.children
        .filter((child) => child.webContents && child.webContents !== window.webContents)
        .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
      if (!view) return
      const bounds = view.getBounds()
      view.setBounds({ ...bounds, width: bounds.width - 1 })
      await new Promise((done) => setTimeout(done, 120))
      view.setBounds(bounds)
    })
    await new Promise((done) => setTimeout(done, 1_200))
    const viewNudged = await shoot(handle, '6-view-nudge')

    console.log(`[probe] DOM innerWidth: 基线 ${domBaseline?.innerWidth} → 挤窄 ${domSqueezed?.innerWidth} → 关闭后 ${domClosed?.innerWidth}`)
    console.log(`[probe] DOM 主列宽度: 基线 ${JSON.stringify(domBaseline?.rects?.map((r) => r.w))}`)
    console.log(`[probe] DOM 主列宽度: 关闭 ${JSON.stringify(domClosed?.rects?.map((r) => r.w))}`)
    writeFileSync(join(outDir, 'metrics.json'), JSON.stringify({
      url: targetUrl,
      dock,
      baseline, squeezed, closed, nudged, reloaded, viewNudged,
      dom: { baseline: domBaseline, squeezed: domSqueezed, closed: domClosed }
    }, null, 2))
    console.log(`[probe] 图与数：${outDir}（人眼比对 1-baseline.png 与 3-closed.png）`)

    if (holdMs > 0) {
      console.log(`[probe] 保持 ${holdMs} ms 供 OS 级截图…`)
      await handle.evaluate((window) => { window.show(); window.focus() })
      await new Promise((done) => setTimeout(done, holdMs))
    }
  } finally {
    await app.close().catch(() => {})
    local?.close()
    rmSync(profile, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('[probe] 失败：', error)
  process.exit(1)
})
