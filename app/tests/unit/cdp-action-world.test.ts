import { describe, expect, it } from 'vitest'
import { inertFromAxChain, notRenderedFromAxChain, rectChanged } from '../../src/main/cdp-action-world'

/**
 * 动作世界里两个"从 CDP 数据推判断"的小工具。
 *
 * 它们的价值在于**让 `stable` 与 `inert` 不再是恒真的假检查**——
 * 恒真等于没查，比不查更糟（会让人以为查过了）。
 */
describe('inert 判定（AX ignoredReasons）', () => {
  it('节点自己在 inertElement 里 ⇒ inert', () => {
    expect(inertFromAxChain([{ ignored: true, ignoredReasons: [{ name: 'inertElement' }] }])).toBe(true)
  })

  it('祖先在 inertSubtree 里 ⇒ 子树内都算 inert', () => {
    const chain = [
      { backendDOMNodeId: 12 },
      { ignored: true, ignoredReasons: [{ name: 'inertSubtree' }] },
      { backendDOMNodeId: 1 }
    ]
    expect(inertFromAxChain(chain)).toBe(true)
  })

  it('无关的忽略原因不算 inert（ariaHidden 的控件仍然可以点）', () => {
    expect(inertFromAxChain([{ ignored: true, ignoredReasons: [{ name: 'ariaHiddenElement' }] }])).toBe(false)
  })

  it('空链 / 未定义不算 inert', () => {
    expect(inertFromAxChain(undefined)).toBe(false)
    expect(inertFromAxChain([])).toBe(false)
  })

  it('原因名不是字符串时忽略（协议演进不该让判定崩）', () => {
    expect(inertFromAxChain([{ ignoredReasons: [{ name: undefined }, { name: 42 as never }] }])).toBe(false)
  })
})

describe('不可见判定（AX notRendered / notVisible）', () => {
  it('notRendered ⇒ 没渲染', () => {
    expect(notRenderedFromAxChain([{ ignoredReasons: [{ name: 'notRendered' }] }])).toBe(true)
  })

  it('notVisible ⇒ 没渲染面', () => {
    expect(notRenderedFromAxChain([{ ignoredReasons: [{ name: 'notVisible' }] }])).toBe(true)
  })

  it('ariaHidden 不算没渲染（元素其实渲染了，只是不进无障碍树）', () => {
    expect(notRenderedFromAxChain([{ ignoredReasons: [{ name: 'ariaHiddenElement' }] }])).toBe(false)
  })

  it('inert 不算没渲染（inert 的内容可见，只是不可交互）', () => {
    expect(notRenderedFromAxChain([{ ignoredReasons: [{ name: 'inertElement' }] }])).toBe(false)
  })
})

describe('几何变化判定（stable）', () => {
  it('完全一致 ⇒ 稳定', () => {
    expect(rectChanged([10, 20, 30, 40], [10, 20, 30, 40])).toBe(false)
  })

  it('位置变了 ⇒ 在动', () => {
    expect(rectChanged([10, 20, 30, 40], [12, 20, 30, 40])).toBe(true)
  })

  it('尺寸变了 ⇒ 在动', () => {
    expect(rectChanged([10, 20, 30, 40], [10, 20, 34, 40])).toBe(true)
  })

  it('容差内的抖动不算动（亚像素抖动很常见）', () => {
    expect(rectChanged([10, 20, 30, 40], [10.5, 20.4, 30, 40])).toBe(false)
  })

  it('一边有几何一边没有 ⇒ 视为变化（正在出现/消失）', () => {
    expect(rectChanged([10, 20, 30, 40], null)).toBe(true)
    expect(rectChanged(null, [10, 20, 30, 40])).toBe(true)
    expect(rectChanged(null, null)).toBe(false)
  })
})
