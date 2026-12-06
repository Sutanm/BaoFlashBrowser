import { session } from 'electron'
import type { BigIntStats } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { DownloadFailure } from '../shared/downloads'
import type { DownloadResumeData } from './db/downloads'

export function publicDownloadUrl(value: string): URL | undefined {
  const url = URL.parse(value)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username || url.password || url.href.split('#', 1)[0].includes('?')) return undefined
  url.hash = ''
  return url
}

export class DownloadTransferError extends Error {
  constructor(readonly failure: DownloadFailure) {
    super(failure)
  }
}

const strongETag = /^"[\x21\x23-\x7e\x80-\xff]*"$/

function partialPath({ target, token }: DownloadResumeData): string {
  if (!isAbsolute(target) || !/^[0-9a-f]{32}$/.test(token)) {
    throw new DownloadTransferError('invalid-resume')
  }
  return join(dirname(target), '.' + token + '.bao-download')
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (!missingPath(error)) throw error
    return undefined
  }
}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.isFile() && right.isFile() && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev
}

function lengthOf(value: string | null): number {
  return value !== null && /^\d+$/.test(value) ? Number(value) : NaN
}

export async function partialSize(resume: DownloadResumeData, received: number, total: number): Promise<number> {
  const file = await statIfPresent(partialPath(resume))
  return checkedSize(file, received, total)
}

function checkedSize(file: BigIntStats | undefined, received: number, total: number): number {
  if (!file) throw new DownloadTransferError('partial-missing')
  if (!file.isFile() || file.size < received || file.size > total) {
    throw new DownloadTransferError('partial-changed')
  }
  return Number(file.size)
}

export async function removePartial(resume: DownloadResumeData): Promise<void> {
  const path = partialPath(resume)
  try {
    await unlink(path)
  } catch (error) {
    if (!missingPath(error)) throw error
  }
}

interface TransferOptions {
  url: string
  target: string
  token: string
  resume?: DownloadResumeData
  receivedBytes: number
  totalBytes: number | null
  signal: AbortSignal
  begin(resume: DownloadResumeData, totalBytes: number): void
  discardCheckpoint(): void
  progress(receivedBytes: number): void
}

async function fetchDownload(url: string, signal: AbortSignal, headers?: Record<string, string>): Promise<Response> {
  try {
    return await session.fromPartition('bao-next-downloads', { cache: false }).fetch(url, {
      credentials: 'omit', redirect: 'error', signal, headers
    })
  } catch (error) {
    signal.throwIfAborted()
    const message = error instanceof Error ? error.message : ''
    const network = /net::ERR_(CONNECTION_\w+|INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|TIMED_OUT|ADDRESS_UNREACHABLE)\b/
    throw new DownloadTransferError(network.test(message) ? 'network' : 'request-failed')
  }
}

function responseFailure(response: Response, resume: DownloadResumeData | undefined, offset: number, total: number): DownloadFailure | undefined {
  const { status, headers } = response
  if (status >= 500 || status === 408 || status === 429) return 'server-unavailable'
  if (status >= 400 && status !== 416) return 'request-rejected'
  const etag = headers.get('etag') ?? ''
  const length = lengthOf(headers.get('content-length'))
  const encoding = headers.get('content-encoding')
  const hasUnencodedBody = Boolean(response.body) && (!encoding || encoding.toLowerCase() === 'identity')
  if (!resume) {
    if (status !== 200 || !strongETag.test(etag) || !Number.isSafeInteger(length) || length <= 0 ||
      headers.get('accept-ranges')?.toLowerCase() !== 'bytes' || !hasUnencodedBody) return 'resume-unavailable'
    return
  }
  if (strongETag.test(etag) && etag !== resume.etag) return 'remote-changed'
  const expectedRange = 'bytes ' + offset + '-' + (total - 1) + '/' + total
  if (status !== 206 || etag !== resume.etag || length !== total - offset ||
    headers.get('content-range') !== expectedRange || !hasUnencodedBody) return 'range-unavailable'
}

export async function transferDownload(options: TransferOptions): Promise<void> {
  const { url, target, token, resume, signal, begin, discardCheckpoint, progress } = options
  let total = options.totalBytes ?? 0
  if (!publicDownloadUrl(url) || (resume && (!strongETag.test(resume.etag) ||
    !Number.isSafeInteger(total) || total <= 0))) {
    throw new DownloadTransferError('invalid-resume')
  }
  const path = partialPath({ url, target, token, etag: '' })
  const partial = resume && await statIfPresent(path)
  const offset = resume ? checkedSize(partial, options.receivedBytes, total) : 0
  progress(offset)
  const destination = await statIfPresent(target)
  if (destination) {
    // 上次可能在发布文件之后、提交完成状态之前异常退出。
    if (partial && offset === total && sameFile(partial, destination)) return
    throw new DownloadTransferError('target-exists')
  }
  signal.throwIfAborted()

  const file = resume ? await open(path, 'r+').catch((error: unknown) => {
    if (missingPath(error)) throw new DownloadTransferError('partial-missing')
    throw error
  }) : undefined
  try {
    if (file && partial) {
      const current = await file.stat({ bigint: true })
      if (!sameFile(partial, current) || partial.size !== current.size) {
        throw new DownloadTransferError('partial-changed')
      }
    }
    if (!(resume && offset === total)) {
      const response = await fetchDownload(url, signal, resume ? { Range: 'bytes=' + offset + '-', 'If-Range': resume.etag } : undefined)
      const failure = responseFailure(response, resume, offset, total)
      if (failure || !response.body) {
        await response.body?.cancel().catch(() => {})
        throw new DownloadTransferError(failure ?? 'request-failed')
      }
      const reader = response.body.getReader()
      try {
        if (resume && file) {
          await writeBody(file, reader, { offset, total, signal, progress, resuming: true })
        } else {
          total = lengthOf(response.headers.get('content-length'))
          signal.throwIfAborted()
          begin({ url, target, token, etag: response.headers.get('etag') ?? '' }, total)
          const created = await open(path, 'wx', 0o600).catch((error: unknown) => {
            discardCheckpoint()
            throw error
          })
          try {
            await writeBody(created, reader, { offset: 0, total, signal, progress, resuming: false })
          } finally {
            await created.close()
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    } else {
      await file?.sync()
    }
  } finally {
    await file?.close()
  }
  signal.throwIfAborted()
  // 同一目录内发布，目标文件存在时内核拒绝覆盖。
  await link(path, target)
}

async function writeBody(
  file: Awaited<ReturnType<typeof open>>,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  { offset, total, signal, progress, resuming }: {
    offset: number
    total: number
    signal: AbortSignal
    progress: (receivedBytes: number) => void
    resuming: boolean
  }
): Promise<void> {
  let position = offset
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read().catch(() => {
        signal.throwIfAborted()
        throw new DownloadTransferError('network')
      })
      signal.throwIfAborted()
      if (done) break
      if (value.length > total - position) {
        throw new DownloadTransferError(resuming ? 'range-unavailable' : 'resume-unavailable')
      }
      for (let written = 0; written < value.length;) {
        const { bytesWritten } = await file.write(value, written, value.length - written, position)
        if (!bytesWritten) throw new Error('download write made no progress')
        position += bytesWritten
        written += bytesWritten
        progress(position)
      }
    }
    if (position !== total) throw new DownloadTransferError('network')
    await file.sync()
  } catch (error) {
    if (!signal.aborted && (resuming || position === total)) {
      // 回滚失败时仍报告原来的故障，避免用二次写盘错误覆盖磁盘空间等原因。
      await file.truncate(offset).then(() => progress(offset), () => {})
    }
    throw error
  }
}
