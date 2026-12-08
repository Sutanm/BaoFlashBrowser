/**
 * 查看门禁（P 系列 P3）的**纯逻辑**。
 *
 * 语义沿用 87 线已验证的部分（无新设计），这里只把它们固化成可单测的判断：
 *
 * - **每次验证，无会话豁免**：没有"验证过一次就 5 分钟免验"这种东西；
 * - **连续失败 5 次锁 30 分钟**；
 * - **取消对话框 / 账户锁定 / 通道不可用 不计入失败**；
 * - **判定顺序固定**：库可解密 → 条目存在 → 验证。
 *
 * 最后一条最容易写反。反过来会变成"先弹验证框、再发现没有这条密码"——
 * 用户白输一次密码，而且我们给了他一个"这里存过东西"的错误暗示。
 */

/** 连续失败上限（用户拍板：5 次）。 */
export const MAX_VIEW_FAILURES = 5

/** 触顶后的锁定时长（用户拍板：30 分钟）。 */
export const VIEW_LOCK_MS = 30 * 60 * 1000

/** C 档自定义查看密码的长度约束。 */
export const VIEW_PASSWORD_MIN = 6
export const VIEW_PASSWORD_MAX = 128

/**
 * PBKDF2 迭代次数。
 *
 * 250k 是 2026 年的下沿（OWASP 对该算法的建议区间），与老项目一致。
 * 刻意不"升级到 Argon2"：那需要新依赖，而本项目的密码体积（几十条）
 * 用 PBKDF2 足够，换算法属于无收益变更。
 */
export const VIEW_PBKDF2_ITERATIONS = 250_000

/** 验证结果的稳定码（界面按码取文案，不解析 message）。 */
export type ViewAuthCode =
  /** 通过。 */
  | 'ok'
  /** 用户取消了系统对话框（**不计入失败**）。 */
  | 'cancelled'
  /** 密码/身份不对（**计入失败**）。 */
  | 'denied'
  /** 账户被系统锁定（**不计入失败**——不是用户的错）。 */
  | 'account-locked'
  /** 验证通道不可用（**不计入失败**）。 */
  | 'backend-unavailable'
  /** 已锁定，本轮直接拒绝。 */
  | 'locked'
  /** 还没设置查看密码（C 档未初始化）。 */
  | 'not-configured'

export type ViewAuthResult =
  | { ok: true; code: 'ok' }
  | {
      ok: false
      code: Exclude<ViewAuthCode, 'ok'>
      /** 还剩几次机会（`denied` 时给）；已锁定或未计数时为 `undefined`。 */
      remainingAttempts?: number
      /** 锁定时长/剩余毫秒（`locked` 时给）。 */
      lockedForMs?: number
    }

/**
 * 这次失败该不该计入连续失败计数。
 *
 * **三种不计入**，每一种都是"不是用户输错了"：
 * - `cancelled`：用户主动放弃，不该被惩罚；
 * - `account-locked`：系统层面的锁定，与我们的门禁无关；
 * - `backend-unavailable`：验证通道本身坏了（比如没有 PowerShell），
 *   计进去会让用户在被锁 30 分钟后才发现根本不是自己的问题。
 *
 * `locked` 也不计入——它表示"已经在锁定期内"，不是一次新的失败尝试。
 */
export function countsAsFailure(code: ViewAuthCode): boolean {
  return code === 'denied'
}

/**
 * 第 n 次连续失败后的计数与锁定状态。**纯函数**，可单测。
 *
 * 语义细节：达到 `MAX_VIEW_FAILURES` 的那一次**就**触发锁定
 * （用户第 5 次输错立刻锁，不是再给一次机会）。
 */
export function computeFailOutcome(
  failCount: number,
  now: number
): { failCount: number; lockedUntil: number | null; remainingAttempts: number } {
  const next = failCount + 1
  if (next >= MAX_VIEW_FAILURES) {
    return { failCount: next, lockedUntil: now + VIEW_LOCK_MS, remainingAttempts: 0 }
  }
  return { failCount: next, lockedUntil: null, remainingAttempts: MAX_VIEW_FAILURES - next }
}

/** 当前是否处于锁定期。 */
export function isViewLocked(
  lockedUntil: number | null,
  now: number
): { locked: boolean; lockedForMs: number } {
  if (!lockedUntil || lockedUntil <= now) return { locked: false, lockedForMs: 0 }
  return { locked: true, lockedForMs: lockedUntil - now }
}

/**
 * C 档查看密码的合法性。
 *
 * 只做长度与"非空白"两个判断。**不做复杂度要求**（大小写/符号）：
 * 这条密码是用来解锁本机视图的，复杂度规则只会让用户写在便利贴上。
 */
export type ViewPasswordProblem = 'empty' | 'too-short' | 'too-long' | 'whitespace-only'

export function validateViewPassword(password: string): ViewPasswordProblem | undefined {
  if (!password) return 'empty'
  if (password.trim().length === 0) return 'whitespace-only'
  if (password.length < VIEW_PASSWORD_MIN) return 'too-short'
  if (password.length > VIEW_PASSWORD_MAX) return 'too-long'
  return undefined
}

/* ------------------------------------------------------------------ *
 * 判定顺序
 * ------------------------------------------------------------------ */

/**
 * 一次查看请求要过几道关，**顺序不可变**。
 *
 * ```
 * 库可解密  →  条目存在  →  是否锁定  →  验证
 * ```
 *
 * 为什么锁定判定放在验证之前、但在"条目存在"之后：
 * - 放在最前面会泄露"这个 host 有没有存过密码"吗？不会——`locked` 是全局状态；
 * - 放在"条目存在"之后是为了：锁定期内查看**不存在**的条目，应当报"没有这条"，
 *   而不是报"已锁定"（后者会让用户以为这里真有东西）。
 */
export type ViewGateStage =
  /** 保险库不可用（没启用 / 解不开 / 正在重试）。 */
  | 'vault-unavailable'
  /** 没有这个条目。 */
  | 'no-entry'
  /** 处于锁定期。 */
  | 'locked'
  /** C 档还没设置查看密码。 */
  | 'not-configured'
  /** 可以验证。 */
  | 'verify'

export function viewGateStage(input: {
  vaultReady: boolean
  entryExists: boolean
  locked: boolean
  /** 已设置查看密码（C 档）。 */
  configured: boolean
  /**
   * Windows Hello 可用（A 档）。
   *
   * `not-configured` 的判据因此变成「两种方式**都没有**」——
   * 机器开着 Windows Hello 时，用户不需要再去设一个查看密码。
   */
  helloAvailable?: boolean
}): ViewGateStage {
  if (!input.vaultReady) return 'vault-unavailable'
  if (!input.entryExists) return 'no-entry'
  if (input.locked) return 'locked'
  if (!input.configured && input.helloAvailable !== true) return 'not-configured'
  return 'verify'
}

/**
 * 用哪一种方式验证。
 *
 * **Hello 优先**（A 档），查看密码兜底（C 档）。
 *
 * 理由：Hello 是系统身份，用户不用另记一个口令；而 C 档要用户
 * "为了看密码，再设一个密码"——那是我们没做 A 档时把成本转嫁给了用户
 * （用户原话：「怎么查看密码还要设置密码？不是直接用 Windows 的 PIN 吗」）。
 *
 * 与 Chromium 一致：`ChromePasswordManagerClient::IsReauthBeforeFillingRequired`
 * 优先走 `device_reauth`（Hello），不可用时才降级。
 */
export type ViewAuthMethod = 'hello' | 'password'

export function preferredAuthMethod(input: {
  helloAvailable: boolean
  configured: boolean
}): ViewAuthMethod | undefined {
  if (input.helloAvailable) return 'hello'
  if (input.configured) return 'password'
  return undefined
}

/**
 * Windows Hello 的结果 → 我们的验证码。
 *
 * ## 关键取舍：Hello **永远不会**产生 `denied`
 *
 * `denied` 是 C 档"口令输错"的语义，也是**唯一会计入连续失败次数**的码
 * （见 `countsAsFailure`）。Hello 没有"口令"可输错：
 *
 * - `canceled` / `retries-exhausted`：用户取消或系统自己耗尽了重试。
 *   Windows 内部已经做了节流，我们再记一笔等于**双重惩罚**；
 * - 设备/策略类问题：不是用户的问题，更不该计数。
 *
 * 所以 Hello 走完后，我们的连续失败计数**不动**——锁定机制只服务 C 档。
 * 这不是遗漏，是刻意的：两套机制各管各的，混在一起会让用户在
 * "指纹没按好"之后被我们锁 30 分钟。
 */
export function authCodeForHello(
  result: string
): Extract<ViewAuthCode, 'ok' | 'cancelled' | 'backend-unavailable'> {
  if (result === 'verified') return 'ok'
  if (result === 'canceled' || result === 'retries-exhausted') return 'cancelled'
  // device-not-present / not-configured / disabled-by-policy / device-busy / unavailable
  return 'backend-unavailable'
}

/* ------------------------------------------------------------------ *
 * 界面文案
 * ------------------------------------------------------------------ */

export const VIEW_AUTH_TEXT: Record<ViewAuthCode, string> = {
  ok: '已通过验证。',
  cancelled: '已取消验证。',
  denied: '验证未通过。',
  'account-locked': 'Windows 账户已被锁定，请稍后再试。',
  'backend-unavailable': '验证通道不可用，请改用查看密码。',
  locked: '连续验证失败次数过多，已暂时锁定。',
  'not-configured': '这台机器没有可用的 Windows Hello，也还没有设置查看密码。'
}
