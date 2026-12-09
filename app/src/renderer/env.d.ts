import type { BrowserBridge, WindowControlBridge } from '../shared/browser'
import type { OverlayBridge } from '../shared/overlay'
import type { RuntimeVersions } from '../shared/runtime'
import type { HistoryBridge } from '../shared/history'
import type { OmniboxBridge } from '../shared/omnibox'
import type { DownloadsBridge } from '../shared/downloads'
import type { Locale } from '../shared/settings'
import type { ExtensionToolbarBridge } from '../shared/extensions'

declare global {
  interface Window {
    readonly baoRuntime: RuntimeVersions
    readonly baoBrowser: BrowserBridge
    readonly baoOverlay: OverlayBridge
    readonly baoWindowControl: WindowControlBridge
    readonly baoHistory: HistoryBridge
    readonly baoOmnibox: OmniboxBridge
    readonly baoDownloads: DownloadsBridge
    readonly baoExtensions: ExtensionToolbarBridge
    readonly baoLocale?: { subscribe(listener: (locale: Locale) => void): () => void }
  }
}
