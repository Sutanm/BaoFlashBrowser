import { describe, expect, it } from 'vitest'
import { recheckPageAddress } from '../../src/main/cdp-address'
import type { CdpSession } from '../../src/main/cdp-hub'

function portFor({ node = 7, hits = 7, quad = [8, 24, 48, 24, 48, 44, 8, 44], frame = 'root' } = {}) {
  const points: unknown[] = []
  const port: Pick<CdpSession, 'send' | 'withDomain'> = {
    async withDomain(_domain, run) { return run() },
    async send<T>(method: string, params?: Record<string, unknown>) {
      if (method === 'DOM.describeNode') return { node: { backendNodeId: node } } as T
      if (method === 'DOM.getContentQuads') return { quads: quad.length ? [quad] : [] } as T
      if (method === 'DOM.getNodeForLocation') {
        points.push(params)
        return { backendNodeId: hits, frameId: frame } as T
      }
      if (method === 'Accessibility.getAXNodeAndAncestors') {
        return { nodes: [{ nodeId: 'replacement', backendDOMNodeId: hits, role: { value: 'button' } }] } as T
      }
      throw new Error(method)
    }
  }
  return { port, points }
}

describe('重新查询短引用', () => {
  it('滚动后在新视口位置命中同一个 ID', async () => {
    const { port, points } = portFor({ quad: [8, 4, 48, 4, 48, 24, 8, 24] })
    expect(await recheckPageAddress(port, 7, 'root')).toEqual({ ok: true, targetId: '7' })
    expect(points).toEqual([{ x: 28, y: 14 }])
  })

  it('节点移除后明确失效', async () => {
    expect(await recheckPageAddress(portFor({ node: 0 }).port, 7, 'root')).toEqual({ ok: false, code: 'not-resolved' })
    expect(await recheckPageAddress(portFor({ quad: [] }).port, 7, 'root')).toEqual({ ok: false, code: 'not-visible' })
  })

  it('同位置同尺寸的替代节点不能冒用原节点的 ID', async () => {
    expect(await recheckPageAddress(portFor({ hits: 8 }).port, 7, 'root')).toEqual({ ok: false, code: 'ambiguous' })
  })

  it('另一个帧的相同节点编号不能冒用当前帧', async () => {
    expect(await recheckPageAddress(portFor({ frame: 'other' }).port, 7, 'root')).toEqual({ ok: false, code: 'not-visible' })
  })
})
