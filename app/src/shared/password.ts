/**
 * 密码捕获的纯逻辑层（P 系列 P1-b）。
 *
 * 这里**只做判断，不做 I/O**：内核送上来的 `autofill-event` 要变成"这次登录值不值得
 * 提示用户保存"，全在这个文件里决定。这样去重语义能被单测钉死，不必拉起 Electron。
 *
 * 与内核的分工（见 docs/kickoff/p-series-password.md §3.1）：
 * - 内核只报"发生了什么"（`AutofillEventKind` + DOM node id + 字段类型）；
 * - **不报任何输入值**。明文由主进程在用户确认保存时另行索取；
 * - 因此本层的所有判断都只能基于"事件序列 + 表单结构"，不能基于密码内容。
 */

/** 与 `api.mojom` 的 `AutofillEventKind` 顺序**必须一致**。 */
export const AUTOFILL_EVENT_KINDS = [
  'user-gesture-observed',
  'text-field-cleared',
  'password-field-reset',
  'javascript-set-value',
  'form-element-changed',
  'ajax-succeeded',
  'text-field-value-changed'
] as const

export type AutofillEventKind = (typeof AUTOFILL_EVENT_KINDS)[number]

/** 与 `api.mojom` 的 `AutofillFormChange` 顺序一致（0 是 unknown）。 */
export const AUTOFILL_FORM_CHANGES = ['unknown', 'add', 'remove', 'reassociate', 'hide'] as const
export type AutofillFormChange = (typeof AUTOFILL_FORM_CHANGES)[number]

/** 与 `api.mojom` 的 `AutofillFieldKind` 顺序一致。 */
export const AUTOFILL_FIELD_KINDS = ['unknown', 'password', 'username'] as const
export type AutofillFieldKind = (typeof AUTOFILL_FIELD_KINDS)[number]

/**
 * 内核送上来的原始事件。
 *
 * 字段名与 `webContents.on('autofill-event', …)` 的 dict 一一对应；
 * 越界/未知的枚举值一律落回 `unknown`，不抛异常——内核升级时旧应用不该崩。
 */
export interface AutofillEvent {
  readonly kind: AutofillEventKind
  /** DOM node id；0 表示该事件没有具体字段。 */
  readonly fieldId: number
  readonly fieldKind: AutofillFieldKind
  readonly formChange: AutofillFormChange
  readonly wasAutofilled: boolean
  readonly valueChanged: boolean
  /** 事件来自主框架还是跨站子帧。 */
  readonly isMainFrame: boolean
}

/** 把内核传来的整数枚举翻成名字；未知值落到安全兜底。 */
export function normalizeAutofillEvent(raw: unknown): AutofillEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  const kindIndex = Number(value.kind)
  const kind = AUTOFILL_EVENT_KINDS[kindIndex]
  if (!kind) return undefined
  return {
    kind,
    fieldId: Number.isInteger(value.fieldId) ? (value.fieldId as number) : 0,
    fieldKind: AUTOFILL_FIELD_KINDS[Number(value.fieldKind)] ?? 'unknown',
    formChange: AUTOFILL_FORM_CHANGES[Number(value.formChange)] ?? 'unknown',
    wasAutofilled: value.wasAutofilled === true,
    valueChanged: value.valueChanged === true,
    isMainFrame: value.isMainFrame === true
  }
}

/* ------------------------------------------------------------------ *
 * 站点与去重键
 * ------------------------------------------------------------------ */

/** 与老项目一致的去重键：host + username。 */
export interface CaptureKey {
  readonly host: string
  readonly username: string
}

/**
 * host 归一化：**去掉 `www.` 前后缀差异，但不做可注册域折叠**。
 *
 * 为什么不复用 `shared/site.ts` 的 `registrableDomain`：密码按 host 存是浏览器的
 * 通行做法（Chrome 的 `PasswordForm::signon_realm` 精确到 origin）；把 `a.example.com`
 * 与 `b.example.com` 折叠成同一个 key，会让不同子域的账号互相覆盖。
 * 这里只抹掉 `www.`，因为站点自己经常在 `www.x.com` 与 `x.com` 之间跳。
 */
export function normalizeCaptureHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
}

export function captureKey(host: string, username: string): string {
  return `${normalizeCaptureHost(host)}\u0000${username}`
}

/**
 * 从事件序列推断"这次是不是一次登录尝试"。
 *
 * 只认三种引擎级证据（都不需要读值）：
 *  1. `password-field-reset` —— 密码框从有值变成空（提交后清空的经典形态）；
 *  2. `text-field-cleared` —— 文本框被清空；
 *  3. `ajax-succeeded` —— XHR 完成（AJAX 登录）。
 *
 * **`javascript-set-value` 单独不算**：站点在页面初始化时给输入框赋初值极常见，
 * 把它当登录信号会在每个登录页误报一次。
 */
export function isSubmitSignal(event: AutofillEvent): boolean {
  return (
    event.kind === 'password-field-reset' ||
    event.kind === 'text-field-cleared' ||
    event.kind === 'ajax-succeeded'
  )
}

/* ------------------------------------------------------------------ *
 * 去重（Chrome 语义）
 * ------------------------------------------------------------------ */

/** 已保存条目，去重判断只需要这些字段。 */
export interface SavedEntryMeta {
  readonly id: string
  readonly host: string
  readonly username: string
}

/**
 * 已有条目 + 本次捕获声明的"密码是否相同" → 该如何提示。
 *
 * 对应老项目 `password-capture.ts` 的 `dedupe` 分支，但**把"密码是否相同"作为入参**：
 * 本层拿不到明文，比较由调用方（能解出明文的那一层）完成后传进来。
 */
export type DedupeVerdict =
  /** 全新条目：提示保存 */
  | 'new'
  /** 同账号同密码：静默（不打扰） */
  | 'same-password'
  /** 同账号密码变了：提示更新 */
  | 'password-changed'
  /** 已保存但解不出明文：保守静默，避免误报 */
  | 'key-unavailable'
  /** 本次已经在提示队列里，别重复弹 */
  | 'already-pending'

export interface DedupeInput {
  readonly host: string
  readonly username: string
  /** 同 host 的已保存条目。 */
  readonly saved: readonly SavedEntryMeta[]
  /**
   * 调用方比对的结果：`true` 同密、`false` 异密、`undefined` 解不出明文。
   * 没有匹配条目时应传 `undefined`，此时按"没有 saved"处理。
   */
  readonly samePassword?: boolean
  /** 这个 key 是否已在待确认队列里。 */
  readonly pending?: boolean
}

export function dedupeCapture(input: DedupeInput): DedupeVerdict {
  if (input.pending) return 'already-pending'

  const host = normalizeCaptureHost(input.host)
  const match = input.saved.find(
    (entry) => normalizeCaptureHost(entry.host) === host && entry.username === input.username
  )
  if (!match) return 'new'

  // 订单与老项目一致：**解不出明文时保守静默**，不因为"比不了"就当成"变了"。
  if (input.samePassword === undefined) return 'key-unavailable'
  return input.samePassword ? 'same-password' : 'password-changed'
}

/** 该结论是否需要弹保存提示。 */
export function verdictPrompts(verdict: DedupeVerdict): boolean {
  return verdict === 'new' || verdict === 'password-changed'
}

/* ------------------------------------------------------------------ *
 * 待确认凭据（短期队列）
 * ------------------------------------------------------------------ */

/**
 * 待确认凭据的**元数据**。明文不在这里——见 `CapturePending` 的注释。
 *
 * 老项目把明文放在模块级全局 Map 里（TTL 5 分钟、上限 50）。这里刻意**只放元数据**：
 * 明文由"用户点保存"那一刻从捕获上下文单次取用，用完即弃。
 */
export interface PendingCapture {
  readonly captureId: string
  readonly host: string
  readonly username: string
  readonly createdAt: number
  /** DOM node id 列表：确认保存时据此回读明文。 */
  readonly passwordFieldId: number
  readonly usernameFieldId: number
}

/** 待确认条目存活时间：老项目是 5 分钟，这里保持同量级。 */
export const PENDING_TTL_MS = 5 * 60 * 1000
/** 待确认队列上限：超出时丢最旧的。 */
export const PENDING_LIMIT = 50

/** 纯函数版裁剪：返回需要保留的条目（不修改入参）。 */
export function trimPending(
  entries: readonly PendingCapture[],
  now: number,
  ttlMs: number = PENDING_TTL_MS,
  limit: number = PENDING_LIMIT
): PendingCapture[] {
  const alive = entries.filter((entry) => now - entry.createdAt <= ttlMs)
  if (alive.length <= limit) return alive
  return alive.slice(alive.length - limit)
}

/**
 * 捕获器的**工作状态**：一次登录尝试里，我们攒到的东西。
 *
 * 为什么需要它：内核事件是"碎"的——`text-field-value-changed` 可能来十几次，
 * 而我们要在"提交信号"到达时才判断值不值得提示一次。这个状态机把碎片收成一次判断。
 */
export interface CaptureSession {
  /** 当前文档（导航代际）：换文档时整个会话作废。 */
  readonly documentId: number
  /** 见过的密码字段（DOM node id）。 */
  readonly passwordFields: readonly number[]
  /** 见过的账号字段。 */
  readonly usernameFields: readonly number[]
  /** 是否已收到过用户手势/值变化，用于区分"页面初始化赋值"与"用户真的在输入"。 */
  readonly hadUserEdit: boolean
}

export const EMPTY_CAPTURE_SESSION = (documentId: number): CaptureSession => ({
  documentId,
  passwordFields: [],
  usernameFields: [],
  hadUserEdit: false
})

/**
 * 把一条事件并入会话状态。**纯函数**，返回新状态。
 *
 * 关键取舍：
 * - `javascript-set-value` **不**置 `hadUserEdit`（页面初始化常见），
 *   但它记录的字段仍然登记——否则站点用脚本填密码框时我们连字段都找不到；
 * - `form-element-changed/add` 让新字段进入登记表；`remove` 不主动摘除
 *   （DOM node id 复用会带来误判，宁可留着让提交时再校验）。
 */
export function applyAutofillEvent(session: CaptureSession, event: AutofillEvent): CaptureSession {
  const isUserEdit =
    event.kind === 'text-field-value-changed' ||
    event.kind === 'text-field-cleared' ||
    event.kind === 'password-field-reset'

  const addId = (list: readonly number[], id: number): readonly number[] =>
    id > 0 && !list.includes(id) ? [...list, id] : list

  let passwordFields = session.passwordFields
  let usernameFields = session.usernameFields
  if (event.fieldId > 0) {
    if (event.fieldKind === 'password') passwordFields = addId(passwordFields, event.fieldId)
    else if (event.fieldKind === 'username') usernameFields = addId(usernameFields, event.fieldId)
  }

  return {
    documentId: session.documentId,
    passwordFields,
    usernameFields,
    hadUserEdit: session.hadUserEdit || isUserEdit
  }
}

/**
 * 会话是否值得在提交时去取明文。
 *
 * 两个条件缺一不可：**见过密码字段** + **有过用户编辑**。
 * 只有前者说明可能是个隐藏模板；只有后者说明用户可能在填别的表单。
 */
export function sessionIsCapturable(session: CaptureSession): boolean {
  return session.passwordFields.length > 0 && session.hadUserEdit
}
