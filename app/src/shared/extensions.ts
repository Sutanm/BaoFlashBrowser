export const extensionChannels = {
  status: 'extensions:status',
  setEnabled: 'extensions:violentmonkey-enabled',
  open: 'extensions:violentmonkey-open',
  changed: 'extensions:changed',
  commands: 'extensions:commands',
  setCommandShortcut: 'extensions:command-shortcut'
} as const

/** chrome.action 的按标签页状态（工具栏据此画徽标与动态图标）。 */
export interface ExtensionActionState {
  /** 徽标文字；空串表示不显示。 */
  badgeText: string
  /** 徽标底色，RGBA 各 0-255。 */
  badgeColor: [number, number, number, number]
  /** 悬停标题。 */
  title: string
  /** chrome.action.enable/disable 的启用态。 */
  isEnabled: boolean
  /** setIcon 设置的图标（data URL）；未设置时缺省，回退到清单图标。 */
  iconUrl?: string
}

export interface ExtensionStatus {
  supported: boolean
  enabled: boolean
  icon?: string
  /** 当前标签页的 action 状态；扩展未启用或缺省。 */
  action?: ExtensionActionState
}

export type ExtensionChange = 'changed' | 'unavailable'

export interface ExtensionSettingsBridge {
  status(): Promise<ExtensionStatus | undefined>
  setEnabled(value: boolean): Promise<ExtensionChange>
}

/** 一个扩展命令（`commands` 清单键的一条）。 */
export interface ExtensionCommand {
  name: string
  description: string
  /** 当前生效的组合键文案；没有绑定时缺省。 */
  shortcut?: string
}

/** 声明了 `commands` 的一个扩展。 */
export interface ExtensionCommandGroup {
  extensionId: string
  extensionName: string
  commands: ExtensionCommand[]
}

export interface ExtensionCommandsBridge {
  /** 所有已启用扩展声明的命令。 */
  list(): Promise<ExtensionCommandGroup[]>
  /** 给某条命令分配组合键；空串表示清除覆盖（回到清单默认）。 */
  setShortcut(extensionId: string, commandName: string, accelerator: string): Promise<boolean>
}

export interface ExtensionToolbarBridge {
  status(): Promise<ExtensionStatus | undefined>
  open(anchor: { right: number; bottom: number }): Promise<boolean>
  subscribe(listener: (status: ExtensionStatus) => void): () => void
}
