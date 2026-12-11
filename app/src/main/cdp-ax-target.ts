/**
 * 从 AX 祖先链里定目标（契约 H27 / H28 / H32）。
 *
 * 为什么需要它：`getNodeForLocation` 命中的通常**不是**候选本身
 * （实测：点 `<button><span><b>` 的中心返回 `<b>`，role 是 `none`），
 * 而 `DOM.describeNode` **不返回 `parentId`**，所以祖先只能从 AX 拿。
 *
 * 纯逻辑、不 import electron —— 这些判定最容易写错，必须能脱离运行时单测。
 */

/** 交互型角色的**版本化闭集**（H27）。新增角色须同时补这里与测试。 */
export const INTERACTIVE_ROLES: readonly string[] = [
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch',
  'option', 'slider', 'searchbox', 'spinbutton'
]

/** 不算"容器噪声"、但本身不代表可交互的角色，遍历时直接跳过。 */
const TRANSPARENT_ROLES = new Set(['none', 'generic', 'presentation'])

/**
 * AX 节点中最小的形状。CDP 的 `AXNode` 字段更多，这里只取判定所需。
 */
export interface AxLikeNode {
  nodeId: string
  parentId?: string
  role?: { value?: string }
  name?: { value?: string }
  backendDOMNodeId?: number
  ignored?: boolean
  properties?: { name?: string; value?: { value?: unknown } }[]
}

export type TargetResolution =
  | {
      kind: 'resolved'
      /** 目标节点的 CDP backendNodeId。 */
      backendNodeId: number
      role: string
      name: string
      /** 从命中项到目标走了几层。 */
      hops: number
      /** 链路里没有交互型祖先，回退为命中项本身。 */
      fallback: 'non-interactive' | null
    }
  | { kind: 'truncated' }
  | { kind: 'unresolvable'; reason: string }

function roleOf(node: AxLikeNode): string {
  return (node.role && node.role.value) || ''
}

function nameOf(node: AxLikeNode): string {
  return (node.name && node.name.value) || ''
}

/**
 * 是否"可交互"。
 *
 * 只看角色会有**不可修复的假阴性**（已实测）：
 * - `<li onclick>` → `listitem`
 * - `<div onclick>` / `<span onclick>` → `generic`
 * - `<td contenteditable>` → `LayoutTableCell`
 *
 * 所以补一条**属性信号**：`focusable` 或 `editable` 为真时也算可交互。
 * 这仍然是保守的——完全不带任何标记的 `<div onclick>` 依旧识别不出（AX 看不到事件监听器），
 * 那由 H27 的"回退到命中项"兜住。
 */
export function isInteractive(node: AxLikeNode): boolean {
  const role = roleOf(node)
  if (INTERACTIVE_ROLES.includes(role)) return true
  for (const property of node.properties ?? []) {
    if (property.name !== 'focusable' && property.name !== 'editable') continue
    const value = property.value && property.value.value
    if (value === true || value === 'true') return true
  }
  return false
}

/** 链路是否到达根（用于合成截断标志——协议**没有** truncated 字段，H32）。 */
export function reachesRoot(nodes: AxLikeNode[]): boolean {
  return nodes.some((node) => roleOf(node) === 'RootWebArea')
}

/**
 * 从命中项沿 AX 祖先链找出目标。
 *
 * `nodes` 是 `getPartialAXTree({fetchRelatives:true})` 的返回，**不保证顺序**，
 * 因此这里按 `parentId` 显式走链，而不是"扫一遍取第一个匹配"——
 * 后者在多个交互型祖先并存时会给出**外层**那个，而非最近的。
 */
export function resolveTargetFromAx(nodes: AxLikeNode[], hit: AxLikeNode): TargetResolution {
  if (nodes.length === 0) return { kind: 'unresolvable', reason: 'empty-chain' }
  if (hit.backendDOMNodeId == null) return { kind: 'unresolvable', reason: 'hit-has-no-backend-id' }

  const byId = new Map<string, AxLikeNode>()
  for (const node of nodes) byId.set(node.nodeId, node)

  const start = byId.get(hit.nodeId) ?? hit
  const rootReached = reachesRoot(nodes)
  let cursor: AxLikeNode | undefined = start
  let hops = 0

  for (let guard = 0; guard < 256 && cursor; guard++) {
    const role = roleOf(cursor)
    const noise = TRANSPARENT_ROLES.has(role)
    if (!noise && isInteractive(cursor) && cursor.backendDOMNodeId != null) {
      return {
        kind: 'resolved',
        backendNodeId: cursor.backendDOMNodeId,
        role,
        name: nameOf(cursor),
        hops,
        fallback: null
      }
    }
    if (cursor.parentId == null) break
    const next: AxLikeNode | undefined = byId.get(cursor.parentId)
    if (!next) break
    cursor = next
    hops++
  }

  // 没走到根 ⇒ 链路被截断，此时"找不到交互型祖先"是**不可判**，不能当作 non-interactive
  if (!rootReached) return { kind: 'truncated' }

  // 走到根都没有交互型祖先 ⇒ 回退到命中项本身，**不丢弃候选**（H27）
  return {
    kind: 'resolved',
    backendNodeId: hit.backendDOMNodeId,
    role: roleOf(start),
    name: nameOf(start),
    hops,
    fallback: 'non-interactive'
  }
}
