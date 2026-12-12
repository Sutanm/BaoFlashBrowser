import { describe, expect, it } from 'vitest'
import { findOccluded, isFullyCovered } from '../../src/main/cdp-occlusion'
import type { OcclusionNode } from '../../src/main/cdp-occlusion'

/**
 * 遮挡判定（A2）。纯计算，不起 Electron。
 * 用例形状来自 §24 的受控 fixture（与命中测试 6/6 一致的那一组）。
 */

const node = (
  id: number,
  rect: [number, number, number, number],
  paintOrder: number,
  over: Partial<OcclusionNode> = {}
): OcclusionNode => ({ backendNodeId: id, rect, paintOrder, ...over })

describe('矩形完全覆盖判定', () => {
  it('单块直接覆盖', () => {
    expect(isFullyCovered([[0, 0, 100, 100]], [10, 10, 20, 20])).toBe(true)
  })

  it('拼起来覆盖也算（两个半块）', () => {
    expect(isFullyCovered([[0, 0, 50, 100], [50, 0, 50, 100]], [10, 10, 80, 20])).toBe(true)
  })

  it('缺一块就不算', () => {
    expect(isFullyCovered([[0, 0, 50, 100], [50, 0, 50, 60]], [10, 10, 80, 80])).toBe(false)
  })

  it('不相交不算覆盖', () => {
    expect(isFullyCovered([[0, 0, 10, 10]], [100, 100, 10, 10])).toBe(false)
  })
})

describe('遮挡判定', () => {
  it('无遮挡：全部可见', () => {
    const result = findOccluded([node(1, [0, 0, 50, 20], 10)])
    expect(result.occluded.size).toBe(0)
  })

  it('不透明遮罩盖住按钮 → 按钮被遮', () => {
    // 遮罩绘制次序更高（后画 = 在上面）
    const result = findOccluded([
      node(1, [0, 0, 100, 40], 5, { background: '#333', opacity: '1' }),
      node(2, [0, 0, 200, 200], 9, { background: 'rgb(51, 51, 51)' })
    ])
    expect(result.occluded.has(1)).toBe(true)
  })

  it('50% 半透明遮罩仍然拦截点击 → 被遮', () => {
    const result = findOccluded([
      node(1, [0, 0, 100, 40], 5),
      node(2, [0, 0, 200, 200], 9, { background: 'rgba(0, 0, 0, 0.5)', opacity: '1' })
    ])
    expect(result.occluded.has(1)).toBe(true)
  })

  it('pointer-events 的透明层：背景全透明 ⇒ 不参与遮挡', () => {
    const result = findOccluded([
      node(1, [0, 0, 100, 40], 5),
      node(2, [0, 0, 200, 200], 9, { background: 'rgba(0, 0, 0, 0)', opacity: '1' })
    ])
    expect(result.occluded.has(1)).toBe(false)
  })

  it('opacity 太低 ⇒ 不算不透明遮挡物（阈值 0.8）', () => {
    const result = findOccluded([
      node(1, [0, 0, 100, 40], 5),
      node(2, [0, 0, 200, 200], 9, { background: '#333', opacity: '0.5' })
    ])
    expect(result.occluded.has(1)).toBe(false)
  })

  it('只盖住一半 ⇒ 不算被遮（必须完全覆盖）', () => {
    const result = findOccluded([
      node(1, [0, 0, 100, 40], 5),
      node(2, [0, 0, 50, 200], 9, { background: '#333' })
    ])
    expect(result.occluded.has(1)).toBe(false)
  })

  it('同一绘制次序互不遮挡（一起画）', () => {
    const result = findOccluded([
      node(1, [0, 0, 100, 40], 7),
      node(2, [0, 0, 100, 40], 7, { background: '#333' })
    ])
    expect(result.occluded.has(1)).toBe(false)
  })

  it('零面积节点不参与判定', () => {
    const result = findOccluded([node(1, [0, 0, 0, 0], 5)])
    expect(result.considered).toBe(0)
    expect(result.occluded.size).toBe(0)
  })

  it('多层叠加：先被 A 盖、A 又被 B 盖，仍算被遮', () => {
    const result = findOccluded([
      node(1, [10, 10, 20, 20], 1),
      node(2, [0, 0, 100, 100], 5, { background: '#111' }),
      node(3, [0, 0, 200, 200], 9, { background: '#222' })
    ])
    expect(result.occluded.has(1)).toBe(true)
  })

  it('统计不透明遮挡物个数（用于诊断阈值是否过松）', () => {
    const result = findOccluded([
      node(1, [0, 0, 10, 10], 1),
      node(2, [0, 0, 100, 100], 5, { background: '#111' }),
      node(3, [0, 0, 100, 100], 6, { background: 'rgba(0, 0, 0, 0)' })
    ])
    expect(result.opaqueCoverers).toBe(1)
  })
})
