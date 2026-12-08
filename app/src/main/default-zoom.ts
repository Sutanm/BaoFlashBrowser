import type { Session } from 'electron'
import { zoomLevelOfFactor } from '../shared/zoom'
import { controllers } from './browser-window/controllers'
import { KERNEL_EXPOSES_SESSION_DEFAULT_ZOOM } from './kernel-features'
import { getInternalSession, getPageSession } from './sessions'
import { settings } from './storage'

/**
 * 默认缩放的**唯一更新路径**（2026-12-08 审计 P2）。
 *
 * ## 为什么必须是会话级
 *
 * 页面缩放由内核的 `HostZoomMap` 按 host 记。`webContents.setZoomLevel()` 写的是
 * **per-host 覆盖**：即使写的值就是默认档，它也会在分区 Preferences 里留下一条
 * `<host> → 档位`。旧实现因此有两个可复现的缺陷：
 *
 * 1. 「恢复所有站点缩放」清掉 per-host 表后，又逐页 `setZoomLevel(默认档)` 把默认档
 *    写回**当时打开的站点**；之后改默认档，那些站点仍停在旧档（审计 P2-3）。
 * 2. 默认档 ≠ 100% 时，每次导航都会给当前 host 写一条覆盖（Electron
 *    `SetZoomFactorOnNavigationIfNeeded` 的既有代价）。
 *
 * 会话级默认档（内核补丁 0016 的 `session.setDefaultZoomLevel()`，即 Chromium 的
 * `HostZoomMap::SetDefaultZoomLevel()`）没有这两个问题：它只影响**没有** per-host
 * 覆盖的页面，并顺手删掉与新默认档相同的覆盖条目。
 *
 * ## 一条路径
 *
 * 设置页写入、恢复默认设置、外壳 `set-setting` 命令与启动时的初始下发都走
 * `applyDefaultZoomSetting()` / `applyDefaultZoomSessions()`，不再各写一份循环。
 * 「恢复所有站点缩放」只清 per-host 表，页面会自动落回会话默认档，**不再逐页写回**。
 */

/** 内核补丁 0016 的方法探测（回退到旧运行时时不抛）。 */
function defaultZoomSetter(target: Session): ((level: number) => void) | undefined {
  const candidate = target as Session & { setDefaultZoomLevel?: (level: number) => void }
  if (typeof candidate.setDefaultZoomLevel !== 'function') return undefined
  return candidate.setDefaultZoomLevel.bind(candidate)
}

/**
 * 把 `zoom.default` 下发到页面会话与内部页会话（外壳 UI 不缩放，与 Chrome 一致）。
 *
 * 返回 `false` 表示当前运行时不支持会话级默认档（不是错误：调用方会退回旧路径）。
 */
export function applyDefaultZoomSessions(factor: number = settings().defaultZoomFactor): boolean {
  if (!KERNEL_EXPOSES_SESSION_DEFAULT_ZOOM) return false
  const level = zoomLevelOfFactor(factor)
  for (const [name, target] of [
    ['pages', getPageSession()],
    ['internal', getInternalSession()]
  ] as const) {
    const set = defaultZoomSetter(target)
    if (!set) {
      console.warn(`[zoom] 当前内核没有 session.setDefaultZoomLevel（${name} 会话）。`)
      return false
    }
    try {
      set(level)
    } catch (error) {
      console.error(`[zoom] 设置 ${name} 会话的默认缩放失败。`, error)
      return false
    }
  }
  return true
}

/**
 * 默认档改档后的统一更新。
 *
 * 顺序刻意如此：
 * 1. 先改会话默认档——没有站点覆盖的页面会自动跟着变（内核逐页通知）；
 * 2. 再让每个窗口把"停在旧默认档"的页面挪到新档。会话级生效后，这一步
 *    `setZoomLevel(新默认档)` 只会**删掉**旧实现留下的同档覆盖（值与 map 默认档相等时
 *    Chromium 直接 erase），不会重新写站点覆盖；显式缩放过的站点则被跳过。
 *
 * 旧运行时（无 0016）会退回原来的逐页行为——功能可用，但保留"默认档写回站点"的
 * 已知缺陷；此时控制台会留一行告警，提醒换内核。
 */
export function applyDefaultZoomSetting(previousFactor: number): void {
  if (!applyDefaultZoomSessions()) {
    console.warn('[zoom] 会话级默认缩放不可用，退回逐页设置（会写 per-host 覆盖）。')
  }
  for (const controller of controllers.values()) {
    if (controller.isAlive()) controller.applyDefaultZoom(previousFactor)
  }
}
