import { describe, expect, it } from 'vitest'
import { makeObservationId, toTargetRefs } from '../../src/main/capability-page-map'
import { validateTargetRef } from '../../src/main/capability-contract'
import type { CapabilityWorld } from '../../src/main/capability-contract'
import type { PageMap, PageMapEntry } from '../../src/main/cdp-page-map'

/**
 * Page Map → 短引用（A3 地址模型的落地点）。
 *
 * 重点不是"能转"，而是**转出来的东西真的能被统一校验入口接受**——
 * 否则 Agent 拿到的引用会在第一步就判失效。
 */

const identity = { tabId: 7, bindingId: 2, navigationId: 5 }

function entry(over: Partial<PageMapEntry> = {}): PageMapEntry {
  return {
    target: 1234,
    role: 'button',
    name: '提交',
    rect: over.frameId === undefined ? { space: 'top-viewport', values: [10, 20, 100, 30] }
      : { space: 'frame-viewport', frameId: over.frameId, values: [10, 20, 100, 30] },
    collapsedFrom: 1,
    ...over
  } as PageMapEntry
}

function map(entries: PageMapEntry[]): PageMap {
  return {
    entries,
    scope: { documents: 1, includedDocuments: 1, excludedCandidates: 0 },
    dropped: { notRendered: 0, outOfViewport: 0, probeFailed: 0, axTruncated: 0, nonInteractiveRoot: 0 },
    collapsed: 0,
    warnings: []
  }
}

/** 只让 tab/observation/frame 通过的最小世界。 */
function world(over: Partial<CapabilityWorld> = {}): CapabilityWorld {
  return {
    tab: (tabId) => (tabId === 7 ? { tabId: 7, windowId: 1, bindingId: 2, navigationId: 5, url: '', title: '', engine: 'native' } as never : undefined),
    blockedByLease: () => false,
    shellElement: () => false,
    observation: () => true,
    frame: () => true,
    ...over
  }
}

describe('Page Map → TargetRef', () => {
  it('条数与顺序与地图一致（错位会静默给出错误引用）', () => {
    const refs = toTargetRefs(map([entry({ target: 11 }), entry({ target: 22, name: '取消' })]), identity, {
      producedBy: 'agent',
      observationId: 'obs:x'
    })
    expect(refs.map((r) => r.targetId)).toEqual(['11', '22'])
    expect(refs).toHaveLength(2)
  })

  it('带上文档身份与产出者', () => {
    const [ref] = toTargetRefs(map([entry()]), identity, { producedBy: 'agent', observationId: 'obs:x' })
    expect(ref).toMatchObject({
      kind: 'ax',
      tabId: 7,
      bindingId: 2,
      navigationId: 5,
      observationId: 'obs:x',
      targetId: '1234',
      producedBy: 'agent'
    })
  })

  it('主帧条目不谎称带 frameId', () => {
    const [ref] = toTargetRefs(map([entry()]), identity, { producedBy: 'agent', observationId: 'obs:x' })
    expect('frameId' in ref).toBe(false)
  })

  it('子帧条目带上 frameId', () => {
    const [ref] = toTargetRefs(map([entry({ frameId: 'FRAME-1' })]), identity, { producedBy: 'agent', observationId: 'obs:x' })
    expect(ref.frameId).toBe('FRAME-1')
  })

  it('转出来的引用能通过统一校验入口', () => {
    const refs = toTargetRefs(map([entry(), entry({ target: 99, frameId: 'F2' })]), identity, {
      producedBy: 'agent',
      observationId: 'obs:x'
    })
    for (const ref of refs) {
      const decision = validateTargetRef(ref, world())
      expect(decision.ok).toBe(true)
    }
  })

  it('代际不匹配时被校验入口拒绝（这正是短引用的意义）', () => {
    const [ref] = toTargetRefs(map([entry()]), identity, { producedBy: 'agent', observationId: 'obs:x' })
    const stale = world({
      tab: () => ({ tabId: 7, windowId: 1, bindingId: 2, navigationId: 6, url: '', title: '', engine: 'native' } as never)
    })
    expect(validateTargetRef(ref, stale).ok).toBe(false)
  })

  it('观察已失效时被拒绝', () => {
    const [ref] = toTargetRefs(map([entry()]), identity, { producedBy: 'agent', observationId: 'obs:x' })
    const expired = world({ observation: () => false })
    expect(validateTargetRef(ref, expired).ok).toBe(false)
  })

  it('observationId 在同文档的不同观察之间可区分', () => {
    const a = makeObservationId(identity, 1)
    const b = makeObservationId(identity, 2)
    expect(a).not.toBe(b)
    expect(a).toContain('7:2:5')
  })
})

