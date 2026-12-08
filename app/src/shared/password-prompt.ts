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
  /** 保存时的完整 origin（`pickCredentialFor` 按它做来源精确匹配）。 */
  readonly origin: string
  /** 页面标题，仅用于提示文案。 */
  readonly title: string
  /**
   * 按钮语义：保险库里已有同 host 同账号时是 `update`，否则 `save`。
   *
   * **由主进程算好放进投影**，不让外壳自己判：外壳没有保险库数据，
   * 自己判就必须再开一条「查一下有没有这条」的通道，那是多余的一次往返。
   */
  readonly action: 'save' | 'update'
}

/** 保存提示的两种回答。 */
export type PasswordSaveDecision = 'save' | 'dismiss'

/**
 * 这次登录该不该弹提示、弹的话按钮叫什么。
 *
 * ## 三种结局
 *
 * | 结局 | 条件 | 为什么要这样 |
 * | --- | --- | --- |
 * | `save` | 没存过这个 host+账号 | 首次保存 |
 * | `update` | 存过，但**密码不同** | 用户确实改过密码，需要确认 |
 * | `none` | 存过，且**密码完全相同** | **没什么可问的** |
 *
 * ## `none` 这一条是补的（2026-12-07 用户实测）
 *
 * 「相同密码还问是否需要更新密码，没必要吧」——用户说得对。
 *
 * 第一版只看"存过没有"，于是同一个站点反复登录会反复问"要不要更新"，
 * 而用户什么也没改。那是纯噪音，而且会让"保存密码"这种本该罕见的提示
 * 变成每次登录都出现，久了用户就闭眼点掉——**那才是真正的安全隐患**。
 *
 * Chrome 也是这么分的：密码没变时不弹提示。
 *
 * ## 为什么比的是明文
 *
 * 传入的 `existingPassword` 是主进程解密后的值。这里不拿密文比——
 * `deterministicCipher = false`，同一明文两次加密的密文不同，密文比不了。
 */
export type PromptDecision = 'save' | 'update' | 'none'

export function decidePrompt(
  existing: readonly { host: string; username: string }[],
  prompt: { host: string; username: string },
  /**
   * 保险库里同条目的当前密码。
   *
   * `undefined` 表示"没有这条"或"解不开"——两种情况都按"需要提示"处理：
   * 解不开时不能因为读不到就不问（那会让用户永远存不上新密码）。
   */
  existingPassword: string | undefined,
  newPassword: string
): PromptDecision {
  const host = normalizeHost(prompt.host)
  const hit = existing.some(
    (entry) => normalizeHost(entry.host) === host && entry.username === prompt.username
  )
  if (!hit) return 'save'
  if (existingPassword === undefined) return 'update'
  // 完全相同 → 没什么可问的
  return existingPassword === newPassword ? 'none' : 'update'
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '')
}

/**
 * 提示文案里的账号显示。
 *
 * 空账号不能留白——用户会以为是界面出错，而不是"这个站点没有账号框"。
 */
/**
 * 按钮文案：`save` = 首次保存，`update` = 覆盖已有账号。
 *
 * 只看"存过没有"。**要不要弹**由 `decidePrompt()` 决定（它多了"密码相同就不问"）。
 * 分开是因为投影里的 `action` 只有两个值，而决定有三个结局（`none` = 不弹）。
 */
export function promptActionFor(
  existing: readonly { host: string; username: string }[],
  prompt: { host: string; username: string }
): 'save' | 'update' {
  const host = prompt.host.trim().toLowerCase().replace(/^www\./, '')
  const hit = existing.some(
    (entry) => entry.host.trim().toLowerCase().replace(/^www\./, '') === host && entry.username === prompt.username
  )
  return hit ? 'update' : 'save'
}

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
