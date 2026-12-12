/**
 * A3 的观察编排：脚本 → 探测点 → 命中测试 → AX 祖先链 → Page Map。
 *
 * 这一层只做**编排**，把每一步都委托出去：
 * - 页面内脚本经 `runScript`（isolated world 主帧执行，E2）；
 * - CDP 经 `port`（就是 hub 的 `CdpSession`）；
 * - 纯计算在 `cdp-page-map` / `cdp-ax-target`。
 *
 * 这样它可以脱离 Electron 单测：给一个假的 `runScript` 与假的 `port` 就能跑完整链路。
 */

import type { CdpChildTarget, CdpDomain } from './cdp-hub'
import { resolveTargetFromAx } from './cdp-ax-target'
import type { AxLikeNode } from './cdp-ax-target'
import { assemblePageMap, pageMapTargetKey, planProbes, toDsl } from './cdp-page-map'
import type { MapCandidate, PageMap, ProbePlan, ProbeResolution, Rect, TargetGeometry } from './cdp-page-map'
import { buildObservationScript, CANDIDATE_LIMIT, parseObservationResult } from './cdp-observation-scripts'
import { extractCandidates, extractNodeBounds, extractOcclusionNodes, extractSnapshotCoverage, INTERACTIVE_TAGS } from './cdp-snapshot-candidates'
import { computeFrameOffsets } from './cdp-frame-offsets'
import { findOccluded } from './cdp-occlusion'
import type { ObservationScriptError } from './cdp-observation-scripts'
import { checkedRoundTrip, frameToTop, topToFrame } from './cdp-coordinates'

/** 编排需要的最小 CDP 面（便于用假实现测试）。 */
export interface ObservationPort {
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { target?: CdpChildTarget }
  ): Promise<T>
  withDomain<T>(domain: CdpDomain, run: () => Promise<T>, target?: CdpChildTarget): Promise<T>
  /**
   * 子 target 列表（OOPIF 用）。
   *
   * 实测：**跨站点 iframe 的 `targetId` 就等于它的 `frameId`**，
   * 所以这里拿到的句柄可以直接当帧标识用。
   * 同源 iframe 不会出现在这里（它是同一进程，快照里的多份 document 已覆盖）。
   */
  children?(): CdpChildTarget[]
}

export interface ObserveDeps {
  /** 在页面内执行脚本（isolated world、主帧）。 */
  runScript: (source: string) => Promise<unknown>
  port: ObservationPort
  /** 目标数上限（H30）。 */
  limit?: number
  /** 候选数上限（H30）。 */
  candidateLimit?: number
  /** 观察的是哪个帧；省略为主帧。 */
  target?: CdpChildTarget
  /**
   * 解析模式。
   *
   * - `snapshot`（默认）：用快照给候选的 `backendNodeId` 直接取 AX，**省掉命中测试**；
   *   目标几何也从同一份快照里查，省掉每目标一次 `getContentQuads`。
   * - `probe`：走命中测试（浏览器权威判定"这个点上最顶层是谁"）。
   *
   * 两者的差别只在**候选是否自带身份**：脚本补足的那些候选没有身份，
   * 两种模式下都会对它们做命中测试。
   *
   * **代价**：`snapshot` 模式不再检查"候选在中心点是否真的可点"，
   * 因此判不出被遮挡（实测滚动后 3–8 例）。要恢复这一层，需要 A2（绘制次序判遮挡）。
   */
  mode?: 'snapshot' | 'probe'
  /**
   * 遮挡判定（A2）。
   *
   * - `'auto'`（默认）：**页面已滚动时才开**——实测遮挡只在形变后出现
   *   （静止 0 例，滚动后 4399 有 8 例、163 有 3 例）；
   * - `'on'`：强制开；
   * - `'off'`：关。
   *
   * 开启会额外付一次快照的 `computedStyles`（`background-color` / `opacity`）与绘制次序。
   */
  occlusion?: 'auto' | 'on' | 'off'
}

export interface ObserveResult {
  map: PageMap
  dsl: string
  stats: {
    candidates: number
    /** 脚本因候选上限停下（真实候选数可能更多）。 */
    candidatesTruncated: boolean
    /** 快照本身耗时（A1：候选来自一次 DOMSnapshot）。 */
    snapshotMs: number
    /** 快照标出的 isClickable 总数（含视口外）。 */
    clickableTotal: number
    /** 其中视口内的数量（截断前）。 */
    inViewportTotal: number
    /** 属于其它 document（iframe）而本轮未收的可点元素数——**可见，不静默丢**。 */
    otherDocumentTotal: number
    /** 子帧坐标换算后未通过自校验、因而没有输出 topRect 的条目数。 */
    topRectUnverified: number
    /** OOPIF（跨站点 iframe）取不到候选或拿不到 iframe 位置的子 target 数。 */
    oopifUnresolved: number
    /** 遮挡判定开启与否（A2）。 */
    occlusion: 'on' | 'off'
    /** 被遮挡判定剔除的候选数。 */
    occludedDropped: number
    /** 本次看到的子 target 数（OOPIF 才有）。 */
    oopifTargets: number
    oopifClickableTotal: number
    oopifInViewportTotal: number
    oopifDocuments: number
    planned: number
    targets: number
    scriptMs: number
    probeMs: number
    /** 单次 CDP 调用的最大耗时——用来看"有没有哪一步突然变慢"。 */
    maxCallMs: number
  }
}

const now = (): number => Number(process.hrtime.bigint() / 1000n) / 1000

/** AX 节点 → `resolveTargetFromAx` 需要的最小形状。 */
interface RawAxNode {
  nodeId: string
  parentId?: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  backendDOMNodeId?: number
  properties?: { name?: string; value?: { value?: unknown } }[]
}

function toAxLike(node: RawAxNode): AxLikeNode {
  return {
    nodeId: node.nodeId,
    ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
    ...(node.role === undefined ? {} : { role: node.role }),
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(node.backendDOMNodeId === undefined ? {} : { backendDOMNodeId: node.backendDOMNodeId }),
    ...(node.ignored === undefined ? {} : { ignored: node.ignored }),
    ...(node.properties === undefined ? {} : { properties: node.properties })
  }
}

/**
 * 跑一次完整观察。
 *
 * 顺序是刻意的：**先脚本出几何，再逐个探测**。
 * 反过来（先取全树 AX）会撞上 758 ms / 冻结 470 ms 的老问题。
 */
export async function observePageMap(deps: ObserveDeps): Promise<ObserveResult> {
  const { runScript, port } = deps
  const target = deps.target
  const limit = deps.limit ?? 300
  const candidateLimit = deps.candidateLimit ?? CANDIDATE_LIMIT
  const mode = deps.mode ?? 'probe'
  const targetOption = target === undefined ? {} : { target }
  let maxCallMs = 0

  const scriptStarted = now()
  const viewportResult = parseObservationResult(await runScript(buildObservationScript({ kind: 'viewport' })))
  if (viewportResult.kind !== 'viewport') {
    throw new Error('viewport 查询返回了意外的 kind: ' + viewportResult.kind)
  }
  const scriptMs = now() - scriptStarted

  /*
   * A1：候选来自**一次 `DOMSnapshot`**，不再"扫全部元素再截断"。
   *
   * 实测依据（4399 首屏）：视口内 573 个元素，按 DOM 顺序取前 300 只能折叠出 139 个目标；
   * 快照直接标出 1619 个 `isClickable`、其中视口内 258 个，而且**一次 RPC**（42–93 ms）
   * 就换掉了 300 次逐候选命中测试。
   *
   * 注意 `computedStyles` 是必填参数（不给会 `command-failed`）；
   * 这里给空数组——样式只有画遮挡判定才需要，A2 尚未启用。
   */
  /*
   * 遮挡判定（A2）：默认**只在页面已滚动时**开启。
   * 实测遮挡只在形变后出现（静止 0 例，滚动后 4399 有 8 例、163 有 3 例）。
   * 开启要额外取 ackground-color / opacity 与绘制次序；computedStyles 是必填参数。
   */
  const occlusionSetting = deps.occlusion ?? 'auto'
  const occlusionEnabled = occlusionSetting === 'on'
    || (occlusionSetting === 'auto' && viewportResult.viewport.scrollY > 0)
  const snapshotStarted = now()
  const snapshot = await port.send<Record<string, unknown>>(
    'DOMSnapshot.captureSnapshot',
    occlusionEnabled
      ? { computedStyles: ['background-color', 'opacity'], includePaintOrder: true }
      : { computedStyles: [], includePaintOrder: false },
    targetOption
  )
  const snapshotMs = now() - snapshotStarted
  const coverage = extractSnapshotCoverage(snapshot, target?.targetId)

  const { documents, strings } = snapshot as { documents?: { frameId?: number }[]; strings?: string[] }
  const documentCount = documents?.length ?? 0
  const rootFrameIndex = documents?.[0]?.frameId
  const rootFrameId = rootFrameIndex === undefined ? undefined : strings?.[rootFrameIndex]

  const extracted = extractCandidates(snapshot, {
    viewport: {
      width: viewportResult.viewport.width,
      height: viewportResult.viewport.height,
      scrollX: viewportResult.viewport.scrollX,
      scrollY: viewportResult.viewport.scrollY,
      devicePixelRatio: viewportResult.viewport.devicePixelRatio
    },
    limit: candidateLimit,
    // 同源子帧不是独立 target，主 session 就能取 AX ⇒ 全部收录
    onlyDocumentIndex: null
  })

  /*
   * ② **配额没满就补**：快照的 `isClickable` 召回比"页面里能匹配到的可交互元素"更宽
   * （实测 4399 260 vs 255、163 76 vs 56、百度 47 vs 32），但它**也会漏**——
   * 那些"容器元素"探测后会解析到某个可交互祖先，而那个祖先未必被标 `isClickable`。
   * 实测 MDN 改用快照后目标从 23 掉到 11，就是这么丢的。
   *
   * 所以取**并集**：快照优先（一次 RPC 就能覆盖绝大多数），配额没满时再用脚本补齐。
   * 按 rect 去重，避免把同一块位置算两遍。
   */
  /*
   * ② **配额没满就补**：快照的 `isClickable` 召回比"页面里能匹配到的可交互元素"更宽
   * （实测 4399 260 vs 255、163 76 vs 56、百度 47 vs 32），但它**也会漏**——
   * 实测同一个页面上 `<a href>` 被标 `isClickable=true`，而**纯 `<button>` 是 `false`**
   * （三份文档一致复现）。也就是说光靠快照会漏掉按钮。
   *
   * 所以取**并集**：快照优先，配额没满时用脚本补齐；按 rect 去重。
   */
  let candidatePool: MapCandidate[] = [...extracted.candidates]
  /*
   * **总是补**，而不是"配额没满才补"。
   *
   * 之前的条件是 `length < limit`：快照一旦自己填满配额，脚本这一路就永远不跑，
   * 而 `isClickable` 实测**漏 `<button>`**——按钮就再也没机会进来。
   * 脚本扫描一次只要十几毫秒，比丢掉按钮便宜得多。
   */
  {
    const fill = parseObservationResult(
      await runScript(buildObservationScript({ kind: 'rects', limit: candidateLimit }))
    )
    if (fill.kind === 'rects' && fill.candidates.length > 0) {
      const seen = new Set(candidatePool.map((candidate) => candidate.rect.join(',')))
      for (const candidate of fill.candidates) {
        const key = candidate.rect.join(',')
        if (seen.has(key)) continue
        seen.add(key)
        candidatePool.push({ index: 0, tag: candidate.tag, rect: candidate.rect })
      }
    }
  }

  /*
   * ③ **按"是否像可交互元素"重排**，再截断。
   *
   * 之前是"快照的全部优先"，而快照里只有 `isClickable`（实测漏 `<button>`）。
   * 于是按钮可能被链接挤出 300 的名额——这是真实的可达性损失。
   *
   * 优先级：标签本身就像可交互的（A/BUTTON/INPUT/SELECT/TEXTAREA）排 0，其余排 1。
   * 同优先级内保持原有顺序（快照在前），排序是**稳定**的，结果仍可重放。
   */
  const rankOf = (candidate: MapCandidate): number =>
    INTERACTIVE_TAGS.has(candidate.tag.toUpperCase()) ? 0 : 1
  candidatePool = candidatePool.map((candidate, at) => ({ candidate, at }))
    .sort((a, b) => rankOf(a.candidate) - rankOf(b.candidate) || a.at - b.at)
    .map((entry) => entry.candidate)

  const capped = candidatePool.slice(0, candidateLimit)
    .map((candidate, index) => ({ ...candidate, index }))
  const droppedByCap = candidatePool.length - capped.length

  /*
   * **OOPIF（跨站点 iframe）**：它的文档**不在主快照里**——实测跨站点 iframe 时
   * `snapshot.documents` 只有 1 份（主帧），且 `children()` 里有 1 个 `type=iframe`
   * 的子 target（其 `targetId` **等于** 该帧的 `frameId`）。
   *
   * 所以子帧必须**单独取一份快照**，并且用**子 target** 去探测。
   * 子帧视口尺寸取 iframe 元素的 quad（近似，但那是唯一可用且权威的值）。
   */
  const childBounds = new Map<CdpChildTarget, Map<number, Rect>>()
  const frameOffsets = new Map<string, { x: number; y: number }>()
  const oopifCandidates: { candidate: MapCandidate; target: CdpChildTarget }[] = []
  const oopifDebug = { clickable: 0, inViewport: 0, docs: 0 }
  const oopifDropped: string[] = []
  const children = port.children?.() ?? []
  for (const child of children) {
    if (child.type !== 'iframe' && child.type !== 'page') continue
    let ownerOffset: { x: number; y: number } | undefined
    try {
      await port.withDomain('DOM', async () => {
        const owner = await port.send<{ backendNodeId?: number }>(
          'DOM.getFrameOwner', { frameId: child.targetId }, targetOption)
        if (typeof owner.backendNodeId !== 'number') return
        const quads = await port.send<{ quads?: number[][] }>(
          'DOM.getContentQuads', { backendNodeId: owner.backendNodeId }, targetOption)
        const quad = quads.quads?.[0]
        if (!quad || quad.length < 8) return
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        const left = Math.min(...xs)
        const top = Math.min(...ys)
        ownerOffset = { x: left, y: top }
      }, target)
    } catch {
      // 拿不到 iframe 位置：该帧候选仍可收录，但只有帧内坐标
    }
    if (ownerOffset) frameOffsets.set(child.targetId, ownerOffset)
    else oopifDropped.push(child.attachmentId)
    try {
      const subSnap = await port.send<Record<string, unknown>>(
        'DOMSnapshot.captureSnapshot',
        { computedStyles: [], includePaintOrder: false },
        { target: child })
      childBounds.set(child, extractNodeBounds(subSnap, viewportResult.viewport.devicePixelRatio))
      const childCoverage = extractSnapshotCoverage(subSnap, child.targetId)
      coverage.closedShadowNodes += childCoverage.closedShadowNodes
      coverage.surfaces.push(...childCoverage.surfaces)
      const subExtracted = extractCandidates(subSnap, {
        viewport: {
          /*
           * **OOPIF 不做视口过滤**：拿不到可靠的"该帧视口尺寸"——
           * `getContentQuads(iframe 元素)` 拿到的是 iframe 在父帧里的盒子，
           * 不等于帧内容区的尺寸（边框、滚动条、内部布局都会差）。
           *
           * 给一个足够大的视口就等于跳过过滤。这与 §37.2 对同源子帧的处理一致：
           * **宁可多给，也不因为坐标系/尺寸不准而丢元素**。
           * 代价是子帧里滚出可视区的元素也会进图——已记录为已知局限。
           */
          width: 100000,
          height: 100000,
          scrollX: 0,
          scrollY: 0,
          devicePixelRatio: viewportResult.viewport.devicePixelRatio
        },
        limit: candidateLimit,
        onlyDocumentIndex: 0,
        childTarget: true
      })
      oopifDebug.clickable += subExtracted.clickableTotal
      oopifDebug.inViewport += subExtracted.inViewportTotal
      oopifDebug.docs += Array.isArray((subSnap as { documents?: unknown[] }).documents) ? ((subSnap as { documents?: unknown[] }).documents as unknown[]).length : 0
      for (const candidate of subExtracted.candidates) {
        oopifCandidates.push({
          candidate: {
            index: 0,
            tag: candidate.tag,
            rect: candidate.rect,
            documentIndex: 1,
            frameId: child.targetId,
            backendNodeId: candidate.backendNodeId
          },
          target: child
        })
      }
    } catch {
      oopifDropped.push(child.attachmentId)
    }
  }

  /* OOPIF 候选并入同一个候选集，但探测时要发往**各自的子 target**。 */
  const oopifTargetByIndex = new Map<number, CdpChildTarget>()
  for (const entry of oopifCandidates) {
    entry.candidate.index = capped.length
    capped.push(entry.candidate)
    oopifTargetByIndex.set(entry.candidate.index, entry.target)
  }

  /*
   * 遮挡判定（A2）：把被判为"完全遮住"的主帧候选剔掉。
   *
   * 依据 §24 的受控 fixture：六种情形与命中测试 6/6 一致；真实站点上 0 误杀。
   * 所以**剔除是安全的**（不会误杀），但会漏判（10–13%，多半是 overflow 裁剪）——
   * 本步只减少错误目标，不承诺找出全部不可点元素。
   */
  let occludedDropped = 0
  if (occlusionEnabled) {
    const nodes = extractOcclusionNodes(snapshot, viewportResult.viewport.devicePixelRatio, ['background-color', 'opacity'])
    const { occluded } = findOccluded(nodes)
    if (occluded.size > 0) {
      for (let i = capped.length - 1; i >= 0; i--) {
        const candidate = capped[i]
        if ((candidate.documentIndex ?? 0) > 0) continue      // 只对主帧判定
        if (candidate.backendNodeId === undefined) continue
        if (!occluded.has(candidate.backendNodeId)) continue
        capped.splice(i, 1)
        occludedDropped++
      }
    }
  }

  const plans = planProbes(capped, viewportResult.viewport)
  /*
   * 子帧坐标换算（R2 / H29）：把子帧元素的**帧内坐标**换到**顶层视口坐标**。
   *
   * R2 禁止的是"累加自己算的偏移"；这里**每一层都取权威几何**：
   *   `DOM.getFrameOwner({frameId})` → 该帧的 `<iframe>` 元素
   *   `DOM.getContentQuads({backendNodeId})` → 它在**父帧视口**里的 quad
   *
   * 实测（同源 iframe）：iframe 在 [30,120]、帧内按钮在 [60,40]、顶层真值 [90,160]；
   * 换算后用顶层坐标 `getNodeForLocation` 命中的正是同一个元素。
   *
   * 任何一层拿不到几何就**不换算**（不返回近似值），该条目保留帧内坐标并由 `frameId` 标明适用域。
   */
  let selfCheckFailed = 0
  const subframeIds = [...new Set(
    capped.filter((candidate) => (candidate.documentIndex ?? 0) > 0 && !oopifTargetByIndex.has(candidate.index))
      .map((candidate) => candidate.frameId)
      .filter((frameId): frameId is string => typeof frameId === 'string')
  )]
  if (subframeIds.length > 0) {
    try {
      const tree = await port.withDomain('Page', () =>
        port.send<{ frameTree?: { frame?: { id?: string }; childFrames?: unknown[] } }>('Page.getFrameTree', {}, targetOption))
      const rootFrameId = tree?.frameTree?.frame?.id
      if (typeof rootFrameId === 'string') {
        // 把帧树摊平成 "子帧 → 父帧"。
        // **结构注意**：`childFrames` 与 `frame` 是**兄弟**（`{ frame, childFrames }`），
        // 不是 `frame.childFrames` —— 按后者读会永远拿到 0 个子帧。
        const parents = new Map<string, string | null>()
        const flatten = (node: unknown, parent: string | null): void => {
          const entry = node as { frame?: { id?: string }; childFrames?: unknown[] } | undefined
          const frame = entry?.frame
          if (!frame || typeof frame.id !== 'string') return
          parents.set(frame.id, parent)
          for (const child of entry?.childFrames ?? []) flatten(child, frame.id)
        }
        flatten(tree.frameTree, null)

        const ownerOffsets = new Map<string, { x: number; y: number }>()
        await port.withDomain('DOM', async () => {
          for (const frameId of subframeIds) {
            try {
              const owner = await port.send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId }, targetOption)
              if (typeof owner.backendNodeId !== 'number') continue
              const quads = await port.send<{ quads?: number[][] }>(
                'DOM.getContentQuads', { backendNodeId: owner.backendNodeId }, targetOption)
              const quad = quads.quads?.[0]
              if (quad && quad.length >= 8) ownerOffsets.set(frameId, { x: quad[0], y: quad[1] })
            } catch {
              // 单帧失败不影响其它帧；该帧保持"只有帧内坐标"
            }
          }
        }, target)

        for (const [frameId, offset] of computeFrameOffsets({ frameId: rootFrameId }, ownerOffsets, parents)) {
          frameOffsets.set(frameId, offset)
        }
      }
    } catch {
      // 帧树拿不到就只给帧内坐标——比给错坐标好
    }
  }
  /**
   * 候选 → 身份（`backendNodeId`）。
   *
   * 快照给的候选**自带身份**，所以可以直接取 AX，省掉一次 `DOM.getNodeForLocation`。
   * 脚本补足的候选没有身份，仍然走命中测试。
   */
  const candidateByIndex = new Map<number, MapCandidate>()
  for (const candidate of capped) candidateByIndex.set(candidate.index, candidate)
  /** 同一份快照里所有节点的几何：目标几何直接查这里，省掉每目标一次 `getContentQuads`。 */
  const snapshotBounds = mode === 'snapshot'
    ? extractNodeBounds(snapshot, viewportResult.viewport.devicePixelRatio)
    : extractNodeBounds(snapshot, viewportResult.viewport.devicePixelRatio, 1)
  const resolutions: ProbeResolution[] = []

  const probeStarted = now()

  /** 处理单个探测点。抽成函数是为了让域作用域只包一层，而不是散在循环里。 */
  const probeOne = async (plan: Extract<ProbePlan, { outcome: 'planned' }>): Promise<void> => {
    const callStarted = now()
    // OOPIF 候选必须发往它自己的子 target；其余走主 session
    const sendOption = oopifTargetByIndex.has(plan.index) ? { target: oopifTargetByIndex.get(plan.index) } : targetOption
    let hitBackend: number | undefined

    // ① 优先用快照给的身份：省掉一次命中测试。
    // 子帧候选（plan.frameId 存在）**必须**用身份：getNodeForLocation 只吃主帧视口坐标，
    // 拿帧内坐标去打点会命中错的东西。
    if (mode === 'snapshot' || plan.frameId !== undefined) hitBackend = candidateByIndex.get(plan.index)?.backendNodeId

    // ② 没有身份（脚本补足的候选）才做命中测试
    if (hitBackend === undefined) {
      let hit: { backendNodeId?: number; frameId?: string } | undefined
      try {
        hit = await port.send<{ backendNodeId?: number; frameId?: string }>(
          'DOM.getNodeForLocation',
          { x: plan.point.x, y: plan.point.y },
          sendOption
        )
      } catch {
        // 视口内但拿不到节点：H26 的 probe-failed，不与其他失效合并
        resolutions.push({ index: plan.index, hit: false })
        maxCallMs = Math.max(maxCallMs, now() - callStarted)
        return
      }
      // A root hit can land inside an iframe. Its backend ID belongs to that frame.
      if (!rootFrameId || !hit?.frameId || hit.frameId === rootFrameId) hitBackend = hit?.backendNodeId
      if (hitBackend === undefined) {
        resolutions.push({ index: plan.index, hit: false })
        maxCallMs = Math.max(maxCallMs, now() - callStarted)
        return
      }
    }

    /*
     * H25 已废止（§31）：改用 `getAXNodeAndAncestors`。
     *
     * 我们只需要"节点 + 祖先链"，而 `getPartialAXTree(fetchRelatives:true)` 会**连兄弟和子节点
     * 一起带回**——在子节点多的节点上实测 **6 ms / 7 节点 / 6507 B**，
     * 而 `getAXNodeAndAncestors` 是 **1 ms / 6 节点 / 6160 B**，快 6 倍且数据更少。
     * 两者都含 `RootWebArea`，所以 H32 的截断判据照样成立。
     */
    const ax = await port.send<{ nodes: RawAxNode[] }>(
      'Accessibility.getAXNodeAndAncestors',
      { backendNodeId: hitBackend },
      sendOption
    )
    const nodes = (ax.nodes ?? []).map(toAxLike)
    const hitNode = nodes.find((node) => node.backendDOMNodeId === hitBackend)
    if (!hitNode) {
      resolutions.push({ index: plan.index, hit: true, target: hitBackend, role: '', name: '', truncated: true })
      maxCallMs = Math.max(maxCallMs, now() - callStarted)
      return
    }

    const resolved = resolveTargetFromAx(nodes, hitNode)
    if (resolved.kind === 'resolved') {
      resolutions.push({
        index: plan.index,
        hit: true,
        target: resolved.backendNodeId,
        role: resolved.role,
        name: resolved.name,
        matchedCandidate: resolved.backendNodeId === candidateByIndex.get(plan.index)?.backendNodeId,
        ...(resolved.fallback === null ? {} : { fallback: resolved.fallback })
      })
    } else if (resolved.kind === 'truncated') {
      resolutions.push({ index: plan.index, hit: true, target: hitBackend, role: '', name: '', truncated: true })
    } else {
      resolutions.push({ index: plan.index, hit: false })
    }
    maxCallMs = Math.max(maxCallMs, now() - callStarted)
  }

  // 域按作用域持有（H16）：观察一结束就释放，不在会话期间常驻——
  // 实测 AX 域长持有会让渲染进程内存持续上涨（比对照组多 5.6 MB / 20 s）。
  const targetGeometry = new Map<string, TargetGeometry>()
  const geometryAttempts = new Set<string>()
  const planByIndex = new Map(plans.map(plan => [plan.index, plan]))
  let groupStart = 0
  await port.withDomain('DOM', async () => {
    await port.withDomain('Accessibility', async () => {
      // 主帧（含同源子帧）的候选
      for (const plan of plans) {
        if (plan.outcome !== 'planned') continue
        if (oopifTargetByIndex.has(plan.index)) continue
        await probeOne(plan)
      }
    }, target)
    await collectTargetGeometry(target, snapshotBounds)
  }, target)

  /*
   * OOPIF 的候选要发往**子 target**，而域是**按 target 计数**的
   * （实测：不先在该子 target 上取域，会 `domain-not-acquired`）。
   * 所以每个子 target 单独包一层作用域。
   */
  for (const child of new Set(oopifTargetByIndex.values())) {
    const childPlans = plans.filter((plan) => plan.outcome === 'planned' && oopifTargetByIndex.get(plan.index) === child)
    if (childPlans.length === 0) continue
    await port.withDomain('DOM', async () => {
      await port.withDomain('Accessibility', async () => {
        for (const plan of childPlans) {
          if (plan.outcome !== 'planned') continue
          await probeOne(plan)
        }
      }, child)
      await collectTargetGeometry(child, childBounds.get(child))
    }, child)
  }
  // Verify top-level geometry against the resolved node and its frame.
  if (frameOffsets.size > 0) {
    await port.withDomain('DOM', async () => {
      const verified = new Set<string>()
      for (const resolution of resolutions) {
        if (!resolution.hit || resolution.truncated) continue
        const plan = planByIndex.get(resolution.index)
        const frameId = plan?.outcome === 'planned' ? plan.frameId : undefined
        if (frameId === undefined) continue
        const offset = frameOffsets.get(frameId)
        const key = pageMapTargetKey(resolution.target, frameId)
        const geometry = targetGeometry.get(key)
        if (!offset || !geometry || verified.has(key)) continue
        verified.add(key)
        try {
          const origin = [offset.x, offset.y] as const
          const topRect = checkedRoundTrip({ space: 'frame-viewport', frameId, values: geometry.rect },
            rect => frameToTop(rect, origin), rect => topToFrame(rect, frameId, origin)).values
          const [left, top, width, height] = topRect
          const hit = await port.send<{ backendNodeId?: number; frameId?: string }>(
            'DOM.getNodeForLocation',
            { x: Math.round(left + width / 2), y: Math.round(top + height / 2) },
            targetOption
          )
          if (hit.backendNodeId === resolution.target && hit.frameId === frameId) {
            geometry.topRect = topRect
            continue
          }
        } catch {
          // Retain the frame-local rectangle when top-level hit testing cannot confirm it.
        }
        selfCheckFailed++
      }
    }, target)
  }
  const probeMs = now() - probeStarted

  async function collectTargetGeometry(sessionTarget: CdpChildTarget | undefined, bounds?: ReadonlyMap<number, Rect>) {
    for (; groupStart < resolutions.length; groupStart++) {
      const resolution = resolutions[groupStart]
      if (!resolution.hit || resolution.truncated || resolution.role === 'RootWebArea' || resolution.role === 'WebArea') continue
      const plan = planByIndex.get(resolution.index)
      if (plan?.outcome !== 'planned') continue
      const key = pageMapTargetKey(resolution.target, plan.frameId)
      if (geometryAttempts.has(key)) continue
      geometryAttempts.add(key)
      let rect = bounds?.get(resolution.target)
      // Quads from the root session are not frame-local for same-process descendants.
      if (!rect && (plan.frameId === undefined || sessionTarget !== target)) {
        try {
          const { quads } = await port.send<{ quads?: number[][] }>(
            'DOM.getContentQuads', { backendNodeId: resolution.target }, { target: sessionTarget })
          const quad = quads?.[0]
          if (quad && quad.length >= 8) {
            const xs = [quad[0], quad[2], quad[4], quad[6]]
            const ys = [quad[1], quad[3], quad[5], quad[7]]
            const left = Math.min(...xs)
            const top = Math.min(...ys)
            rect = [left, top, Math.max(...xs) - left, Math.max(...ys) - top]
          }
        } catch {
          // The confirmed candidate box is still usable if layout changed during observation.
        }
      }
      if (!rect && resolution.matchedCandidate) rect = plan.rect
      if (rect) targetGeometry.set(key, { rect })
    }
  }

  const map = assemblePageMap(plans, resolutions, {
    limit,
    targetGeometry,
    scope: {
      documents: documentCount,
      includedDocuments: documentCount,
      excludedCandidates: extracted.otherDocumentTotal
    }
  })
  if (oopifDropped.length > 0) map.warnings.push(`oopif-unresolved: ${oopifDropped.length}`)
  map.coverage = coverage
  if (coverage.closedShadowNodes > 0) map.warnings.push(`page-js-degraded: closed-shadow-root (${coverage.closedShadowNodes} DOM nodes)`)
  if (coverage.surfaces.length > 0) map.warnings.push(`not-structurable: ${coverage.surfaces.length} canvas/flash surfaces`)
  return {
    map,
    dsl: toDsl(map),
    stats: {
      candidates: capped.length,
      candidatesTruncated: extracted.truncated || droppedByCap > 0,
      planned: plans.filter((plan) => plan.outcome === 'planned').length,
      targets: map.entries.length,
      scriptMs: +scriptMs.toFixed(1),
      snapshotMs: +snapshotMs.toFixed(1),
      clickableTotal: extracted.clickableTotal,
      inViewportTotal: extracted.inViewportTotal,
      otherDocumentTotal: extracted.otherDocumentTotal,
      topRectUnverified: selfCheckFailed,
      oopifUnresolved: oopifDropped.length,
      occlusion: occlusionEnabled ? 'on' : 'off',
      occludedDropped,
      oopifTargets: children.length,
      oopifClickableTotal: oopifDebug.clickable,
      oopifInViewportTotal: oopifDebug.inViewport,
      oopifDocuments: oopifDebug.docs,
      probeMs: +probeMs.toFixed(1),
      maxCallMs: +maxCallMs.toFixed(2)
    }
  }
}

/** 便于上层判别：脚本契约被违反时应当直接失败而不是悄悄降级。 */
export function isScriptContractViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as ObservationScriptError).code === 'script-contract-violation')
}


























