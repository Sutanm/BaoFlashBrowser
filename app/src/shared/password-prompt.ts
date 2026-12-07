/**
 * 保存密码提示的契约（P 系列 P2-UI Phase B）。
 *
 * ## 为什么待确认的凭据要进 `BrowserState`
 *
 * 与崩溃恢复气泡同一套机制：**状态在，提示就在**。外壳重载、窗口缩放、
 * 叠加层视图重建之后，提示会自己回来——不需要额外维护一条订阅生命周期，
 * 也就没有"提示和状态不同步"这一类 bug。
 *
 * ## 明文去哪了
 *
 * **不进 `BrowserState`**。投影里只有 host / 账号 / 来源，明文留在主进程内存的
 * 待确认槽里（`main/password-save-prompt.ts`），只有用户点「保存」时才写进保险库。
 *
 * 这是刻意的：`BrowserState` 每次广播都会序列化发给渲染进程，
 * 明文进去等于把密码复制到外壳进程，外壳被 XSS 攻破就全泄了。
 */

/** 保存提示的投影（**不含明文**）。 */
export interface PasswordSavePrompt {
  /**
   * 稳定的提示 id。
   *
   * 用户回答时带回它，主进程据此丢弃**迟到的回答**——
   * 比如提示已换成下一次登录，旧的「保存」不该把新凭据存进去。
   */
  readonly id: string
  /** 归一化后的 host（去 `www.`、小写）。 */
  readonly host: string
  /** 站点显示的账号（空字符串表示站点只有密码框）。 */
  readonly username: string
  /** 保存时的完整 origin（用于保险库的协议判定）。 */
  readonly origin: string
  /** 页面标题，仅用于提示文案。 */
  readonly title: string
}

/** 保存提示的两种回答。 */
export type PasswordSaveDecision = 'save' | 'dismiss'

/**
 * 这个 host 已经在保险库里存过同账号了吗？
 *
 * 提示文案与按钮要因此不同：
 * - 没存过 →「保存」；
 * - 存过 →「更新」（覆盖同名账号的密码）。
 *
 * Chromium 也是这么分的（`SavePasswordPrompt` 与 `UpdatePasswordPrompt`）。
 */
export function promptActionFor(
  existing: readonly { host: string; username: string }[],
  prompt: { host: string; username: string }
): 'save' | 'update' {
  const host = prompt.host.trim().toLowerCase().replace(/^www\./, '')
  const hit = existing.some(
    (entry) =>
      entry.host.trim().toLowerCase().replace(/^www\./, '') === host && entry.username === prompt.username
  )
  return hit ? 'update' : 'save'
}

/**
 * 提示文案里的账号显示。
 *
 * 空账号不能留白——用户会以为是界面出错，而不是"这个站点没有账号框"。
 */
export function promptAccountLabel(username: string): string {
  return username || '（无账号名）'
}

/**
 * 这条候选该不该弹提示。
 *
 * 三条都要满足，缺一个就不打扰用户：
 * 1. 捕获服务已经判定"这是一次登录"（由 `password-capture.ts` 保证，到这里已成立）；
 * 2. 明文非空（取不到值时不提示，老项目口径：保守放弃，不误报）；
 * 3. host 非空（`about:blank` 之类没有站点归属）。
 *
 * **没有第四条"用户开了自动保存吗"**——保存提示与"自动填充"是两个开关：
 * 提示是询问，不是代替用户决定。用户不想被打扰应当用「此站点不再提示」，
 * 而不是把提示整体关掉（关掉之后用户永远没有机会保存）。
 */
export function shouldPromptSave(candidate: {
  host: string
  password: string
}): boolean {
  if (!candidate.host.trim()) return false
  if (!candidate.password) return false
  return true
}
