/**
 * 遮挡判定：按绘制次序算"谁压在谁上面"（契约 A2 / H9b）。
 *
 * ## 为什么需要它
 *
 * 实测：**页面滚动（形变）之后**，4399 上视口内可点元素里有 **8 个**实际点不到、
 * 163 上有 **3 个**；静止状态是 0。这些元素如果留在图里，Agent 会去点，然后"点了没反应"。
 *
 * ## 为什么用绘制次序而不是命中测试
 *
 * 命中测试对**被遮挡的点会直接报错**（实测返回 `command-failed`），
 * 无法与"这个点上什么都没有"区分。绘制次序能给出明确答案。
 *
 * ## 它有多少可信度（实测）
 *
 * 受控 fixture 上六种情形（无遮挡 / 不透明遮罩 / 50% 半透明 / 圆角 / `pointer-events:none` / 部分覆盖）
 * 与命中测试**6/6 一致**；真实站点上 **0 误杀**（300+ 样本），
 * 但漏判 10–13%（那些多半是 `overflow` 裁剪，几何手段判不了）。
 *
 * 所以本模块**只用来"减少错误目标"，不承诺"找出全部不可点元素"**。
 * 方向是安全的：宁可少判，不可误杀。
 */

import type { Rect } from './cdp-page-map'

/** 判定所需的单个节点。 */
export interface OcclusionNode {
  /** 身份；输出的遮挡集合用的就是它。 */
  backendNodeId: number
  rect: Rect
  /** 绘制次序，越大越靠上。 */
  paintOrder: number
  /** `background-color` 计算值；缺省视为透明。 */
  background?: string
  /** `opacity` 计算值；缺省视为 1。 */
  opacity?: string
}

export interface OcclusionResult {
  /** 被判为"被完全遮住"的节点身份。 */
  occluded: Set<number>
  /** 参与判定的节点数（有几何的）。 */
  considered: number
  /** 被当作"不透明遮挡物"参与并集的节点数。 */
  opaqueCoverers: number
}

const TRANSPARENT = new Set([
  'rgba(0, 0, 0, 0)',
  'transparent'
])

/** 是否算"不透明遮挡物"：背景非全透明，且自身不透明度够高。 */
function isOpaque(node: OcclusionNode): boolean {
  const background = (node.background ?? 'rgba(0, 0, 0, 0)').trim().toLowerCase()
  if (TRANSPARENT.has(background)) return false
  const opacity = Number.parseFloat(node.opacity ?? '1')
  if (!Number.isFinite(opacity)) return true
  // 阈值沿用 browser-use 的 0.8；实测在我们的 fixture 上能正确区分
  // 半透明遮罩（仍拦截点击）与 pointer-events:none 的透明层（不拦截）。
  return opacity >= 0.8
}

/** 判断 `r` 是否被 `rects` 的并集**完全**覆盖（切块法，最多切四片）。 */
export function isFullyCovered(rects: Rect[], r: Rect): boolean {
  const [rx, ry, rw, rh] = r
  let fragments: Rect[] = [[rx, ry, rw, rh]]
  for (const [ox, oy, ow, oh] of rects) {
    const next: Rect[] = []
    for (const [fx, fy, fw, fh] of fragments) {
      // 不相交：原样保留
      if (ox >= fx + fw || ox + ow <= fx || oy >= fy + fh || oy + oh <= fy) {
        next.push([fx, fy, fw, fh])
        continue
      }
      if (oy > fy) next.push([fx, fy, fw, oy - fy])
      if (oy + oh < fy + fh) next.push([fx, oy + oh, fw, fy + fh - (oy + oh)])
      const cutTop = Math.max(fy, oy)
      const cutBottom = Math.min(fy + fh, oy + oh)
      if (ox > fx) next.push([fx, cutTop, ox - fx, cutBottom - cutTop])
      if (ox + ow < fx + fw) next.push([ox + ow, cutTop, fx + fw - (ox + ow), cutBottom - cutTop])
    }
    fragments = next
    if (fragments.length === 0) return true
  }
  return false
}

/**
 * 计算哪些节点被完全遮住。
 *
 * 算法：按绘制次序**从高到低**遍历；维护"已被覆盖区域的并集"；
 * 节点矩形若整块落在并集里 → 判遮挡。不透明节点自己会加入并集。
 *
 * 绘制次序相同的节点视为"一起画"，互不遮挡（与浏览器行为一致）。
 */
export function findOccluded(nodes: OcclusionNode[]): OcclusionResult {
  const occluded = new Set<number>()
  let opaqueCoverers = 0
  const usable = nodes.filter((node) =>
    node.rect[2] > 0 && node.rect[3] > 0 && Number.isFinite(node.paintOrder))
  if (usable.length === 0) return { occluded, considered: 0, opaqueCoverers: 0 }

  // 按绘制次序分组，高到低
  const byOrder = new Map<number, OcclusionNode[]>()
  for (const node of usable) {
    const list = byOrder.get(node.paintOrder)
    if (list) list.push(node)
    else byOrder.set(node.paintOrder, [node])
  }

  const covered: Rect[] = []
  const orders = [...byOrder.keys()].sort((a, b) => b - a)
  for (const order of orders) {
    const batch = byOrder.get(order)!
    // 先在同一批次内判定（同批次互不遮挡），再统一加入并集
    for (const node of batch) {
      if (isFullyCovered(covered, node.rect)) occluded.add(node.backendNodeId)
    }
    for (const node of batch) {
      if (!isOpaque(node)) continue
      covered.push(node.rect)
      opaqueCoverers++
    }
  }
  return { occluded, considered: usable.length, opaqueCoverers }
}
