import { clearSessionData, saveSession } from '../storage'
import { SESSION_VERSION } from '../../shared/session'
import type { SessionSnapshot, SessionWindow } from '../../shared/session'
import { controllers } from './controllers'

/* ------------------------------------------------------------------ *
 * 会话恢复（M2）：每个窗口把自己的标签投影登记到这张表，节流后整份写入业务库。
 *
 * 为什么表在模块级而不是窗口内：会话是**进程级**数据（一次启动的多个窗口要一起写），
 * 而窗口会在退出过程中一个个销毁——表跟着窗口走，最后一个窗口关闭时就写不出完整会话了。
 * ------------------------------------------------------------------ */

/** 写盘节流：标题/加载状态会高频变化，但会话只需"最近的样子"。 */
const SESSION_SAVE_DEBOUNCE_MS = 800

const sessionWindows = new Map<number, SessionWindow>()
let sessionTimer: ReturnType<typeof setTimeout> | undefined
/** 退出中：此时窗口接连关闭，会话按"关闭前的样子"保留，不再逐个窗口删除。 */
let sessionQuitting = false
/**
 * 崩溃会话还没被用户回答（恢复/忽略）时为 true：这期间**不写盘**。
 *
 * 不挂起的话，启动后第一次 `publish()` 的 800 ms 节流写就会用"空白新标签页"覆盖掉
 * 待恢复的会话——提示条还在，内容已经没了。
 */
let sessionHeld = false
/**
 * 崩溃恢复提示「还没被回答」时为 true（模块级，跨窗口）。
 *
 * 为什么不能用窗口内的 `crashSession` 判断：用户可以直接关掉带提示的窗口——那一刻
 * `crashSession` 随窗口销毁，但磁盘上那份待恢复会话**一条都没少**。退出时若据此写
 * `clean`，下次启动就不再提示，随后一次写盘就把原 URL 覆盖没了（2026-11-26 审计）。
 */
let restorePromptPending = false

/** 是否有待恢复会话仍在等用户决定（`index.ts` 的退出标记据此决定写 `pending` 还是 `clean`）。 */
export function sessionRestorePending(): boolean {
  return restorePromptPending
}

function writeSessionNow(): void {
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = undefined
  }
  // 挂起期间一个字节都不写：磁盘上那份崩溃会话是用户接下来可能恢复的唯一来源。
  if (sessionHeld) return
  const snapshot: SessionSnapshot = {
    version: SESSION_VERSION,
    savedAt: Date.now(),
    windows: [...sessionWindows.values()]
  }
  // 没有窗口（例如刚启动就被关闭的自动化窗口）时不写：写入空会话等于把上次的会话清掉。
  if (snapshot.windows.length === 0) return
  // 投影侧已经把「不可恢复的标签」滤掉了（见 `sessionWindowSnapshot()`），所以这里数的
  // 就是**校验后的**数量：与 `writeSession()` 的判据同源，不会出现"有标签但全被拒"。
  const tabCount = snapshot.windows.reduce((total, window) => total + window.tabs.length, 0)
  if (tabCount === 0) {
    /**
     * 本次**没有任何可恢复的标签**（典型：只开着设置页，它不落盘；或唯一那个标签还停在
     * 首帧前的空地址上）。
     *
     * 这里不能"什么都不做"：`writeSession()` 会以「载荷未通过校验」拒绝空投影，磁盘上那份
     * 旧会话原样留下，下次启动就会提示恢复用户早就关掉的标签（2026-11-26 审计）。
     * 正确语义是**清掉**它——「没有可恢复的标签」和「保存失败」必须能区分。
     */
    if (!clearSessionData()) {
      console.error('[session] 会话已空，但旧载荷清除失败；下次启动可能重现已关闭的标签。')
    }
    return
  }
  saveSession(snapshot)
}

/** 登记某个窗口的最新投影，并按节流写盘。 */
export function scheduleSessionSave(shellContentsId: number, snapshot: SessionWindow): void {
  sessionWindows.set(shellContentsId, snapshot)
  if (sessionQuitting || sessionHeld || sessionTimer) return
  sessionTimer = setTimeout(() => {
    sessionTimer = undefined
    if (!sessionQuitting) writeSessionNow()
  }, SESSION_SAVE_DEBOUNCE_MS)
  sessionTimer.unref?.()
}

/**
 * 用户已经回答崩溃恢复提示：解除挂起，并把当前状态立刻写回（覆盖掉磁盘上的崩溃会话）。
 *
 * 立即写而不是等节流，是为了让"忽略"真的生效：下次启动不该再提示同一份会话。
 */
export function releaseSessionHold(): void {
  if (!sessionHeld) return
  sessionHeld = false
  writeSessionNow()
}

/** 挂起会话写盘（`index.ts` 在把崩溃会话交给窗口之前调用）。 */
export function holdSession(): void {
  sessionHeld = true
  // 挂起要连**排队中的**写盘一起取消，否则刚挂起就被一次迟到的节流写穿透。
  if (sessionTimer) {
    clearTimeout(sessionTimer)
    sessionTimer = undefined
  }
}

/**
 * 清除已保存的会话（设置页「数据」分区的分类清理）。
 *
 * 三件事缺一不可：
 * 1. 删库里的会话载荷与退出标记（`clearSessionData`）；
 * 2. 挂起本次运行的会话记录——否则 800 ms 后的一次节流写会把当前标签又写回去，
 *    用户看到"清除了但还在"；
 * 3. 清掉仍挂着的崩溃恢复提示：那份会话在内存里，留着会出现"库里已删、按钮还在"的矛盾。
 *
 * 返回 false 只表示存储不可用或写入失败（UI 据此提示），不影响正在浏览的标签。
 */
export function clearStoredSession(): boolean {
  if (!clearSessionData()) return false
  holdSession()
  for (const controller of controllers.values()) controller.forgetSessionPrompt()
  return true
}

/**
 * 立即写盘并在退出期间冻结会话（`index.ts` 在 `before-quit` 调用）。
 *
 * 冻结是必要的：随后的窗口 `closed` 会逐个到达，若那时仍按"窗口关闭即删除"处理，
 * 最终写出的会话会越来越少，用户重启后只能看到最后关闭的那个窗口。
 */
export function flushSession(): void {
  sessionQuitting = true
  writeSessionNow()
}

export function setSessionRestorePending(pending: boolean): void {
  restorePromptPending = pending
}

export function sessionIsQuitting(): boolean {
  return sessionQuitting
}

export function recordClosedSessionWindow(shellContentsId: number, finalSession: SessionWindow): void {
  // 会话固化：还有别的窗口时，本窗口应从会话里消失；退出过程中或最后一个窗口时保留
  // （Windows 上关掉最后一个窗口就是退出，保留它下次才能恢复）。
  sessionWindows.set(shellContentsId, finalSession)
  if (!sessionQuitting && sessionWindows.size > 1) sessionWindows.delete(shellContentsId)
  writeSessionNow()
}
