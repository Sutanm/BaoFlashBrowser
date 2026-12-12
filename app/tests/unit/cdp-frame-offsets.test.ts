import { describe, expect, it } from 'vitest'
import { buildFrameParents, computeFrameOffsets } from '../../src/main/cdp-frame-offsets'

/**
 * 子帧坐标换算（R2 / H29）。纯计算，不起 Electron。
 *
 * 实测口径（同源 iframe）：iframe 在 [30,120]，帧内按钮在 [60,40]，顶层真值 [90,160]。
 */
describe('帧偏移换算', () => {
  it('根帧偏移为零', () => {
    const offsets = computeFrameOffsets({ frameId: 'MAIN' }, new Map())
    expect(offsets.get('MAIN')).toEqual({ x: 0, y: 0 })
  })

  it('单层子帧：偏移 = iframe 在父帧里的左上角（复现实测 30,120）', () => {
    const owner = new Map([['CHILD', { x: 30, y: 120 }]])
    const offsets = computeFrameOffsets({ frameId: 'MAIN', childFrameIds: ['CHILD'] }, owner)
    expect(offsets.get('CHILD')).toEqual({ x: 30, y: 120 })
    // 帧内 [60,40] ⇒ 顶层 [90,160]，与页面侧 getBoundingClientRect 真值一致
    const child = offsets.get('CHILD')!
    expect({ x: 60 + child.x, y: 40 + child.y }).toEqual({ x: 90, y: 160 })
  })

  it('多层嵌套：逐层偏移累加，但每层都是权威值', () => {
    const tree = new Map<string, string | null>([
      ['MAIN', null],
      ['A', 'MAIN'],
      ['B', 'A']
    ])
    const owner = new Map([
      ['A', { x: 10, y: 20 }],
      ['B', { x: 5, y: 7 }]
    ])
    const offsets = computeFrameOffsets({ frameId: 'MAIN' }, owner, tree)
    expect(offsets.get('A')).toEqual({ x: 10, y: 20 })
    expect(offsets.get('B')).toEqual({ x: 15, y: 27 })
  })

  it('缺任何一层的几何就不换算——不返回近似值', () => {
    const tree = new Map<string, string | null>([
      ['MAIN', null],
      ['A', 'MAIN'],
      ['B', 'A']
    ])
    // 只给了 B 的几何，缺 A —— B 无法换算
    const owner = new Map([['B', { x: 5, y: 7 }]])
    const offsets = computeFrameOffsets({ frameId: 'MAIN' }, owner, tree)
    expect(offsets.has('B')).toBe(false)
  })

  it('父子关系缺失的帧不换算', () => {
    const tree = new Map<string, string | null>([['MAIN', null]])
    const owner = new Map([['ORPHAN', { x: 1, y: 2 }]])
    const offsets = computeFrameOffsets({ frameId: 'MAIN' }, owner, tree)
    expect(offsets.has('ORPHAN')).toBe(false)
  })

  it('buildFrameParents 只建一层', () => {
    const parents = buildFrameParents({ frameId: 'MAIN', childFrameIds: ['A', 'B'] })
    expect(parents.get('MAIN')).toBeNull()
    expect(parents.get('A')).toBe('MAIN')
    expect(parents.get('B')).toBe('MAIN')
  })

  it('循环引用不会死循环（防 guard）', () => {
    const tree = new Map<string, string | null>([
      ['MAIN', null],
      ['A', 'B'],
      ['B', 'A']
    ])
    const owner = new Map([
      ['A', { x: 1, y: 1 }],
      ['B', { x: 2, y: 2 }]
    ])
    const offsets = computeFrameOffsets({ frameId: 'MAIN' }, owner, tree)
    // A 与 B 互相指，都拿不到确定的偏移——必须不抛错且不返回错误值
    expect(offsets.has('A')).toBe(false)
    expect(offsets.has('B')).toBe(false)
  })
})

