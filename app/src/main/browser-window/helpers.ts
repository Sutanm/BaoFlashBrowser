import { nativeTheme } from 'electron'
import { browserFailureText } from '../../shared/browser'
import type { BrowserFailureCode, BrowserResult } from '../../shared/browser'
import type { ShellTheme } from '../../shared/shell-theme'

export function fail(code: BrowserFailureCode): BrowserResult {
  return { ok: false, code, message: browserFailureText[code] }
}

export function currentTheme(): ShellTheme {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

/** 崩溃或销毁后的 WebContents 上部分读取会抛错，投影一律降级为默认值。 */
export function safe<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

let noticeId = 1

export function nextNoticeId(): number {
  return noticeId++
}
