import type { WindowController } from './types'
import type { WebContents } from 'electron'
import { CdpHubError, openCdpSession } from '../cdp-hub'
import { observePageMap } from '../cdp-observe'
import { recheckPageAddress } from '../cdp-address'
import { parseDurableTargetSpec } from '../cdp-durable-address'
import { findSnapshotElementIds } from '../cdp-snapshot-candidates'
import type { CapabilityDecision } from '../capability-contract'
import { makeObservationId, toTargetRefs } from '../capability-page-map'
import { createActionWorld } from '../cdp-action-world'
import { runPageAction } from '../capability-actions'
import type { PageActionName } from '../../shared/capability'
import type { ObservationIdentity } from '../capability-page-map'
import { DEFAULT_PROFILE_ID, capabilityFailureText } from '../../shared/capability'
import type { TargetProducer, TargetRef } from '../../shared/capability'
import { validateTargetRef } from '../capability-contract'
import { pageMapTargetKey } from '../cdp-page-map'
import { OBSERVATION_WORLD_ID } from '../cdp-observation-scripts'
import { tabRegistry } from '../tab-registry'
import type { TabIdentitySnapshot } from '../tab-registry'

export const controllers = new Map<number, WindowController>()

function resolveTabController(tabId: number) {
  const identity = tabRegistry.snapshot(tabId)
  if (!identity) throw new CdpHubError('binding-stale')
  const controller = [...controllers.values()].find(({ window }) => window.id === identity.windowId)
  if (!controller) throw new CdpHubError('unavailable')
  return { controller, identity }
}

function resolveTabPage(tabId: number) {
  const { controller, identity } = resolveTabController(tabId)
  const contents = controller.resolveCdpPage(tabId)
  if (!contents || contents.isDestroyed() || contents.isCrashed()) throw new CdpHubError('unavailable')
  return { contents, identity }
}

function currentDocument(identity: TabIdentitySnapshot): TabIdentitySnapshot {
  const result = tabRegistry.resolve(identity.tabId, identity)
  if (!result.ok) throw new CdpHubError(result.reason === 'navigation-stale' ? result.reason : 'binding-stale')
  return result.snapshot
}

export async function openTabCdpSession(tabId: number) {
  const { contents, identity } = resolveTabPage(tabId)
  return openCdpSession(contents, identity)
}

/** Read a frame tree for a specific document without exposing the debugger transport. */
export async function readTabFrameTree(tabId: number) {
  const { contents, identity } = resolveTabPage(tabId)
  const session = await openCdpSession(contents, identity)
  try {
    currentDocument(identity)
    const tree = await session.getFrameTree()
    return { identity: currentDocument(identity), tree }
  } finally {
    await session.close()
  }
}

/** Capture the page view using Electron's native compositor. */
export async function captureTabPage(tabId: number) {
  const { contents, identity } = resolveTabPage(tabId)
  const image = await contents.capturePage()
  return { identity: currentDocument(identity), image }
}

/**
 * 跑一次完整观察，产出 Page Map（A3）。
 *
 * 页面内脚本走 **isolated world 主帧**（实测 `WebFrameMain` 没有
 * `executeJavaScriptInIsolatedWorld`，只有 `WebContents` 有——见契约 §17.1）。
 * CDP 那部分由 hub 的会话承担，域在编排层用 `withDomain` 短持有（H16）。
 */
/** 观察序号：同一次文档（binding+navigation）内的多批引用要能区分开。 */
let observationSequence = 0
interface ObservationBatch {
  expiresAt: number
  producer: TargetProducer
  targets: Set<string>
}
const observations = new Map<number, Map<string, ObservationBatch>>()
const frameRevisions = new WeakMap<WebContents, number>()
const observationLifetimeMs = 60_000
const observationsPerTab = 8

tabRegistry.subscribe(({ tabId, from, to }) => {
  if (!to || from?.bindingId !== to.bindingId || from?.navigationId !== to.navigationId) observations.delete(tabId)
})

/**
 * 把"页面短引用是否还有效"的判定暴露给窗口侧的能力世界。
 *
 * 为什么必须补：`validateTargetRef` 在 `world.observation` 缺失时**直接判失效**
 * （`if (!world.observation || ...) fail('observation-stale')`）。
 * 也就是说能力世界不实现这三个钩子，任何 `TargetRef` 都走不通——
 * A3 产出短引用之后一直是调试钩子在用，能力链路这边没接。
 *
 * `frame` 恒为 true 的理由：观察批次在导航/重建时会被 `tabRegistry.subscribe` 清掉，
 * 而 `observedTarget` 又会核对 target 是否属于该批次；帧级存在性在观察时已经确认过一次。
 */
export function pageAddressWorld() {
  return {
    observation: (tabId: number, id: string): boolean =>
      (observations.get(tabId)?.get(id)?.expiresAt ?? 0) > performance.now(),
    frame: (): boolean => true,
    observedTarget: (target: TargetRef): boolean => {
      const batch = observations.get(target.tabId)?.get(target.observationId)
      return target.kind === 'ax' &&
        batch?.producer === target.producedBy &&
        batch.targets.has(pageMapTargetKey(target.targetId, target.frameId))
    }
  }
}

/**
 * 执行一次页面动作（A4 第一刀）。
 *
 * 调用方（分发器）已经过 `validateCapabilityCall` → `validateTargetRef`，
 * 所以这里**不重复校验代际**；这里只负责：开 session、建真实世界、跑一次动作。
 *
 * **不重试**：重试归 Runtime。
 */
export async function performPageAction(
  tabId: number,
  action: { name: PageActionName } & Record<string, unknown>,
  target?: { targetId?: string; frameId?: string }
) {
  const { contents, identity } = resolveTabPage(tabId)
  currentDocument(identity)
  const session = await openCdpSession(contents, identity)
  try {
    /*
     * 跨站点子帧是独立 target：主 session 既取不到它的 AX，也不该假装取到了。
     * 用 children() 把它们标出来，动作层据此报 rame-unsupported，
     * 而不是退化成 not-found（那会让人以为是元素没了）。
     */
    const unsupportedFrames = new Set(session.children().map((child) => child.targetId))
    /*
     * 端口适配：session 的方法签名与 ActionCdpPort 大体一致。
     * 跨站点子帧（OOPIF）要按帧路由——frameId 就等于该子 target 的 targetId。
     */
    const children = session.children()
    const childByFrame = new Map(children.map((child) => [child.targetId, child]))
    const port = {
      send: (method: string, params?: Record<string, unknown>) => session.send(method, params),
      withDomain: (domain: 'DOM' | 'Accessibility' | 'Page' | 'Animation', run: () => Promise<unknown>) =>
        session.withDomain(domain, run),
      watch: (listener: (method: string, params: unknown) => void) => session.watchPage(listener),
      sendFor: (frame: string | undefined, method: string, params?: Record<string, unknown>) => {
        const child = frame === undefined ? undefined : childByFrame.get(frame)
        return child === undefined ? session.send(method, params) : session.send(method, params, { target: child })
      },
      withDomainFor: (frame: string | undefined, domain: 'DOM' | 'Accessibility' | 'Page' | 'Animation', run: () => Promise<unknown>) => {
        const child = frame === undefined ? undefined : childByFrame.get(frame)
        return child === undefined ? session.withDomain(domain, run) : session.withDomain(domain, run, child)
      }
    }
    const world = createActionWorld({
      port: port as never,
      sink: contents,
      unsupportedFrames: new Set(),
      frameTargets: new Map(children.map((child) => [child.targetId, child.targetId]))
    })
    const { name, ...params } = action
    return await runPageAction(name, params, world, {
      ...(target?.targetId === undefined ? {} : { targetId: target.targetId }),
      ...(target?.frameId === undefined ? {} : { frameId: target.frameId }),
      ...(params.force === true ? { force: true } : {})
    })
  } finally {
    await session.close()
  }
}

export function invalidatePageObservations(tabId: number, contents: WebContents): void {
  observations.delete(tabId)
  frameRevisions.set(contents, (frameRevisions.get(contents) ?? 0) + 1)
}

type ObservationOptions = { limit?: number; mode?: 'snapshot' | 'probe'; occlusion?: 'auto' | 'on' | 'off'; producedBy?: TargetProducer }
export type PageObservation = Awaited<ReturnType<typeof observeTabPageMap>>

/** Main-process entry through the same capability policy and call log as tab actions. */
export async function invokePageObservation(tabId: number, { producedBy = 'agent', ...options }: ObservationOptions = {}) {
  const { controller, identity } = resolveTabController(tabId)
  const result = await controller.runCapability({
    context: { actor: producedBy, profileId: DEFAULT_PROFILE_ID },
    target: { tabId, expectedBindingId: identity.bindingId, expectedNavigationId: identity.navigationId },
    action: { ...options, name: 'page.observe' }
  })
  if (!result.ok) throw new Error(result.message)
  if (!result.observation) throw new Error('page.observe returned no observation')
  return result.observation
}

export async function observeTabPageMap(tabId: number, options: ObservationOptions = {}, expected?: ObservationIdentity) {
  const { contents, identity } = resolveTabPage(tabId)
  if (expected && expected.bindingId !== identity.bindingId) throw new CdpHubError('binding-stale')
  if (expected && expected.navigationId !== identity.navigationId) throw new CdpHubError('navigation-stale')
  const frameRevision = frameRevisions.get(contents)
  const session = await openCdpSession(contents, identity)
  try {
    currentDocument(identity)
    const result = await observePageMap({
      runScript: (source) => contents.executeJavaScriptInIsolatedWorld(OBSERVATION_WORLD_ID, [{ code: source }]),
      port: session,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.occlusion === undefined ? {} : { occlusion: options.occlusion })
    })
    const snapshot = currentDocument(identity)
    if (frameRevision !== frameRevisions.get(contents)) throw new CdpHubError('navigation-stale')
    /*
     * 顺带产出**合同里的短引用**：Page Map 说明"看见了什么"，
     * 而 Agent / Workflow / 人共同使用需要带代际、带产出者、可校验的地址。
     * 校验统一走 `validateTargetRef`，这里只负责产出。
     */
    const observationId = makeObservationId(snapshot, ++observationSequence)
    const producer = options.producedBy ?? 'agent'
    const refs = toTargetRefs(result.map, snapshot, { producedBy: producer, observationId })
    const now = performance.now()
    const batches = observations.get(tabId) ?? new Map<string, ObservationBatch>()
    for (const [id, batch] of batches) {
      if (batch.expiresAt <= now) batches.delete(id)
    }
    if (batches.size >= observationsPerTab) batches.delete(batches.keys().next().value!)
    batches.set(observationId, {
      expiresAt: now + observationLifetimeMs,
      producer,
      targets: new Set(result.map.entries.map(entry => pageMapTargetKey(entry.target, entry.frameId)))
    })
    observations.set(tabId, batches)
    return { identity: snapshot, map: result.map, dsl: result.dsl, stats: result.stats, refs, observationId }
  } finally {
    await session.close()
  }
}

interface FrameTree {
  frame: { id: string }
  childFrames?: FrameTree[]
}

function hasFrame(tree: FrameTree | undefined, frameId: string): boolean {
  return tree?.frame?.id === frameId || (tree?.childFrames?.some(child => hasFrame(child, frameId)) ?? false)
}

/** Check a minted short reference against the current document and live frame tree. */
function checkObservedTarget(ref: TargetRef, frameExists: boolean): CapabilityDecision {
  return validateTargetRef(ref, {
    tab: (tabId) => {
      const snapshot = tabRegistry.snapshot(tabId)
      return snapshot && { ...snapshot, loading: false, flashContent: false }
    },
    blockedByLease: () => false,
    shellElement: () => false,
    observation: (tabId, id) => (observations.get(tabId)?.get(id)?.expiresAt ?? 0) > performance.now(),
    frame: () => frameExists,
    observedTarget: target => {
      const batch = observations.get(target.tabId)?.get(target.observationId)
      return target.kind === 'ax' && batch?.producer === target.producedBy &&
        batch.targets.has(pageMapTargetKey(target.targetId, target.frameId))
    }
  })
}

export async function validateObservedTarget(ref: TargetRef) {
  const check = (frameExists: boolean) => checkObservedTarget(ref, frameExists)
  const initial = check(true)
  if (!initial.ok) return initial
  let session
  try {
    if (ref.frameId === undefined) {
      resolveTabPage(ref.tabId)
      return check(true)
    }
    session = await openTabCdpSession(ref.tabId)
    const { frameTree } = await session.getFrameTree() as { frameTree?: FrameTree }
    return check(hasFrame(frameTree, ref.frameId) || session.children().some(child => child.targetId === ref.frameId))
  } catch {
    const current = check(false)
    return current.ok ? { ok: false as const, code: 'observation-stale' as const, message: capabilityFailureText['observation-stale'] } : current
  } finally {
    await session?.close()
  }
}

/** Check a fresh hit against the registered reference before returning its original identity. */
export async function recheckObservedTarget(ref: TargetRef) {
  const initial = checkObservedTarget(ref, true)
  if (!initial.ok) return initial
  let session
  try {
    session = await openTabCdpSession(ref.tabId)
    const { frameTree } = await session.getFrameTree() as { frameTree?: FrameTree }
    const afterFrameTree = checkObservedTarget(ref, true)
    if (!afterFrameTree.ok) return afterFrameTree
    const frameId = ref.frameId ?? frameTree?.frame?.id
    const child = ref.frameId === undefined ? undefined : session.children().find(target => target.targetId === ref.frameId)
    if (!frameId || (!child && !hasFrame(frameTree, frameId))) return { ok: false as const, code: 'frame-gone' as const }
    const result = await recheckPageAddress(session, Number(ref.targetId), frameId, child)
    const current = checkObservedTarget(ref, true)
    return current.ok ? result : current
  } catch {
    const current = checkObservedTarget(ref, true)
    return current.ok ? { ok: false as const, code: 'not-resolved' as const } : current
  } finally {
    await session?.close()
  }
}

/** Re-read a persisted recipe and return a new short reference in the current document. */
export async function resolveDurablePageTarget(tabId: number, recipe: unknown, producedBy: TargetProducer = 'agent') {
  const spec = parseDurableTargetSpec(recipe)
  if (!spec) return { ok: false as const, code: 'invalid-target' as const }
  let session
  try {
    const { contents, identity } = resolveTabPage(tabId)
    if (URL.parse(contents.getURL())?.origin !== spec.origin) return { ok: false as const, code: 'not-resolved' as const }
    const observation = await invokePageObservation(tabId, { producedBy })
    currentDocument(identity)
    session = await openCdpSession(contents, identity)
    const snapshot = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] })
    currentDocument(identity)
    const matches = findSnapshotElementIds(snapshot, spec.locator.value)
    if (matches.length > 1) return { ok: false as const, code: 'ambiguous' as const }
    const ref = matches.length === 1 ? observation.refs.find(candidate =>
      candidate.frameId === undefined && candidate.targetId === String(matches[0])) : undefined
    if (!ref) return { ok: false as const, code: 'not-resolved' as const }
    const checked = await recheckObservedTarget(ref)
    return checked.ok ? { ok: true as const, ref } : checked
  } catch (error) {
    if (error instanceof CdpHubError && (error.code === 'binding-stale' || error.code === 'navigation-stale')) {
      return { ok: false as const, code: error.code }
    }
    return { ok: false as const, code: 'not-resolved' as const }
  } finally {
    await session?.close()
  }
}

/** 设置是进程级的：一处改动后所有窗口都要重绘（主题/标题栏 overlay/默认引擎）。 */
export function refreshAllWindows(): void {
  for (const controller of controllers.values()) {
    controller.refreshSettings()
    controller.broadcastSettings()
    /**
     * 设置可能改变**外壳高度**（收藏夹横条就是第一例）：每个窗口都要重排页面视图。
     *
     * 不能只靠 `refreshSettings()`——那条路径只推内部页；外壳的投影要等下一次
     * `publish()`，横条就会"画出来了、页面还压在下面"。
     */
    controller.refreshProjection()
  }
}







