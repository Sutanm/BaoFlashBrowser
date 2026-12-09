import type { WindowController } from './types'
import { CdpHubError, openCdpSession } from '../cdp-hub'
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
