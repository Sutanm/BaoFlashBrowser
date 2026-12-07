/**
 * 探针：标签栏里那些按钮悬停时，**画面上**到底有没有变化。
 *
 * 结论靠像素，不看计算样式：`.icon-button:hover` 除了底色还会把 `color` 从
 * `--text-secondary` 换成 `--text-primary`（`color: inherit`），所以"有变化"和
 * "有悬浮样式"不是一回事。这里对同一块区域取两次 `capturePage`，逐像素比较：
 *
 *   ① `.add-tab`（`+`）
 *   ② `.tab-search-button`
 *   ③ 未选中标签
 *   ④ 工具栏上的 `.gear-button`（对照组：底色与工具栏有对比，本来就该看得见）
 *
 * 用法（必须可见窗口：隐藏模式下 Playwright 不给 `:hover`）：
 *   $env:ELECTRON_EXEC_PATH=(Resolve-Path '.runtime\win-x64\electron.exe').Path
 *   node scripts/probe-chrome-hover-paint.cjs
 */
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { _electron: electron } = require('playwright')

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** 截图 + 统计：整块区域的直方图，以及**排除图标墨迹之后**的底色。 */
function captureStats(app, rect) {
  return app.evaluate(async ({ BrowserWindow }, area) => {
    const win = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().endsWith('index.html'))
    if (!win) return null
    const image = await win.webContents.capturePage(area)
    const { width, height } = image.getSize()
    const bitmap = image.toBitmap() // BGRA
    const histogram = new Map()
    const hex = (offset) => '#' + [bitmap[offset + 2], bitmap[offset + 1], bitmap[offset]]
      .map((value) => value.toString(16).padStart(2, '0')).join('')
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const key = hex((y * width + x) * 4)
        histogram.set(key, (histogram.get(key) ?? 0) + 1)
      }
    }
    const sorted = [...histogram.entries()].sort((a, b) => b[1] - a[1])
    const centreIndex = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
    /*
     * 底色 = 区域里**出现次数最多**的那个颜色。
     *
     * 不能用中心点：`+` 的字形正压在中心，中心点量到的是**图标墨迹**（`--text-secondary`
     * → 悬停时 `--text-primary` 会变深）。那样即使底色一点没变，也会因为"字变深了"判成
     * "悬停有变化" —— 修复前的浅色 `+` 就是这样被误判成 `可见` 的（实测：
     * 中心 `#616161 -> #242424`，而底色 `#f5f5f5` 纹丝不动）。我们要判的是**那层悬停底**。
     */
    return {
      size: { width, height },
      centre: hex(centreIndex),
      dominant: sorted[0][0],
      top: sorted.slice(0, 4).map(([color, count]) => ({ color, count })),
      unique: histogram.size
    }
  }, rect)
}

/** 把鼠标移开（放到页面区），保证下一次截图是「未悬停」基线。 */
async function parkMouse(shell) {
  /*
   * 要**确认**悬停已经清掉，不能只发一次 move 就走：可见窗口下第一次 move 有时不生效，
   * 上一轮残留的 `:hover` 会让"静止"基线其实带着悬停底色 —— 那样结果会假阴性
   * （曾经把 `.tab-search-button` 判成"没有变化"，而它明明已经修好了）。
   */
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await shell.mouse.move(700, 420)
    await shell.mouse.move(1020, 500)
    await sleep(180)
    const hovering = await shell.evaluate(() => {
      const under = document.querySelector('.shell :hover')
      return under ? String(under.className) || under.tagName : null
    })
    if (!hovering) return
  }
  throw new Error('指针移开后仍有元素处于 :hover，探针基线不可信')
}

async function regionOf(shell, selector) {
  return shell.evaluate((wanted) => {
    const el = document.querySelector(wanted)
    if (!el) return null
    const box = el.getBoundingClientRect()
    return {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height)
    }
  }, selector)
}

async function hoverSample(app, shell, selector) {
  const rect = await regionOf(shell, selector)
  if (!rect) return { selector, missing: true }
  await parkMouse(shell)
  const calm = await captureStats(app, rect)
  await shell.locator(selector).hover()
  await sleep(320) // `--motion-fast` 120ms
  const hover = await captureStats(app, rect)
  // 判据两条：① 真的进了 `:hover`；② **底色**（区域主色）变了。
  // 不看中心点（那是图标墨迹）、不看色数（字形抗锯齿就会让它变）。
  const entered = await shell.evaluate((wanted) => document.querySelector(wanted)?.matches(':hover') ?? false, selector)
  const changed = calm.dominant !== hover.dominant
  return { selector, rect, calm, hover, entered, changed }
}

async function run(mode) {
  delete process.env.ELECTRON_RUN_AS_NODE
  const executablePath = process.env.ELECTRON_EXEC_PATH
  if (!executablePath) throw new Error('请设置 ELECTRON_EXEC_PATH')
  const profilePath = mkdtempSync(join(tmpdir(), `bao-paint-${mode}-`))
  const app = await electron.launch({
    executablePath,
    args: [resolve(__dirname, '..'), `--user-data-dir=${profilePath}`],
    timeout: 20_000
  })
  const evidenceDir = resolve(__dirname, '..', '..', 'docs', 'evidence', 'screenshots')
  mkdirSync(evidenceDir, { recursive: true })
  try {
    const shell = app.windows().find((page) => page.url().endsWith('/out/renderer/index.html')) ??
      await app.waitForEvent('window', { predicate: (page) => page.url().endsWith('/out/renderer/index.html') })
    shell.setDefaultTimeout(10_000)
    await shell.waitForSelector('.add-tab')

    // 主题：走真实设置通道，避免手改变量和真实取值漂移。
    await shell.evaluate((want) => window.baoBrowser.run({ type: 'set-setting', key: 'theme.mode', value: want }), mode)
    await sleep(500)

    // 两个标签：第一个保持未选中，第二个是当前标签。
    await shell.getByRole('button', { name: '新建标签页', exact: true }).click()
    await sleep(600)

    const rows = []
    rows.push(await hoverSample(app, shell, '.add-tab'))
    rows.push(await hoverSample(app, shell, '.tab-search-button'))
    rows.push(await hoverSample(app, shell, '.tab:not(.selected)'))
    rows.push(await hoverSample(app, shell, '.gear-button'))

    for (const row of rows) {
      if (row.missing) {
        console.log(`${mode}  ${row.selector}  不存在`)
        continue
      }
      console.log(
        `${mode.padEnd(5)} ${row.selector.padEnd(22)} ` +
        `底色 ${row.calm.dominant} -> ${row.hover.dominant}  ` +
        `（区域 ${row.calm.size.width}x${row.calm.size.height}）  ` +
        `${!row.entered ? '未进入 :hover（探针故障）' : (row.changed ? '可见' : 'NO PAINT CHANGE')}`
      )
      console.log(`      静止主色 ${JSON.stringify(row.calm.top)}`)
      console.log(`      悬停主色 ${JSON.stringify(row.hover.top)}`)
    }

    /*
     * 证据截图：让指针停在 `+` 上，只截标签栏那一条。
     *
     * 为什么不留整窗截图：整窗 1650px 宽缩到预览尺寸后，`+` 那 28px 的悬停底几乎看不见，
     * 作为证据没用。另外**不能**在 `hoverSample` 之后直接截 —— 最后一次采样停在齿轮上。
     */
    await parkMouse(shell)
    await shell.locator('.add-tab').hover()
    await sleep(320)
    const shot = join(evidenceDir, `probe-chrome-hover-paint-${mode}.png`)
    await shell.screenshot({ path: shot, clip: { x: 0, y: 0, width: 760, height: 42 } })
    console.log(`截图（指针停在 + 上，只截标签栏）：${shot}`)
    return { mode, rows }
  } finally {
    await app.close().catch(() => {})
  }
}

async function main() {
  const results = [await run('light'), await run('dark')]
  writeFileSync(
    resolve(__dirname, '..', '..', '.tmp', 'probe-chrome-hover-paint.json'),
    JSON.stringify(results, null, 2)
  )
  console.log('\n=== 判定 ===')
  let broken = 0
  for (const result of results) {
    for (const row of result.rows) {
      if (row.missing) continue
      if (!row.entered) {
        console.log(`${result.mode.padEnd(5)} ${row.selector.padEnd(22)} 未进入 :hover —— 探针没造出悬停，不作数`)
        continue
      }
      console.log(`${result.mode.padEnd(5)} ${row.selector.padEnd(22)} 悬停有像素变化: ${row.changed}`)
      if (!row.changed) broken += 1
    }
  }
  if (broken > 0) {
    console.log(`\n结论：${broken} 处悬停没有画出可见底色（悬浮样式等于不存在）。`)
    process.exitCode = 1
  } else {
    console.log('\n结论：所有采样点悬停都有可见的像素变化。')
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
