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

import type { PageMap, Rect } from './cdp-page-map'
import type { OcclusionNode } from './cdp-occlusion'

export const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'])

/** 快照里允许出现的候选（带 `backendNodeId`，暂不使用，留给后续省掉命中测试）。 */
export interface SnapshotCandidate {
  index: number
  tag: string
  rect: Rect
  /** CDP 的 `backendNodeId`——**身份**，后续可直接拿去取 AX 而不必先命中测试。 */
  backendNodeId: number
  /**
   * 该节点属于哪份文档（`snapshot.documents[i]`）。
   *
   * **实测**：带 iframe 的页面快照会返回**多份** document（主帧 + 每个子帧各一份）。
   * 只读 `documents[0]` 会把子帧里的可点元素**整片丢掉**。
   */
  documentIndex: number
  /** 该文档对应的 frameId（用于把候选路由到正确的 CDP session，H29）。 */
  frameId?: string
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
  /**
   * 只收第几份 document 的候选（默认 0 = 本 session 所在帧）；**`null` 表示全部收录**。
   *
   * 实测：**同源子帧不是独立 CDP target**（`children()` 返回 0），
   * 其节点可由主 session 直接取 AX —— 所以同源子帧传 `null` 就能并进地图，无需路由。
   * 跨源 OOPIF 才是独立 target，需按 frameId 路由（尚未实现）。
   */
  onlyDocumentIndex?: number | null
  /** The current CDP target is a child frame, where script-based candidate collection is unavailable. */
  childTarget?: boolean
}

export interface ExtractResult {
  candidates: SnapshotCandidate[]
  /** 快照里标了 `isClickable` 的总数（含未在视口内的）。 */
  clickableTotal: number
  /** 其中落在视口内、尺寸合法的数量（截断前）。 */
  inViewportTotal: number
  /** 因 `limit` 被截断。 */
  truncated: boolean
  /** 属于其它 document（如 iframe）因而本轮没收的可点元素数——**计数，不静默丢**。 */
  otherDocumentTotal: number
  dropped: {
    /** 可点但 rect 零面积。 */
    zeroSize: number
    /** 可点但完全在视口外（减掉滚动后仍不相交）。 */
    outOfViewport: number
    /** 铺满视口的容器。 */
    oversize: number
    /** 属于其它 document（iframe）而本轮未收。 */
    otherDocument: number
  }
}

/**
 * 从快照提取遮挡判定所需的数据（**只取第 0 份文档**，即当前 session 所在帧）。
 *
 * `styleNames` 必须与 `captureSnapshot` 的 `computedStyles` 参数**顺序一致**——
 * `layout.styles[i]` 是按该顺序排列的字符串索引。
 */
export function extractOcclusionNodes(
  snapshot: unknown,
  devicePixelRatio: number,
  styleNames: string[]
): OcclusionNode[] {
  if (typeof snapshot !== 'object' || snapshot === null) return []
  const raw = snapshot as RawSnapshot
  const doc = raw.documents?.[0]
  const nodes = doc?.nodes
  const layout = doc?.layout
  const strings = raw.strings ?? []
  if (!nodes?.backendNodeId || !layout?.nodeIndex || !layout.bounds) return []
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1

  const out: OcclusionNode[] = []
  for (let i = 0; i < layout.nodeIndex.length; i++) {
    const nodeIdx = layout.nodeIndex[i]
    const backendNodeId = nodes.backendNodeId[nodeIdx]
    if (typeof backendNodeId !== 'number') continue
    const b = layout.bounds[i]
    if (!Array.isArray(b) || b.length < 4) continue
    const values = (layout.styles?.[i] ?? []).map((si) => strings[si])
    const styles: Record<string, string> = {}
    styleNames.forEach((name, k) => {
      if (values[k] !== undefined) styles[name] = values[k]
    })
    out.push({
      backendNodeId,
      rect: [toFinite(b[0]) / dpr, toFinite(b[1]) / dpr, toFinite(b[2]) / dpr, toFinite(b[3]) / dpr],
      paintOrder: layout.paintOrders?.[i] ?? 0,
      ...(styles['background-color'] === undefined ? {} : { background: styles['background-color'] }),
      ...(styles['opacity'] === undefined ? {} : { opacity: styles['opacity'] })
    })
  }
  return out
}

/** 快照的最小形状（只取用到的字段，便于用合成数据单测）。 */
interface RawSnapshot {
  strings?: string[]
  documents?: {
    /**
     * 该文档所属帧。
     *
     * **注意是 `StringIndex`**（指向 `snapshot.strings` 的索引），不是帧 ID 字符串。
     * 按字符串判断会永远拿不到——这一点被合成测试掩盖过，已改为按索引解析。
     */
    frameId?: number
    scrollOffsetX?: number
    scrollOffsetY?: number
    nodes?: {
      nodeName?: number[]
      isClickable?: { index?: number[] }
      parentIndex?: number[]
      backendNodeId?: number[]
      shadowRootType?: { index: number[]; value: number[] }
      attributes?: number[][]
    }
    layout?: {
      nodeIndex?: number[]
      bounds?: number[][]
      paintOrders?: number[]
      styles?: number[][]
    }
  }[]
}

const toFinite = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

export function extractSnapshotCoverage(snapshot: unknown, childFrameId?: string): NonNullable<PageMap['coverage']> {
  const coverage: NonNullable<PageMap['coverage']> = { closedShadowNodes: 0, surfaces: [] }
  const raw = snapshot as RawSnapshot | undefined
  const strings = raw?.strings ?? []
  for (const [documentIndex, doc] of (raw?.documents ?? []).entries()) {
    const nodes = doc.nodes
    if (!nodes) continue
    coverage.closedShadowNodes += nodes.shadowRootType?.value.filter(value => strings[value] === 'closed').length ?? 0
    const frameId = documentIndex === 0 ? childFrameId : doc.frameId === undefined ? undefined : strings[doc.frameId]
    for (const index of doc.layout?.nodeIndex ?? []) {
      const name = strings[nodes.nodeName?.[index] ?? -1]?.toUpperCase()
      const target = nodes.backendNodeId?.[index]
      if (target === undefined || (documentIndex > 0 && frameId === undefined)) continue
      const surface = (kind: 'canvas' | 'flash') => ({ kind, target, frameId, reason: 'not-structurable' as const })
      if (name === 'CANVAS') coverage.surfaces.push(surface('canvas'))
      if (name !== 'OBJECT' && name !== 'EMBED') continue
      const attributes = nodes.attributes?.[index] ?? []
      for (let i = 0; i + 1 < attributes.length; i += 2) {
        const key = strings[attributes[i]]
        const value = strings[attributes[i + 1]] ?? ''
        if ((key === 'type' && value.toLowerCase() === 'application/x-shockwave-flash') ||
            ((key === 'src' || key === 'data') && /\.swf(?:[?#]|$)/i.test(value))) {
          coverage.surfaces.push(surface('flash'))
          break
        }
      }
    }
  }
  return coverage
}

/** Scan the entire top document so a match stays unique even beyond the Page Map budget. */
export function findSnapshotElementIds(snapshot: unknown, id: string): number[] {
  const raw = snapshot as RawSnapshot | undefined
  const strings = raw?.strings ?? []
  const nodes = raw?.documents?.[0]?.nodes
  if (!nodes?.attributes || !nodes.backendNodeId) return []
  const matches: number[] = []
  for (const [index, attributes] of nodes.attributes.entries()) {
    for (let i = 0; i + 1 < attributes.length; i += 2) {
      if (strings[attributes[i]] === 'id' && strings[attributes[i + 1]] === id) {
        const backendNodeId = nodes.backendNodeId[index]
        if (typeof backendNodeId === 'number') matches.push(backendNodeId)
        break
      }
    }
  }
  return matches
}

/**
 * 从同一份快照里取出**所有**有布局节点的几何（`backendNodeId → rect`）。
 *
 * 用途：解析出目标之后，它的几何可以直接在这里查，**不必再发 `DOM.getContentQuads`**。
 * 实测一次探测的成本主要来自 RPC 次数（每候选 2 次 + 每目标 1 次），
 * 把"每目标 1 次"降到 0，是这条链路上最划算的一步。
 */
export function extractNodeBounds(snapshot: unknown, devicePixelRatio: number, firstDocument = 0): Map<number, Rect> {
  const bounds = new Map<number, Rect>()
  if (typeof snapshot !== 'object' || snapshot === null) return bounds
  const raw = snapshot as RawSnapshot
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1
  // 同一份 CDP 快照只覆盖同一 target 内的文档；OOPIF 各自建表。
  for (const doc of (raw.documents ?? []).slice(firstDocument)) {
    const nodes = doc?.nodes
    const layout = doc?.layout
    if (!nodes?.backendNodeId || !layout?.nodeIndex || !layout.bounds) continue
    const scrollX = toFinite(doc.scrollOffsetX) / dpr
    const scrollY = toFinite(doc.scrollOffsetY) / dpr
    for (let i = 0; i < layout.nodeIndex.length; i++) {
      const nodeIdx = layout.nodeIndex[i]
      const backendNodeId = nodes.backendNodeId[nodeIdx]
      if (typeof backendNodeId !== 'number') continue
      const b = layout.bounds[i]
      if (!Array.isArray(b) || b.length < 4) continue
      bounds.set(backendNodeId, [toFinite(b[0]) / dpr - scrollX, toFinite(b[1]) / dpr - scrollY, toFinite(b[2]) / dpr, toFinite(b[3]) / dpr])
    }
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
  const onlyDocumentIndex = options.onlyDocumentIndex === undefined ? 0 : options.onlyDocumentIndex
  const { viewport } = options
  const dpr = viewport.devicePixelRatio > 0 ? viewport.devicePixelRatio : 1

  const dropped = { zeroSize: 0, outOfViewport: 0, oversize: 0, otherDocument: 0 }
  const empty: ExtractResult = {
    candidates: [], clickableTotal: 0, inViewportTotal: 0, truncated: false, otherDocumentTotal: 0, dropped
  }
  if (typeof snapshot !== 'object' || snapshot === null) return empty
  const raw = snapshot as RawSnapshot
  const strings = raw.strings ?? []
  const documents = raw.documents ?? []
  if (documents.length === 0) return empty

  const viewportArea = viewport.width * viewport.height
  const picked: SnapshotCandidate[] = []
  let clickableTotal = 0
  let otherDocumentTotal = 0

  /*
   * 遍历**所有** document。
   *
   * 实测：带 iframe 的页面快照返回 **2 份**（主帧 + 子帧）。只读 `documents[0]`
   * 会把子帧里的可点元素**整片丢掉**。
   *
   * 当前只收 `onlyDocumentIndex`（默认第 0 份 = 本 session 所在帧）的候选；
   * 其余**计数为 `otherDocumentTotal`，不静默丢**——等 H29 的子帧路由就位再接。
   */
  for (let docIndex = 0; docIndex < documents.length; docIndex++) {
    const doc = documents[docIndex]
    const nodes = doc?.nodes
    const layout = doc?.layout
    if (!nodes || !layout || !nodes.backendNodeId || !layout.nodeIndex) continue

    const clickable = new Set(nodes.isClickable?.index ?? [])
    const shadowTypes = nodes.shadowRootType
    const shadowNodes = new Set(shadowTypes?.index.filter((_, i) => {
      const kind = strings[shadowTypes.value[i]]
      return kind === 'open' || kind === 'closed'
    }))
    clickableTotal += clickable.size
    const collected = onlyDocumentIndex === null || docIndex === onlyDocumentIndex

    const tagAt = (nodeIdx: number): string => {
      const idx = nodes.nodeName?.[nodeIdx]
      if (idx === undefined) return 'UNKNOWN'
      return strings[idx] ?? String(idx)
    }

    for (let i = 0; i < layout.nodeIndex.length; i++) {
      const nodeIdx = layout.nodeIndex[i]
      const tag = tagAt(nodeIdx)
      const childFrame = docIndex > 0 || options.childTarget
      if (!clickable.has(nodeIdx) && !((childFrame || shadowNodes.has(nodeIdx)) && INTERACTIVE_TAGS.has(tag.toUpperCase()))) continue
      if (!collected) { otherDocumentTotal++; dropped.otherDocument++; continue }

      const bounds = layout.bounds?.[i]
      if (!Array.isArray(bounds) || bounds.length < 4) continue

      // 设备像素 → CSS px（文档坐标）
      const x = toFinite(bounds[0]) / dpr
      const y = toFinite(bounds[1]) / dpr
      const w = toFinite(bounds[2]) / dpr
      const h = toFinite(bounds[3]) / dpr
      if (w <= 0 || h <= 0) { dropped.zeroSize++; continue }

      // 文档坐标 → 视口坐标
      const vx = x - (childFrame ? toFinite(doc.scrollOffsetX) / dpr : viewport.scrollX)
      const vy = y - (childFrame ? toFinite(doc.scrollOffsetY) / dpr : viewport.scrollY)
      const intersects = childFrame || (vx + w > 0 && vy + h > 0 && vx < viewport.width && vy < viewport.height)
      if (!intersects) { dropped.outOfViewport++; continue }

      if (viewportArea > 0 && w * h > viewportArea * oversizeRatio) { dropped.oversize++; continue }

      const backendNodeId = nodes.backendNodeId[nodeIdx]
      if (typeof backendNodeId !== 'number') continue

      picked.push({
        index: 0,
        tag,
        rect: [vx, vy, w, h],
        backendNodeId,
        documentIndex: docIndex,
        // frameId 是 StringIndex（指向 strings），不是帧 ID 字符串
        ...(typeof doc.frameId === 'number' && typeof strings[doc.frameId] === 'string'
          ? { frameId: strings[doc.frameId] }
          : {})
      })
    }
  }

  picked.sort((a, b) => {
    if (a.rect[1] !== b.rect[1]) return a.rect[1] - b.rect[1]
    if (a.rect[0] !== b.rect[0]) return a.rect[0] - b.rect[0]
    return a.backendNodeId - b.backendNodeId
  })

  const inViewportTotal = picked.length
  const truncated = picked.length > limit
  const candidates = picked.slice(0, limit).map((candidate, index) => ({ ...candidate, index }))

  return { candidates, clickableTotal, inViewportTotal, truncated, otherDocumentTotal, dropped }
}




