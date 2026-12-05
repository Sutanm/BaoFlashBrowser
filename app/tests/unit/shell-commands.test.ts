import { describe, expect, test, vi } from 'vitest'
import type { BrowserCommand } from '../../src/shared/browser'
import { authorizeShellCommand, toCapabilityInvocation } from '../../src/main/browser-window/shell-commands'
import type { Tab } from '../../src/main/browser-window/types'

describe('authorizeShellCommand', () => {
  const panelOpen = { panelVisible: () => true, quickVisible: () => false }
  const quickOpen = { panelVisible: () => false, quickVisible: () => true }
  const openSettings = { type: 'open-settings' } as const
  const setEngine = { type: 'set-engine', engine: 'ruffle' } as const
  const openBookmark = { type: 'open-bookmark', id: 'saved' } as const

  test('requires a recognized sender before accepting even a snapshot', () => {
    expect(authorizeShellCommand(undefined, { type: 'snapshot' }, panelOpen)).toBe('forbidden-sender')
    expect(authorizeShellCommand('quick', { type: 'snapshot' }, panelOpen)).toBeUndefined()
    expect(authorizeShellCommand('shell', null as unknown as BrowserCommand, panelOpen)).toBe('invalid-command')
  })

  test('scopes writes to the visible overlay and its own commands', () => {
    expect(authorizeShellCommand('panel', setEngine, panelOpen)).toBeUndefined()
    expect(authorizeShellCommand('panel', setEngine, quickOpen)).toBe('forbidden-sender')
    expect(authorizeShellCommand('quick', setEngine, quickOpen)).toBe('forbidden-sender')
    expect(authorizeShellCommand('quick', openBookmark, quickOpen)).toBeUndefined()
    expect(authorizeShellCommand('quick', openBookmark, panelOpen)).toBe('forbidden-sender')
    expect(authorizeShellCommand('panel', openBookmark, panelOpen)).toBe('forbidden-sender')
    expect(authorizeShellCommand('panel', openSettings, panelOpen)).toBeUndefined()
    expect(authorizeShellCommand('quick', openSettings, quickOpen)).toBeUndefined()
  })
})

describe('toCapabilityInvocation', () => {
  const tab: Tab = {
    id: 7, error: '', initialTitle: '', engine: 'ruffle', manualOverride: false, pinned: true, muted: false
  }
  const tabs = {
    findTab: (id: number) => id === tab.id ? tab : undefined,
    activeTab: () => tab,
    bindingOf: () => 2,
    navigationOf: () => 3,
    plugins: false
  }

  test('uses explicit target IDs, toggle values and keep-awake generations', () => {
    expect(toCapabilityInvocation({ type: 'pin', id: tab.id }, tabs)).toMatchObject({
      action: { name: 'tab.pin', value: false }, target: { tabId: tab.id }
    })
    expect(toCapabilityInvocation({ type: 'keep-awake', id: tab.id, value: true }, tabs)).toMatchObject({
      action: { name: 'tab.keepAwake', value: true },
      target: { tabId: tab.id, expectedBindingId: 2, expectedNavigationId: 3 }
    })
    expect(toCapabilityInvocation({ type: 'close', id: 999 }, tabs)).toBe('unknown-tab')
    expect(toCapabilityInvocation({ type: 'set-engine', engine: 'ppapi' }, tabs)).toBe('engine-unavailable')
  })

  test('leaves ongoing drag phases to the window and resolves drag start through the capability layer', () => {
    const findTab = vi.fn(tabs.findTab)
    const drag = { id: tab.id, screenX: 10, screenY: 20 }
    const context = { ...tabs, findTab }
    expect(toCapabilityInvocation({ type: 'drag-move', ...drag }, context)).toBeUndefined()
    expect(toCapabilityInvocation({ type: 'drag-detach', ...drag }, context)).toMatchObject({
      action: { name: 'tab.dragDetach', screenX: 10, screenY: 20 }, target: { tabId: tab.id }
    })
    expect(findTab).not.toHaveBeenCalled()
  })
})
