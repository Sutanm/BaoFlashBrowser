import { describe, expect, it } from 'vitest'
import {
  AUTOFILL_EVENT_KINDS,
  EMPTY_CAPTURE_SESSION,
  PENDING_LIMIT,
  PENDING_TTL_MS,
  applyAutofillEvent,
  captureKey,
  dedupeCapture,
  isSubmitSignal,
  normalizeAutofillEvent,
  normalizeCaptureHost,
  sessionIsCapturable,
  trimPending,
  verdictPrompts,
  type AutofillEvent,
  type CaptureSession,
  type PendingCapture
} from '../../src/shared/password'

const event = (over: Partial<AutofillEvent> = {}): AutofillEvent => ({
  kind: 'text-field-value-changed',
  fieldId: 0,
  fieldKind: 'unknown',
  formChange: 'unknown',
  wasAutofilled: false,
  valueChanged: true,
  isMainFrame: true,
  ...over
})

describe('normalizeAutofillEvent', () => {
  it('把内核的整数枚举翻成名字', () => {
    const parsed = normalizeAutofillEvent({
      kind: 2, fieldId: 7, fieldKind: 1, formChange: 0,
      wasAutofilled: false, valueChanged: true, isMainFrame: true
    })
    expect(parsed).toEqual({
      kind: 'password-field-reset', fieldId: 7, fieldKind: 'password',
      formChange: 'unknown', wasAutofilled: false, valueChanged: true, isMainFrame: true
    })
  })

  it('未知枚举值落回安全兜底而不是抛错（内核升级时旧应用不该崩）', () => {
    const parsed = normalizeAutofillEvent({
      kind: 0, fieldId: 1, fieldKind: 99, formChange: 99,
      wasAutofilled: 'yes', valueChanged: undefined, isMainFrame: 1
    })
    expect(parsed?.fieldKind).toBe('unknown')
    expect(parsed?.formChange).toBe('unknown')
    // 非严格 true 一律当 false
    expect(parsed?.wasAutofilled).toBe(false)
    expect(parsed?.isMainFrame).toBe(false)
  })

  it('kind 越界 → 整个事件丢弃', () => {
    expect(normalizeAutofillEvent({ kind: 99 })).toBeUndefined()
    expect(normalizeAutofillEvent(null)).toBeUndefined()
    expect(normalizeAutofillEvent('x')).toBeUndefined()
  })

  it('枚举顺序与 api.mojom 一致（改了这里要同步改内核）', () => {
    expect(AUTOFILL_EVENT_KINDS).toEqual([
      'user-gesture-observed', 'text-field-cleared', 'password-field-reset',
      'javascript-set-value', 'form-element-changed', 'ajax-succeeded',
      'text-field-value-changed'
    ])
  })
})

describe('normalizeCaptureHost / captureKey', () => {
  it('抹掉 www. 与大小写差异', () => {
    expect(normalizeCaptureHost('WWW.Example.COM')).toBe('example.com')
    expect(normalizeCaptureHost('example.com.')).toBe('example.com')
    expect(normalizeCaptureHost('  Example.com  ')).toBe('example.com')
  })

  it('**不**做可注册域折叠：不同子域是不同的 key', () => {
    // 若不这样，a.example.com 与 b.example.com 的账号会互相覆盖
    expect(captureKey('a.example.com', 'u')).not.toBe(captureKey('b.example.com', 'u'))
  })

  it('同 host 不同账号是不同 key', () => {
    expect(captureKey('example.com', 'alice')).not.toBe(captureKey('example.com', 'bob'))
  })
})

describe('isSubmitSignal', () => {
  it('三种引擎级证据算提交信号', () => {
    expect(isSubmitSignal(event({ kind: 'password-field-reset' }))).toBe(true)
    expect(isSubmitSignal(event({ kind: 'text-field-cleared' }))).toBe(true)
    expect(isSubmitSignal(event({ kind: 'ajax-succeeded' }))).toBe(true)
  })

  it('javascript-set-value 单独不算（站点初始化常给输入框赋初值）', () => {
    expect(isSubmitSignal(event({ kind: 'javascript-set-value' }))).toBe(false)
    expect(isSubmitSignal(event({ kind: 'form-element-changed' }))).toBe(false)
  })
})

describe('dedupeCapture（Chrome 语义）', () => {
  const saved = [
    { id: 'e1', host: 'example.com', username: 'alice' }
  ]

  it('没有条目 → new，要提示', () => {
    const verdict = dedupeCapture({ host: 'example.com', username: 'bob', saved })
    expect(verdict).toBe('new')
    expect(verdictPrompts(verdict)).toBe(true)
  })

  it('同账号同密 → 静默', () => {
    const verdict = dedupeCapture({ host: 'example.com', username: 'alice', saved, samePassword: true })
    expect(verdict).toBe('same-password')
    expect(verdictPrompts(verdict)).toBe(false)
  })

  it('同账号密码变了 → 提示更新', () => {
    const verdict = dedupeCapture({ host: 'example.com', username: 'alice', saved, samePassword: false })
    expect(verdict).toBe('password-changed')
    expect(verdictPrompts(verdict)).toBe(true)
  })

  it('解不出明文 → 保守静默（不因为比不了就当成变了）', () => {
    const verdict = dedupeCapture({ host: 'example.com', username: 'alice', saved, samePassword: undefined })
    expect(verdict).toBe('key-unavailable')
    expect(verdictPrompts(verdict)).toBe(false)
  })

  it('已在待确认队列 → 不重复弹', () => {
    const verdict = dedupeCapture({ host: 'example.com', username: 'bob', saved, pending: true })
    expect(verdict).toBe('already-pending')
    expect(verdictPrompts(verdict)).toBe(false)
  })

  it('host 归一化参与比较（www. 差异不影响去重）', () => {
    const verdict = dedupeCapture({ host: 'www.example.com', username: 'alice', saved, samePassword: true })
    expect(verdict).toBe('same-password')
  })

  it('不同子域不匹配同一条目', () => {
    const verdict = dedupeCapture({ host: 'a.example.com', username: 'alice', saved, samePassword: true })
    expect(verdict).toBe('new')
  })
})

describe('applyAutofillEvent / sessionIsCapturable', () => {
  const base: CaptureSession = EMPTY_CAPTURE_SESSION(1)

  it('登记密码与账号字段', () => {
    let s = applyAutofillEvent(base, event({ kind: 'text-field-value-changed', fieldId: 5, fieldKind: 'password' }))
    s = applyAutofillEvent(s, event({ kind: 'text-field-value-changed', fieldId: 4, fieldKind: 'username' }))
    expect(s.passwordFields).toEqual([5])
    expect(s.usernameFields).toEqual([4])
    expect(s.hadUserEdit).toBe(true)
  })

  it('javascript-set-value 登记字段但**不**置 hadUserEdit', () => {
    const s = applyAutofillEvent(base, event({ kind: 'javascript-set-value', fieldId: 9, fieldKind: 'password' }))
    expect(s.passwordFields).toEqual([9])
    expect(s.hadUserEdit).toBe(false)
    // 因此仅凭它不构成可捕获会话
    expect(sessionIsCapturable(s)).toBe(false)
  })

  it('只有用户编辑 + 有密码字段才算可捕获', () => {
    const onlyEdit = applyAutofillEvent(base, event({ kind: 'text-field-value-changed', fieldId: 1, fieldKind: 'username' }))
    expect(sessionIsCapturable(onlyEdit)).toBe(false)
    const withPassword = applyAutofillEvent(onlyEdit, event({ kind: 'text-field-value-changed', fieldId: 2, fieldKind: 'password' }))
    expect(sessionIsCapturable(withPassword)).toBe(true)
  })

  it('同一字段重复上报不会重复登记', () => {
    let s = applyAutofillEvent(base, event({ fieldId: 3, fieldKind: 'password' }))
    s = applyAutofillEvent(s, event({ fieldId: 3, fieldKind: 'password' }))
    expect(s.passwordFields).toEqual([3])
  })

  it('fieldId 为 0 的事件不进登记表', () => {
    const s = applyAutofillEvent(base, event({ kind: 'user-gesture-observed', fieldId: 0 }))
    expect(s.passwordFields).toEqual([])
    expect(s.usernameFields).toEqual([])
  })
})

describe('trimPending', () => {
  const mk = (id: string, createdAt: number): PendingCapture => ({
    captureId: id, host: 'example.com', username: 'u', createdAt,
    passwordFieldId: 1, usernameFieldId: 2
  })

  it('过 TTL 的条目被丢弃', () => {
    const now = 10_000_000
    const kept = trimPending([mk('old', now - PENDING_TTL_MS - 1), mk('fresh', now)], now)
    expect(kept.map((e) => e.captureId)).toEqual(['fresh'])
  })

  it('超过上限时保留最新的', () => {
    const now = 1_000_000
    const many = Array.from({ length: PENDING_LIMIT + 5 }, (_, i) => mk(`c${i}`, now - (PENDING_LIMIT + 5 - i)))
    const kept = trimPending(many, now)
    expect(kept).toHaveLength(PENDING_LIMIT)
    expect(kept[kept.length - 1]?.captureId).toBe(`c${PENDING_LIMIT + 4}`)
  })

  it('不修改入参', () => {
    const input = [mk('a', 1), mk('b', 2)]
    trimPending(input, 3)
    expect(input).toHaveLength(2)
  })
})
