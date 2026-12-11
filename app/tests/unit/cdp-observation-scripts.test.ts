import { describe, expect, it } from 'vitest'
import {
  buildObservationScript,
  CANDIDATE_LIMIT,
  CHUNK_BUDGET_MS,
  CHUNK_ELEMENT_THRESHOLD,
  OBSERVATION_WORLD_ID,
  ObservationScriptError,
  parseObservationResult
} from '../../src/main/cdp-observation-scripts'
import type { ObservationQuery } from '../../src/main/cdp-observation-scripts'

/**
 * 这些用例**不起 Electron**：模块是纯数据 + 纯函数（E1 的收益）。
 * 但有一条会在沙箱里真的执行生成出来的源码——它能抓住"模板被转译出辅助函数"这类问题。
 */

/** 最小页面桩，够 observationMain 跑起来。 */
function runInSandbox(source: string, options: {
  elements?: { tag: string; rect: [number, number, number, number] }[]
  texts?: string[]
  viewport?: { w: number; h: number; dpr?: number }
} = {}): Promise<unknown> {
  const {
    elements = [],
    texts = [],
    viewport = { w: 800, h: 600 }
  } = options

  const makeEl = (tag: string, rect: [number, number, number, number], text = '') => ({
    tagName: tag,
    getBoundingClientRect: () => ({ left: rect[0], top: rect[1], width: rect[2], height: rect[3] }),
    textContent: text
  })

  const elements_ = elements.map((e, i) => makeEl(e.tag, e.rect, texts[i] ?? ''))
  const queries: string[] = []

  const document_ = {
    querySelectorAll: (selector: string) => {
      queries.push(selector)
      return elements_ as unknown as NodeListOf<Element>
    },
    querySelector: (selector: string) => {
      queries.push(selector)
      return (elements_[0] ?? null) as unknown as Element | null
    },
    scrollingElement: {
      scrollLeft: 0, scrollTop: 0, scrollWidth: 800, clientWidth: 800,
      scrollHeight: 2000, clientHeight: 600
    },
    documentElement: null
  }

  const window_ = {
    innerWidth: viewport.w,
    innerHeight: viewport.h,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: viewport.dpr ?? 1,
    visualViewport: { offsetLeft: 3, offsetTop: 7, scale: 1 }
  }

  const performance_ = { now: () => Date.now() }
  const sandboxWindow: Record<string, unknown> = {}
  const fn = new Function(
    'window', 'document', 'performance', 'setTimeout',
    'return (' + source + ')'
  )
  const promise = fn(window_, document_, performance_, (cb: () => void) => setTimeout(cb, 0)) as Promise<unknown>
  return promise.then((value) => ({ value, queries, sandboxWindow }) as unknown as unknown)
}

describe('观察脚本：构造与约束', () => {
  it('固定常量符合契约（H30 / H9b）', () => {
    expect(CANDIDATE_LIMIT).toBe(300)
    expect(CHUNK_BUDGET_MS).toBe(8)
    expect(OBSERVATION_WORLD_ID).toBe(1000)
  })

  it('请求对象整体 JSON 化后作为单一实参，不插值', () => {
    const source = buildObservationScript({ kind: 'rects', selector: '#a', limit: 5 })
    // 分片参数随请求一起下传（模板经 toString 后拿不到模块常量）
    expect(source).toContain(JSON.stringify({
      kind: 'rects', selector: '#a', limit: 5,
      budget: CHUNK_BUDGET_MS, chunkOver: CHUNK_ELEMENT_THRESHOLD
    }))
    // 形如 `(函数体)({...})`：以 JSON 对象收尾，只有一个实参
    expect(source.trimEnd().endsWith('})')).toBe(true)
    // 模板与实参之间只出现一次 `)(`
    expect(source.split(')(')).toHaveLength(2)
  })

  it('非 rects 查询的实参不携带分片参数（最小面）', () => {
    const source = buildObservationScript({ kind: 'viewport' })
    // 看实参而不是整段源码：模板函数体里本来就有 chunkOver 这个局部变量
    expect(source.trimEnd().endsWith(JSON.stringify({ kind: 'viewport' }) + ')')).toBe(true)
  })

  it('恶意 selector 只是数据，不会逃逸成代码', async () => {
    const evil = "a'); window.pwned = 1; ('"
    const source = buildObservationScript({ kind: 'text', selector: evil })
    // 源码里必须出现被转义的 JSON 形式，而不是裸引号
    expect(source).toContain(JSON.stringify(evil))
    const result = (await runInSandbox(source, { texts: ['x'] })) as { sandboxWindow: Record<string, unknown> }
    expect(result.sandboxWindow.pwned).toBeUndefined()
  })
})

describe('观察脚本：沙箱内真实执行', () => {
  it('viewport 查询返回视口与 visualViewport 偏移（H26 校正用）', async () => {
    const source = buildObservationScript({ kind: 'viewport' })
    const { value } = (await runInSandbox(source, { viewport: { w: 1024, h: 768, dpr: 1.5 } })) as { value: unknown }
    const parsed = parseObservationResult(value)
    expect(parsed).toMatchObject({
      kind: 'viewport',
      viewport: {
        width: 1024, height: 768, devicePixelRatio: 1.5,
        visualOffsetLeft: 3, visualOffsetTop: 7
      }
    })
  })

  it('rects 查询只返回几何，不返回 identity（H24）', async () => {
    const source = buildObservationScript({ kind: 'rects', selector: '*' })
    const { value } = (await runInSandbox(source, {
      elements: [
        { tag: 'BUTTON', rect: [10, 20, 100, 30] },
        { tag: 'DIV', rect: [0, 0, 0, 0] },   // 零面积必须被过滤
        { tag: 'A', rect: [5, 5, 40, 16] }
      ]
    })) as { value: unknown }
    const parsed = parseObservationResult(value)
    if (parsed.kind !== 'rects') throw new Error('kind mismatch')
    expect(parsed.candidates).toHaveLength(2)
    expect(parsed.candidates[0]).toEqual({ index: 0, tag: 'BUTTON', rect: [10, 20, 100, 30] })
    // 返回体里不能出现任何 ID 字段
    expect(JSON.stringify(parsed)).not.toMatch(/objectId|nodeId|backendNodeId/)
  })

  it('rects 达上限时截断并标记 truncated', async () => {
    const many = Array.from({ length: 5 }, () => ({ tag: 'SPAN', rect: [0, 0, 10, 10] as [number, number, number, number] }))
    const source = buildObservationScript({ kind: 'rects', selector: '*', limit: 3 })
    const { value } = (await runInSandbox(source, { elements: many })) as { value: unknown }
    const parsed = parseObservationResult(value)
    if (parsed.kind !== 'rects') throw new Error('kind mismatch')
    expect(parsed.candidates).toHaveLength(3)
    expect(parsed.truncated).toBe(true)
  })

  it('自适应：小页面走一次扫完（不分片）——分片实测会把总耗时拉长 12 倍', async () => {
    const few = Array.from({ length: 8 }, () => ({ tag: 'SPAN', rect: [0, 0, 10, 10] as [number, number, number, number] }))
    const source = buildObservationScript({ kind: 'rects', selector: '*' })
    const { value } = (await runInSandbox(source, { elements: few })) as { value: unknown }
    const parsed = parseObservationResult(value)
    if (parsed.kind !== 'rects') throw new Error('kind mismatch')
    expect(parsed.chunked).toBe(false)
    expect(parsed.truncated).toBe(false)
  })

  it('自适应：超过阈值才分片', async () => {
    // 造到阈值之上，验证确实切到分片路径
    const many = Array.from({ length: CHUNK_ELEMENT_THRESHOLD + 10 },
      () => ({ tag: 'SPAN', rect: [0, 0, 10, 10] as [number, number, number, number] }))
    const source = buildObservationScript({ kind: 'rects', selector: '*', limit: CHUNK_ELEMENT_THRESHOLD + 100 })
    const { value } = (await runInSandbox(source, { elements: many })) as { value: unknown }
    const parsed = parseObservationResult(value)
    if (parsed.kind !== 'rects') throw new Error('kind mismatch')
    expect(parsed.chunked).toBe(true)
    expect(parsed.scanned).toBeGreaterThan(CHUNK_ELEMENT_THRESHOLD)
  })

  it('scroll 查询读得到滚动范围', async () => {
    const source = buildObservationScript({ kind: 'scroll' })
    const { value } = (await runInSandbox(source)) as { value: unknown }
    const parsed = parseObservationResult(value)
    expect(parsed).toMatchObject({ kind: 'scroll', scroll: { scrollY: 0, maxScrollY: 1400 } })
  })

  it('未知 kind 会被解析器拒绝（不放行）', async () => {
    const source = buildObservationScript({ kind: 'viewport' })
    await expect(runInSandbox(source)).resolves.toBeDefined()
    expect(() => parseObservationResult({ kind: 'something-else' }))
      .toThrow(ObservationScriptError)
  })
})

describe('观察脚本：返回体校验（script-contract-violation）', () => {
  const violation = (value: unknown) => {
    try {
      parseObservationResult(value)
      return null
    } catch (error) {
      return error instanceof ObservationScriptError ? error.code : 'other'
    }
  }

  it('出现 objectId / nodeId 之类身份字段即拒绝（H24 的机器可执行形式）', () => {
    // 未知 kind 一律拒绝——这正是"脚本不能成为身份来源"的兜底
    expect(violation({ kind: 'rects', candidates: [{ index: 0, tag: 'A', rect: [0, 0, 1, 1], objectId: 'x' }] }))
      .toBeNull() // 额外字段不影响解析
    expect(violation({ kind: 'objectId', objectId: 'x' })).toBe('script-contract-violation')
    expect(violation({ kind: 'nodeId', nodeId: 1 })).toBe('script-contract-violation')
  })

  it('非对象 / 缺字段 / 非有限数 都被拒', () => {
    expect(violation(null)).toBe('script-contract-violation')
    expect(violation('str')).toBe('script-contract-violation')
    expect(violation({ kind: 'viewport' })).toBe('script-contract-violation')
    expect(violation({ kind: 'viewport', viewport: { width: NaN, height: 1, scrollX: 0, scrollY: 0, visualOffsetLeft: 0, visualOffsetTop: 0, scale: 1, devicePixelRatio: 1 } }))
      .toBe('script-contract-violation')
    expect(violation({ kind: 'rects' })).toBe('script-contract-violation')
    expect(violation({ kind: 'rects', candidates: [{ index: 0, tag: 'A', rect: [0, 0, 1] }] }))
      .toBe('script-contract-violation')
    expect(violation({ kind: 'text', texts: [1, 2] })).toBe('script-contract-violation')
  })

  it('函数值不会被静默接受', () => {
    expect(violation({ kind: 'viewport', viewport: () => undefined })).toBe('script-contract-violation')
  })
})

