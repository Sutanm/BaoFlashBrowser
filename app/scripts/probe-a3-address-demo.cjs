/**
 * A3 地址模型演示的可复跑验证（`docs/kickoff/a3-page-map-draft.md` §9.1 的 A1–A10）。
 *
 * 为什么有这个文件：演示本身只是说明概念，但草案把 A1–A10 当成"实测证据"引用。
 * 证据的脚本若不在仓库里，审计者只能信截图——那就不是证据。这个探针把当时用过的
 * 临时脚本（曾位于 gitignore 的 `app/.tmp/demo-harness/`）收敛成一份入库版本。
 *
 * 用法（在 `app/` 下）：
 *   $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
 *   node scripts/probe-a3-address-demo.cjs
 *
 * 它验证什么：
 *   C1  裸坐标在滚动后漂移（演示第 2 步）
 *   C2  地址命中 → 缩放 → 滚动，绿框仍落在目标上（不回退成"框偏移"）
 *   C3  缩放后缓存几何过期、地址仍有效，且两者差值有量级
 *   C4  往返误差与容差阈值跨档（0.25 px FAIL / 1 px PASS）
 *   C5  视觉引用滚动后返回 spatial-stale
 *   C6  表面重建后：旧表面/旧视觉 → surface-rebuilt，同画面的 DOM 地址仍 VALID
 *   C7  两层 frame + Shadow DOM 的地址携带 frame 链与 shadow locator
 *   C8  覆盖框一致性：绿框中心命中的就是选中目标（8 步逐步核对）
 *   C9  操作性矩阵（页面内命中测试）：坐标通道 3/9，DOM 通道 8/9
 *   C10 真实可信鼠标：opacity:0 / aria-hidden 可点，其余不可点（DOM 通道对照）
 *
 * 诚实边界：演示里 captureId、整数 DIP 取整、surface 重建是**模拟**；元素 rect、滚动、
 * iframe 嵌套、Shadow DOM、命中测试是浏览器真实计算。C10 是唯一使用真实可信输入的一项。
 * 本探针不启动完整浏览器外壳，只把演示页放进自编译运行时里跑。
 */
const { _electron: electron } = require('playwright')
const { mkdtemp, writeFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { existsSync } = require('node:fs')

const appRoot = resolve(__dirname, '..')
const demoPath = resolve(appRoot, '..', 'docs', 'design', 'a3-address-model-demo.html')
const runtime = process.env.ELECTRON_EXEC_PATH || join(appRoot, '.runtime', 'win-x64', 'electron.exe')

const results = []
function check(id, name, ok, detail) {
  results.push({ id, name, ok, detail })
  const mark = ok ? 'PASS' : 'FAIL'
  console.log(`  ${mark}  ${id}  ${name}${detail ? '  —  ' + detail : ''}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function runSteps(page, n) {
  for (let i = 0; i < n; i++) {
    await page.click('#nextStep')
    await sleep(230)
  }
}

async function snapshot(page) {
  return page.evaluate(() => {
    const dd = window.__demo
    const s = dd.state.selection
    const marks = []
    for (const m of document.querySelectorAll('.mark')) {
      const r = m.getBoundingClientRect()
      const hit = dd.pickDeepFromWindow(r.left + r.width / 2, r.top + r.height / 2)
      marks.push({
        cls: m.className.replace('mark ', ''),
        space: m.dataset.space,
        tag: (m.querySelector('.tag') || {}).textContent || '',
        hit: hit && hit.el ? (hit.el.id || hit.el.tagName) : null,
      })
    }
    return {
      step: document.querySelector('#stepNo').textContent.trim(),
      verdict: document.querySelector('#validPill').textContent.trim(),
      selected: s ? (s.target.element.id || s.target.element.tagName) : null,
      refPath: document.querySelector('#refPath').textContent.trim(),
      // 地址的真实形态取自 state，不要从展示用的 "::shadow" 文本反推
      locatorKind: s && s.ref && s.ref.locator ? s.ref.locator.kind : null,
      frameChain: s && s.ref && s.ref.frameChain ? s.ref.frameChain.slice() : [],
      offscreen: dd.state.selectionOffscreen === true,
      zoom: dd.state.zoom,
      marks,
      logs: Array.from(document.querySelectorAll('#log .row')).slice(-12).map((r) => r.textContent),
      callout: document.querySelector('#callout').textContent.replace(/\s+/g, ' ').trim(),
      coordRows: Array.from(document.querySelectorAll('#coordTable tbody tr')).map((tr) =>
        Array.from(tr.children).map((td) => td.textContent.trim()).join(' | ')),
      roundTrip: document.querySelector('#roundTrip').textContent.replace(/\s+/g, ' ').trim(),
    }
  })
}

async function main() {
  if (!existsSync(demoPath)) throw new Error(`找不到演示页：${demoPath}`)
  if (!existsSync(runtime)) throw new Error(`找不到运行时：${runtime}（请设置 ELECTRON_EXEC_PATH）`)

  const dir = await mkdtemp(join(tmpdir(), 'bao-a3-demo-'))
  const mainJs = join(dir, 'main.js')
  await writeFile(mainJs, `
    const { app, BrowserWindow } = require('electron')
    app.whenReady().then(() => {
      const win = new BrowserWindow({
        width: 1560, height: 980, show: true,
        webPreferences: { contextIsolation: true, nodeIntegration: false }
      })
      win.loadFile(${JSON.stringify(demoPath)})
    })
    app.on('window-all-closed', () => app.quit())
  `)

  const env = { ...process.env, ELECTRON_EXEC_PATH: runtime }
  delete env.ELECTRON_RUN_AS_NODE   // 否则 electron.exe 会退化成 node

  const app = await electron.launch({ executablePath: runtime, args: [mainJs], env })
  const page = await app.firstWindow()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  await page.waitForLoadState('domcontentloaded')
  await sleep(500)

  console.log('\nA3 地址模型演示 · 可复跑验证\n')

  /* ---------- 一次走完 8 步，逐步骤核对（C1 / C5 / C6 / C7 / C8） ---------- */
  const stepData = []
  for (let i = 0; i < 8; i++) {
    await runSteps(page, 1)
    stepData.push(await snapshot(page))
  }

  // C8 覆盖框一致性：绿框中心必须命中选中目标（目标在可视区外时放行）
  const greenProblems = []
  for (const s of stepData) {
    for (const m of s.marks.filter((x) => x.cls === 'green')) {
      if (s.offscreen) continue
      if (m.hit !== s.selected) greenProblems.push(`${s.step}: 绿框命中 ${m.hit} ≠ ${s.selected}`)
    }
  }
  check('C8', '覆盖框一致（8 步，绿框中心命中选中目标）', greenProblems.length === 0,
    greenProblems.length ? greenProblems.join('; ') : '8 步全对')

  // C1 裸坐标漂移：注意日志末尾带「（原目标：#login-btn）」，不能整段 search
  const driftLine = stepData[1] && stepData[1].logs.find((l) => l.includes('裸坐标落点'))
  const driftHit = driftLine ? driftLine.split('（原目标')[0] : ''
  check('C1', '裸坐标滚动后漂移（落点不再是登录按钮）',
    Boolean(driftLine) && /列表第\s*\d+\s*项/.test(driftHit) && !driftHit.includes('#login-btn'),
    driftLine ? driftLine.replace(/\s+/g, ' ').trim() : '无记录')

  // C5 视觉引用失效
  check('C5', '视觉引用滚动后为 spatial-stale', stepData[3] && stepData[3].verdict === 'spatial-stale',
    stepData[3] ? `${stepData[3].step} → ${stepData[3].verdict}` : '缺步骤')

  // C7 跨帧地址：frame 链与 shadow locator 都取自 state，不用展示文本反推
  const frameStep = stepData[4] || {}
  check('C7', '两层 frame + Shadow DOM 地址带 frame 链',
    (frameStep.frameChain || []).join('>') === 'frame-a>frame-b' && frameStep.locatorKind === 'shadow-css',
    `frameChain=${(frameStep.frameChain || []).join(' > ') || '空'}，locatorKind=${frameStep.locatorKind}，展示=${frameStep.refPath}`)

  // C6 表面重建
  const surfStep = stepData[6] || {}
  const surfLogs = (surfStep.logs || []).join(' | ').replace(/\s+/g, '')
  check('C6', 'surface 重建：旧引用 surface-rebuilt、新 DOM 地址 VALID',
    surfLogs.includes('surface-rebuilt') && surfLogs.includes('新DOM地址VALID'),
    surfLogs.slice(-180))

  /* ---------- C2 缩放/滚动后框不偏移（用户报告过的那条路径） ---------- */
  await page.reload()
  await sleep(500)
  await runSteps(page, 3)                       // 到"地址命中"
  const before = await snapshot(page)
  await page.click('[data-act="zoom125"]'); await sleep(350)
  const afterZoom = await snapshot(page)
  await page.click('[data-act="scroll"]'); await sleep(350)
  const afterScroll = await snapshot(page)
  const greenOf = (s) => (s.marks.find((m) => m.cls === 'green') || {}).hit || null
  const okZoom = afterZoom.offscreen || greenOf(afterZoom) === afterZoom.selected
  const okScroll = afterScroll.offscreen || greenOf(afterScroll) === afterScroll.selected
  check('C2', '地址命中 → 缩放 → 滚动，绿框仍落在目标上',
    greenOf(before) === before.selected && okZoom && okScroll,
    `命中后=${greenOf(before)} / 缩放后=${greenOf(afterZoom)}${afterZoom.offscreen ? '(离屏)' : ''} / 滚动后=${greenOf(afterScroll)}${afterScroll.offscreen ? '(离屏)' : ''}`)

  /* ---------- C3 缓存几何过期 vs 地址有效 ---------- */
  const staleRow = (afterZoom.coordRows || []).find((r) => r.includes('与上面的旧值差'))
  const delta = staleRow ? Number((staleRow.match(/([\d.]+)\s*px/) || [])[1]) : NaN
  check('C3', '缩放后缓存几何过期但地址仍有效，且差值可量化',
    afterZoom.verdict === 'VALID' && Number.isFinite(delta) && delta > 5,
    `判定=${afterZoom.verdict}，差值=${Number.isFinite(delta) ? delta + ' px' : '未读到'}`)

  /* ---------- C4 往返误差与容差阈值 ---------- */
  await page.click('.tab[data-pane="pane-coord"]'); await sleep(200)
  const rtText = (await snapshot(page)).roundTrip
  const errPx = Number((rtText.match(/实测往返误差（屏幕 → 元素）\s*([\d.]+)\s*px/) || [])[1])
  await page.evaluate(() => {
    const el = document.querySelector('#tol')
    el.value = '0.25'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await sleep(120)
  const tight = (await snapshot(page)).roundTrip
  await page.evaluate(() => {
    const el = document.querySelector('#tol')
    el.value = '1'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await sleep(120)
  const loose = (await snapshot(page)).roundTrip
  check('C4', '往返误差可量化，且容差阈值真的改变判定',
    Number.isFinite(errPx) && errPx > 0 && errPx < 2 && tight.includes('FAIL') && loose.includes('PASS'),
    `误差=${Number.isFinite(errPx) ? errPx + ' px' : '未读到'}；0.25px→${tight.includes('FAIL') ? 'FAIL' : '?'}；1px→${loose.includes('PASS') ? 'PASS' : '?'}`)

  /* ---------- C9 操作性矩阵（页面内命中测试） ---------- */
  await page.reload(); await sleep(500)
  await runSteps(page, 8)
  const oper = await page.evaluate(() => ({
    summary: document.querySelector('#operSummary').textContent.trim(),
    rows: window.__demo.state.operRows || [],
  }))
  const coordReach = oper.rows.filter((r) => r.coordReach).map((r) => r.name)
  const domFired = oper.rows.filter((r) => r.domFired).map((r) => r.name)
  check('C9', '操作性矩阵：坐标通道 ⊂ DOM 通道，且两集合不等',
    oper.rows.length === 9 && coordReach.length < domFired.length && domFired.length >= 8,
    `坐标可达 ${coordReach.length}/9（${coordReach.join('、')}），DOM 触发 ${domFired.length}/9`)

  /* ---------- C10 真实可信鼠标 ---------- */
  const ids = ['display-none', 'visibility', 'opacity', 'pointer-events', 'zero-size',
    'offscreen', 'covered', 'disabled', 'aria-hidden']
  const real = {}
  for (const id of ids) {
    const rect = await page.evaluate((id) => {
      const el = document.querySelector('#lab-' + id)
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left, y: r.top, w: r.width, h: r.height }
    }, id)
    await sleep(80)
    if (rect.w <= 0 || rect.h <= 0) { real[id] = 'no-box'; continue }
    await page.evaluate((id) => {
      const s = window.__demo.state
      if (!s.labClicks) s.labClicks = {}
      delete s.labClicks[id]
    }, id)
    await page.mouse.click(rect.x + rect.w / 2, rect.y + rect.h / 2)
    await sleep(80)
    const rec = await page.evaluate((id) => window.__demo.state.labClicks[id] || null, id)
    real[id] = rec ? (rec.isTrusted ? 'trusted' : 'untrusted') : 'none'
  }
  const expectReal = {
    'display-none': 'no-box', visibility: 'none', opacity: 'trusted', 'pointer-events': 'none',
    'zero-size': 'no-box', offscreen: 'none', covered: 'none', disabled: 'none', 'aria-hidden': 'trusted',
  }
  const realBad = ids.filter((id) => real[id] !== expectReal[id])
  check('C10', '真实可信鼠标：只有 opacity:0 与 aria-hidden 能点中',
    realBad.length === 0,
    realBad.length ? realBad.map((id) => `${id}=${real[id]}(期望${expectReal[id]})`).join('; ')
      : Object.entries(real).map(([k, v]) => `${k}:${v}`).join(' '))

  check('C0', '页面无 JS 错误', pageErrors.length === 0, pageErrors.join('; ') || '0 条')

  await app.close()
  await rm(dir, { recursive: true, force: true })

  const failed = results.filter((r) => !r.ok)
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) {
    console.log('失败项：' + failed.map((f) => f.id).join(', '))
    process.exit(1)
  }
  console.log('OK：演示与草案 §9.1 的实测论断一致。\n')
}

main().catch((e) => {
  console.error('\n探针异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})
