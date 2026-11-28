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
 * 仿 4399 的本地 fixture。关键不是"像 4399"，而是**照着它真实生效的那几条 CSS 声明**搭：
 *
 * - `html, body { overflow-x: hidden }` —— DevTools 里读到的真实声明（截图见报告 §3.6）；
 * - body 带居中背景图（`background-position: center top`）；
 * - 内部定宽 1000px 主列 + 一个 1872px 的宽元素（停靠期间实测 `widestBand.w = 1872`）；
 * - 固定顶栏 + 跨源广告 iframe。
 *
 * 这三条（尤其是 `overflow-x: hidden` + 定宽宽元素）是此前三版 fixture 都缺的，
 * 也是"停靠后内容只画在左侧一条"最可能的触发条件。
 */
const FIXTURE_TEMPLATE = `<!doctype html><meta charset="utf-8"><title>fixture</title>
<style>
  html, body { margin: 0; padding: 0; overflow-x: hidden; }
  body {
    background-image: linear-gradient(90deg, #7a1f1f, #a33 60%, #7a1f1f);
    background-position: center top; background-repeat: no-repeat;
    font: 14px/1.4 sans-serif;
  }
  .fixed-top { position: fixed; top: 0; left: 0; right: 0; height: 40px; background: #1f5fbf; color: #fff; z-index: 3; }
  .wrap { width: 1000px; margin: 40px auto 0; }
  .wide { width: 1872px; height: 60px; background: repeating-linear-gradient(90deg,#0a7,#0a7 30px,#064 30px,#064 60px); }
  .row { width: 1000px; height: 30px; border-bottom: 1px solid #ccc; background: #fff; }
  iframe { width: 1000px; height: 120px; border: 0; display: block; }
</style>
<div class="fixed-top">固定顶栏</div>
<div class="wrap">
  <iframe src="__AD__"></iframe>
  <div class="wide"></div>
  ${'<div class="row">row</div>'.repeat(26)}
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
      active: (() => {
        const el = document.activeElement
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { tag: el.tagName, cls: String(el.className ?? '').slice(0, 40), x: Math.round(r.x), w: Math.round(r.width), y: Math.round(r.y) }
      })(),
      scrollX: Math.round(window.scrollX),
      docScrollLeft: Math.round(document.documentElement.scrollLeft),
      bodyScrollLeft: Math.round(document.body.scrollLeft),
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      dpr: devicePixelRatio,
      rects
    }
  })()`)
}, viewId)

/**
 * 落位图 + 三套判据 + **与基线的像素差**。
 *
 * `reference` 是基线 PNG（base64）：同尺寸逐像素比对，统计上区里差异超过容差的像素占比。
 * 这是唯一免疫"该看哪个元素"的判据 —— 固定侧栏、背景色带、纹理背景都骗不了它，
 * 代价是会被页面动画计入噪声（所以只看数量级：白边是**大片**差异，动画是零星差异）。
 */
async function shoot(handle, name, referenceTop, keepPng = false) {
  const shot = await handle.evaluate(async (window, payload) => {
    const { label } = payload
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

    // 与基线比对放在 Node 侧（evaluate 里拿不到 require，也拿不到外层变量）。
    return {
      name: label,
      width: size.width,
      height: size.height,
      metricA: rightmost,
      metricBBand: best,
      metricC: contentEdge,
      // 上区原始 BGRA（base64）：与基线做像素差用。
      top: bitmap.subarray(0, rows * size.width * 4).toString('base64'),
      png: image.toPNG().toString('base64')
    }
  }, { label: name }).catch((error) => {
    console.error('[probe] capturePage 失败：', error.message)
    return null
  })
  if (!shot) return null
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(shot.png, 'base64'))
  // 基线要留着当 reference；其余出图后立刻丢掉，免得 metrics.json 里塞满位图。
  if (!keepPng) delete shot.png
  const top = Buffer.from(shot.top, 'base64')
  delete shot.top

  /**
   * 与基线比对：上区里"明显不同"的像素占比。
   *
   * 白边是**整片**旧宽度区域，占比会很大；页面动画只是零星差异 —— 看数量级就能区分。
   * 这是唯一免疫"该看哪个元素"的判据（侧栏 / 背景带 / 纹理背景都骗不了它）。
   */
  let diffRatio = null
  if (referenceTop && referenceTop.length === top.length && top.length > 0) {
    let different = 0
    for (let i = 0; i < top.length; i += 4) {
      if (Math.abs(top[i] - referenceTop[i]) > 12 ||
          Math.abs(top[i + 1] - referenceTop[i + 1]) > 12 ||
          Math.abs(top[i + 2] - referenceTop[i + 2]) > 12) different += 1
    }
    diffRatio = different / (top.length / 4)
  }

  shot.diffRatio = diffRatio
  const diff = diffRatio === null ? '  —' : `${(diffRatio * 100).toFixed(1).padStart(5)}%`
  console.log(`[probe] ${name.padEnd(16)} 与基线差异 ${diff}   A=${Math.round(shot.metricA)}  B=${shot.metricBBand.start}..${shot.metricBBand.end}  C=${Math.round(shot.metricC)}`)
  return { ...shot, top }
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
    app.process().stdout?.on('data', (chunk) => { const text = String(chunk).trim(); if (text) console.log(`[app] ${text}`) })
    app.process().stderr?.on('data', (chunk) => { const text = String(chunk).trim(); if (text) console.log(`[app!] ${text}`) })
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
    const reference = baseline.top
    const domBaseline = await domSnapshot(app, viewId)

    if (blurBefore) {
      const before = await app.evaluate(async ({ webContents }, id) =>
        webContents.fromId(id).executeJavaScript(
          `(() => { const el = document.activeElement; const info = el ? el.tagName + '.' + String(el.className ?? '') : null; if (el && el.blur) el.blur(); return info })()`), viewId)
      console.log(`[probe] 停靠前 blur 掉的活动元素：${before}`)
    }
    await pressF12(app, viewId)
    await pressF12(app, viewId)
    await waitFor(() => devtoolsOpen(app, viewId), 'F12 没有打开 DevTools')
    // 时间线：横滚（以及视口变窄）到底发生在什么时候？存/还原的时机取决于它。
    const timeline = []
    for (let i = 0; i < 14; i += 1) {
      const sample = await app.evaluate(async ({ webContents }, id) =>
        webContents.fromId(id).executeJavaScript('({ x: Math.round(window.scrollX), w: innerWidth })'), viewId)
      timeline.push(`${i * 50}ms:x=${sample.x}/w=${sample.w}`)
      await new Promise((done) => setTimeout(done, 50))
    }
    console.log(`[probe] 打开后时间线 ${timeline.join('  ')}`)
    await new Promise((done) => setTimeout(done, 1_200))
    const squeezed = await shoot(handle, '2-squeezed', reference)
    const domSqueezed = await domSnapshot(app, viewId)
    console.log(`[probe] 停靠期间 innerWidth=${domSqueezed?.innerWidth} scrollX=${domSqueezed?.scrollX} ` +
      `active=${JSON.stringify(domSqueezed?.active)} vv=${JSON.stringify(domSqueezed?.vv)} ` +
      `widestBand=${JSON.stringify(domSqueezed?.widestBand)}`)

    if (blurBefore) {
      const before = await app.evaluate(async ({ webContents }, id) =>
        webContents.fromId(id).executeJavaScript(
          `(() => { const el = document.activeElement; const info = el ? el.tagName + '.' + String(el.className ?? '') : null; if (el && el.blur) el.blur(); return info })()`), viewId)
      console.log(`[probe] 停靠前 blur 掉的活动元素：${before}`)
    }
    await pressF12(app, viewId)
    await pressF12(app, viewId)
    await waitFor(async () => !(await devtoolsOpen(app, viewId)), 'F12 没能关闭 DevTools')
    await new Promise((done) => setTimeout(done, 4_000))
    const closed = await shoot(handle, '3-closed', reference)
    const domClosed = await domSnapshot(app, viewId)

    /**
     * 视图层级取证：关闭 DevTools 后，`contentView` 底下到底还挂着什么、各自多大。
     *
     * 如果这里有一个 ~680 CSS 宽的残留视图（DevTools 的容器/分割视图），"内容列停在旧宽度"
     * 就有直接解释：页面视图被塞进了一个比窗口窄的父级里。
     */
    const hierarchy = await handle.evaluate((window) => {
      const describe = (view, depth) => {
        const out = []
        let bounds = null
        try { bounds = view.getBounds() } catch { bounds = null }
        let url = ''
        try { url = view.webContents?.getURL?.() ?? '' } catch { url = '' }
        let visible = null
        try { visible = view.getVisible?.() ?? null } catch { visible = null }
        out.push({
          depth,
          bounds,
          devtools: url.startsWith('devtools://'),
          url: url.slice(0, 60),
          visible,
          children: Array.isArray(view.children) ? view.children.length : 0
        })
        if (depth < 3 && Array.isArray(view.children)) {
          for (const child of view.children) out.push(...describe(child, depth + 1))
        }
        return out
      }
      return { contentBounds: window.contentView.getBounds(), tree: describe(window.contentView, 0) }
    })
    console.log('[probe] 视图层级（关闭后）：')
    for (const node of hierarchy.tree) {
      console.log(`         ${'  '.repeat(node.depth)}bounds=${JSON.stringify(node.bounds)} visible=${node.visible} ` +
        `children=${node.children} ${node.devtools ? 'DEVTOOLS' : ''} ${node.url}`)
    }

    /**
     * 决定性实验 0：**页面还在出新帧吗？**
     *
     * 把 `html` 背景涂成亮绿再抓一次：
     * - 抓到绿色 → 帧是新的，"内容列停在旧宽度"是真实的绘制/裁剪；
     * - 抓到的还是旧画面 → WebContents 在关闭 DevTools 之后**不再呈现新帧**（屏幕上保留的是旧帧），
     *   那么 reload / resize / invalidate 全都"无效"就都解释得通了。
     */
    await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      if (contents && !contents.isDestroyed()) {
        await contents.executeJavaScript(`document.documentElement.style.background = '#00ff00'`)
      }
    }, viewId)
    await new Promise((done) => setTimeout(done, 800))
    const lime = await shoot(handle, '4-lime-background', reference)
    const limeState = await app.evaluate(async ({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript(
        `({ bg: getComputedStyle(document.documentElement).backgroundColor, innerWidth })`), viewId)
    console.log(`[probe] 涂绿后 DOM 说背景=${limeState.bg} innerWidth=${limeState.innerWidth}`)

    /**
     * 决定性实验 0b：内容到底占没占住右边那片区域？
     *
     * 用 `elementFromPoint` 在顶部若干 x 上取命中元素，再把导航条那个元素的祖先链
     * （宽度 + overflow）打出来：
     * - 右上区域命中的是内容容器 → 内容在那儿，问题是**没画出来**（绘制层）；
     * - 命中的是 body/html 之类的背景 → 内容**确实没铺到那儿**（布局/裁剪）。
     */
    const hitTest = await app.evaluate(async ({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript(`(() => {
        const points = [200, 500, 700, 800, 900, 1000].map((x) => {
          const el = document.elementFromPoint(x, 200)
          return { x, tag: el ? el.tagName : null, cls: String(el?.className ?? '').slice(0, 32) }
        })
        let anchor = null
        for (const node of document.querySelectorAll('*')) {
          if (node.children.length === 0 && (node.textContent ?? '').trim() === '休闲') { anchor = node; break }
        }
        const chain = []
        for (let node = anchor; node && chain.length < 10; node = node.parentElement) {
          const rect = node.getBoundingClientRect()
          chain.push({
            tag: node.tagName + (node.id ? '#' + node.id : ''),
            w: Math.round(rect.width),
            x: Math.round(rect.x),
            overflow: getComputedStyle(node).overflowX
          })
        }
        return { points, chain, innerWidth, scrollWidth: document.documentElement.scrollWidth }
      })()`), viewId)
    console.log(`[probe] 命中测试 innerWidth=${hitTest.innerWidth} scrollWidth=${hitTest.scrollWidth}`)
    for (const point of hitTest.points) {
      console.log(`         x=${String(point.x).padStart(4)} → ${point.tag}${point.cls ? ' .' + point.cls : ''}`)
    }
    console.log('[probe] 导航条祖先链（宽度从内到外）：')
    for (const node of hitTest.chain) {
      console.log(`         ${node.tag.padEnd(22)} w=${String(node.w).padStart(5)} x=${String(node.x).padStart(4)} overflowX=${node.overflow}`)
    }

    // 补救动作 1：滚动微扰（让新暴露区域重新栅格化）
    await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id)
      if (contents && !contents.isDestroyed()) await contents.executeJavaScript('window.scrollBy(0, 2); window.scrollBy(0, -2)')
    }, viewId)
    await new Promise((done) => setTimeout(done, 1_000))
    const nudged = await shoot(handle, '5-scroll-nudge', reference)

    // 补救动作 2：重新加载（老结论说"刷新才恢复"，这里直接验证）
    await app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      if (contents && !contents.isDestroyed()) contents.reload()
    }, viewId)
    await new Promise((done) => setTimeout(done, 4_000))
    const reloaded = await shoot(handle, '6-reloaded', reference)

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
    const viewNudged = await shoot(handle, '7-view-nudge', reference)

    /**
     * 决定性实验 1：**延迟**重挂视图。
     *
     * 应用侧现在是在 `devtools-closed` 后 150 ms 摘挂一次。如果那时窗口重排还没结束，
     * 嵌入表面可能被按"旧布局"定尺寸，之后再也没人纠正它。这里改成**等 2 s 再摘挂一次**：
     * 若这一下就好了，根因就是"重挂得太早"。
     */
    await new Promise((done) => setTimeout(done, 2_000))
    await handle.evaluate(async (window) => {
      const view = window.contentView.children
        .filter((child) => child.webContents && child.webContents !== window.webContents)
        .filter((child) => !(child.webContents.getURL() ?? '').startsWith('devtools://'))[0]
      if (!view) return
      window.contentView.removeChildView(view)
      await new Promise((done) => setTimeout(done, 300))
      window.contentView.addChildView(view)
    })
    await new Promise((done) => setTimeout(done, 1_500))
    const reattached = await shoot(handle, '8-reattach-late', reference)

    /**
     * 决定性实验 2：**窗口级**尺寸变化（1000 → 1100）。
     *
     * 视图级微扰无效时，用真正的窗口尺寸变化再试一次：它一定会走完整的 widget 重排与合成器重配。
     * 连它都无效，说明卡住的那一层不在"页面/视图"里。
     */
    await handle.evaluate(async (window) => {
      window.setBounds({ width: 1000, height: 760 })
      await new Promise((done) => setTimeout(done, 400))
      window.setBounds({ width: 1100, height: 760 })
    })
    await new Promise((done) => setTimeout(done, 1_500))
    const windowResized = await shoot(handle, '9-window-resize', reference)

    console.log(`[probe] DOM innerWidth: 基线 ${domBaseline?.innerWidth} → 挤窄 ${domSqueezed?.innerWidth} → 关闭后 ${domClosed?.innerWidth}`)
    console.log(`[probe] 横向滚动 scrollX: 基线 ${domBaseline?.scrollX} → 挤窄 ${domSqueezed?.scrollX} → 关闭后 ${domClosed?.scrollX}`)
    console.log(`[probe] scrollWidth/clientWidth: 基线 ${domBaseline?.scrollWidth}/${domBaseline?.clientWidth} → 挤窄 ${domSqueezed?.scrollWidth}/${domSqueezed?.clientWidth} → 关闭后 ${domClosed?.scrollWidth}/${domClosed?.clientWidth}`)

    /**
     * 决定性实验：把**横向**滚动归零再抓一张。
     *
     * 如果这一下画面就回到基线，那"白边"的根因就是「DevTools 停靠时浏览器自动横滚，
     * 关闭后没还原」——既不是布局也不是绘制，修法也就明确了。
     */
    const restored = await app.evaluate(async ({ webContents }, id) =>
      webContents.fromId(id).executeJavaScript('window.scrollTo(0, window.scrollY); Math.round(window.scrollX)'), viewId)
    await new Promise((done) => setTimeout(done, 1_200))
    const scrollReset = await shoot(handle, '3b-scroll-reset', reference)
    console.log(`[probe] 横滚归零后 scrollX=${restored}，与基线差异 ${(scrollReset.diffRatio * 100).toFixed(1)}%`)
    console.log(`[probe] DOM 主列宽度: 基线 ${JSON.stringify(domBaseline?.rects?.map((r) => r.w))}`)
    console.log(`[probe] DOM 主列宽度: 关闭 ${JSON.stringify(domClosed?.rects?.map((r) => r.w))}`)
    writeFileSync(join(outDir, 'metrics.json'), JSON.stringify({
      url: targetUrl,
      dock,
      baseline, squeezed, closed, nudged, reloaded, viewNudged, reattached, windowResized,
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
