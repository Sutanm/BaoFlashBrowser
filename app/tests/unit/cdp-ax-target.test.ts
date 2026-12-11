import { describe, expect, it } from 'vitest'
import {
  INTERACTIVE_ROLES,
  isInteractive,
  reachesRoot,
  resolveTargetFromAx
} from '../../src/main/cdp-ax-target'
import type { AxLikeNode } from '../../src/main/cdp-ax-target'

/**
 * H27 / H32 的判定逻辑。全部纯函数，不起 Electron。
 * 用例里的链形状来自实测（`app/.tmp/a3-cdp-verify/r1/`）。
 */

const node = (
  nodeId: string,
  role: string,
  extra: Partial<AxLikeNode> = {}
): AxLikeNode => ({ nodeId, role: { value: role }, ...extra })

/** 复现实测：点 <button><span><b> 的中心，链是 none → button → generic … → RootWebArea */
function buttonChain(): AxLikeNode[] {
  return [
    node('b', 'none', { parentId: 'btn', backendDOMNodeId: 11 }),
    node('btn', 'button', { parentId: 'gen', backendDOMNodeId: 14, name: { value: '带内联子元素的按钮' } }),
    node('gen', 'generic', { parentId: 'root', backendDOMNodeId: 12 }),
    node('root', 'RootWebArea', { backendDOMNodeId: 1 })
  ]
}

describe('交互型角色判定（H27）', () => {
  it('闭集里的角色算可交互', () => {
    for (const role of ['button', 'link', 'textbox', 'combobox']) {
      expect(isInteractive(node('x', role)), role).toBe(true)
    }
  })

  it('none / generic 不算——实测命中项常是这两者', () => {
    expect(isInteractive(node('x', 'none'))).toBe(false)
    expect(isInteractive(node('x', 'generic'))).toBe(false)
  })

  it('实测的假阴性角色不算：listitem / LayoutTableCell 靠属性信号兜', () => {
    // <li onclick> → listitem，且**没有** focusable ⇒ 确实判不出来
    expect(isInteractive(node('li', 'listitem'))).toBe(false)
    // <td contenteditable> → LayoutTableCell，但带 editable + focusable ⇒ 能兜住
    expect(isInteractive(node('td', 'LayoutTableCell', {
      properties: [
        { name: 'focusable', value: { value: true } },
        { name: 'editable', value: { value: true } }
      ]
    }))).toBe(true)
  })

  it('focusable / editable 是属性信号（值为布尔或字符串都认）', () => {
    expect(isInteractive(node('a', 'generic', { properties: [{ name: 'focusable', value: { value: true } }] }))).toBe(true)
    expect(isInteractive(node('b', 'generic', { properties: [{ name: 'editable', value: { value: 'true' } }] }))).toBe(true)
    expect(isInteractive(node('c', 'generic', { properties: [{ name: 'focusable', value: { value: false } }] }))).toBe(false)
  })

  it('角色闭集是显式清单，可审计', () => {
    expect(INTERACTIVE_ROLES).toContain('button')
    expect(INTERACTIVE_ROLES).not.toContain('generic')
    expect(INTERACTIVE_ROLES).not.toContain('listitem')
  })
})

describe('从 AX 链定目标（H27）', () => {
  it('命中项是文本节点时，取最近的交互型祖先', () => {
    const chain = buttonChain()
    const hit = chain[0]
    const result = resolveTargetFromAx(chain, hit)
    expect(result).toMatchObject({ kind: 'resolved', backendNodeId: 14, role: 'button', hops: 1, fallback: null })
  })

  it('命中项本身就是按钮时，0 跳直接用', () => {
    const chain = [node('btn', 'button', { backendDOMNodeId: 14 }), node('root', 'RootWebArea', { parentId: undefined })]
    const result = resolveTargetFromAx(chain, chain[0])
    expect(result).toMatchObject({ kind: 'resolved', backendNodeId: 14, hops: 0 })
  })

  it('链上没有任何交互型角色 ⇒ 回退到命中项本身，不丢弃（non-interactive）', () => {
    const chain = [
      node('txt', 'StaticText', { parentId: 'p', backendDOMNodeId: 42 }),
      node('p', 'paragraph', { parentId: 'root', backendDOMNodeId: 41 }),
      node('root', 'RootWebArea', { backendDOMNodeId: 1 })
    ]
    const result = resolveTargetFromAx(chain, chain[0])
    expect(result).toMatchObject({ kind: 'resolved', backendNodeId: 42, fallback: 'non-interactive' })
  })

  it('按 parentId 走链，不依赖数组顺序（多交互型祖先时取最近的）', () => {
    // 顺序故意打乱：外层 link 在前、内层 button 在后
    const chain = [
      node('link', 'link', { parentId: 'root', backendDOMNodeId: 99 }),
      node('b', 'none', { parentId: 'btn', backendDOMNodeId: 11 }),
      node('btn', 'button', { parentId: 'link', backendDOMNodeId: 14 }),
      node('root', 'RootWebArea', { backendDOMNodeId: 1 })
    ]
    const result = resolveTargetFromAx(chain, chain[1])
    // 注意：AX 节点字段是 backendDOMNodeId，本函数返回的是它的值，键名叫 backendNodeId
    expect(result).toMatchObject({ kind: 'resolved', backendNodeId: 14, role: 'button', hops: 1 })
  })

  it('链路被截断（不含 RootWebArea）⇒ truncated，不得当作 non-interactive（H32）', () => {
    const chain = [
      node('b', 'none', { parentId: 'missing', backendDOMNodeId: 11 }),
      node('unknowable', 'generic', { backendDOMNodeId: 12 })
    ]
    expect(reachesRoot(chain)).toBe(false)
    expect(resolveTargetFromAx(chain, chain[0])).toEqual({ kind: 'truncated' })
  })

  it('命中项没有 backendDOMNodeId ⇒ unresolvable（不猜）', () => {
    const chain = [node('b', 'none')]
    expect(resolveTargetFromAx(chain, chain[0]).kind).toBe('unresolvable')
  })

  it('空链 ⇒ unresolvable', () => {
    expect(resolveTargetFromAx([], node('x', 'none')).kind).toBe('unresolvable')
  })
})

describe('折叠（H28 的数据前提）', () => {
  it('同一按钮内的多个文本候选会解析到同一 backendNodeId', () => {
    // 实测：7 个内联子元素 → 1 个目标（backendNodeId 14），折叠比 0.143
    const chain = buttonChain()
    const targets = new Set<number>()
    for (const textRole of ['none', 'none', 'none', 'StaticText']) {
      const hit = node('b', textRole, { parentId: 'btn', backendDOMNodeId: 11 })
      const result = resolveTargetFromAx(chain, hit)
      if (result.kind === 'resolved') targets.add(result.backendNodeId)
    }
    expect(targets.size).toBe(1)
    expect([...targets][0]).toBe(14)
  })
})
