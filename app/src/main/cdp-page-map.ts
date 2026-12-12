/**
 * Page Map 的组装（契约 §5.1 / H26 / H27 / H28 / H30）。
 *
 * 输入是观察脚本产出的**几何候选**，输出是**目标**——两者不是一回事：
 * 一个按钮里的 7 个内联子元素会产出 7 个候选，但只有 1 个目标（实测折叠比 0.143）。
 *
 * 本模块只做纯计算，不碰 CDP：命中测试与 AX 取语义由调用方完成，
 * 让"探测点怎么算""怎么去重""怎么排序"这些最容易写错的判定能脱离运行时单测。
 */

import type { ViewportInfo } from './cdp-observation-scripts'
import type { RectValues, SpatialRect } from './cdp-coordinates'

export type Rect = RectValues

/** 观察脚本产出的候选（几何提示，不是身份）。 */
export interface MapCandidate {
  index: number
  tag: string
  rect: Rect
  /** 属于哪份 document（0 = 主帧）。 */
  documentIndex?: number
  /** 所属帧；子帧的 rect 是**帧内坐标**，不是顶层视口坐标（R1）。 */
  frameId?: string
  /**
   * 候选自带的身份（`backendNodeId`）。
   *
   * **必须挂在候选上**，不能用"索引 → 身份"的旁表：
   * 候选会按可交互标签重排，重排后索引变了，旁表就指错人。
   * 这个坑已经被子帧的自校验抓到过。
   */
  backendNodeId?: number
}

/**
 * 探测点规划结果。
 *
 * 三分是刻意的（H26）：`not-rendered` 与 `out-of-viewport` 与 `probe-failed`
 * 是**三种不同的失效**，合并成 `not-found` 会让消费方无法判断该重观察还是该滚动。
 */
export type ProbePlan =
  | { index: number; outcome: 'planned'; point: { x: number; y: number }; rect: Rect; frameId?: string }
  | { index: number; outcome: 'not-rendered' }
  | { index: number; outcome: 'out-of-viewport' }

/** 调用方对每个 planned 探测点跑完命中测试 + AX 之后回填的结果。 */
export type ProbeResolution =
  | {
      index: number
      /** 命中测试失败（探测点位置没有节点）。 */
      hit: false
    }
  | {
      index: number
      hit: true
      /** 目标的 CDP backendNodeId——**身份**。 */
      target: number
      role: string
      name: string
      /** Whether the candidate's box belongs to the resolved node. */
      matchedCandidate?: boolean
      /** 链路里没有交互型祖先，回退成了命中项本身（H27）。 */
      fallback?: 'non-interactive'
      /** AX 链被截断，该候选不可判（H32）。 */
      truncated?: boolean
    }

/** Page Map 的一条。 */
interface PageMapTarget {
  /** 目标身份（CDP backendNodeId）。 */
  target: number
  role: string
  name: string
  /** 被折叠到这个目标的候选数（含自己）。1 表示没有折叠。 */
  collapsedFrom: number
  /** 回退说明（H27）；正常解析为空。 */
  fallback?: 'non-interactive'
}

/** 主帧矩形始终是顶层视口坐标，子帧矩形必须带帧 ID。 */
export type PageMapEntry = PageMapTarget & (
  | { frameId?: undefined; rect: SpatialRect<'top-viewport'>; topRect?: undefined }
  | { frameId: string; rect: SpatialRect<'frame-viewport'>; topRect?: SpatialRect<'top-viewport'> }
)

export interface TargetGeometry {
  rect: Rect
  topRect?: Rect
}

export function pageMapTargetKey(target: number | string, frameId?: string): string {
  return `${frameId ?? ''}:${target}`
}

export interface PageMap {
  entries: PageMapEntry[]
  /**
   * 本图的**覆盖范围**。
   *
   * 目前只纳入快照里的第 0 份 document（本 session 所在帧）；
   * 子帧（iframe）里的可点元素**只计数、未纳入**——需要 H29 的帧路由才能并进来。
   *
   * 显式写在这里而不是只放进 stats：消费方必须能判断
   * "这张图是不是完整覆盖了页面"，否则会把"子帧里没有可点的"当成事实。
   */
  scope: {
    /** 快照里共有几份 document（主帧 + 每个子帧各一份）。 */
    documents: number
    /** 实际纳入地图的 document 数（当前恒为 1）。 */
    includedDocuments: number
    /** 因属于其它 document 而**未纳入**的可点元素数。 */
    excludedCandidates: number
  }
  /** 被丢弃的候选：`probe-failed` 与 `ax-truncated` 分开计数（H26 / H32）。 */
  dropped: {
    notRendered: number
    outOfViewport: number
    probeFailed: number
    axTruncated: number
    /**
     * 命中解析到**文档根**（`RootWebArea` / `WebArea`）的候选数。
     *
     * 实测（百度首屏）：168 个候选里有 75 个命中后一路走到根，
     * 折叠成一条 `#1 RootWebArea ... +74`。那不是"目标"，是没有信息量的落点——
     * 留在图里会让一条根节点吞掉几十个候选，还会把真正的元素挤掉。
     */
    nonInteractiveRoot: number
  }
  /** 折叠掉的总候选数（H28）。 */
  collapsed: number
  warnings: string[]
  coverage?: {
    /** DOM nodes inside a closed root visible only to the CDP observation channel. */
    closedShadowNodes: number
    surfaces: Array<{ kind: 'canvas' | 'flash'; target: number; frameId?: string; reason: 'not-structurable' }>
  }
}

/** 解析到这些角色上时视为"命中落到了文档根"，不入图。 */
const ROOT_ROLES = new Set(['RootWebArea', 'WebArea'])

/**
 * 规划探测点（H26）。
 *
 * - 候选 rect 是**布局视口坐标**（`getBoundingClientRect` 语义）；
 * - 取 `intersection(候选, 可见区)` 的**中心**，不是候选自己的中心——
 *   元素部分出视口时，自己的中心可能已经在视口外（实测那样会 `No node found`）；
 * - 可见区要按 `visualViewport` 偏移校正（pinch / 视觉视口偏移时会有值）。
 */
export function planProbes(candidates: MapCandidate[], viewport: ViewportInfo): ProbePlan[] {
  const visible = {
    x: viewport.visualOffsetLeft,
    y: viewport.visualOffsetTop,
    width: viewport.width,
    height: viewport.height
  }

  return candidates.map((candidate) => {
    const [left, top, width, height] = candidate.rect
    if (width <= 0 || height <= 0) return { index: candidate.index, outcome: 'not-rendered' }

    /*
     * 子帧（documentIndex > 0）的 rect 是**帧内坐标**，不能拿顶层视口去裁剪——
     * 那会把子帧里明明可见的元素判成视口外。
     *
     * 当前 v1：子帧候选**不做视口过滤**，探测点取它自己的中心。
     * 代价是可能带上子帧里滚出可视区的内容；换来的是"不会因为坐标系错配而丢元素"。
     * （R1 要求几何带适用域：这些条目的 `frameId` 会带出去，消费方知道它是帧内坐标。）
     */
    if (typeof candidate.documentIndex === 'number' && candidate.documentIndex > 0) {
      const point = { x: Math.round(left + width / 2), y: Math.round(top + height / 2) }
      return {
        index: candidate.index,
        outcome: 'planned',
        point,
        rect: candidate.rect,
        ...(candidate.frameId === undefined ? {} : { frameId: candidate.frameId })
      }
    }

    const x1 = Math.max(left, visible.x)
    const y1 = Math.max(top, visible.y)
    const x2 = Math.min(left + width, visible.x + visible.width)
    const y2 = Math.min(top + height, visible.y + visible.height)
    if (x2 <= x1 || y2 <= y1) return { index: candidate.index, outcome: 'out-of-viewport' }

    // getNodeForLocation 只吃整数（±0.5 px 量化），所以这里必须取整
    const point = { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) }
    return { index: candidate.index, outcome: 'planned', point, rect: candidate.rect }
  })
}

/** 排序用：先上后下、再左后右，最后按身份兜底——保证同样输入产出同样顺序。 */
function compareEntries(a: PageMapEntry, b: PageMapEntry): number {
  if (a.rect.values[1] !== b.rect.values[1]) return a.rect.values[1] - b.rect.values[1]
  if (a.rect.values[0] !== b.rect.values[0]) return a.rect.values[0] - b.rect.values[0]
  if (a.target !== b.target) return a.target - b.target
  return a.role < b.role ? -1 : a.role > b.role ? 1 : 0
}

/**
 * 组装。
 *
 * @param limit 目标数上限（H30 的 300 与 D5 对齐）。超限截断并进 `warnings`。
 */
export function assemblePageMap(
  plans: ProbePlan[],
  resolutions: ProbeResolution[],
  options: {
    limit?: number
    /**
     * 目标自己的几何（`DOM.getContentQuads(目标)` 的结果）。
     *
     * **不能用候选的 rect 代替**：一个按钮里的 7 个候选各有自己的框，
     * 折叠后留下来的那条若用"第一个候选的框"，描述的就是某个 span，不是按钮。
     */
    targetGeometry?: ReadonlyMap<string, TargetGeometry>
    /** 覆盖范围（由观察层传入；缺省视为只覆盖单文档）。 */
    scope?: { documents: number; includedDocuments: number; excludedCandidates: number }
  } = {}
): PageMap {
  const limit = options.limit ?? 300
  const dropped = {
    notRendered: 0, outOfViewport: 0, probeFailed: 0, axTruncated: 0, nonInteractiveRoot: 0
  }

  for (const plan of plans) {
    if (plan.outcome === 'not-rendered') dropped.notRendered++
    else if (plan.outcome === 'out-of-viewport') dropped.outOfViewport++
  }

  const byIndex = new Map<number, ProbeResolution>()
  for (const resolution of resolutions) byIndex.set(resolution.index, resolution)

  // H28：按**目标身份**去重。同一个按钮里的多个候选会折叠成一条。
  const merged = new Map<string, PageMapEntry>()
  let collapsed = 0

  for (const plan of plans) {
    if (plan.outcome !== 'planned') continue
    const resolution = byIndex.get(plan.index)
    if (!resolution) {
      dropped.probeFailed++
      continue
    }
    if (!resolution.hit) {
      dropped.probeFailed++
      continue
    }
    if (resolution.truncated) {
      dropped.axTruncated++
      continue
    }
    // 命中落到文档根：不携带任何位置信息，不入图（否则一条根节点会吞掉几十个候选）
    if (ROOT_ROLES.has(resolution.role)) {
      dropped.nonInteractiveRoot++
      continue
    }

    const key = pageMapTargetKey(resolution.target, plan.frameId)
    const existing = merged.get(key)
    if (existing) {
      existing.collapsedFrom++
      collapsed++
      continue
    }
    const geometry = options.targetGeometry?.get(key)
    if (!geometry && resolution.matchedCandidate === false) {
      dropped.probeFailed++
      continue
    }
    const rect = geometry?.rect ?? plan.rect
    const entry: PageMapTarget = {
      target: resolution.target,
      role: resolution.role,
      name: resolution.name,
      collapsedFrom: 1,
      ...(resolution.fallback === undefined ? {} : { fallback: resolution.fallback })
    }
    const topRect: SpatialRect<'top-viewport'> | undefined = geometry?.topRect === undefined
      ? undefined : { space: 'top-viewport', values: geometry.topRect }
    merged.set(key, plan.frameId === undefined
      ? { ...entry, rect: { space: 'top-viewport', values: rect } }
      : {
          ...entry, frameId: plan.frameId,
          rect: { space: 'frame-viewport', frameId: plan.frameId, values: rect },
          ...(topRect === undefined ? {} : { topRect })
        })
  }

  const ordered = [...merged.values()].sort(compareEntries)
  const warnings: string[] = []
  let entries = ordered
  if (ordered.length > limit) {
    entries = ordered.slice(0, limit)
    warnings.push(`targets-truncated: ${ordered.length} > ${limit}`)
  }
  if (collapsed > 0) warnings.push(`collapsed: ${collapsed} candidates into ${merged.size} targets`)
  if (dropped.probeFailed > 0) warnings.push(`probe-failed: ${dropped.probeFailed}`)
  if (dropped.axTruncated > 0) warnings.push(`ax-truncated: ${dropped.axTruncated}`)
  if (dropped.nonInteractiveRoot > 0) warnings.push(`non-interactive-root: ${dropped.nonInteractiveRoot}`)

  const scope = options.scope ?? { documents: 1, includedDocuments: 1, excludedCandidates: 0 }
  if (scope.excludedCandidates > 0) {
    warnings.push(`subframe-candidates-excluded: ${scope.excludedCandidates} (H29 未实现，子帧未纳入)`)
  }
  return { entries, scope, dropped, collapsed, warnings }
}

/** 名字截断：紧凑 DSL 用，超长会让地图失去"能读"的价值。 */
const NAME_LIMIT = 48

function clipName(name: string): string {
  const flat = name.replace(/\s+/g, ' ').trim()
  return flat.length <= NAME_LIMIT ? flat : flat.slice(0, NAME_LIMIT - 1) + '…'
}

/**
 * 紧凑 DSL（§5.1 第 3 条）。
 *
 * 每行：`#序号 角色 "名字" x,y 宽x高 [+折叠数] [~回退]`
 *
 * 主帧用 backendNodeId，子帧加 frameId 前缀，避免不同进程的节点编号撞号。
 * 实测口径：4399 的 345 个目标 → 约 11 KB（原始 `AXNode` JSON 是 173 KB）。
 */
export function toDsl(map: PageMap): string {
  return map.entries.map((entry) => {
    // 坐标取整：`getBoundingClientRect` 给的浮点会写成 1084.666748046875，
    // 一行白占十几个字节，而地图要的是"大概在哪"，不需要亚像素精度。
    //
    // 用**顶层视口坐标**（`topRect`）：Agent 要按这个坐标去点。
    // 子帧条目若换算不出来，退回帧内坐标（此时 `frameId` 已标明适用域，不违反 R1）。
    const rect = (entry.topRect ?? entry.rect).values
    const parts = [
      `#${entry.frameId === undefined ? entry.target : pageMapTargetKey(entry.target, entry.frameId)}`,
      entry.role || 'unknown',
      JSON.stringify(clipName(entry.name)),
      `${Math.round(rect[0])},${Math.round(rect[1])}`,
      `${Math.round(rect[2])}x${Math.round(rect[3])}`
    ]
    if (entry.frameId !== undefined && entry.topRect === undefined) parts.push('@frame')
    if (entry.collapsedFrom > 1) parts.push(`+${entry.collapsedFrom - 1}`)
    if (entry.fallback === 'non-interactive') parts.push('~')
    return parts.join(' ')
  }).join('\n')
}







