import { describe, expect, it, vi } from 'vitest'
import type { CdpChildTarget } from '../../src/main/cdp-hub'
import { observePageMap } from '../../src/main/cdp-observe'
import type { ObservationPort } from '../../src/main/cdp-observe'
import type { ObservationQuery } from '../../src/main/cdp-observation-scripts'

/**
 * 观察编排的接线验证。用假的 `runScript` + 假的 `port`，不起 Electron。
 *
 * A1 之后候选来自**一次 `DOMSnapshot`**（不再是页面脚本扫全部元素），
 * 所以这里的假 port 要能产出合成快照。
 */

const viewportResult = {
  kind: 'viewport',
  viewport: {
    width: 1000, height: 700, scrollX: 0, scrollY: 0,
    visualOffsetLeft: 0, visualOffsetTop: 0, scale: 1, devicePixelRatio: 1
  }
}

/** 合成一份快照：每个元素都标成 isClickable。 */
function makeSnapshot(nodes: { tag: string; rect: [number, number, number, number] }[], dpr = 1) {
  const strings: string[] = []
  const strIndex = (s: string) => {
    const at = strings.indexOf(s)
    if (at >= 0) return at
    strings.push(s)
    return strings.length - 1
  }
  const nodeName: number[] = []
  const backendNodeId: number[] = []
  const parentIndex: number[] = []
  const clickable: number[] = []
  const nodeIndex: number[] = []
  const bounds: number[][] = []
  const paintOrders: number[] = []
  nodes.forEach((n, i) => {
    nodeName.push(strIndex(n.tag))
    backendNodeId.push(100 + i)
    parentIndex.push(-1)
    nodeIndex.push(i)
    bounds.push([n.rect[0] * dpr, n.rect[1] * dpr, n.rect[2] * dpr, n.rect[3] * dpr])
    paintOrders.push(i)
    clickable.push(i)
  })
  return {
    strings,
    documents: [{
      nodes: { nodeName, backendNodeId, parentIndex, isClickable: { index: clickable } },
      layout: { nodeIndex, bounds, paintOrders }
    }]
  }
}

/** 极简 AX 链：`<b>` 命中 → 祖先 `<button>`。 */
const buttonChain = (hitBackend: number, buttonBackend: number) => ({
  nodes: [
    { nodeId: 'b', parentId: 'btn', role: { value: 'none' }, backendDOMNodeId: hitBackend },
    { nodeId: 'btn', parentId: 'root', role: { value: 'button' }, name: { value: '提交' }, backendDOMNodeId: buttonBackend },
    { nodeId: 'root', role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }
  ]
})

function fakePort(handlers: {
  snapshot?: unknown
  hit?: (x: number, y: number) => number | undefined
  ax?: (backend: number) => unknown
  quads?: (backend: number) => unknown
} = {}): ObservationPort & { calls: { method: string; params: Record<string, unknown> }[] } {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  return {
    calls,
    async send<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params })
      if (method === 'DOMSnapshot.captureSnapshot') return (handlers.snapshot ?? makeSnapshot([])) as T
      if (method === 'DOM.getNodeForLocation') {
        const backend = handlers.hit?.(params.x as number, params.y as number)
        return (backend === undefined ? {} : { backendNodeId: backend }) as T
      }
      if (method === 'Accessibility.getAXNodeAndAncestors') {
        return (handlers.ax?.(params.backendNodeId as number) ?? { nodes: [] }) as T
      }
      if (method === 'DOM.getContentQuads') {
        return (handlers.quads?.(params.backendNodeId as number) ?? { quads: [] }) as T
      }
      return {} as T
    },
    async withDomain<T>(_domain: never, run: () => Promise<T>) {
      return run()
    }
  }
}

const queries: ObservationQuery[] = []
const runScriptFrom = (value: (query: ObservationQuery) => unknown) =>
  async (source: string): Promise<unknown> => {
    const json = source.slice(source.lastIndexOf(')(') + 2, -1)
    const query = JSON.parse(json) as ObservationQuery
    queries.push(query)
    return value(query)
  }

const viewportOnly = runScriptFrom(() => viewportResult)

describe('观察编排（A1：候选来自快照）', () => {
  it('先问 viewport，再取快照；配额没满才用脚本补齐', async () => {
    queries.length = 0
    const port = fakePort({ snapshot: makeSnapshot([{ tag: 'BUTTON', rect: [10, 20, 100, 30] }]) })
    const result = await observePageMap({
      runScript: runScriptFrom((query) => (query.kind === 'viewport' ? viewportResult : { kind: 'rects', candidates: [], scanned: 0, truncated: false, chunked: false })),
      port
    })
    // viewport 先问，rects 只在配额没满时作为补充
    expect(queries.map((q) => q.kind)).toEqual(['viewport', 'rects'])
    expect(port.calls.filter((c) => c.method === 'DOMSnapshot.captureSnapshot')).toHaveLength(1)
    expect(result.stats.candidates).toBe(1)
  })

  it('并集：**总是**跑脚本补齐（快照配额满了也要跑）', async () => {
    queries.length = 0
    const many = Array.from({ length: 5 }, (_, i) => ({ tag: 'A', rect: [10, i * 40, 100, 30] as [number, number, number, number] }))
    const port = fakePort({ snapshot: makeSnapshot(many) })
    await observePageMap({
      runScript: runScriptFrom((query) => (query.kind === 'viewport'
        ? viewportResult
        : { kind: 'rects', candidates: [], scanned: 0, truncated: false, chunked: false })),
      port,
      candidateLimit: 3
    })
    // 之前是"配额满就不补"，而 isClickable 会漏 button —— 现在总是补，再由优先级排序截断
    expect(queries.map((q) => q.kind)).toEqual(['viewport', 'rects'])
  })

  it('命中项是文本元素时，沿 AX 祖先链解析到按钮（H24 / H25 / H27）', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([{ tag: 'B', rect: [10, 20, 100, 30] }]),
      hit: () => 11,
      ax: (backend) => buttonChain(backend, 14),
      quads: () => ({ quads: [[10, 20, 110, 20, 110, 50, 10, 50]] })
    })
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.map.entries).toHaveLength(1)
    expect(result.map.entries[0]).toMatchObject({ target: 14, role: 'button', name: '提交' })
    expect(result.dsl).toMatch(/^#14 button "提交" /)
  })

  it('用 getAXNodeAndAncestors：只回节点+祖先链，不再需要 fetchRelatives', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([{ tag: 'B', rect: [10, 20, 100, 30] }]),
      hit: () => 11,
      ax: (backend) => buttonChain(backend, 14)
    })
    await observePageMap({ runScript: viewportOnly, port })
    const axCall = port.calls.find((call) => call.method === 'Accessibility.getAXNodeAndAncestors')
    expect(axCall?.params.fetchRelatives).toBeUndefined()
    expect(axCall?.params.backendNodeId).toBeGreaterThan(0)
  })

  it('H28：同一按钮内的多个候选折叠成一条', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([
        { tag: 'SPAN', rect: [10, 20, 30, 30] },
        { tag: 'B', rect: [40, 20, 30, 30] },
        { tag: 'I', rect: [70, 20, 30, 30] }
      ]),
      hit: () => 11,
      ax: (backend) => buttonChain(backend, 14),
      quads: () => ({ quads: [[10, 20, 100, 20, 100, 50, 10, 50]] })
    })
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.map.entries).toHaveLength(1)
    expect(result.map.entries[0].collapsedFrom).toBe(3)
    expect(result.stats).toMatchObject({ candidates: 3, targets: 1 })
  })

  it('快照里视口外的候选不会进入探测', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([
        { tag: 'DIV', rect: [10, 20, 30, 30] },
        { tag: 'DIV', rect: [5000, 5000, 30, 30] }
      ]),
      hit: () => 11,
      ax: (backend) => buttonChain(backend, 14)
    })
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.stats.candidates).toBe(1)
    // 默认 probe 模式：候选来自快照，但解析仍走命中测试
    expect(port.calls.filter((call) => call.method === 'DOM.getNodeForLocation')).toHaveLength(1)
  })

  it('命中测试拿不到节点时记 probe-failed，不与其它失效合并', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([{ tag: 'DIV', rect: [10, 20, 30, 30] }]),
      hit: () => undefined
    })
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.map.dropped.probeFailed).toBe(1)
    expect(result.map.dropped.notRendered).toBe(0)
    expect(result.map.dropped.outOfViewport).toBe(0)
    expect(result.map.entries).toHaveLength(0)
  })

  it('命中测试抛错也只是 probe-failed，不中断整轮观察', async () => {
    const port = fakePort()
    port.send = vi.fn(async (method: string) => {
      if (method === 'DOMSnapshot.captureSnapshot') {
        return makeSnapshot([
          { tag: 'DIV', rect: [10, 20, 30, 30] },
          { tag: 'DIV', rect: [50, 20, 30, 30] }
        ])
      }
      if (method === 'DOM.getNodeForLocation') throw new Error('No node found at given location')
      return {}
    }) as never
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.map.dropped.probeFailed).toBe(2)
  })

  it('AX 链被截断时记 ax-truncated，不当成 non-interactive（H32）', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([{ tag: 'DIV', rect: [10, 20, 30, 30] }]),
      hit: () => 11,
      ax: (backend) => ({ nodes: [{ nodeId: 'b', parentId: 'missing', role: { value: 'none' }, backendDOMNodeId: backend }] })
    })
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.map.dropped.axTruncated).toBe(1)
    expect(result.map.entries).toHaveLength(0)
  })

  it('子帧观察把 target 透传给每个 CDP 调用', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([{ tag: 'DIV', rect: [10, 20, 30, 30] }]),
      hit: () => 11,
      ax: (backend) => buttonChain(backend, 14)
    })
    const target = { sessionId: 'child', targetId: 'T1', generation: 1, attachmentId: 'T1#1', type: 'iframe' } as CdpChildTarget
    const seen: unknown[] = []
    const original = port.send.bind(port)
    port.send = (async (method: string, params: Record<string, unknown>, options?: { target?: CdpChildTarget }) => {
      if (method !== 'DOMSnapshot.captureSnapshot') seen.push(options?.target)
      return original(method, params, options)
    }) as never
    await observePageMap({ runScript: viewportOnly, port, target })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((value) => value === target)).toBe(true)
  })

  it('快照里没有可点元素时产出空地图，不报错', async () => {
    const port = fakePort({ snapshot: makeSnapshot([]) })
    const result = await observePageMap({ runScript: viewportOnly, port })
    expect(result.map.entries).toHaveLength(0)
    expect(result.dsl).toBe('')
    expect(result.stats.candidates).toBe(0)
  })

  /**
   * 这一步的核心收益：**省掉 RPC 次数**。
   *
   * 改前每个候选要 1 次 `getNodeForLocation` + 1 次 `getPartialAXTree`，
   * 每个目标再 1 次 `getContentQuads`。改后只用快照给的身份直接取 AX，
   * 目标几何也从同一份快照里查。
   */
  it('snapshot 模式：不发命中测试、不发 getContentQuads，只发 AX', async () => {
    const nodes = [
      { tag: 'BUTTON', rect: [10, 20, 100, 30] as [number, number, number, number] },
      { tag: 'A', rect: [10, 70, 100, 20] as [number, number, number, number] }
    ]
    const snapshot = makeSnapshot(nodes)
    // 让 AX 链把每个候选解析成自己（交互型），目标几何全部可从快照查到
    const port = fakePort({
      snapshot,
      ax: (backend) => ({
        nodes: [
          { nodeId: 'n' + backend, parentId: 'root', role: { value: 'button' }, name: { value: 'X' }, backendDOMNodeId: backend },
          { nodeId: 'root', role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }
        ]
      })
    })
    const result = await observePageMap({ runScript: viewportOnly, port, candidateLimit: 10, mode: 'snapshot' })
    const count = (method: string) => port.calls.filter((call) => call.method === method).length

    expect(count('DOM.getNodeForLocation')).toBe(0)
    expect(count('DOM.getContentQuads')).toBe(0)
    expect(count('Accessibility.getAXNodeAndAncestors')).toBe(2)
    expect(result.map.entries).toHaveLength(2)
    // 目标几何取自快照（设备像素已除 dpr）
    const rects = result.map.entries.map((entry) => entry.rect.values).sort((a, b) => a[1] - b[1])
    expect(rects[0]).toEqual([10, 20, 100, 30])
  })

  it('probe 模式仍然走命中测试（用于对照与遮挡判定）', async () => {
    const port = fakePort({
      snapshot: makeSnapshot([{ tag: 'B', rect: [10, 20, 100, 30] }]),
      hit: () => 11,
      ax: (backend) => buttonChain(backend, 14)
    })
    await observePageMap({ runScript: viewportOnly, port, mode: 'probe' })
    expect(port.calls.filter((call) => call.method === 'DOM.getNodeForLocation')).toHaveLength(1)
  })

  it('脚本契约被违反时直接抛出，不静默降级', async () => {
    await expect(observePageMap({
      runScript: async () => ({ kind: 'objectId', objectId: 'x' }),
      port: fakePort()
    })).rejects.toThrow()
  })
})




describe('候选优先级（A1 修正）', () => {
  /**
   * 实测问题：`isClickable` 漏 `<button>`（`<a href>` 为 true、纯 `<button>` 为 false）。
   * 若"快照候选全部优先"，按钮会被一堆链接/容器挤出 300 的名额。
   * 现在按"标签是否像可交互元素"重排，按钮必须活下来。
   */
  it('配额紧张时，按钮优先于非交互标签的候选', async () => {
    // 快照给 3 个 DIV（都 isClickable），脚本补 1 个 BUTTON
    const snapshot = makeSnapshot([
      { tag: 'DIV', rect: [0, 0, 100, 20] },
      { tag: 'DIV', rect: [0, 30, 100, 20] },
      { tag: 'DIV', rect: [0, 60, 100, 20] }
    ])
    const port = fakePort({
      snapshot,
      hit: () => 200,
      ax: (backend) => ({
        nodes: [
          { nodeId: 'n' + backend, parentId: 'root', role: { value: 'button' }, name: { value: 'X' }, backendDOMNodeId: backend },
          { nodeId: 'root', role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }
        ]
      })
    })
    const runScript = runScriptFrom((query) => query.kind === 'viewport'
      ? viewportResult
      : { kind: 'rects', candidates: [{ index: 0, tag: 'BUTTON', rect: [0, 90, 100, 20] }], scanned: 1, truncated: false, chunked: false })

    const result = await observePageMap({ runScript, port, candidateLimit: 3, mode: 'probe' })

    // 候选上限 3：按钮必须进来，且排在最前
    expect(result.stats.candidates).toBe(3)
    const probedTags = port.calls
      .filter((call) => call.method === 'DOM.getNodeForLocation')
      .map((call) => (call.params.y as number))
    // 按钮的探测点 y≈100（rect y=90 + h/2），必须在被探测的三个点里
    expect(probedTags.some((y) => y >= 95 && y <= 105)).toBe(true)
  })

  it('配额已满时不再补脚本候选；截断标记为真', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ tag: 'BUTTON', rect: [0, i * 30, 100, 20] as [number, number, number, number] }))
    const port = fakePort({ snapshot: makeSnapshot(many), hit: () => 300, ax: () => buttonChain(300, 14) })
    const result = await observePageMap({ runScript: viewportOnly, port, candidateLimit: 3 })
    expect(result.stats.candidates).toBe(3)
    expect(result.stats.candidatesTruncated).toBe(true)
  })
})
