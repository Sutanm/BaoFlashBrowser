/**
 * A3 观察链路的**运行时能力**验证（契约 §5.2 / E2 / H9b）。
 *
 * 单测已覆盖 `cdp-observation-scripts.ts` 的构造与校验（含在沙箱里真执行生成的源码）。
 * 这里验的是**只能起真内核才知道**的几条平台事实：
 *
 *  1. `executeJavaScriptInIsolatedWorld` 挂在 **`WebContents`** 上；
 *     **`WebFrameMain` 没有这个方法**（同一接口只出现在 `WebContents` 与渲染侧 `WebFrame`）。
 *     ⇒ 主进程只能对**主帧**做隔离世界执行，子帧另议。
 *  2. isolated world **读不到页面在 main world 设的全局**（E2 的取舍，必须写进事实）。
 *  3. 分片让出确实把长任务切碎，但**代价是把总耗时拉长一个数量级**——
 *     所以策略是自适应的：小页面一次扫完，只有元素数超过阈值才分片。
 *     这个文件同时记录各预算的实测数值，供阈值校准。
 */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { launchApp, page, startFixtureServer } = require('./helpers.cjs')

const WORLD_ID = 1000
const ROWS = 2000
const CANDIDATE_LIMIT = 300
const CHUNK_BUDGET_MS = 8

/** 与 `cdp-observation-scripts.ts` 同形态的最小分片扫描：只验能力，不重复业务逻辑。 */
const chunkedSource = (limit, budget) => `
(async () => {
  const nodes = document.querySelectorAll('*')
  const candidates = []
  let scanned = 0
  let deadline = performance.now() + ${budget}
  for (let i = 0; i < nodes.length; i++) {
    scanned++
    const r = nodes[i].getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      if (candidates.length >= ${limit}) return { candidates, scanned, truncated: true }
      candidates.push({ index: candidates.length, tag: nodes[i].tagName, rect: [r.left, r.top, r.width, r.height] })
    }
    if (performance.now() >= deadline) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      deadline = performance.now() + ${budget}
    }
  }
  return { candidates, scanned, truncated: scanned > candidates.length && candidates.length >= ${limit} }
})()`

/** 对照组：一次性扫完整棵树，不分片。 */
const monolithicSource = `
(() => {
  const all = document.querySelectorAll('*')
  const out = []
  for (let i = 0; i < all.length; i++) {
    const r = all[i].getBoundingClientRect()
    if (r.width) out.push(1)
  }
  return out.length
})()`

const WATCHER = `
(() => {
  window.__gaps = []
  let last = performance.now()
  const tick = (t) => {
    window.__gaps.push(t - last)
    last = t
    if (window.__gaps.length > 3000) window.__gaps.shift()
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  return true
})()`

const READ_GAPS = `(() => { const g = window.__gaps.slice(); window.__gaps = []; return g })()`

const maxGap = (gaps) => (gaps.length === 0 ? 0 : Math.max(...gaps))

test('A3 观察：isolated world 可用、看不清页面全局、分片让出有效', { timeout: 180_000 }, async (context) => {
  const rows = Array.from({ length: ROWS }, (_, i) =>
    `<div><span>行 ${i}</span><a href="#${i}">看</a><button>b${i}</button></div>`).join('')

  const server = await startFixtureServer({
    '/a3obs': page('A3 观察', `<div id="list">${rows}</div>
      <script>window.__pageSecret = 'from-main-world'</script>`)
  })
  const launched = await launchApp()
  const { app, shell } = launched
  context.after(async () => {
    await launched.close()
    await server.close()
  })
  const handle = await app.browserWindow(shell)
  const viewId = await handle.evaluate((win) =>
    win.contentView.children
      .find((child) => child.webContents && child.webContents !== win.webContents).webContents.id)

  await app.evaluate(async ({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    if (!target) throw new Error('页面视图不存在')
    await target.loadURL(payload.url)
  }, { id: viewId, url: server.baseUrl + '/a3obs' })

  await app.evaluate(async ({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const ready = await target.mainFrame.executeJavaScript('document.readyState === "complete" && !!document.getElementById("list")')
      if (ready) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('页面未就绪')
  }, { id: viewId })

  // 注意：WebFrameMain **没有** executeJavaScriptInIsolatedWorld，WebContents 才有。
  // 也就是说主进程只能对**主帧**做隔离世界执行——子帧的路子另说（见契约 §17）。
  const runIsolated = (code) => app.evaluate(({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    if (!target) throw new Error('页面视图不存在')
    return target.executeJavaScriptInIsolatedWorld(payload.worldId, [{ code: payload.code }])
  }, { id: viewId, worldId: WORLD_ID, code })

  const runMain = (code) => app.evaluate(({ webContents }, payload) => {
    const target = webContents.fromId(payload.id)
    if (!target) throw new Error('页面视图不存在')
    return target.mainFrame.executeJavaScript(payload.code)
  }, { id: viewId, code })

  // ---- 1 & 2：isolated world 可用，但看不到 main world 的全局 ----
  const probe = await runIsolated(`(() => ({
    hasDocument: typeof document,
    pageSecret: typeof window.__pageSecret,
    queryable: document.querySelectorAll('div').length
  }))()`)
  assert.equal(probe.hasDocument, 'object', 'isolated world 应当能访问 DOM')
  assert.ok(probe.queryable > 0, 'isolated world 应当能查询元素')
  assert.equal(probe.pageSecret, 'undefined', 'isolated world 不应看到页面在 main world 设的全局')

  // main world 对照：同一个探针能读到页面全局
  const mainProbe = await runMain(`(() => typeof window.__pageSecret)()`)
  assert.equal(mainProbe, 'string', 'main world 能读到页面全局（这正是 isolated 不用它的原因）')

  // ---- 3：分片让出把长任务切碎 ----
  await runMain(WATCHER)
  await new Promise((resolve) => setTimeout(resolve, 400))

  // 场景甲：候选上限生效（300 后提前返回，truncated 为真）
  const capped = await runIsolated(chunkedSource(CANDIDATE_LIMIT, CHUNK_BUDGET_MS))
  assert.equal(capped.candidates.length, CANDIDATE_LIMIT, '候选数必须恰好触到上限')
  assert.equal(capped.truncated, true, '触到上限必须标记 truncated')
  assert.ok(capped.scanned < ROWS * 3, `应当提前返回，实际扫过 ${capped.scanned}`)

  // 场景乙：放宽上限以强制扫完整棵树，量分片让出的效果
  const chunkedStarted = Date.now()
  const chunked = await runIsolated(chunkedSource(100000, CHUNK_BUDGET_MS))
  const chunkedMs = Date.now() - chunkedStarted
  const chunkedMax = maxGap(await runMain(READ_GAPS))

  assert.equal(chunked.truncated, false, '放宽上限后不应截断')
  assert.ok(chunked.scanned > 1000, `应当扫过大量元素，实际 ${chunked.scanned}`)
  assert.ok(chunkedMax < 120, `分片后单次阻塞应远小于 120 ms，实际 ${chunkedMax.toFixed(1)} ms`)

  await new Promise((resolve) => setTimeout(resolve, 200))

  const monolithicStarted = Date.now()
  const monolithicCount = await runMain(monolithicSource)
  const monolithicMs = Date.now() - monolithicStarted
  const monolithicMax = maxGap(await runMain(READ_GAPS))

  // 公平对照：同一个 isolated world 里跑"一次扫完"，排除 world 差异。
  await new Promise((resolve) => setTimeout(resolve, 200))
  await runMain(WATCHER)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const isoOnceStarted = Date.now()
  const isoOnceCount = await runIsolated(monolithicSource)
  const isoOnceMs = Date.now() - isoOnceStarted
  const isoOnceMax = maxGap(await runMain(READ_GAPS))
  assert.equal(isoOnceCount > 1000, true)
  console.log(`[A3] isolated world 一次扫完：${isoOnceMs} ms / 最大 rAF 间隔 ${isoOnceMax.toFixed(1)} ms / 扫过 ${isoOnceCount}`)

  assert.ok(monolithicCount > 1000, `对照组应当也扫到大量元素，实际 ${monolithicCount}`)

  // 判据用**绝对上限**，不拿它和对照组比：rAF 间隔在同一份代码上两次实测会
  // 从 8 ms 跳到 33 ms，比较型断言必然是 flaky 的。
  assert.ok(chunkedMax < 120, `分片后单次阻塞应远小于 120 ms，实际 ${chunkedMax.toFixed(1)} ms`)
  // 对照组只记录不判定：它是否阻塞取决于这一次跑得多快，不作断言。

  // 补一条反向记录：一次扫完在 8000 元素量级本来就便宜（这是自适应阈值的依据）。
  // 若将来有人"顺手"把它改成无条件分片，这条会提醒总耗时被拉长了多少。
  assert.ok(isoOnceMs < chunkedMs / 3,
    `一次扫完应当远快于分片：${isoOnceMs} ms vs ${chunkedMs} ms（差 ${(chunkedMs / Math.max(isoOnceMs, 1)).toFixed(1)} 倍）`)

  // 顺带量一下预算取值的影响（8 ms vs 50 ms）：预算越小越碎，但调度开销越高。
  const budgets = []
  for (const budget of [4, 8, 20, 50]) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    await runMain(WATCHER)
    await new Promise((resolve) => setTimeout(resolve, 250))
    const started = Date.now()
    const result = await runIsolated(chunkedSource(100000, budget))
    const ms = Date.now() - started
    const gap = maxGap(await runMain(READ_GAPS))
    budgets.push({ budget, ms, gap, scanned: result.scanned })
  }

  // 数值记录下来，便于和后端实测对账（不做硬断言：不同机器差异大）
  console.log(`[A3] 候选上限生效：候选 ${capped.candidates.length} / truncated ${capped.truncated} / 扫过 ${capped.scanned}`)
  console.log(`[A3] 一次性整树：${monolithicMs} ms / 最大 rAF 间隔 ${monolithicMax.toFixed(1)} ms / 扫过 ${monolithicCount} 元素`)
  for (const row of budgets) {
    console.log(`[A3] 分片预算 ${String(row.budget).padStart(2)} ms：总耗时 ${String(row.ms).padStart(4)} ms / 最大 rAF 间隔 ${row.gap.toFixed(1).padStart(6)} ms / 扫过 ${row.scanned}`)
  }
})








