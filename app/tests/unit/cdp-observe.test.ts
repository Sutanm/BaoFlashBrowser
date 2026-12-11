import { describe, expect, it, vi } from 'vitest'
import type { CdpChildTarget } from '../../src/main/cdp-hub'
import { observePageMap } from '../../src/main/cdp-observe'
import type { ObservationPort } from '../../src/main/cdp-observe'
import type { ObservationQuery } from '../../src/main/cdp-observation-scripts'

/**
 * 观察编排的接线验证。用假的 `runScript` + 假的 `port`，不起 Electron。
 *
 * 这一组要证明的是**顺序与参数**对：先出几何再逐个探测、
 * `getPartialAXTree` 必须带 `fetchRelatives:true`、命中项要沿 AX 祖先链回到交互型祖先。
 */

const viewportResult = {
  kind: 'viewport',
  viewport: {
    width: 1000, height: 700, scrollX: 0, scrollY: 0,
    visualOffsetLeft: 0, visualOffsetTop: 0, scale: 1, devicePixelRatio: 1
  }
}

const rectsResult = (candidates: { index: number; tag: string; rect: [number, number, number, number] }[]) =>
  ({ kind: 'rects', candidates, scanned: candidates.length, truncated: false, chunked: false })

/** 极简 AX 链：`<b>` 命中 → 祖先 `<button>`。 */
const buttonChain = (hitBackend: number, buttonBackend: number) => ({
  nodes: [
    { nodeId: 'b', parentId: 'btn', role: { value: 'none' }, backendDOMNodeId: hitBackend },
    { nodeId: 'btn', parentId: 'root', role: { value: 'button' }, name: { value: '提交' }, backendDOMNodeId: buttonBackend },
    { nodeId: 'root', role: { value: 'RootWebArea' }, backendDOMNodeId: 1 }
  ]
})

function fakePort(handlers: {
  hit?: (x: number, y: number) => number | undefined
  ax?: (backend: number) => unknown
  quads?: (backend: number) => unknown
} = {}): ObservationPort & { calls: { method: string; params: Record<string, unknown> }[] } {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  return {
    calls,
    async send<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params })
      if (method === 'DOM.getNodeForLocation') {
        const backend = handlers.hit?.(params.x as number, params.y as number)
        return (backend === undefined ? {} : { backendNodeId: backend }) as T
      }
      if (method === 'Accessibility.getPartialAXTree') {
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
    // 从生成的源码尾部还原请求，只是为了断言"按什么顺序问了什么"
    const json = source.slice(source.lastIndexOf(')(') + 2, -1)
    const query = JSON.parse(json) as ObservationQuery
    queries.push(query)
    return value(query)
  }

describe('观察编排', () => {
  it('先问 viewport 再问 rects，顺序固定', async () => {
    queries.length = 0
    const port = fakePort()
    await observePageMap({
      runScript: runScriptFrom((query) => (query.kind === 'viewport' ? viewportResult : rectsResult([]))),
      port
    })
    expect(queries.map((q) => q.kind)).toEqual(['viewport', 'rects'])
  })

  it('命中项是文本元素时，沿 AX 祖先链解析到按钮（H24 / H25 / H27）', async () => {
    const port = fakePort({
      hit: () => 11,                                   // 命中 <b>
      ax: (backend) => buttonChain(backend, 14)        // 链里有 <button>
    })
    const result = await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([{ index: 0, tag: 'B', rect: [10, 20, 100, 30] }])),
      port
    })
    expect(result.map.entries).toHaveLength(1)
    expect(result.map.entries[0]).toMatchObject({ target: 14, role: 'button', name: '提交' })
    expect(result.dsl).toBe('#14 button "提交" 10,20 100x30')
  })

  it('H25：getPartialAXTree 必须带 fetchRelatives:true', async () => {
    const port = fakePort({ hit: () => 11, ax: () => buttonChain(11, 14) })
    await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([{ index: 0, tag: 'B', rect: [10, 20, 100, 30] }])),
      port
    })
    const axCall = port.calls.find((call) => call.method === 'Accessibility.getPartialAXTree')
    expect(axCall?.params.fetchRelatives).toBe(true)
  })

  it('H28：同一按钮内的多个候选折叠成一条', async () => {
    const port = fakePort({ hit: () => 11, ax: () => buttonChain(11, 14) })
    const result = await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([
          { index: 0, tag: 'SPAN', rect: [10, 20, 30, 30] },
          { index: 1, tag: 'B', rect: [40, 20, 30, 30] },
          { index: 2, tag: 'I', rect: [70, 20, 30, 30] }
        ])),
      port
    })
    expect(result.map.entries).toHaveLength(1)
    expect(result.map.entries[0].collapsedFrom).toBe(3)
    expect(result.stats).toMatchObject({ candidates: 3, targets: 1 })
  })

  it('探测点落在视口外的候选根本不发 CDP 请求', async () => {
    const port = fakePort({ hit: () => 11, ax: () => buttonChain(11, 14) })
    const result = await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([
          { index: 0, tag: 'DIV', rect: [10, 20, 30, 30] },      // 视口内
          { index: 1, tag: 'DIV', rect: [5000, 5000, 30, 30] }   // 视口外
        ])),
      port
    })
    expect(port.calls.filter((call) => call.method === 'DOM.getNodeForLocation')).toHaveLength(1)
    expect(result.map.dropped.outOfViewport).toBe(1)
  })

  it('命中测试拿不到节点时记 probe-failed，不与其它失效合并', async () => {
    const port = fakePort({ hit: () => undefined })
    const result = await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([{ index: 0, tag: 'DIV', rect: [10, 20, 30, 30] }])),
      port
    })
    expect(result.map.dropped.probeFailed).toBe(1)
    expect(result.map.dropped.notRendered).toBe(0)
    expect(result.map.dropped.outOfViewport).toBe(0)
    expect(result.map.entries).toHaveLength(0)
  })

  it('命中测试抛错也只是 probe-failed，不中断整轮观察', async () => {
    const port = fakePort()
    port.send = vi.fn(async (method: string) => {
      if (method === 'DOM.getNodeForLocation') throw new Error('No node found at given location')
      return {}
    }) as never
    const result = await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([
          { index: 0, tag: 'DIV', rect: [10, 20, 30, 30] },
          { index: 1, tag: 'DIV', rect: [50, 20, 30, 30] }
        ])),
      port
    })
    expect(result.map.dropped.probeFailed).toBe(2)
  })

  it('AX 链被截断时记 ax-truncated，不当成 non-interactive（H32）', async () => {
    const port = fakePort({
      hit: () => 11,
      // 链里没有 RootWebArea ⇒ 截断
      ax: (backend) => ({
        nodes: [
          { nodeId: 'b', parentId: 'missing', role: { value: 'none' }, backendDOMNodeId: backend }
        ]
      })
    })
    const result = await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([{ index: 0, tag: 'DIV', rect: [10, 20, 30, 30] }])),
      port
    })
    expect(result.map.dropped.axTruncated).toBe(1)
    expect(result.map.entries).toHaveLength(0)
  })

  it('子帧观察把 target 透传给每个 CDP 调用', async () => {
    const port = fakePort({ hit: () => 11, ax: () => buttonChain(11, 14) })
    const target = { sessionId: 'child', targetId: 'T1', generation: 1, attachmentId: 'T1#1', type: 'iframe' } as CdpChildTarget
    const seen: unknown[] = []
    const original = port.send.bind(port)
    port.send = (async (method: string, params: Record<string, unknown>, options?: { target?: CdpChildTarget }) => {
      seen.push(options?.target)
      return original(method, params, options)
    }) as never

    await observePageMap({
      runScript: runScriptFrom((query) => query.kind === 'viewport'
        ? viewportResult
        : rectsResult([{ index: 0, tag: 'DIV', rect: [10, 20, 30, 30] }])),
      port,
      target
    })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((value) => value === target)).toBe(true)
  })

  it('脚本契约被违反时直接抛出，不静默降级', async () => {
    await expect(observePageMap({
      runScript: async () => ({ kind: 'objectId', objectId: 'x' }),
      port: fakePort()
    })).rejects.toThrow()
  })
})

