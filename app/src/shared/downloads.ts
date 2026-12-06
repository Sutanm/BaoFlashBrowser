export const downloadChannels = {
  list: 'downloads:list', control: 'downloads:control', reveal: 'downloads:reveal', openSource: 'downloads:open-source',
  openPage: 'downloads:open-page', trash: 'downloads:trash', remove: 'downloads:remove', clear: 'downloads:clear',
  add: 'downloads:add', restart: 'downloads:restart', toolbar: 'downloads:toolbar', openSettings: 'downloads:open-settings'
} as const
export const DOWNLOAD_HISTORY_LIMIT = 100

export interface DownloadToolbarState {
  active: number
  paused: boolean
  percent: number | null
  completed: boolean
}

export const EMPTY_DOWNLOAD_TOOLBAR: DownloadToolbarState = { active: 0, paused: false, percent: null, completed: false }

export type DownloadState = 'choosing' | 'progressing' | 'paused' | 'interrupted' | 'completed' | 'cancelled' | 'failed' | 'stopped'
export type DownloadAction = 'pause' | 'resume' | 'cancel'
export type DownloadFileUnavailable = 'missing' | 'changed'
export type DownloadFileResult = 'ok' | DownloadFileUnavailable | 'unavailable'
export type DownloadStartResult = 'started' | 'cancelled' | 'invalid' | 'unavailable'

export const downloadFailures = {
  network: { retryable: true, text: '请检查网络连接后再试。' },
  'request-failed': { retryable: true, text: '下载请求未能完成。请检查网络连接后再试。' },
  'server-unavailable': { retryable: true, text: '服务器暂时无法提供文件。请稍后再试。' },
  'request-rejected': { retryable: false, text: '服务器拒绝下载，或文件已不可用。' },
  'remote-changed': { retryable: false, text: '服务器上的文件已变化，旧进度无法用于当前文件。临时文件已保留。' },
  'range-unavailable': { retryable: false, text: '服务器不再提供可验证的续传响应，旧进度无法继续使用。临时文件已保留。' },
  'resume-unavailable': { retryable: false, text: '此链接未提供可验证的续传信息。' },
  'partial-missing': { retryable: false, text: '临时文件已丢失。原进度无法恢复。' },
  'partial-changed': { retryable: false, text: '临时文件已变动。原进度无法恢复。' },
  'invalid-resume': { retryable: false, text: '续传记录无效。' },
  'target-exists': { retryable: true, text: '保存位置已有同名文件。请移走该文件后再试。' },
  'disk-full': { retryable: true, text: '保存位置的磁盘空间不足。请释放空间后再试。' },
  'permission-denied': { retryable: true, text: '保存位置权限不足。请检查文件夹权限。' },
  'location-missing': { retryable: true, text: '保存位置不存在或已移动。请检查保存位置。' },
  'publish-failed': { retryable: false, text: '保存位置无法安全写入最终文件。临时文件已保留。' },
  'save-failed': { retryable: true, text: '文件写入失败。请检查保存位置后再试。' },
  'record-save-failed': { retryable: false, text: '无法保存续传记录。' }
} as const

export type DownloadFailure = keyof typeof downloadFailures

export function isDownloadFailure(value: unknown): value is DownloadFailure {
  return typeof value === 'string' && Object.hasOwn(downloadFailures, value)
}

export interface DownloadEntry {
  id: number
  name: string
  source: string
  state: DownloadState
  receivedBytes: number
  totalBytes: number | null
  canResume: boolean
  canPause?: boolean
  canCancel?: boolean
  canReveal?: boolean
  canTrash?: boolean
  fileTrashed?: boolean
  fileUnavailable?: DownloadFileUnavailable
  canOpenSource?: boolean
  canRemove?: boolean
  canRestart?: boolean
  startedAt?: number
  failure?: DownloadFailure
}

export interface DownloadsBridge {
  toolbar(): Promise<DownloadToolbarState>
  list(): Promise<DownloadsSnapshot>
  control(id: number, action: DownloadAction): Promise<boolean>
  reveal(id: number): Promise<DownloadFileResult>
  trash(id: number): Promise<DownloadFileResult>
  openSource(id: number): Promise<boolean>
  openPage(): Promise<boolean>
  openSettings(): Promise<boolean>
  remove(id: number): Promise<boolean>
  clear(): Promise<boolean>
  add(url: string): Promise<DownloadStartResult>
  restart(id: number): Promise<DownloadStartResult>
}

export interface DownloadsSnapshot {
  entries: DownloadEntry[]
  storageFailed: boolean
}
