/**
 * 候选生成：从一次 `DOMSnapshot.captureSnapshot` 里取出可点元素（契约 §22.4 ① / A1）。
 *
 * 为什么换掉"页面脚本扫全部元素再截断 300"：
 * 4399 的视口内有 **573** 个元素，其中只有 255 个自身可交互。按 DOM 顺序取前 300 个，
 * 只能折叠出 **139** 个目标；而按可交互优先取同样 300 个，能出 **284** 个。
 * 快照直接给出 `isClickable`（4399 上 1619 个、视口内 258 个），比我们在页面里猜 role 更准，
 * 而且**一次 RPC**（42–93 ms）换掉 300 次命中测试。
 *
 * 三个必须记住的换算（都踩过）：
 * 1. **`layout.bounds` 是设备像素**，除以 `devicePixelRatio` 才是 CSS px
 *    （实测：根节点 `[0,0,1650,1023]`，视口 `1100×682`，dpr=1.5，精确对上）。
 * 2. **`layout.styles[i]` 是按 `computedStyles` 参数顺序排列的字符串索引**，
 *    `snapshot.strings[idx]` 取到的是**值**，不是 `"name:value"`。
 * 3. `bounds` 是**文档坐标**，视口过滤要减 `scrollX/scrollY`。
 */

import type { Rect } from './cdp-page-map'

/** 快照里允许出现的候选（带 `backendNodeId`，暂不使用，留给后续省掉命中测试）。 */
export interface SnapshotCandidate {
  index: number
  tag: string
  rect: Rect
  /** CDP 的 `backendNodeId`——**身份**，后续可直接拿去取 AX 而不必先命中测试。 */
  backendNodeId: number
}

export interface SnapshotViewport {
  /** 布局视口尺寸（CSS px）。 */
  width: number
  height: number
  /** 滚动偏移（CSS px），`bounds` 减它才是视口坐标。 */
  scrollX: number
  scrollY: number
  /** 设备像素比，`bounds` 要除以它。 */
  devicePixelRatio: number
}

export interface ExtractOptions {
  viewport: SnapshotViewport
  limit?: number
  /**
   * 面积超过视口这个比例的容器直接排除（根节点、全屏遮罩、整页 wrapper）。
   * 它们必然可点（`isClickable` 也可能为真），但对"能点什么"没有信息量。
   */
  oversizeRatio?: number
}

export interface ExtractResult {
  candidates: SnapshotCandidate[]
  /** 快照里标了 `isClickable` 的总数（含未在视口内的）。 */
  clickableTotal: number
  /** 其中落在视口内、尺寸合法的数量（截断前）。 */
  inViewportTotal: number
  /** 因 `limit` 被截断。 */
  truncated: boolean
  dropped: {
    /** 可点但 rect 零面积。 */
    zeroSize: number
    /** 可点但完全在视口外（减掉滚动后仍不相交）。 */
    outOfViewport: number
    /** 铺满视口的容器。 */
    oversize: number
  }
}

/** 快照的最小形状（只取用到的字段，便于用合成数据单测）。 */
interface RawSnapshot {
  strings?: string[]
  documents?: {
    nodes?: {
      nodeName?: number[]
      isClickable?: { index?: number[] }
      parentIndex?: number[]
      backendNodeId?: number[]
    }
    layout?: {
      nodeIndex?: number[]
      bounds?: number[][]
      paintOrders?: number[]
    }
  }[]
}

const toFinite = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/**
 * 从同一份快照里取出**所有**有布局节点的几何（`backendNodeId → rect`）。
 *
 * 用途：解析出目标之后，它的几何可以直接在这里查，**不必再发 `DOM.getContentQuads`**。
 * 实测一次探测的成本主要来自 RPC 次数（每候选 2 次 + 每目标 1 次），
 * 把"每目标 1 次"降到 0，是这条链路上最划算的一步。
 */
export function extractNodeBounds(snapshot: unknown, devicePixelRatio: number): Map<number, Rect> {
  const bounds = new Map<number, Rect>()
  if (typeof snapshot !== 'object' || snapshot === null) return bounds
  const raw = snapshot as RawSnapshot
  const doc = raw.documents?.[0]
  const nodes = doc?.nodes
  const layout = doc?.layout
  if (!nodes?.backendNodeId || !layout?.nodeIndex || !layout.bounds) return bounds
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1
  for (let i = 0; i < layout.nodeIndex.length; i++) {
    const nodeIdx = layout.nodeIndex[i]
    const backendNodeId = nodes.backendNodeId[nodeIdx]
    if (typeof backendNodeId !== 'number') continue
    const b = layout.bounds[i]
    if (!Array.isArray(b) || b.length < 4) continue
    bounds.set(backendNodeId, [toFinite(b[0]) / dpr, toFinite(b[1]) / dpr, toFinite(b[2]) / dpr, toFinite(b[3]) / dpr])
  }
  return bounds
}

/**
 * 从快照提取候选。
 *
 * 排序**确定化**：先上后下、再左后右、最后按 `backendNodeId` 兜底——
 * 同样输入必须产出同样结果，否则 Page Map 无法重放。
 */
export function extractCandidates(snapshot: unknown, options: ExtractOptions): ExtractResult {
  const limit = options.limit ?? 300
  const oversizeRatio = options.oversizeRatio ?? 0.8
  const { viewport } = options
  const dpr = viewport.devicePixelRatio > 0 ? viewport.devicePixelRatio : 1

  const dropped = { zeroSize: 0, outOfViewport: 0, oversize: 0 }
  const empty: ExtractResult = {
    candidates: [], clickableTotal: 0, inViewportTotal: 0, truncated: false, dropped
  }
  if (typeof snapshot !== 'object' || snapshot === null) return empty
  const raw = snapshot as RawSnapshot
  const doc = raw.documents?.[0]
  const nodes = doc?.nodes
  const layout = doc?.layout
  const strings = raw.strings ?? []

  if (!nodes || !layout || !nodes.backendNodeId || !layout.nodeIndex) return empty

  const clickable = new Set(nodes.isClickable?.index ?? [])
  const tagAt = (nodeIdx: number): string => {
    const idx = nodes.nodeName?.[nodeIdx]
    if (idx === undefined) return 'UNKNOWN'
    return strings[idx] ?? String(idx)
  }

  const viewportArea = viewport.width * viewport.height
  const picked: SnapshotCandidate[] = []

  for (let i = 0; i < layout.nodeIndex.length; i++) {
    const nodeIdx = layout.nodeIndex[i]
    if (!clickable.has(nodeIdx)) continue
    const bounds = layout.bounds?.[i]
    if (!Array.isArray(bounds) || bounds.length < 4) continue

    // 设备像素 → CSS px（文档坐标）
    const x = toFinite(bounds[0]) / dpr
    const y = toFinite(bounds[1]) / dpr
    const w = toFinite(bounds[2]) / dpr
    const h = toFinite(bounds[3]) / dpr
    if (w <= 0 || h <= 0) { dropped.zeroSize++; continue }

    // 文档坐标 → 视口坐标
    const vx = x - viewport.scrollX
    const vy = y - viewport.scrollY
    const intersects = vx + w > 0 && vy + h > 0 && vx < viewport.width && vy < viewport.height
    if (!intersects) { dropped.outOfViewport++; continue }

    if (viewportArea > 0 && w * h > viewportArea * oversizeRatio) { dropped.oversize++; continue }

    const backendNodeId = nodes.backendNodeId[nodeIdx]
    if (typeof backendNodeId !== 'number') continue

    picked.push({ index: 0, tag: tagAt(nodeIdx), rect: [x, y, w, h], backendNodeId })
  }

  picked.sort((a, b) => {
    if (a.rect[1] !== b.rect[1]) return a.rect[1] - b.rect[1]
    if (a.rect[0] !== b.rect[0]) return a.rect[0] - b.rect[0]
    return a.backendNodeId - b.backendNodeId
  })

  const inViewportTotal = picked.length
  const truncated = picked.length > limit
  const candidates = picked.slice(0, limit).map((candidate, index) => ({ ...candidate, index }))

  return {
    candidates,
    clickableTotal: clickable.size,
    inViewportTotal,
    truncated,
    dropped
  }
}
