import type { HistoryBridge } from '../shared/history'

declare global {
  interface Window {
    /** 可信外壳、历史飞窗与 `bao://history` 内部页共享的窄桥。 */
    readonly baoHistory: HistoryBridge
  }
}

export {}
