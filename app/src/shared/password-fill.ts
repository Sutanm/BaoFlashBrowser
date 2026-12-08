/**
 * 密码填充的纯逻辑层（P 系列 P1-c）。
 *
 * 与 P1-b 的 `password.ts` 同构：**只做判断，不做 I/O**。
 * 填充脚本本身（要在页面里跑的 DOM 操作）在 `main/password-fill.ts` 生成；
 * 这里放的是"该不该填、填到哪个框、什么时候不该填"这些能被单测钉死的规则。
 *
 * 这些规则全部来自老项目用真机反馈换来的结论（见
 * docs/kickoff/p-series-password.md §3.3），**不要凭直觉简化**：
 * 每一条背后都有一次"必须点一下输入框才填"或"把提示文字当成用户已填"的事故。
 */

/* ------------------------------------------------------------------ *
 * 字段可用性
 * ------------------------------------------------------------------ */

/** 填充判定需要的元素快照（由页面侧读出，主进程只做决策）。 */
export interface FieldSnapshot {
  /** `input.type` 的小写值；非 input 元素用空串。 */
  readonly type: string
  readonly disabled: boolean
  readonly readOnly: boolean
  /** `getComputedStyle` 的 display。 */
  readonly display: string
  readonly visibility: string
  readonly opacity: string
  /** `getBoundingClientRect()` 的尺寸。 */
  readonly width: number
  readonly height: number
  /** `autocomplete` 属性（小写）；没有则空串。 */
  readonly autocomplete: string
}

/**
 * **五判据**：可填的字段必须同时满足。
 *
 * 为什么不能只看 `type`：站点常把整个登录层先以 `display:none` 插进 DOM、
 * 点击后才 `show()`（实测 7k7k `#union`）。那时密码框"在 DOM 里"却填不进去，
 * 硬填会让用户看到"填了但看不见"，且可能被站点后续 show() 覆盖。
 */
export function isUsableField(field: FieldSnapshot): boolean {
  if (field.disabled || field.readOnly) return false
  if (field.type === 'hidden') return false
  if (field.display === 'none' || field.visibility === 'hidden' || field.opacity === '0') return false
  return field.width > 0 && field.height > 0
}

/**
 * 不该被自动填充的字段类型（`autocomplete` 语义）。
 *
 * - `new-password`：注册 / 改密表单，填旧密码会让站点校验失败；
 * - `one-time-code`：验证码，填进去是错的。
 */
export function rejectsAutocomplete(autocomplete: string): boolean {
  const value = autocomplete.trim().toLowerCase()
  return value === 'new-password' || value === 'one-time-code'
}

/* ------------------------------------------------------------------ *
 * 提示文字识别
 * ------------------------------------------------------------------ */

/**
 * 判定"这个值是不是只是提示文字"。
 *
 * 老站点常把提示文字直接写在账号框的 `value` 上（而不是 `placeholder`），
 * 并在点击时清空、失焦时回填。实测 7k7k 登录层：`#un_name value="用户名/邮箱/KK号"`。
 *
 * 旧逻辑把这种"从没被用户编辑过的默认文本"当成"用户已填了别的账号"，
 * 于是连密码一起放弃填充——用户看到的就是"必须点一下账号密码框才填"。
 *
 * 判据刻意收紧到**三条同时成立**才认定为提示文字：
 *   1. `value` 非空；
 *   2. 它等于 `placeholder` 或 `aria-label`；
 *   3. 它等于 HTML 上的 `value` 属性（即从未被改写过）。
 *
 * 用户自己敲进去的同名文字不受影响（那时 `value` 属性是空的）。
 */
export function isHintText(input: {
  value: string
  placeholder?: string
  ariaLabel?: string
  attributeValue?: string
}): boolean {
  const value = input.value
  if (!value) return false
  const trimmed = value.trim()
  if (!trimmed) return false

  const hint = (input.placeholder ?? input.ariaLabel ?? '').trim()
  const initial = (input.attributeValue ?? '').trim()
  if (!hint || !initial) return false
  return trimmed === hint && initial === trimmed
}

/**
 * 账号框当前值是否算"用户已经填了别的账号"。
 *
 * 与 `isHintText` 配合：提示文字**不算**用户输入。
 */
export function effectiveUsernameValue(input: {
  value: string
  placeholder?: string
  ariaLabel?: string
  attributeValue?: string
}): string {
  if (isHintText(input)) return ''
  return input.value
}

/* ------------------------------------------------------------------ *
 * 表单筛选
 * ------------------------------------------------------------------ */

/**
 * 这是不是注册表单（不该自动填充）。
 *
 * 判据来自老项目：表单/字段的名字、id、action 与提交按钮文案里出现注册语义词。
 * 为什么不看"有几个密码框"：注册表单常有"密码 + 确认密码"两个框，
 * 但改密表单也常有两个框，两者都得靠语义区分。
 */
const REGISTER_PATTERN = /register|sign[\s_-]*up|create[\s_-]*account|join[\s_-]*now|注册|创建账号|创建帐号/i

export function looksLikeRegisterForm(formText: string): boolean {
  return REGISTER_PATTERN.test(formText)
}

/**
 * 该作用域里**存在**可填密码框时，是否多于一个。
 *
 * 调用方用它先判断"是不是真多框表单"（不重试），再判断"能不能填"（可重试）。
 */
export function hasMultipleUsablePasswords(fields: readonly FieldSnapshot[]): boolean {
  return fields.filter((f) => f.type === 'password' && isUsableField(f)).length > 1
}

/* ------------------------------------------------------------------ *
 * 反抢用户输入
 * ------------------------------------------------------------------ */

/** 判定"此刻表单里有没有用户内容"所需的信息。 */
export interface FormState {
  /** 密码框当前值。 */
  readonly passwordValue: string
  /** 账号框当前值（已经过 `effectiveUsernameValue` 处理）。 */
  readonly usernameValue: string
}

/**
 * 现在可以填充吗？
 *
 * **判据不是"用户动过手就再也不填"**，而是"**此刻表单里有没有用户输入的内容**"。
 * 这是 2026-11-10 两次真机反馈说清的边界：
 *
 * - 想改登新账号时被填回旧账号（字段有内容 → 不该再填）；
 * - 退出登录、清空表单后却要等好几秒才填（字段已空 → 应该立刻填）。
 *
 * 所以"用户动过手"不是持久状态：只要字段回到空，就重新可以填。
 */
export function canAutofill(state: FormState): boolean {
  /*
   * ## 这里按老项目语义重写（2026-12-08）
   *
   * 老项目的判据（`password-fill.ts` 的 fill 表达式）：
   *
   * ```js
   * if (currentUsername && currentUsername !== savedUsername) return   // 别的账号 → 跳过
   * if (usernameInput && !currentUsername && savedUsername) 填账号
   * setNativeValue(passwordInput, savedPassword)                      // 密码总是填
   * ```
   *
   * 即：**账号框空 → 账号和密码都填；账号框是别的账号 → 跳出这一项，
   * 但密码框自己的判定是独立的（`if (passwordInput.value) return`）**。
   *
   * 我原来的实现是「账号框有值就整体不填」，导致 4399 探针填了账号之后
   * 连密码都不填（5 次 `user-input-present`）。那不是"尊重用户输入"，
   * 是**表单没填完就撒手**。
   *
   * 现在的分工：
   * - `passwordValue` 非空 → 密码已有内容，不覆盖（这条保持，防抢输入）；
   * - `usernameValue` 非空 → 只影响**账号**写不写（由 `decideUsernameFill` 决定），
   *   不影响密码。
   */
  return !state.passwordValue
}

/**
 * 这个账号框该不该被写入。
 *
 * 三种情况：
 *  1. 空（或只有提示文字）→ 可以写；
 *  2. 已经是同一个账号 → 不用重写（避免无谓的 input 事件）；
 *  3. 是别的账号 → **绝不覆盖**（用户明显想登另一个号）。
 */
export type UsernameFillDecision = 'fill' | 'skip-same' | 'skip-other'

export function decideUsernameFill(current: string, saved: string): UsernameFillDecision {
  const now = current.trim()
  if (!now) return 'fill'
  return now === saved ? 'skip-same' : 'skip-other'
}

/* ------------------------------------------------------------------ *
 * 调度阶梯
 * ------------------------------------------------------------------ */

/**
 * 页面就绪后的填充尝试时间点（毫秒）。
 *
 * 为什么这么多档：登录层常在页面"就绪"后几百毫秒才显示出来（异步 show、
 * 动画、二次请求）。老项目原来只有 `120/1s/3s`，实测表现是
 * "清空表单后要等 3 秒才填"（2026-11-10 真机）。加密前几档是对这条反馈的直接修正。
 */
export const FILL_LADDER_MS = [120, 300, 700, 1500, 3000, 8000, 20000, 30000] as const

/**
 * "有凭据但页面上没有可填表单"之后的两次短补偿（毫秒）。
 *
 * 只补两次：再多就是自旋。这两档解决的是"登录层刚好在阶梯间隙里显示出来"。
 */
export const FILL_FOLLOW_UP_MS = [200, 600] as const

/** 表单信号（页面侧的 observer 上报）之后的去抖。 */
export const FILL_SIGNAL_DEBOUNCE_MS = 100

/* ------------------------------------------------------------------ *
 * 填充结果
 * ------------------------------------------------------------------ */

/** 一次填充尝试的结果。**只区分稳定原因**，文案由上层给。 */
export type FillOutcome =
  /** 填了至少一个密码框 */
  | 'filled'
  /** 有凭据，但页面上没有此刻可填的表单（可能要等它显示出来） */
  | 'no-form'
  /** 没有匹配当前站点的凭据 */
  | 'no-credential'
  /** 表单里已有用户内容，按规则不填 */
  | 'user-input-present'
  /** 是注册/改密表单，或字段数不符合 */
  | 'unsupported-form'
  /** 页面已销毁 / 导航走了 */
  | 'stale'

/** 这个结果值不值得安排后续重试。 */
export function shouldRetryLater(outcome: FillOutcome): boolean {
  return outcome === 'no-form'
}
