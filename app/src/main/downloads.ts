import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type { BigIntStats } from 'node:fs'
import { BrowserWindow, dialog, Notification, shell, webContents } from 'electron'
import type { DownloadItem, WebContents } from 'electron'
import { DOWNLOAD_HISTORY_LIMIT, EMPTY_DOWNLOAD_TOOLBAR, downloadFailures } from '../shared/downloads'
import type { DownloadEntry, DownloadFailure, DownloadFileResult, DownloadFileUnavailable, DownloadStartResult, DownloadState, DownloadToolbarState, DownloadsSnapshot } from '../shared/downloads'
import type { DownloadResumeData, StoredDownload } from './db/downloads'
import { translate } from '../shared/i18n'
import { isWebAddress } from './address'
import { overlayChannels } from '../shared/overlay'
import { controllers } from './browser-window/controllers'
import { allocateDownloadPath, defaultDownloadPath, releaseEmptyReservation } from './download-location'
import type { DownloadReservation } from './download-location'
import { DownloadTransferError, partialSize, publicDownloadUrl, removePartial, transferDownload } from './resumable-download'
import { deleteDownloadRecordsData, recoverDownloadsData, settings, writeDownloadData } from './storage'

interface DownloadRecord extends StoredDownload {
  item?: DownloadItem
  checkpointAt?: number
  run?: ManagedRun
  target?: string
  ownerId?: number
  announced?: boolean
  fileUnavailable?: DownloadFileUnavailable
  fileCheckAfter?: number
}

interface ManagedRun {
  controller: AbortController
  intent?: 'paused' | 'cancelled' | 'stopped'
  finished?: Promise<void>
}

const records = new Map<number, DownloadRecord>()
const trashing = new Map<string, Promise<DownloadFileResult>>()
const CHECKPOINT_INTERVAL_MS = 1000
const FILE_CHECK_INTERVAL_MS = 1500
const TOOLBAR_INTERVAL_MS = 160
const COMPLETION_BADGE_MS = 10000
let nextId = 1
let persistenceAvailable = false
let storageFailed = false
let stopping = false
let toolbarUpdate: NodeJS.Timeout | undefined
let completionBadge: NodeJS.Timeout | undefined
let sentToolbar = EMPTY_DOWNLOAD_TOOLBAR

export async function initDownloads(): Promise<void> {
  const previous = recoverDownloadsData()
  persistenceAvailable = previous !== undefined
  storageFailed = !persistenceAvailable
  if (!previous) return
  for (const record of previous) records.set(record.entry.id, record)
  nextId = (previous.at(-1)?.entry.id ?? 0) + 1
  await Promise.all(previous.map(async (record) => {
    if (!record.resume) return
    if (record.entry.state !== 'stopped') {
      await cleanupManaged(record)
      return
    }
    try {
      record.entry.receivedBytes = await partialSize(record.resume, record.entry.receivedBytes, record.entry.totalBytes ?? 0)
    } catch (error) {
      const failure = transferFailure(error)
      if (record.entry.failure !== failure && (canRetry(record.entry.failure) || !canRetry(failure))) {
        record.entry.failure = failure
        save(record)
      }
    }
    record.entry.canResume = canRetry(record.entry.failure)
    record.entry.canCancel = true
  }))
  trimFinished()
}

function save(record: DownloadRecord): boolean {
  if (!persistenceAvailable) return false
  if (writeDownloadData(record)) return true
  storageFailed = true
  return false
}

function trimFinished(): void {
  const finished = Array.from(records.values()).filter(({ item, resume, run }) => !item && !resume && !run)
  for (const candidate of finished.slice(0, Math.max(0, finished.length - DOWNLOAD_HISTORY_LIMIT))) {
    records.delete(candidate.entry.id)
  }
}

function pathKey(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function transferUsesPath(key: string): boolean {
  for (const { target, resume, item } of records.values()) {
    const current = target ?? resume?.target ?? item?.getSavePath()
    if (current && pathKey(current) === key) return true
  }
  return false
}

function pathInUse(path: string): boolean {
  const key = pathKey(path)
  return trashing.has(key) || transferUsesPath(key)
}

function savedFileKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`
}

function rememberSavedFile(record: DownloadRecord, path: string): void {
  record.savedPath = path
  try {
    const stats = lstatSync(path, { bigint: true })
    if (stats.isFile()) record.savedFileKey = savedFileKey(stats)
  } catch {}
}
function windowForDownload(contents: WebContents): number | undefined {
  for (let source: WebContents | undefined = contents; source && !source.isDestroyed();) {
    if (controllers.has(source.id)) return source.id
    for (const [id, controller] of controllers) {
      if (controller.ownsContents(source.id)) return id
    }
    // 网页弹窗没有工具栏，沿 opener 找到标签页当前所在的浏览器窗口。
    const opener: WebContents['opener'] = source.opener
    source = opener ? webContents.fromFrame(opener) : undefined
  }
}

export function downloadToolbarState(): DownloadToolbarState {
  let active = 0
  let paused = 0
  let received = 0
  let total = 0
  let knownSize = true
  for (const record of records.values()) {
    const state = record.item ? activeState(record.item) : record.entry.state
    if (state !== 'progressing' && state !== 'paused') continue
    const totalBytes = record.item ? record.item.getTotalBytes() : record.entry.totalBytes
    active++
    if (state === 'paused') paused++
    if (!totalBytes || totalBytes < 0) knownSize = false
    else {
      const receivedBytes = record.item ? record.item.getReceivedBytes() : record.entry.receivedBytes
      total += totalBytes
      received += Math.min(receivedBytes, totalBytes)
    }
  }
  return {
    active, paused: active > 0 && paused === active,
    percent: knownSize && total > 0 ? Math.floor(100 * received / total) : null,
    completed: Boolean(completionBadge)
  }
}

function publishToolbar(): void {
  clearTimeout(toolbarUpdate)
  toolbarUpdate = undefined
  if (stopping) return
  const state = downloadToolbarState()
  if (state.active === sentToolbar.active && state.paused === sentToolbar.paused && state.percent === sentToolbar.percent &&
    state.completed === sentToolbar.completed) return
  sentToolbar = state
  for (const controller of controllers.values()) {
    if (controller.isAlive()) controller.window.webContents.send(overlayChannels.event, { type: 'download-toolbar', state })
  }
}

function scheduleToolbar(): void {
  if (!stopping) toolbarUpdate ??= setTimeout(publishToolbar, TOOLBAR_INTERVAL_MS).unref()
}

function announceStart(record: DownloadRecord): void {
  if (stopping || record.announced) return
  record.announced = true
  clearTimeout(completionBadge)
  completionBadge = undefined
  publishToolbar()
  const focused = BrowserWindow.getFocusedWindow()
  const owner = controllers.get(record.ownerId ?? -1) ?? (focused && controllers.get(focused.webContents.id))
  if (owner?.isAlive()) owner.window.webContents.send(overlayChannels.event, { type: 'download-started' })
}

function notifyCompletion(record: DownloadRecord): void {
  if (stopping) return
  clearTimeout(completionBadge)
  completionBadge = setTimeout(() => {
    completionBadge = undefined
    publishToolbar()
  }, COMPLETION_BADGE_MS).unref()
  publishToolbar()
  if (!settings().downloadCompletionNotice) return
  const name = record.entry.name
  try {
    const focused = BrowserWindow.getFocusedWindow()
    const foreground = focused && controllers.get(focused.webContents.id)
    const owner = foreground || controllers.get(record.ownerId ?? -1)
    if (owner?.isAlive() && !owner.window.isMinimized()) {
      owner.window.webContents.send(overlayChannels.event, { type: 'download-completed', name })
    }
    if (!foreground && Notification.isSupported()) {
      new Notification({ title: translate(settings().locale, '下载已完成'), body: name }).show()
    }
  } catch (error) {
    console.warn('[downloads] 无法显示完成提醒。', error)
  }
}

function canRetry(failure: DownloadFailure | undefined): boolean {
  return failure === undefined || downloadFailures[failure].retryable
}

function transferFailure(error: unknown): DownloadFailure {
  if (error instanceof DownloadTransferError) return error.failure
  const { code, syscall } = (error as NodeJS.ErrnoException | undefined) ?? {}
  if (code === 'EEXIST' && syscall === 'link') return 'target-exists'
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'disk-full'
  if (syscall === 'link' && (code === 'ENOTSUP' || code === 'EPERM' || code === 'EXDEV')) return 'publish-failed'
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'permission-denied'
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'location-missing'
  return 'save-failed'
}

async function cleanupManaged(record: DownloadRecord): Promise<void> {
  const resume = record.resume
  if (!resume) return
  try {
    await removePartial(resume)
    record.resume = undefined
    if (!save(record)) record.resume = resume
  } catch (error) {
    storageFailed = true
    console.error('[downloads] 无法清理临时文件。', error)
  }
}

async function finishManaged(record: DownloadRecord, state: 'completed' | 'cancelled', savedPath?: string): Promise<void> {
  Object.assign(record.entry, { state, canResume: false, canPause: false, canCancel: false, failure: undefined })
  if (savedPath) rememberSavedFile(record, savedPath)
  if (save(record)) await cleanupManaged(record)
  if (state === 'completed') notifyCompletion(record)
  else publishToolbar()
  trimFinished()
}

function runManaged(record: DownloadRecord, url: string, target: string, token: string): void {
  const run: ManagedRun = { controller: new AbortController() }
  record.run = run
  const { entry } = record
  Object.assign(entry, { state: 'progressing', canResume: false, canPause: Boolean(record.resume), canCancel: true, failure: undefined })
  publishToolbar()
  if (record.resume) save(record)
  run.finished = transferDownload({
    url, target, token, resume: record.resume, receivedBytes: entry.receivedBytes,
    totalBytes: entry.totalBytes, signal: run.controller.signal,
    begin(resume, totalBytes) {
      entry.totalBytes = totalBytes
      record.resume = resume
      if (!save(record)) {
        record.resume = undefined
        throw new DownloadTransferError('record-save-failed')
      }
      entry.canPause = true
      scheduleToolbar()
    },
    discardCheckpoint() { record.resume = undefined },
    progress(receivedBytes) {
      entry.receivedBytes = receivedBytes
      scheduleToolbar()
    }
  }).then(
    () => finishManaged(record, 'completed', target),
    (error: unknown) => {
      if (run.intent === 'cancelled') return finishManaged(record, 'cancelled')
      const resumable = Boolean(record.resume)
      entry.state = run.intent === 'stopped' ? 'stopped' : resumable ? run.intent ?? 'stopped' : 'failed'
      entry.failure = run.intent ? undefined : transferFailure(error)
      entry.canResume = resumable && canRetry(entry.failure)
      entry.canPause = false
      entry.canCancel = resumable
      save(record)
    }
  ).finally(() => {
    record.run = undefined
    record.target = undefined
    trimFinished()
    publishToolbar()
  })
}

/** 入口明确创建匿名 GET，避免把网页的 POST、凭据或 blob 下载误判为可续传。 */
export async function chooseResumableDownload(window: BrowserWindow, url: URL, pageUrl?: string): Promise<DownloadStartResult> {
  const suggested = basename(url.pathname)
  let filePath: string | undefined
  if (!settings().downloadAskWhere) {
    try {
      filePath = allocateDownloadPath(suggested, pathInUse)
    } catch {
      // 配置目录不可用时交给用户另选保存位置。
    }
  }
  if (!filePath) {
    const choice = await dialog.showSaveDialog(window, {
      title: translate(settings().locale, '保存可续传下载'), defaultPath: defaultDownloadPath(suggested)
    })
    if (choice.canceled) return 'cancelled'
    filePath = choice.filePath
  }
  if (!filePath || !isAbsolute(filePath) || stopping || window.isDestroyed()) return 'unavailable'
  const id = nextId++
  const record: DownloadRecord = {
    ownerId: window.webContents.id,
    sourceUrl: pageUrl && isWebAddress(pageUrl) ? pageUrl : undefined,
    directUrl: url.href,
    target: filePath,
    entry: { id, name: basename(filePath), source: url.host, state: 'progressing',
      receivedBytes: 0, totalBytes: null, canResume: false, startedAt: Date.now() }
  }
  records.set(id, record)
  if (persistenceAvailable) {
    announceStart(record)
    runManaged(record, url.href, filePath, randomUUID().replaceAll('-', ''))
  }
  else {
    record.entry.state = 'failed'
    record.entry.failure = 'record-save-failed'
    record.target = undefined
    trimFinished()
  }
  return 'started'
}

function configureNativeLocation(item: DownloadItem): DownloadReservation | undefined {
  if (!settings().downloadAskWhere) {
    let reservation: DownloadReservation | undefined
    try {
      reservation = allocateDownloadPath(item.getFilename(), pathInUse, true)
      item.setSavePath(reservation.path)
      return reservation
    } catch {
      if (reservation) releaseEmptyReservation(reservation)
      // 配置目录不可用时仍允许用户用原生对话框选取位置。
    }
  }
  item.setSaveDialogOptions({ title: translate(settings().locale, '保存下载文件'), defaultPath: defaultDownloadPath(item.getFilename()) })
}

function activeState(item: DownloadItem): DownloadState {
  const state = item.getState()
  if (state !== 'progressing') return state
  if (!item.getSavePath()) return 'choosing'
  return item.isPaused() ? 'paused' : 'progressing'
}

function snapshot(entry: DownloadEntry, item: DownloadItem, state = activeState(item)): DownloadEntry {
  const total = item.getTotalBytes()
  return {
    ...entry,
    name: basename(item.getSavePath()) || entry.name,
    state,
    receivedBytes: item.getReceivedBytes(),
    totalBytes: total > 0 ? total : null,
    canPause: state === 'progressing',
    canCancel: state === 'progressing' || state === 'paused' || state === 'interrupted',
    canResume: (state === 'paused' || state === 'interrupted') && item.canResume()
  }
}

export function trackDownload(item: DownloadItem, initiator: string, contents: WebContents): void {
  const pageUrl = contents.getURL()
  const reservation = configureNativeLocation(item)
  const id = nextId++
  const record: DownloadRecord = {
    item,
    ownerId: windowForDownload(contents),
    sourceUrl: isWebAddress(pageUrl) ? pageUrl : undefined,
    entry: {
      id, name: reservation ? basename(reservation.path) : item.getFilename(), source: new URL(initiator).host,
      state: reservation ? 'progressing' : 'choosing', receivedBytes: 0, totalBytes: null, canResume: false, startedAt: Date.now()
    }
  }
  records.set(id, record)
  item.on('updated', () => {
    if (stopping || !item.getSavePath()) return
    announceStart(record)
    scheduleToolbar()
    const now = Date.now()
    const state = activeState(item)
    if (record.checkpointAt !== undefined && state === record.entry.state &&
      now - record.checkpointAt < CHECKPOINT_INTERVAL_MS) return
    record.checkpointAt = now
    record.entry = snapshot(record.entry, item, state)
    save(record)
  })
  // 自动保存已选定路径，退出前即使未收到第一个 updated 也应有记录。
  if (reservation) {
    save(record)
    announceStart(record)
  }
  item.once('done', (_, state) => {
    let finalState: DownloadState = state
    if (stopping && state !== 'completed') finalState = 'stopped'
    else if (state === 'interrupted') finalState = 'failed'
    // 正常退出已写入最后进度；不要用 Chromium 随后取消任务时的快照覆盖它。
    if (record.entry.state !== 'stopped' || finalState !== 'stopped') {
      record.entry = snapshot(record.entry, item, finalState)
      const path = item.getSavePath()
      if (path && (finalState === 'completed' || finalState === 'failed')) announceStart(record)
      if (finalState === 'completed' && isAbsolute(path)) rememberSavedFile(record, path)
      if (path || record.checkpointAt !== undefined) save(record)
    }
    record.item = undefined
    if (finalState === 'completed') notifyCompletion(record)
    else {
      if (reservation) releaseEmptyReservation(reservation)
      publishToolbar()
    }
    trimFinished()
  })
}

export function flushDownloads(): Promise<void> | undefined {
  stopping = true
  clearTimeout(toolbarUpdate)
  clearTimeout(completionBadge)
  const pending: Promise<unknown>[] = [...trashing.values()]
  for (const record of records.values()) {
    if (record.run?.finished) {
      if (!record.run.intent) {
        record.run.intent = 'stopped'
        record.run.controller.abort()
      }
      pending.push(record.run.finished)
    }
    if (!record.item?.getSavePath()) continue
    record.entry = snapshot(record.entry, record.item, 'stopped')
    save(record)
  }
  if (pending.length) return Promise.all(pending).then(() => {})
}

export function listDownloads(): DownloadsSnapshot {
  const now = performance.now()
  return {
    entries: Array.from(records.values(), (record) => {
      const entry = record.item ? snapshot(record.entry, record.item) : record.entry
      const path = completedPath(record)
      if (path && !stopping && now >= (record.fileCheckAfter ?? 0) && !trashing.has(pathKey(path))) {
        record.fileCheckAfter = Infinity
        void inspectCompletedFile(record, path).finally(() => {
          record.fileCheckAfter = performance.now() + FILE_CHECK_INTERVAL_MS
        })
      }
      return {
        ...entry,
        ...(path && record.fileUnavailable ? { fileUnavailable: record.fileUnavailable } : {}),
        ...(path && !record.fileUnavailable ? { canReveal: true, canTrash: !record.run } : {}),
        ...(sourcePageFor(entry, record.sourceUrl) ? { canOpenSource: true } : {}),
        ...(canRemove(record) ? { canRemove: true } : {}),
        ...(restartAddress(record) ? { canRestart: true } : {})
      }
    }).reverse(),
    storageFailed
  }
}

function restartAddress(record: DownloadRecord | undefined): URL | undefined {
  if (!record || record.item || record.run || record.entry.canResume) return
  const { state, failure } = record.entry
  if ((state !== 'failed' && state !== 'stopped') || failure === 'resume-unavailable' || failure === 'range-unavailable') return
  return publicDownloadUrl(record.directUrl ?? record.resume?.url ?? '')
}

export function restartDownload(window: BrowserWindow, id: unknown): Promise<DownloadStartResult> {
  const record = typeof id === 'number' ? records.get(id) : undefined
  const url = restartAddress(record)
  return url ? chooseResumableDownload(window, url, record?.sourceUrl) : Promise.resolve('unavailable')
}

function canRemove(record: DownloadRecord): boolean {
  return !record.item && !record.run && !record.resume && !(record.savedPath && trashing.has(pathKey(record.savedPath))) &&
    ['completed', 'cancelled', 'failed', 'stopped'].includes(record.entry.state)
}

export function removeDownloadRecords(id?: number): boolean {
  const ids = Array.from(records.values()).filter((record) => canRemove(record) &&
    (id === undefined || id === record.entry.id)).map(({ entry }) => entry.id)
  if (!ids.length) return id === undefined
  if (!deleteDownloadRecordsData(ids)) return false
  for (const removed of ids) records.delete(removed)
  return true
}

function sourcePageFor({ state, canResume }: DownloadEntry, url: string | undefined): string | undefined {
  if (!url || !isWebAddress(url)) return
  if (state === 'failed' || ((state === 'interrupted' || state === 'stopped') && !canResume)) return url
}

export function downloadSourcePage(id: unknown): string | undefined {
  if (typeof id !== 'number') return
  const record = records.get(id)
  if (!record) return
  const entry = record.item ? snapshot(record.entry, record.item) : record.entry
  return sourcePageFor(entry, record.sourceUrl)
}

function completedPath(record: DownloadRecord | undefined): string | undefined {
  const path = record?.savedPath
  return record?.entry.state === 'completed' && !record.entry.fileTrashed && path && isAbsolute(path) ? path : undefined
}

export function trashDownloadedFile(id: unknown): DownloadFileResult | Promise<DownloadFileResult> {
  const record = typeof id === 'number' ? records.get(id) : undefined
  const path = completedPath(record)
  if (stopping || !record || !path || record.run) return 'unavailable'
  const key = pathKey(path)
  if (trashing.has(key) || transferUsesPath(key)) return 'unavailable'
  const operation = moveDownloadToTrash(record, path, key).finally(() => trashing.delete(key))
  trashing.set(key, operation)
  return operation
}

async function inspectCompletedFile(record: DownloadRecord, path: string): Promise<BigIntStats | Exclude<DownloadFileResult, 'ok'>> {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() || (record.savedFileKey && savedFileKey(info) !== record.savedFileKey)) {
      record.fileUnavailable = 'changed'
      return 'changed'
    }
    record.fileUnavailable = undefined
    return info
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return 'unavailable'
    record.fileUnavailable = 'missing'
    return 'missing'
  }
}

async function moveDownloadToTrash(record: DownloadRecord, path: string, key: string): Promise<DownloadFileResult> {
  const info = await inspectCompletedFile(record, path)
  if (typeof info === 'string') return info
  if (!record.savedFileKey && Number(info.size) !== record.entry.receivedBytes) return 'changed'
  try {
    if (transferUsesPath(key) || Array.from(records.values()).some((other) =>
      other.entry.id > record.entry.id && other.savedPath && pathKey(other.savedPath) === key)) return 'changed'
    await shell.trashItem(path)
    record.entry.fileTrashed = true
    record.fileUnavailable = undefined
    save(record)
    return 'ok'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return 'unavailable'
    record.fileUnavailable = 'missing'
    return 'missing'
  }
}

export async function revealDownload(id: unknown): Promise<DownloadFileResult> {
  if (typeof id !== 'number') return 'unavailable'
  const record = records.get(id)
  const path = completedPath(record)
  if (!record || !path) return 'unavailable'
  const info = await inspectCompletedFile(record, path)
  if (typeof info === 'string') return info
  try {
    shell.showItemInFolder(path)
    return 'ok'
  } catch {
    return 'unavailable'
  }
}

export function controlDownload(id: unknown, action: unknown): boolean {
  if (stopping || typeof id !== 'number') return false
  const record = records.get(id)
  if (!record) return false
  const { entry, item, run, resume } = record
  if (!item) {
    if (run && !run.intent && (action === 'cancel' || (action === 'pause' && entry.canPause))) {
      run.intent = action === 'cancel' ? 'cancelled' : 'paused'
      entry.canPause = false
      entry.canCancel = false
      run.controller.abort()
    } else if (!run && resume && action === 'resume' && entry.canResume) {
      runManaged(record, resume.url, resume.target, resume.token)
    } else if (!run && resume && action === 'cancel' && entry.canCancel) {
      void finishManaged(record, 'cancelled')
    } else return false
    return true
  }
  const state = activeState(item)

  // IPC 在独立的主进程任务中执行。切勿在 Chromium 的 updated 回调里同步调用控制方法。
  if (action === 'pause' && state === 'progressing') item.pause()
  else if (action === 'resume' && (state === 'paused' || state === 'interrupted') && item.canResume()) item.resume()
  else if (action === 'cancel' && state !== 'choosing') item.cancel()
  else return false
  scheduleToolbar()
  return true
}
