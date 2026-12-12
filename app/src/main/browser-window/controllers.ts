import type { WindowController } from './types'
import { CdpHubError, openCdpSession } from '../cdp-hub'
import { observePageMap } from '../cdp-observe'
import { makeObservationId, toTargetRefs } from '../capability-page-map'
import type { TargetProducer } from '../../shared/capability'
import { OBSERVATION_WORLD_ID } from '../cdp-observation-scripts'
import { tabRegistry } from '../tab-registry'
import type { TabIdentitySnapshot } from '../tab-registry'

export const controllers = new Map<number, WindowController>()

function resolveTabPage(tabId: number) {
  const identity = tabRegistry.snapshot(tabId)
  if (!identity) throw new CdpHubError('binding-stale')
  const controller = [...controllers.values()].find(({ window }) => window.id === identity.windowId)
  const contents = controller?.resolveCdpPage(tabId)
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

export async function observeTabPageMap(tabId: number, options: { limit?: number; mode?: 'snapshot' | 'probe'; occlusion?: 'auto' | 'on' | 'off'; producedBy?: TargetProducer } = {}) {
  const { contents, identity } = resolveTabPage(tabId)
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
    /*
     * 顺带产出**合同里的短引用**：Page Map 说明"看见了什么"，
     * 而 Agent / Workflow / 人共同使用需要带代际、带产出者、可校验的地址。
     * 校验统一走 `validateTargetRef`，这里只负责产出。
     */
    const observationId = makeObservationId(snapshot, ++observationSequence)
    const refs = toTargetRefs(result.map, snapshot, {
      producedBy: options.producedBy ?? 'agent',
      observationId
    })
    return { identity: snapshot, map: result.map, dsl: result.dsl, stats: result.stats, refs, observationId }
  } finally {
    await session.close()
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




