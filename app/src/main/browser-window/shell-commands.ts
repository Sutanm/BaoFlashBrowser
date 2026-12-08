import type { BrowserCommand, BrowserFailureCode } from '../../shared/browser'
import { DEFAULT_PROFILE_ID } from '../../shared/capability'
import type { ActionContext, CapabilityAction, CapabilityInvocation } from '../../shared/capability'
import type { createShellOverlays } from '../shell-overlays'
import type { Tab } from './types'

type Overlays = ReturnType<typeof createShellOverlays>

export function authorizeShellCommand(
  sender: ReturnType<Overlays['sender']>,
  command: BrowserCommand,
  overlays: Pick<Overlays, 'panelVisible' | 'quickVisible'>
): BrowserFailureCode | undefined {
  if (!sender) return 'forbidden-sender'
  if (!command || typeof command !== 'object' || typeof command.type !== 'string') return 'invalid-command'
  if (sender === 'shell' || command.type === 'snapshot') return undefined

  // 引擎面板也能打开设置页，以便导入 Flash 插件。
  const engineAction = command.type === 'set-engine' || command.type === 'remember-engine' ||
    command.type === 'forget-engine' || command.type === 'open-settings'
  if (sender === 'panel' && overlays.panelVisible() && engineAction) return undefined

  // 快捷设置与收藏夹面板共用 quick 文档，收藏当前页仍由外壳发起。
  const settingsAction = command.type === 'set-setting' || command.type === 'open-settings' ||
    command.type === 'open-favorites'
  const bookmarkAction = command.type === 'update-bookmark' || command.type === 'remove-bookmark' ||
    command.type === 'open-bookmark' || command.type === 'create-bookmark-folder' ||
    command.type === 'set-bookmarks-expanded'
  if (sender === 'quick' && overlays.quickVisible() && (settingsAction || bookmarkAction)) return undefined
  /**
   * 快捷设置飞窗里的页面缩放行：与地址栏百分比 chip、`Ctrl+±/0` 同一条命令
   * （`tab.zoom`，作用在活动标签上）。只认快捷设置那一页，收藏夹/历史页不会发这条。
   */
  if (sender === 'quick' && overlays.quickVisible('settings') && command.type === 'zoom') return undefined
  if (sender === 'quick' && command.type === 'select' && overlays.quickVisible('tab-search')) return undefined
  if (sender === 'quick' && overlays.quickVisible('tab-group') &&
      (command.type === 'edit-tab-group' || command.type === 'ungroup-tabs')) return undefined

  return 'forbidden-sender'
}

/** 外壳和原生菜单用同一操作者上下文进入能力层。 */
export function uiContext(): ActionContext {
  return { actor: 'human-ui', profileId: DEFAULT_PROFILE_ID }
}

interface ShellCommandTabs {
  findTab(id: number): Tab | undefined
  activeTab(): Tab | undefined
  bindingOf(tab: Tab): number
  navigationOf(tab: Tab): number
  plugins: boolean
}

function invocation(action: CapabilityAction, tabId: number): CapabilityInvocation {
  return { context: uiContext(), action, target: { tabId } }
}

/** 将外壳手势转换为显式动作。拖动后续相位由窗口同步，能力层只审计起始动作。 */
export function toCapabilityInvocation(
  command: BrowserCommand,
  tabs: ShellCommandTabs
): CapabilityInvocation | BrowserFailureCode | undefined {
  switch (command.type) {
    case 'select':
    case 'close':
    case 'duplicate':
    case 'pin':
    case 'mute':
    case 'move':
    case 'keep-awake': {
      const tab = tabs.findTab(command.id)
      if (!tab) return 'unknown-tab'
      switch (command.type) {
        case 'select':
          return invocation({ name: 'tab.activate' }, tab.id)
        case 'close':
          return invocation({ name: 'tab.close' }, tab.id)
        case 'duplicate':
          return invocation({ name: 'tab.duplicate' }, tab.id)
        case 'pin':
          return invocation({ name: 'tab.pin', value: !tab.pinned }, tab.id)
        case 'mute':
          return invocation({ name: 'tab.mute', value: !tab.muted }, tab.id)
        case 'move':
          return invocation({ name: 'tab.move', index: command.index }, tab.id)
        case 'keep-awake':
          return {
            context: uiContext(),
            action: { name: 'tab.keepAwake', value: command.value },
            target: { tabId: tab.id, expectedBindingId: tabs.bindingOf(tab), expectedNavigationId: tabs.navigationOf(tab) }
          }
      }
      break
    }
    case 'drag-detach':
      return invocation({ name: 'tab.dragDetach', screenX: command.screenX, screenY: command.screenY }, command.id)
    case 'tearoff':
      return invocation({
        name: 'tab.tearoff',
        screenX: command.screenX,
        screenY: command.screenY,
        zone: command.zone
      }, command.id)
    case 'set-engine': {
      const tab = tabs.activeTab()
      if (!tab) return 'unknown-tab'
      // 内部页没有引擎，不能切换成网页视图。
      if (tab.internal || (command.engine !== 'ppapi' && command.engine !== 'ruffle')) return 'invalid-command'
      if (command.engine === 'ppapi' && !tabs.plugins) return 'engine-unavailable'
      return invocation({ name: 'tab.setEngine', engine: command.engine }, tab.id)
    }
    case 'navigate': {
      const tab = tabs.activeTab()
      if (!tab) return 'unknown-tab'
      return invocation({ name: 'tab.navigate', address: command.address }, tab.id)
    }
    case 'reload': {
      const tab = tabs.activeTab()
      if (!tab) return 'unknown-tab'
      return invocation({ name: 'tab.reload' }, tab.id)
    }
    /**
     * 页面缩放（地址栏百分比 chip 的点击/`Ctrl+±/0` 的鼠标路径）。
     *
     * 与 `reload` 同一口径：作用在活动标签上。滚轮不走这条（见 `bind()` 的 `zoom-changed`），
     * 它没有可返回的 IPC 结果，也不该每条滚轮就产出一条调用记录。
     */
    case 'zoom': {
      const tab = tabs.activeTab()
      if (!tab) return 'unknown-tab'
      return invocation({ name: 'tab.zoom', direction: command.direction }, tab.id)
    }
  }
}
