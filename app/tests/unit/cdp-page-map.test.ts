import { describe, expect, it } from 'vitest'
import { assemblePageMap, pageMapTargetKey, planProbes, toDsl } from '../../src/main/cdp-page-map'
import type { MapCandidate, ProbePlan, ProbeResolution, TargetGeometry } from '../../src/main/cdp-page-map'
import type { ViewportInfo } from '../../src/main/cdp-observation-scripts'

/**
 * Page Map 组装。纯逻辑，不起 Electron。
 * 用例里的数字来自实测：折叠比 0.143（7 个候选 → 1 个目标）。
 */

const viewport = (over: Partial<ViewportInfo> = {}): ViewportInfo => ({
  width: 1000,
  height: 700,
  scrollX: 0,
  scrollY: 0,
  visualOffsetLeft: 0,
  visualOffsetTop: 0,
  scale: 1,
  devicePixelRatio: 1,
  ...over
})

const candidate = (index: number, rect: [number, number, number, number], tag = 'DIV'): MapCandidate =>
  ({ index, tag, rect })

describe('探测点规划（H26）', () => {
  it('视口内元素取自己的中心', () => {
    const [plan] = planProbes([candidate(0, [100, 200, 80, 40])], viewport())
    expect(plan).toMatchObject({ outcome: 'planned', point: { x: 140, y: 220 } })
  })

  it('零面积判 not-rendered（display:none / 0×0）', () => {
    const plans = planProbes(
      [candidate(0, [10, 10, 0, 40]), candidate(1, [10, 10, 40, 0])],
      viewport()
    )
    expect(plans.map((p) => p.outcome)).toEqual(['not-rendered', 'not-rendered'])
  })

  it('完全在视口外判 out-of-viewport，不合并成 not-found', () => {
    const [plan] = planProbes([candidate(0, [2000, 2000, 50, 50])], viewport())
    expect(plan).toEqual({ index: 0, outcome: 'out-of-viewport' })
  })

  it('部分出视口时取**交集**的中心，不是元素自己的中心', () => {
    // 元素从 x=900 到 x=1100，视口宽 1000 ⇒ 交集 x∈[900,1000]，中心 950
    // 元素自己的中心是 1000 —— 那已经在视口边缘外，实测会 No node found
    const [plan] = planProbes([candidate(0, [900, 100, 200, 40])], viewport())
    expect(plan).toMatchObject({ outcome: 'planned', point: { x: 950, y: 120 } })
  })

  it('按 visualViewport 偏移校正可见区（pinch / 视觉视口偏移）', () => {
    // 可见区右移 300 之后，原本 x=100 的元素已在可见区左侧外
    const shifted = viewport({ visualOffsetLeft: 300 })
    const [plan] = planProbes([candidate(0, [100, 100, 100, 40])], shifted)
    expect(plan).toEqual({ index: 0, outcome: 'out-of-viewport' })

    // 而 x=350 的元素在可见区内，中心按 350..450 算
    const [inside] = planProbes([candidate(0, [350, 100, 100, 40])], shifted)
    expect(inside).toMatchObject({ outcome: 'planned', point: { x: 400, y: 120 } })
  })

  it('坐标取整（getNodeForLocation 只吃整数，±0.5 px 量化）', () => {
    const [plan] = planProbes([candidate(0, [10.4, 20.6, 81.2, 40.8])], viewport())
    if (plan.outcome !== 'planned') throw new Error('应当 planned')
    expect(Number.isInteger(plan.point.x)).toBe(true)
    expect(Number.isInteger(plan.point.y)).toBe(true)
    expect(plan.point.x).toBe(51)   // round(10.4 + 81.2/2) = round(51.0)
    expect(plan.point.y).toBe(41)   // round(20.6 + 40.8/2) = round(41.0)
  })
})

describe('组装与去重（H28 / H30）', () => {
  const plan = (index: number, rect: [number, number, number, number]): ProbePlan =>
    ({ index, outcome: 'planned', point: { x: rect[0], y: rect[1] }, rect })

  const hit = (index: number, target: number, over: Partial<ProbeResolution> = {}): ProbeResolution => ({
    index, hit: true, target, role: 'button', name: '确定', ...over
  } as ProbeResolution)

  it('H28：同一按钮内的多个候选折叠成一个目标', () => {
    // 实测：7 个内联子元素 → 1 个目标（backendNodeId 14）
    const plans = Array.from({ length: 7 }, (_, i) => plan(i, [100 + i * 5, 200, 20, 20]))
    const resolutions = Array.from({ length: 7 }, (_, i) => hit(i, 14))
    const map = assemblePageMap(plans, resolutions)
    expect(map.entries).toHaveLength(1)
    expect(map.entries[0].collapsedFrom).toBe(7)
    expect(map.collapsed).toBe(6)
    expect(map.warnings.some((w) => w.startsWith('collapsed:'))).toBe(true)
  })

  it('不同目标各自成条', () => {
    const plans = [plan(0, [0, 0, 10, 10]), plan(1, [0, 100, 10, 10])]
    const map = assemblePageMap(plans, [hit(0, 11), hit(1, 22)])
    expect(map.entries.map((e) => e.target).sort()).toEqual([11, 22])
  })

  it('顺序确定化：先上后下、再左后右，最后按身份兜底', () => {
    const plans = [
      plan(0, [500, 100, 10, 10]),
      plan(1, [100, 100, 10, 10]),
      plan(2, [100, 50, 10, 10])
    ]
    const map = assemblePageMap(plans, [hit(0, 30), hit(1, 20), hit(2, 10)])
    expect(map.entries.map((e) => e.target)).toEqual([10, 20, 30])
  })

  it('同样输入必须产出同样顺序（可重放）', () => {
    const build = () => {
      const plans = [plan(0, [10, 300, 5, 5]), plan(1, [10, 100, 5, 5]), plan(2, [10, 200, 5, 5])]
      return assemblePageMap(plans, [hit(0, 3), hit(1, 1), hit(2, 2)]).entries.map((e) => e.target)
    }
    expect(build()).toEqual(build())
  })

  it('H30：超上限截断并进 warnings', () => {
    const plans = Array.from({ length: 5 }, (_, i) => plan(i, [0, i * 10, 5, 5]))
    const map = assemblePageMap(plans, plans.map((_, i) => hit(i, 100 + i)), { limit: 3 })
    expect(map.entries).toHaveLength(3)
    expect(map.warnings.some((w) => w.startsWith('targets-truncated:'))).toBe(true)
  })

  it('四类丢弃分开计数（H26 / H32 不得合并）', () => {
    const plans: ProbePlan[] = [
      { index: 0, outcome: 'not-rendered' },
      { index: 1, outcome: 'out-of-viewport' },
      plan(2, [0, 0, 5, 5]),   // 命中测试失败
      plan(3, [0, 10, 5, 5]),  // AX 截断
      plan(4, [0, 20, 5, 5])   // 正常
    ]
    const resolutions: ProbeResolution[] = [
      { index: 2, hit: false },
      hit(3, 77, { truncated: true } as Partial<ProbeResolution>),
      hit(4, 88)
    ]
    const map = assemblePageMap(plans, resolutions)
    expect(map.dropped).toEqual({ notRendered: 1, outOfViewport: 1, probeFailed: 1, axTruncated: 1, nonInteractiveRoot: 0 })
    expect(map.entries.map((e) => e.target)).toEqual([88])
  })

  it('H27：回退到命中项本身时保留 non-interactive 标记', () => {
    const plans = [plan(0, [0, 0, 5, 5])]
    const map = assemblePageMap(plans, [hit(0, 5, { fallback: 'non-interactive' } as Partial<ProbeResolution>)])
    expect(map.entries[0].fallback).toBe('non-interactive')
  })

  it('H24：目标几何取自**目标自己**，不是候选的框', () => {
    // 候选是按钮内某个 span 的框，目标的框是整颗按钮
    const plans = [plan(0, [120, 340, 30, 20])]
    const targetGeometry = new Map<string, TargetGeometry>([[pageMapTargetKey(226), { rect: [100, 330, 80, 40] }]])
    const map = assemblePageMap(plans, [hit(0, 226)], { targetGeometry })
    expect(map.entries[0].rect.values).toEqual([100, 330, 80, 40])
  })

  it('H24：拿不到目标几何时退回候选框，不丢条目', () => {
    const plans = [plan(0, [120, 340, 30, 20])]
    const map = assemblePageMap(plans, [hit(0, 226, { matchedCandidate: true })])
    expect(map.entries[0].rect.values).toEqual([120, 340, 30, 20])
  })

  it('保留不同帧的同号目标，各自使用解析后目标的几何', () => {
    const plans: ProbePlan[] = [
      plan(0, [0, 0, 5, 5]),
      { index: 1, outcome: 'planned', point: { x: 12, y: 12 }, rect: [10, 10, 5, 5], frameId: 'oopif' }
    ]
    const targetGeometry = new Map<string, TargetGeometry>([
      [pageMapTargetKey(7), { rect: [0, 0, 20, 20] }],
      [pageMapTargetKey(7, 'oopif'), { rect: [5, 5, 30, 30], topRect: [100, 200, 30, 30] }]
    ])
    const map = assemblePageMap(plans, [hit(0, 7), hit(1, 7, { matchedCandidate: false })], { targetGeometry })
    expect(map.collapsed).toBe(0)
    expect(map.entries.map(({ frameId, rect, topRect }) => ({ frameId, space: rect.space, rect: rect.values, topRect: topRect?.values }))).toEqual([
      { frameId: undefined, space: 'top-viewport', rect: [0, 0, 20, 20], topRect: undefined },
      { frameId: 'oopif', space: 'frame-viewport', rect: [5, 5, 30, 30], topRect: [100, 200, 30, 30] }
    ])
    expect(toDsl(map)).toContain('#oopif:7')
    expect(assemblePageMap(plans, [hit(0, 7), hit(1, 7, { matchedCandidate: false })]).entries).toHaveLength(1)
  })

  it('命中落到文档根时不入图，单独计数（否则一条根节点会吞掉几十个候选）', () => {
    // 实测百度首屏：168 个候选里 75 个命中走到 RootWebArea，折叠成 +74 一条
    const plans = Array.from({ length: 5 }, (_, i) => plan(i, [0, i * 10, 5, 5]))
    const map = assemblePageMap(plans, plans.map((_, i) => hit(i, 1, { role: 'RootWebArea', name: '页面' })))
    expect(map.entries).toHaveLength(0)
    expect(map.dropped.nonInteractiveRoot).toBe(5)
    expect(map.warnings.some((w) => w.startsWith('non-interactive-root:'))).toBe(true)
  })

  it('WebArea（非根文档）同样按根对待', () => {
    const plans = [plan(0, [0, 0, 5, 5])]
    const map = assemblePageMap(plans, [hit(0, 2, { role: 'WebArea' })])
    expect(map.entries).toHaveLength(0)
    expect(map.dropped.nonInteractiveRoot).toBe(1)
  })
})

describe('紧凑 DSL（§5.1）', () => {
  const plan = (index: number, rect: [number, number, number, number]): ProbePlan =>
    ({ index, outcome: 'planned', point: { x: rect[0], y: rect[1] }, rect })

  it('每行含身份、角色、名字、位置尺寸', () => {
    const map = assemblePageMap([plan(0, [120, 340, 80, 28])], [{
      index: 0, hit: true, target: 226, role: 'button', name: '提交'
    }])
    expect(toDsl(map)).toBe('#226 button "提交" 120,340 80x28')
  })

  it('坐标取整——浮点会写出 1084.666748046875 这种，一行白占十几个字节', () => {
    const map = assemblePageMap([plan(0, [1084.666748046875, 0.4, 100.2, 60.7])], [{
      index: 0, hit: true, target: 1, role: 'link', name: 'A'
    }])
    expect(toDsl(map)).toBe('#1 link "A" 1085,0 100x61')
  })

  it('折叠数与回退各自有标记', () => {
    const plans = [plan(0, [0, 0, 5, 5]), plan(1, [1, 0, 5, 5])]
    const map = assemblePageMap(plans, [
      { index: 0, hit: true, target: 9, role: 'button', name: 'A', fallback: 'non-interactive' },
      { index: 1, hit: true, target: 9, role: 'button', name: 'A' }
    ])
    expect(toDsl(map)).toContain('+1')
    expect(toDsl(map)).toContain('~')
  })

  it('名字压平并截断，超长不撑破一行', () => {
    const long = '  很长的名字  '.repeat(20)
    const map = assemblePageMap([plan(0, [0, 0, 5, 5])], [{
      index: 0, hit: true, target: 1, role: 'link', name: long
    }])
    const line = toDsl(map)
    expect(line).not.toContain('\n')
    expect(line).toContain('…')
    expect(line.length).toBeLessThan(120)
  })

  it('300 条目标的 DSL 体积在 KB 量级（对比原始 AXNode JSON 173 KB）', () => {
    const plans = Array.from({ length: 300 }, (_, i) => plan(i, [i % 100 * 10, Math.floor(i / 100) * 40, 80, 30]))
    const map = assemblePageMap(plans, plans.map((_, i) => ({
      index: i, hit: true as const, target: 1000 + i, role: 'button', name: '按钮'
    })))
    const bytes = Buffer.byteLength(toDsl(map), 'utf8')
    expect(map.entries).toHaveLength(300)
    // 目标：每行 30-40 字节
    expect(bytes / 300).toBeLessThan(60)
  })

  it('空地图产出空串，不产出空行', () => {
    expect(toDsl(assemblePageMap([], []))).toBe('')
  })
})


describe('覆盖范围（scope）', () => {
  const plan = (index: number, rect: [number, number, number, number]): ProbePlan =>
    ({ index, outcome: 'planned', point: { x: rect[0], y: rect[1] }, rect })

  it('默认视为只覆盖单文档', () => {
    const map = assemblePageMap([plan(0, [0, 0, 5, 5])], [{ index: 0, hit: true, target: 9, role: 'button', name: 'A' }])
    expect(map.scope).toEqual({ documents: 1, includedDocuments: 1, excludedCandidates: 0 })
  })

  it('有未纳入的子帧候选时，scope 与 warnings 都要说出来', () => {
    const map = assemblePageMap([plan(0, [0, 0, 5, 5])], [{ index: 0, hit: true, target: 9, role: 'button', name: 'A' }], {
      scope: { documents: 2, includedDocuments: 1, excludedCandidates: 7 }
    })
    expect(map.scope).toEqual({ documents: 2, includedDocuments: 1, excludedCandidates: 7 })
    // 消费方必须能判断"这张图不完整"
    expect(map.warnings.some((w) => w.startsWith('subframe-candidates-excluded:'))).toBe(true)
  })

  it('没有子帧时不多发警告', () => {
    const map = assemblePageMap([], [], { scope: { documents: 1, includedDocuments: 1, excludedCandidates: 0 } })
    expect(map.warnings).toHaveLength(0)
  })
})
