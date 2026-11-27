import { describe, expect, it } from 'vitest'
import { dragShift, insertionIndex } from '../../src/renderer/tab-drag'
import type { TabMetrics } from '../../src/renderer/tab-drag'

/**
 * 横向拖拽落点（对齐 Chromium）。
 *
 * 三个 100px 宽的标签从 x=0 排开：A 0..100、B 100..200、C 200..300。
 * 判据是**被拖标签的左缘**（不是指针），候选位置按"被拖项已摘掉"的连续布局算。
 */
const metrics: TabMetrics[] = [
  { id: 0, left: 0, width: 100 },
  { id: 1, left: 100, width: 100 },
  { id: 2, left: 200, width: 100 }
]

describe('insertionIndex', () => {
  it('拖 A 往右：左缘越过 50 就与 B 换位（重叠一半），不是整块盖住', () => {
    // 摘掉 A 之后 B 在 0..100、C 在 100..200，候选位是 0 / 100 / 200
    expect(insertionIndex(metrics, 0, 0)).toBe(0)
    expect(insertionIndex(metrics, 0, 49)).toBe(0)
    expect(insertionIndex(metrics, 0, 51)).toBe(1)
    expect(insertionIndex(metrics, 0, 149)).toBe(1)
    expect(insertionIndex(metrics, 0, 151)).toBe(2)
  })

  it('拖中间的 B：两侧都是"越过半格"才换', () => {
    // 摘掉 B 之后 A 在 0..100、C 在 100..200
    expect(insertionIndex(metrics, 1, 40)).toBe(0)
    expect(insertionIndex(metrics, 1, 60)).toBe(1)
    expect(insertionIndex(metrics, 1, 140)).toBe(1)
    expect(insertionIndex(metrics, 1, 160)).toBe(2)
  })

  it('拖 C 往左同理', () => {
    // 摘掉 C 之后 A 在 0..100、B 在 100..200
    expect(insertionIndex(metrics, 2, 190)).toBe(2)
    expect(insertionIndex(metrics, 2, 151)).toBe(2)
    expect(insertionIndex(metrics, 2, 149)).toBe(1)
    expect(insertionIndex(metrics, 2, 51)).toBe(1)
    expect(insertionIndex(metrics, 2, 49)).toBe(0)
  })

  it('中点平手取靠前的候选位（移动距离最小且稳定）', () => {
    expect(insertionIndex(metrics, 0, 50)).toBe(0)
    expect(insertionIndex(metrics, 1, 50)).toBe(0)
  })

  it('宽度不等时按实际宽度算，不假设等宽', () => {
    const uneven: TabMetrics[] = [
      { id: 0, left: 0, width: 100 },
      { id: 1, left: 100, width: 60 },
      { id: 2, left: 160, width: 140 }
    ]
    // 摘掉 A 之后 B 在 0..60、C 在 60..200
    expect(insertionIndex(uneven, 0, 30)).toBe(0)
    expect(insertionIndex(uneven, 0, 31)).toBe(1)
    expect(insertionIndex(uneven, 0, 130)).toBe(1)
    expect(insertionIndex(uneven, 0, 131)).toBe(2)
  })

  it('只有一个标签或找不到被拖项时不越界', () => {
    expect(insertionIndex([], 0, 500)).toBe(0)
    expect(insertionIndex([{ id: 7, left: 12, width: 100 }], 7, 500)).toBe(0)
    expect(insertionIndex(metrics, 99, 500)).toBe(3)
  })
})

describe('dragShift', () => {
  it('被拖项往右插时，中间那些整体左移一格', () => {
    // 拖 0 插到 2 后面：目标顺序 [1,2,0]，1 和 2 各左移一个标签宽
    const shift = dragShift(metrics, 0, 2)
    expect(shift.get(1)).toBe(-100)
    expect(shift.get(2)).toBe(-100)
    expect(shift.has(0)).toBe(false)
  })

  it('被拖项往左插时，被越过的那些整体右移一格', () => {
    // 拖 2 插到最前：目标顺序 [2,0,1] → 0 和 1 各右移一格
    const shift = dragShift(metrics, 2, 0)
    expect(shift.get(0)).toBe(100)
    expect(shift.get(1)).toBe(100)
  })

  it('插点就是原位时谁都不动（松手后模型已就位）', () => {
    expect(dragShift(metrics, 1, 1).size).toBe(0)
    expect(dragShift(metrics, 0, 0).size).toBe(0)
    expect(dragShift(metrics, 2, 2).size).toBe(0)
  })

  it('宽度不等也按前缀和算，不是写死一个标签宽', () => {
    const uneven: TabMetrics[] = [
      { id: 0, left: 0, width: 100 },
      { id: 1, left: 100, width: 60 },
      { id: 2, left: 160, width: 140 }
    ]
    // 拖 0 插到 2 后面：目标 [1,2,0] → 1 到 0（-100），2 到 60（-100）
    const shift = dragShift(uneven, 0, 2)
    expect(shift.get(1)).toBe(-100)
    expect(shift.get(2)).toBe(-100)
    // 拖 2 插到最前：目标 [2,0,1] → 0 到 140（+140），1 到 240（+140）
    const head = dragShift(uneven, 2, 0)
    expect(head.get(0)).toBe(140)
    expect(head.get(1)).toBe(140)
  })

  it('模型已经排好（重排后的同一批 id）时归零', () => {
    const after: TabMetrics[] = [
      { id: 1, left: 0, width: 100 },
      { id: 2, left: 100, width: 100 },
      { id: 0, left: 200, width: 100 }
    ]
    expect(dragShift(after, 0, 2).size).toBe(0)
  })

  it('越界索引被夹住，不会重建出错误顺序', () => {
    expect(dragShift(metrics, 0, 99).size).toBe(2)
    expect(dragShift(metrics, 0, -5).size).toBe(0)
  })
})
