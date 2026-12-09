export const extensionChannels = {
  status: 'extensions:status',
  setEnabled: 'extensions:violentmonkey-enabled',
  open: 'extensions:violentmonkey-open',
  changed: 'extensions:changed'
} as const

export interface ExtensionStatus {
  supported: boolean
  enabled: boolean
  icon?: string
}

export type ExtensionChange = 'changed' | 'unavailable'

export interface ExtensionSettingsBridge {
  status(): Promise<ExtensionStatus | undefined>
  setEnabled(value: boolean): Promise<ExtensionChange>
}

export interface ExtensionToolbarBridge {
  status(): Promise<ExtensionStatus | undefined>
  open(anchor: { right: number; bottom: number }): Promise<boolean>
  subscribe(listener: (status: ExtensionStatus) => void): () => void
}
