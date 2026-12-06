import { describe, expect, it } from 'vitest'
import { dragShift, insertionIndex, layoutOverlap } from '../../src/renderer/tab-drag'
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

/**
 * 压盖（tab overlap）：相邻标签互相压住 18，步进 = 宽 − 18（Chromium 的 `GetTabOverlap()`）。
 *
 * 这组用例钉住的是 2026-12-06 那次回归：CSS 加了 `--tab-overlap: 18px` 之后，
 * `insertionIndex` 仍按 `width` 累加候选位，落点分界整体偏右 9 px，
 * "指针越过第二个标签左缘 1px 就该换位"这条挂掉（`tabs.test.cjs` 的换位用例）。
 */
describe('压盖后的步进', () => {
  // 真实几何：盒宽 256、步进 238（= 256 − 18），从 12 起排。
  const overlapped: TabMetrics[] = [
    { id: 0, left: 12, width: 256 },
    { id: 1, left: 250, width: 256 },
    { id: 2, left: 488, width: 256 }
  ]

  it('layoutOverlap 从实测布局反推压盖', () => {
    expect(layoutOverlap(overlapped)).toBe(18)
    // 没有压盖（不等距排开的旧用例）→ 0，行为与从前一致。
    expect(layoutOverlap(metrics)).toBe(0)
    expect(layoutOverlap([{ id: 0, left: 0, width: 100 }])).toBe(0)
    expect(layoutOverlap([])).toBe(0)
  })

  it('摘掉被拖项后，候选位按「宽 − 压盖」连续排', () => {
    // 摘掉 A 后 B 在 12、C 在 250（12 + 238）
    expect(insertionIndex(overlapped, 0, 12)).toBe(0)
    expect(insertionIndex(overlapped, 0, 130)).toBe(0)
    expect(insertionIndex(overlapped, 0, 132)).toBe(1)
  })

  it('换位边界是相邻候选槽的中点，与压盖前的 18/2 差一致', () => {
    /*
     * Chromium 的判据是"取离被拖矩形最近的候选位"（`tab_strip.cc:976` 的
     * `min_distance`），所以换位点是两个候选左缘的中点。
     *
     * 压盖前：候选 12 / 250 之间是 238，中点在 131。
     * 压盖前（步进 == 宽 256）中点在 12 + 128 = 140，正好差 9 = 压盖/2。
     * 这个 9 就是"指针要往右多走 9 才换位"的来源 —— 不是 bug，是步进变窄的必然结果。
     */
    expect(insertionIndex(overlapped, 0, 131)).toBe(0)
    expect(insertionIndex(overlapped, 0, 132)).toBe(1)
    // 对照：无压盖时同一个指针位置早就换了（说明这个偏移确实来自压盖）。
    expect(insertionIndex(metrics, 0, 131)).toBe(1)
  })

  it('让位位移按压盖后的步进算，不是按宽', () => {
    // 拖 A 插到 C 后面：目标 [B, C, A]
    //   B 原位 250 → 目标 12，位移 −238；C 原位 488 → 目标 250，位移 −238。
    const shift = dragShift(overlapped, 0, 2)
    expect(shift.get(1)).toBe(-238)
    expect(shift.get(2)).toBe(-238)
    expect(shift.has(0)).toBe(false)
  })

  it('压盖下移到最前同理（+238 一格）', () => {
    const shift = dragShift(overlapped, 2, 0)
    expect(shift.get(0)).toBe(238)
    expect(shift.get(1)).toBe(238)
  })

  it('顺序没变时仍然归零（压盖不该造出假位移）', () => {
    expect(dragShift(overlapped, 1, 1).size).toBe(0)
    expect(dragShift(overlapped, 0, 0).size).toBe(0)
  })
})
