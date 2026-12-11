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
import { assemblePageMap, planProbes, toDsl } from './cdp-page-map'
import type { MapCandidate, PageMap, ProbeResolution } from './cdp-page-map'
import { buildObservationScript, CANDIDATE_LIMIT, parseObservationResult } from './cdp-observation-scripts'
import type { ObservationScriptError } from './cdp-observation-scripts'

/** 编排需要的最小 CDP 面（便于用假实现测试）。 */
export interface ObservationPort {
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { target?: CdpChildTarget }
  ): Promise<T>
  withDomain<T>(domain: CdpDomain, run: () => Promise<T>, target?: CdpChildTarget): Promise<T>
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
}

export interface ObserveResult {
  map: PageMap
  dsl: string
  stats: {
    candidates: number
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
  const targetOption = target === undefined ? {} : { target }
  let maxCallMs = 0

  const scriptStarted = now()
  const viewportResult = parseObservationResult(await runScript(buildObservationScript({ kind: 'viewport' })))
  if (viewportResult.kind !== 'viewport') {
    throw new Error('viewport 查询返回了意外的 kind: ' + viewportResult.kind)
  }
  const rectsResult = parseObservationResult(
    await runScript(buildObservationScript({ kind: 'rects', limit: candidateLimit }))
  )
  if (rectsResult.kind !== 'rects') {
    throw new Error('rects 查询返回了意外的 kind: ' + rectsResult.kind)
  }
  const scriptMs = now() - scriptStarted

  const plans = planProbes(rectsResult.candidates as MapCandidate[], viewportResult.viewport)
  const resolutions: ProbeResolution[] = []

  const probeStarted = now()
  for (const plan of plans) {
    if (plan.outcome !== 'planned') continue
    const callStarted = now()

    let hit: { backendNodeId?: number } | undefined
    try {
      hit = await port.send<{ backendNodeId?: number }>(
        'DOM.getNodeForLocation',
        { x: plan.point.x, y: plan.point.y },
        targetOption
      )
    } catch {
      // 视口内但拿不到节点：H26 的 probe-failed，不与其他失效合并
      resolutions.push({ index: plan.index, hit: false })
      maxCallMs = Math.max(maxCallMs, now() - callStarted)
      continue
    }
    const hitBackend = hit?.backendNodeId
    if (hitBackend === undefined) {
      resolutions.push({ index: plan.index, hit: false })
      maxCallMs = Math.max(maxCallMs, now() - callStarted)
      continue
    }

    // H25：必须 fetchRelatives:true —— 命中项常是候选内部的文本元素，
    // 祖先链是唯一能回到"最近的交互型祖先"的信息来源（describeNode 不给 parentId）。
    const ax = await port.send<{ nodes: RawAxNode[] }>(
      'Accessibility.getPartialAXTree',
      { backendNodeId: hitBackend, fetchRelatives: true },
      targetOption
    )
    const nodes = (ax.nodes ?? []).map(toAxLike)
    const hitNode = nodes.find((node) => node.backendDOMNodeId === hitBackend)
    if (!hitNode) {
      resolutions.push({ index: plan.index, hit: true, target: hitBackend, role: '', name: '', truncated: true })
      maxCallMs = Math.max(maxCallMs, now() - callStarted)
      continue
    }

    const resolved = resolveTargetFromAx(nodes, hitNode)
    if (resolved.kind === 'resolved') {
      resolutions.push({
        index: plan.index,
        hit: true,
        target: resolved.backendNodeId,
        role: resolved.role,
        name: resolved.name,
        ...(resolved.fallback === null ? {} : { fallback: resolved.fallback })
      })
    } else if (resolved.kind === 'truncated') {
      resolutions.push({ index: plan.index, hit: true, target: hitBackend, role: '', name: '', truncated: true })
    } else {
      resolutions.push({ index: plan.index, hit: false })
    }
    maxCallMs = Math.max(maxCallMs, now() - callStarted)
  }
  const probeMs = now() - probeStarted

  const map = assemblePageMap(plans, resolutions, { limit })
  return {
    map,
    dsl: toDsl(map),
    stats: {
      candidates: rectsResult.candidates.length,
      planned: plans.filter((plan) => plan.outcome === 'planned').length,
      targets: map.entries.length,
      scriptMs: +scriptMs.toFixed(1),
      probeMs: +probeMs.toFixed(1),
      maxCallMs: +maxCallMs.toFixed(2)
    }
  }
}

/** 便于上层判别：脚本契约被违反时应当直接失败而不是悄悄降级。 */
export function isScriptContractViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as ObservationScriptError).code === 'script-contract-violation')
}
