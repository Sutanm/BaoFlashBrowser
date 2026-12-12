/**
 * CDP 方法的分类表（契约 H11 / §3.1）。
 *
 * 为什么要分类：不是安全边界（A3 是我们自己的代码），而是**架构边界**。
 * 放开任意方法会多出第四条执行通道，绕开 A1 能力层与既有选路：
 * - `Runtime.evaluate` 让页面动作不经能力层，违反架构 §5 规则 6；
 * - `Input.*` 与 A2 已确立的 `sendInputEvent` 选路重复；
 * - `Page.captureScreenshot` 与 `capturePage` 两套截图为敌；
 * - `Emulation.*` 会同时改变 quads 与截图的视口，打破换算恒等式且不报错。
 *
 * **未分类方法一律拒绝**——显式合同优于"随 CDP 演进腐化"：
 * 这张表只需覆盖 A3 实际调用的方法，新增只读方法不登记也不影响 A3。
 */

import type { CdpDomain } from './cdp-domains'

export type MethodClass = 'observe' | 'visual'

export type Classification =
  | {
      kind: 'allowed'
      methodClass: MethodClass
      /** 需要 acquire 的域；`undefined` 表示该方法不需要 enable（如 DOMSnapshot）。 */
      domain?: CdpDomain
      /** 视觉类方法必须走在 `withExclusive('visual')` 临界区里（H12）。 */
      exclusive?: string
    }
  | { kind: 'forbidden'; reason: string }
  | { kind: 'unknown' }

/** 精确方法名 → 分类。 */
const ALLOWED = new Map<string, { methodClass: MethodClass; domain?: CdpDomain; exclusive?: string }>([
  // ---- 只读观察 ----
  ['DOM.getNodeForLocation', { methodClass: 'observe', domain: 'DOM' }],
  ['DOM.getContentQuads', { methodClass: 'observe', domain: 'DOM' }],
  ['DOM.describeNode', { methodClass: 'observe', domain: 'DOM' }],
  ['DOM.getDocument', { methodClass: 'observe', domain: 'DOM' }],
  ['DOM.resolveNode', { methodClass: 'observe', domain: 'DOM' }],
  ['DOM.getBoxModel', { methodClass: 'observe', domain: 'DOM' }],
  ['DOM.pushNodesByBackendIdsToFrontend', { methodClass: 'observe', domain: 'DOM' }],
  // 协议里是 DOM.getFrameOwner，不是 Page.getFrameOwner（审计 P2-1 已核）。
  // 注意：**不放行 DOM.requestNode** —— H24 之后观察链路走命中测试 + AX 祖先链，
  // 不再需要 objectId，它已无合法生产者（H31）；留着只会成为重开 Runtime.* 的口子。
  ['DOM.getFrameOwner', { methodClass: 'observe', domain: 'DOM' }],
  // 聚焦指定节点：page.type 用它保证输入落到目标上，而不是依赖调用方先点一下。
  ['DOM.focus', { methodClass: 'observe', domain: 'DOM' }],
  // 动画状态：用来判 stable（元素是否还在动）。事件驱动，按 backendNodeId 定位动画目标。
  // **受限例外（A4）**：OOPIF 的键盘/指针输入必须发到该帧自己的会话；
  // hub 强制 child-session-required，主会话使用一律拒绝。
  ['Input.insertText', { methodClass: 'observe' }],
  ['Input.dispatchKeyEvent', { methodClass: 'observe' }],
  ['Input.dispatchMouseEvent', { methodClass: 'observe' }],
  ['Animation.enable', { methodClass: 'observe', domain: 'Animation' }],
  ['Animation.disable', { methodClass: 'observe', domain: 'Animation' }],
  // 取 iframe 元素在父帧里的权威几何：子帧坐标换到顶层要用它（R2：每层取权威值，不累加自算）
  // DOMSnapshot 不需要 enable，故不带 domain；但它已移出在线观察路径（H20）
  ['DOMSnapshot.captureSnapshot', { methodClass: 'observe' }],
  // 只用 getAXNodeAndAncestors：它回节点 + 祖先链，正是 H24 需要的。
  // getPartialAXTree 已无调用方，按 H31 不挂空权限。
  ['Accessibility.getAXNodeAndAncestors', { methodClass: 'observe', domain: 'Accessibility' }],
  ['Page.getFrameTree', { methodClass: 'observe', domain: 'Page' }],
  ['Page.getLayoutMetrics', { methodClass: 'observe', domain: 'Page' }],
  // ---- 视觉瞬态（必须走临界区） ----
  ['Overlay.highlightQuad', { methodClass: 'visual', domain: 'Overlay', exclusive: 'visual' }],
  ['Overlay.highlightNode', { methodClass: 'visual', domain: 'Overlay', exclusive: 'visual' }],
  ['Overlay.hideHighlight', { methodClass: 'visual', domain: 'Overlay', exclusive: 'visual' }]
])

/** 禁止前缀 → 理由。 */
const FORBIDDEN_PREFIX = new Map<string, string>([
  // 完整无障碍树会冻结渲染进程主线程（实测 758 ms / rAF 中断 470 ms），H9 已禁
  ['Accessibility.getFullAXTree', '改用逐候选 getAXNodeAndAncestors（H9）'],
  ['Accessibility.getPartialAXTree', '改用 getAXNodeAndAncestors：它只回节点+祖先链，实测快 6 倍（§31）'],
  ['Runtime.', '绕过 A1 能力层与 CapabilityCallLog，会成为第四条执行通道（架构 §5 规则 6）'],
  ['Input.', '与 A2 已确立的 sendInputEvent 选路重复'],
  ['Emulation.', '会同时改变 quads 与截图视口，打破换算恒等式且不报错（H8）'],
  ['Target.', '子 target 的 attach/detach 由 hub 独占（H4）'],
  ['Page.navigate', '导航由 tab.navigate 能力负责，两条入口会让 navigationId 代际分裂'],
  ['Page.reload', '同上'],
  ['Page.captureScreenshot', '与 capturePage 两套截图为敌'],
  ['DOM.set', '写操作不走观察通道'],
  ['DOM.removeNode', '写操作不走观察通道'],
  ['DOM.moveTo', '写操作不走观察通道'],
  ['DOM.setOuterHTML', '写操作不走观察通道'],
  ['Network.', '不在 A3 范围']
])

/** 参数约束（H19；H25 已废止）。返回错误说明则拒绝调用，返回 undefined 表示通过。 */
export function checkParams(method: string, params: Record<string, unknown> = {}): string | undefined {
  // H25 已废止：观察链路改用 `getAXNodeAndAncestors`（只回节点 + 祖先链），
  // 不再需要 `getPartialAXTree(fetchRelatives:true)`——那会连兄弟/子节点一起带回，
  // 实测在子节点多的节点上慢 6 倍（6 ms vs 1 ms）。
  if (method === 'DOM.describeNode') {
    const depth = params.depth
    if (typeof depth === 'number' && depth > 1) return 'describeNode.depth 不得大于 1'
  }
  if (method === 'DOM.getDocument') {
    const depth = params.depth
    if (typeof depth === 'number' && depth > 2) return 'getDocument.depth 不得大于 2'
  }
  if (method === 'DOM.pushNodesByBackendIdsToFrontend') {
    const ids = params.backendNodeIds
    if (Array.isArray(ids) && ids.length > 64) return 'backendNodeIds 单次不得超过 64 个'
  }
  return undefined
}

const CHILD_SESSION_ONLY = new Set(['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent'])

export function requiresChildSession(method: string): boolean {
  return CHILD_SESSION_ONLY.has(method)
}

export function classifyMethod(method: string): Classification {
  const allowed = ALLOWED.get(method)
  if (allowed) {
    return {
      kind: 'allowed',
      methodClass: allowed.methodClass,
      ...(allowed.domain === undefined ? {} : { domain: allowed.domain }),
      ...(allowed.exclusive === undefined ? {} : { exclusive: allowed.exclusive })
    }
  }
  for (const [prefix, reason] of FORBIDDEN_PREFIX) {
    if (method === prefix || method.startsWith(prefix)) return { kind: 'forbidden', reason }
  }
  return { kind: 'unknown' }
}

/** 便于测试与审计：当前允许集（有序，供契约文档对账）。 */
export function allowedMethods(): string[] {
  return [...ALLOWED.keys()].sort()
}









