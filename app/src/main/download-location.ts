import { app } from 'electron'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { basename, extname, isAbsolute, join } from 'node:path'
import { settings } from './storage'

export function downloadDirectory(): string {
  const configured = settings().downloadDirectory
  return isAbsolute(configured) ? configured : app.getPath('downloads')
}

function safeFilename(filename: string): string {
  const clean = basename(filename).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '')
  if (/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(clean)) return '_' + clean
  return clean || '下载文件'
}

export function defaultDownloadPath(filename: string): string {
  return join(downloadDirectory(), safeFilename(filename))
}

export interface DownloadReservation {
  path: string
  file: BigIntStats
}

export function allocateDownloadPath(filename: string, inUse: (path: string) => boolean): string
export function allocateDownloadPath(filename: string, inUse: (path: string) => boolean, reserve: true): DownloadReservation
export function allocateDownloadPath(filename: string, inUse: (path: string) => boolean, reserve = false): string | DownloadReservation {
  const directory = downloadDirectory()
  if (!settings().downloadDirectory) mkdirSync(directory, { recursive: true })
  if (!statSync(directory).isDirectory()) throw new Error('下载位置不是文件夹')
  const name = safeFilename(filename)
  const extension = extname(name)
  const stem = name.slice(0, name.length - extension.length)
  for (let index = 0; index <= 1000; index++) {
    const path = join(directory, index ? stem + ' (' + index + ')' + extension : name)
    if (inUse(path) || existsSync(path)) continue
    if (!reserve) return path
    // 同步占用文件名，避免两个原生下载同时选到同一个保存位置。
    let fd: number
    try {
      fd = openSync(path, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      return { path, file: fstatSync(fd, { bigint: true }) }
    } finally {
      closeSync(fd)
    }
  }
  throw new Error('下载位置没有可用文件名')
}

export function releaseEmptyReservation(reservation: DownloadReservation): void {
  try {
    const file = lstatSync(reservation.path, { bigint: true })
    if (file.isFile() && file.size === 0n && file.ino !== 0n &&
      file.ino === reservation.file.ino && file.dev === reservation.file.dev) unlinkSync(reservation.path)
  } catch {
    // Chromium 可能已经移走占位文件。
  }
}
