/** 浏览历史的主进程/可信界面窄合同。 */
export const historyChannels = {
  query: 'history:query',
  remove: 'history:remove',
  clear: 'history:clear',
  open: 'history:open',
  openPage: 'history:open-page'
} as const

export const HISTORY_CONFIRM_CLEAR_HASH = '#confirm-clear'

/** 同一 URL、同一本地自然日的访问合并成一行（与 Chromium BrowsingHistoryService 一致）。 */
export interface HistoryEntry {
  /** 最近一次访问的 visit id；打开条目时用它回查库里的 URL，界面不能提交任意地址。 */
  id: number
  url: string
  title: string
  /** 页面会话抓取并转成 data URL 的站点图标；没有时界面画通用页形。 */
  favicon?: string
  lastVisitedAt: number
  /** 这一行代表的全部本地访问 id / 时间，删除时整组移除。 */
  visitIds: number[]
  timestamps: number[]
}

export interface HistoryQuery {
  search?: string
  /** 返回行数；主进程会夹在 1..500。 */
  limit?: number
  /** 只取这个时间之前的访问，给后续分页预留。 */
  before?: number
  /** `before` 同毫秒时用 visit id 继续排序，避免同时间戳跳项。 */
  beforeId?: number
}

export interface HistoryQueryResult {
  entries: HistoryEntry[]
  reachedBeginning: boolean
  /** 下一页游标；已到最早记录时不返回。 */
  nextBefore?: number
  nextBeforeId?: number
  storage: 'ready' | 'unavailable'
}

export interface HistoryBridge {
  query(input?: HistoryQuery): Promise<HistoryQueryResult>
  remove(visitIds: number[]): Promise<boolean>
  clear(): Promise<boolean>
  open(id: number): Promise<boolean>
  /** 普通入口复用历史页；清除入口创建新标签并显示确认。 */
  openPage(confirmClear?: boolean): Promise<boolean>
}
