/**
 * 探针：内部页下拉框的箭头离右边框够不够远。
 *
 * 背景（2026-12-07 反馈「所有状态的展开箭头紧贴右边框」）：原生 `<select>` 的箭头由内核画在
 * 离右边框 **4 CSS px** 处，`padding-right` 推不动它 —— `--native` 档就是来复现这条的
 * （同一颗 select 只改内距 8/16/24/32，箭头到边框恒为 4.0 px，变宽的只有文字到箭头那段空白）。
 *
 * 所以下载管理页与设置页（语言）改成了「自己画箭头」：`appearance: none` + `ShellIcon` 的
 * chevron，右内距 10、图标 12、与文字隔 8。这个探针量两处：
 *
 *   ① 图标盒的右内距（DOM 矩形，判据）
 *   ② 箭头**墨迹**到右边框的距离（capturePage 像素扫描，用户真正看到的那段空白）
 *
 * 用法（在 app/ 下，必须先 `npm run build`）：
 *   $env:ELECTRON_EXEC_PATH=(Resolve-Path '.runtime\win-x64\electron.exe').Path
 *   node scripts/probe-select-arrow.cjs            # 量 + 断言
 *   node scripts/probe-select-arrow.cjs --native   # 顺带复现根因（原生箭头与 padding 无关）
 */
const assert = require('node:assert/strict')
const helpers = require('../tests/smoke/helpers.cjs')

const DOWNLOADS = 'bao://downloads/'
const SETTINGS = 'bao://settings/'
const MIN_GAP = 8

/** 两处用例：页面 URL + 控件/箭头选择器 + 打开方式。 */
const CASES = [
  {
    name: '下载管理页 · 状态筛选',
    url: DOWNLOADS,
    select: '.downloads-filters select',
    chevron: '.downloads-filter-chevron'
  },
  {
    name: '设置页 · 界面语言',
    url: SETTINGS,
    select: '.language-select',
    chevron: '.language-chevron',
    before: (app, shell) => openSettingsLanguage(app, shell)
  }
]

async function openSettingsLanguage(app, shell) {
  const opened = await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
  assert.ok(opened.ok, '打不开设置页')
  await helpers.waitFor(() => helpers.internalUrlOf(app, SETTINGS), { message: '设置页没打开' })
  await helpers.waitFor(() => helpers.internalEval(app, SETTINGS, `(() => {
    const nav = [...document.querySelectorAll('.settings-nav button')]
      .find((button) => button.textContent.trim() === '语言')
    if (!nav) return false
    nav.click()
    return true
  })()`), { message: '设置页没有「语言」分区' })
}

/** DOM 矩形 + 计算样式（箭头盒的右内距在 CSS 层就能判）。 */
function geometryOf(app, testCase) {
  return helpers.internalEval(app, testCase.url, `(() => {
    const select = document.querySelector(${JSON.stringify(testCase.select)})
    if (!select) return null
    const box = select.getBoundingClientRect()
    const style = getComputedStyle(select)
    const icon = document.querySelector(${JSON.stringify(testCase.chevron)})
    const iconBox = icon ? icon.getBoundingClientRect() : null
    return {
      width: box.width,
      height: box.height,
      appearance: style.appearance,
      padding: style.padding,
      chevronInset: iconBox ? box.right - iconBox.right : null,
      chevronSize: iconBox ? iconBox.width : null,
      chevronColor: icon ? getComputedStyle(icon).color : null,
      /* 箭头压住 select 但不吃点击：点在箭头位置必须仍然命中 select。 */
      hitAtChevron: (() => {
        const node = document.elementFromPoint(box.right - 8, box.top + box.height / 2)
        return node ? node === select : null
      })(),
      devicePixelRatio
    }
  })()`)
}

/**
 * 箭头**墨迹**到右边框的距离：截图后按列找最右侧的深色像素（按 DPI 折回 CSS px）。
 *
 * `capturePage` 会偶发拿到还没画上控件的空白帧（页面刚挂载时尤其），所以探两遍：
 * 一次没找到墨迹就等一帧再来，仍没有才判失败 —— 判定「找不到箭头」比「差 1px」严重得多。
 */
async function inkGapOf(app, payload) {
  let last
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await captureInk(app, payload)
    if (last.gap !== null) return last
    await new Promise((done) => setTimeout(done, 150))
  }
  return last
}

async function captureInk(app, payload) {
  return app.evaluate(async ({ webContents }, target_) => {
    const target = webContents.getAllWebContents().find((contents) =>
      (contents.getURL() ?? '').startsWith(target_.url))
    if (!target) throw new Error(`找不到页面：${target_.url}`)

    const rect = await target.executeJavaScript(`(() => {
      const box = document.querySelector(${JSON.stringify(target_.selector)}).getBoundingClientRect()
      const pad = 8
      return {
        x: Math.max(0, Math.floor(box.left - pad)),
        y: Math.max(0, Math.floor(box.top - pad)),
        width: Math.ceil(box.width + pad * 2),
        height: Math.ceil(box.height + pad * 2),
        box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }
      }
    })()`)
    const image = await target.capturePage({
      x: rect.x, y: rect.y, width: rect.width, height: rect.height
    })
    const scale = await target.executeJavaScript('devicePixelRatio')
    const size = image.getSize()
    const bitmap = image.toBitmap() // BGRA

    const boxRight = Math.round((rect.box.right - rect.x) * scale)
    const top = Math.round((rect.box.top - rect.y + 4) * scale)
    const bottom = Math.round((rect.box.bottom - rect.y - 4) * scale)
    // 只看箭头那一段（框右侧 60 CSS px 内），免得把文字算成墨迹。
    let rightmost = -1
    let darkest = 255
    for (let x = Math.max(0, boxRight - Math.round(60 * scale)); x < Math.min(boxRight, size.width); x += 1) {
      for (let y = top; y < Math.min(bottom, size.height); y += 1) {
        const offset = (y * size.width + x) * 4
        const luminance = 0.114 * bitmap[offset] + 0.587 * bitmap[offset + 1] + 0.299 * bitmap[offset + 2]
        darkest = Math.min(darkest, luminance)
        if (luminance < 190) {
          rightmost = Math.max(rightmost, x)
          break
        }
      }
    }
    return {
      gap: rightmost < 0 ? null : (boxRight - 1 - rightmost) / scale,
      darkest: Math.round(darkest),
      boxRight,
      scale,
      size: { width: size.width, height: size.height }
    }
  }, payload)
}

async function measure(app, testCase) {
  const geometry = await geometryOf(app, testCase)
  assert.ok(geometry, `${testCase.name}：找不到 ${testCase.select}`)
  const ink = await inkGapOf(app, { url: testCase.url, selector: testCase.select })
  return { ...geometry, ink }
}

/**
 * 复现根因：同一颗 `appearance: auto` 的 select，只改右内距，箭头到边框的距离不变。
 *
 * 判据取字面量：四档必须**全部相等**（差异只出现在文字与箭头之间），这样才能说明
 * 「加 padding 修不了紧贴边框」这条结论是量的、不是推的。
 */
async function nativeExperiment(app) {
  const boxes = await helpers.internalEval(app, DOWNLOADS, `(() => {
    const host = document.createElement('div')
    host.id = 'native-arrow-test'
    host.style.cssText = 'position:fixed;left:20px;top:200px;display:flex;gap:12px;z-index:99999;font:inherit'
    for (const pad of [8, 16, 24, 32]) {
      const select = document.createElement('select')
      select.style.cssText = 'padding:0 ' + pad + 'px;min-height:36px;border:1px solid #c8c8c8;' +
        'border-radius:6px;background:#fff;color:#242424;font:inherit;appearance:auto'
      select.innerHTML = '<option>所有状态</option>'
      host.appendChild(select)
    }
    document.body.appendChild(host)
    return true
  })()`)
  assert.ok(boxes, '注入原生下拉失败')

  const gaps = await app.evaluate(async ({ webContents }) => {
    const target = webContents.getAllWebContents().find((contents) =>
      (contents.getURL() ?? '').startsWith('bao://downloads/'))
    const rect = await target.executeJavaScript(`(() => {
      const box = document.getElementById('native-arrow-test').getBoundingClientRect()
      const pad = 8
      return { x: Math.floor(box.left - pad), y: Math.floor(box.top - pad),
        width: Math.ceil(box.width + pad * 2), height: Math.ceil(box.height + pad * 2) }
    })()`)
    const selects = await target.executeJavaScript(`[...document.querySelectorAll('#native-arrow-test select')]
      .map((select) => {
        const box = select.getBoundingClientRect()
        return { right: box.right, top: box.top, bottom: box.bottom, padding: select.style.padding }
      })`)
    const image = await target.capturePage(rect)
    const scale = await target.executeJavaScript('devicePixelRatio')
    const size = image.getSize()
    const bitmap = image.toBitmap()
    return selects.map((select) => {
      const right = Math.round((select.right - rect.x) * scale)
      const top = Math.round((select.top - rect.y + 4) * scale)
      const bottom = Math.round((select.bottom - rect.y - 4) * scale)
      let rightmost = -1
      for (let x = Math.max(0, right - Math.round(40 * scale)); x < Math.min(right, size.width); x += 1) {
        for (let y = top; y < Math.min(bottom, size.height); y += 1) {
          const offset = (y * size.width + x) * 4
          const luminance = 0.114 * bitmap[offset] + 0.587 * bitmap[offset + 1] + 0.299 * bitmap[offset + 2]
          if (luminance < 170) {
            rightmost = Math.max(rightmost, x)
            break
          }
        }
      }
      return { padding: select.padding, gap: rightmost < 0 ? null : (right - 1 - rightmost) / scale }
    })
  })

  for (const row of gaps) console.log(`  padding=${row.padding.padEnd(9)} 箭头墨迹离右边框 ${row.gap}px`)
  assert.ok(gaps.every((row) => typeof row.gap === 'number'), '四颗原生下拉里有没量到箭头的（截图空白？）')
  const values = new Set(gaps.map((row) => row.gap))
  assert.equal(values.size, 1, '原生箭头跟着 padding 动了？那这条结论要重写。')
  assert.ok([...values][0] < MIN_GAP, '原生箭头本来就够远？那这条结论要重写。')
  console.log('  ⇒ 原生箭头不跟 padding-right 走（四档恒等且都紧贴边框）✅\n')

  // 拆掉实验控件，别给后面的用例留一张盖在页面上的浮层。
  await helpers.internalEval(app, DOWNLOADS,
    'document.getElementById("native-arrow-test")?.remove() ?? true')
}

async function main() {
  const native = process.argv.includes('--native')
  const running = await helpers.launchApp()
  const { app, shell } = running
  try {
    await helpers.pressShortcut(app, 'J', ['control'])
    await helpers.waitFor(() => helpers.internalUrlOf(app, DOWNLOADS), { message: '下载页没打开' })
    // 先等页面真的挂载出筛选区，再做根因实验：注入得比 Vue 挂载早的话，后面那些查询会空转。
    await helpers.waitFor(() => helpers.internalEval(app, DOWNLOADS,
      'Boolean(document.querySelector(".downloads-filters select"))'), { message: '下载页没有筛选区' })

    if (native) {
      console.log('根因复现：原生 select 的箭头与 padding-right 无关')
      await nativeExperiment(app)
    }

    for (const testCase of CASES) {
      if (testCase.before) await testCase.before(app, shell)
      await helpers.waitFor(() => helpers.internalEval(app, testCase.url,
        `Boolean(document.querySelector(${JSON.stringify(testCase.select)}))`),
      { message: `${testCase.name}：下拉框没出现` })

      const result = await measure(app, testCase)
      console.log(`${testCase.name}`)
      console.log(`  盒宽 ${result.width.toFixed(1)} · 高 ${result.height.toFixed(1)} · appearance=${result.appearance} · padding=${result.padding}`)
      const inkGap = result.ink.gap
      console.log(`  箭头 ${result.chevronSize}px · 右内距 ${result.chevronInset.toFixed(1)}px · ` +
        `墨迹离右边框 ${inkGap === null ? '没找到' : inkGap.toFixed(1) + 'px'} · ${result.chevronColor}`)

      assert.equal(result.appearance, 'none', `${testCase.name}：仍在画内核的箭头`)
      assert.ok(result.chevronInset >= MIN_GAP, `${testCase.name}：图标右内距 ${result.chevronInset} < ${MIN_GAP}`)
      assert.ok(inkGap !== null, `${testCase.name}：截图里找不到箭头墨迹` +
        `（最暗 ${result.ink.darkest} · 图 ${JSON.stringify(result.ink.size)} · scale ${result.ink.scale}）`)
      assert.ok(inkGap >= MIN_GAP, `${testCase.name}：箭头墨迹离右边框只有 ${inkGap}px`)
      assert.equal(result.hitAtChevron, true, `${testCase.name}：点在箭头上没命中 select（箭头吃了点击）`)
      console.log('  ✅\n')
    }
    console.log('全部通过。')
  } finally {
    await running.close()
  }
}

main().catch((error) => {
  console.error(`\n失败：${error.message}`)
  process.exit(1)
})
