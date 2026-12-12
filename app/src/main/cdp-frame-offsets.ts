/**
 * 子帧坐标换算（契约 R2 / H29）。
 *
 * 目标：把子帧元素的**帧内坐标**换算到**顶层视口坐标**。
 *
 * **R2 的约束是"不得累加自己算的偏移"**——意思是不能靠"我记得 iframe 在 x=30"
 * 这种自测值去加。但**逐层取权威几何再相加**是允许的：
 * 每一层的 iframe 元素几何都来自 `DOM.getContentQuads`，那是浏览器给的真值。
 *
 * 实测（同源 iframe）：iframe 在 `[30,120]`、帧内按钮在 `[60,40]`、
 * 顶层真值 `[90,160]`；用本模块的偏移算法换算后，
 * 用顶层坐标 `getNodeForLocation` 命中的正是同一个元素（`hitIsTarget: true`）。
 *
 * 本模块只做纯计算，不碰 CDP，便于单测。
 */

export interface FrameTreeNode {
  frameId: string
  childFrameIds?: string[]
}

export interface Point {
  x: number
  y: number
}

/** 建"子帧 → 父帧"的映射；根帧映射到 `null`。只处理一层，嵌套由调用方传 tree。 */
export function buildFrameParents(root: FrameTreeNode): Map<string, string | null> {
  const parents = new Map<string, string | null>()
  parents.set(root.frameId, null)
  for (const childId of root.childFrameIds ?? []) parents.set(childId, root.frameId)
  return parents
}

/**
 * 计算每个帧相对于**顶层视口**的偏移。
 *
 * @param root          帧树根节点
 * @param ownerOffsets  每个子帧的 `<iframe>` 元素在**其父帧坐标系**里的左上角
 *                      （来自 `DOM.getContentQuads`，是权威值）
 * @param tree          可选：完整的帧树（用于多层嵌套时确定父子关系）
 */
export function computeFrameOffsets(
  root: FrameTreeNode,
  ownerOffsets: Map<string, Point>,
  tree?: Map<string, string | null>
): Map<string, Point> {
  const parents = tree ?? buildFrameParents(root)
  const offsets = new Map<string, Point>()
  offsets.set(root.frameId, { x: 0, y: 0 })

  /** 递归求某帧的偏移；缺父子关系或缺几何时返回 null（该帧保持不可换算）。 */
  const resolve = (frameId: string, guard = 0): Point | null => {
    const known = offsets.get(frameId)
    if (known) return known
    if (guard > 64) return null
    const parent = parents.get(frameId)
    if (parent === undefined || parent === null) return null
    const parentOffset = resolve(parent, guard + 1)
    const own = ownerOffsets.get(frameId)
    // 缺任何一层都不能给近似值——R1/§6 要求"超限报错，不返回近似值"
    if (!parentOffset || !own) return null
    const value = { x: parentOffset.x + own.x, y: parentOffset.y + own.y }
    offsets.set(frameId, value)
    return value
  }

  const queue = [root.frameId, ...[...parents.keys()]]
  for (const frameId of queue) resolve(frameId)
  return offsets
}
