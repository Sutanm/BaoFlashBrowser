import { describe, expect, it } from 'vitest'
import {
  FILL_FOLLOW_UP_MS,
  FILL_LADDER_MS,
  FILL_SIGNAL_DEBOUNCE_MS,
  canAutofill,
  decideUsernameFill,
  effectiveUsernameValue,
  hasMultipleUsablePasswords,
  isHintText,
  isUsableField,
  looksLikeRegisterForm,
  rejectsAutocomplete,
  shouldRetryLater,
  type FieldSnapshot
} from '../../src/shared/password-fill'

/** 一个"正常可填"的字段，各用例只改关心的那几项。 */
const field = (over: Partial<FieldSnapshot> = {}): FieldSnapshot => ({
  type: 'password',
  disabled: false,
  readOnly: false,
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  width: 200,
  height: 24,
  autocomplete: '',
  ...over
})

describe('isUsableField（五判据）', () => {
  it('正常字段可用', () => {
    expect(isUsableField(field())).toBe(true)
  })

  it('disabled / readOnly 不可用', () => {
    expect(isUsableField(field({ disabled: true }))).toBe(false)
    expect(isUsableField(field({ readOnly: true }))).toBe(false)
  })

  it('hidden 类型不可用', () => {
    expect(isUsableField(field({ type: 'hidden' }))).toBe(false)
  })

  it('display:none / visibility:hidden / opacity:0 都不可用', () => {
    // 这三条对应"先插入、后显示"的登录层（7k7k #union）：
    // 隐藏期间填进去用户看不见，且会被站点后续 show() 覆盖
    expect(isUsableField(field({ display: 'none' }))).toBe(false)
    expect(isUsableField(field({ visibility: 'hidden' }))).toBe(false)
    expect(isUsableField(field({ opacity: '0' }))).toBe(false)
  })

  it('尺寸为 0 不可用（元素还在但没布局）', () => {
    expect(isUsableField(field({ width: 0 }))).toBe(false)
    expect(isUsableField(field({ height: 0 }))).toBe(false)
  })
})

describe('rejectsAutocomplete', () => {
  it('拒绝 new-password 与 one-time-code', () => {
    expect(rejectsAutocomplete('new-password')).toBe(true)
    expect(rejectsAutocomplete('one-time-code')).toBe(true)
    expect(rejectsAutocomplete('NEW-PASSWORD')).toBe(true)
    expect(rejectsAutocomplete('  new-password  ')).toBe(true)
  })

  it('current-password / username / 空 不拒绝', () => {
    expect(rejectsAutocomplete('current-password')).toBe(false)
    expect(rejectsAutocomplete('username')).toBe(false)
    expect(rejectsAutocomplete('')).toBe(false)
  })
})

describe('isHintText（提示文字不算已填）', () => {
  const base = {
    value: '用户名/邮箱/KK号',
    placeholder: '用户名/邮箱/KK号',
    attributeValue: '用户名/邮箱/KK号'
  }

  it('三条同时成立才认定为提示文字', () => {
    expect(isHintText(base)).toBe(true)
  })

  it('只有 placeholder 而没有初始 value 属性 → **不算**提示文字（用户可能真敲了同样文字）', () => {
    expect(isHintText({ ...base, attributeValue: '' })).toBe(false)
  })

  it('value 属性与当前值不一致 → 说明被改写过，不算提示文字', () => {
    expect(isHintText({ ...base, value: 'alice' })).toBe(false)
  })

  it('空值不算提示文字', () => {
    expect(isHintText({ ...base, value: '' })).toBe(false)
  })

  it('aria-label 也可作为提示来源', () => {
    expect(isHintText({ value: '账号', ariaLabel: '账号', attributeValue: '账号' })).toBe(true)
  })
})

describe('effectiveUsernameValue', () => {
  it('提示文字视为空', () => {
    expect(
      effectiveUsernameValue({ value: '用户名', placeholder: '用户名', attributeValue: '用户名' })
    ).toBe('')
  })

  it('用户真敲的值原样返回', () => {
    expect(
      effectiveUsernameValue({ value: 'alice', placeholder: '用户名', attributeValue: '' })
    ).toBe('alice')
  })
})

describe('looksLikeRegisterForm', () => {
  it('识别常见注册语义词（中英）', () => {
    expect(looksLikeRegisterForm('create account')).toBe(true)
    expect(looksLikeRegisterForm('Sign Up')).toBe(true)
    expect(looksLikeRegisterForm('立即注册')).toBe(true)
    expect(looksLikeRegisterForm('注册新账号')).toBe(true)
    expect(looksLikeRegisterForm('join now')).toBe(true)
  })

  it('登录表单不误判', () => {
    expect(looksLikeRegisterForm('登录')).toBe(false)
    expect(looksLikeRegisterForm('login form')).toBe(false)
    expect(looksLikeRegisterForm('')).toBe(false)
  })

  it('sign-up 的连字符/下划线/空格都能匹配', () => {
    expect(looksLikeRegisterForm('sign-up')).toBe(true)
    expect(looksLikeRegisterForm('sign_up')).toBe(true)
    expect(looksLikeRegisterForm('sign up')).toBe(true)
  })
})

describe('hasMultipleUsablePasswords（区分"真多框"与"还没显示"）', () => {
  it('两个可用密码框 → 真多框表单', () => {
    expect(hasMultipleUsablePasswords([field(), field()])).toBe(true)
  })

  it('一个可用 + 一个隐藏 → **不是**多框（隐藏的是还没显示的模板）', () => {
    // 这两种情况的处理完全不同：
    //   隐藏 → no-form，值得重试（等它显示出来）
    //   真多框 → unsupported-form，不重试
    expect(hasMultipleUsablePasswords([field(), field({ display: 'none' })])).toBe(false)
  })

  it('零个可用 → 不是多框', () => {
    expect(hasMultipleUsablePasswords([field({ display: 'none' })])).toBe(false)
  })
})

describe('canAutofill（反抢用户输入）', () => {
  it('两个字段都空 → 可以填', () => {
    expect(canAutofill({ passwordValue: '', usernameValue: '' })).toBe(true)
  })

  it('密码框有内容 → 不填（否则想改登新账号会被旧账号冲掉）', () => {
    expect(canAutofill({ passwordValue: 'x', usernameValue: '' })).toBe(false)
  })

  it('**账号框有内容但密码框空 → 仍然填**（老项目语义）', () => {
    /*
     * 2026-12-08 按老项目改写。
     *
     * 老项目的判据是：账号框有**别的**账号时只跳过账号，密码照样判自己的
     * `if (passwordInput.value) return`。我原来的"账号框有值就整体不填"
     * 会让 4399 这种"账号已带出来、密码还空着"的表单填不上密码。
     */
    expect(canAutofill({ passwordValue: '', usernameValue: 'alice' })).toBe(true)
  })

  it('**密码框有内容 → 不填密码**（这条保持，防抢用户输入）', () => {
    expect(canAutofill({ passwordValue: 'typed', usernameValue: '' })).toBe(false)
    expect(canAutofill({ passwordValue: 'typed', usernameValue: 'alice' })).toBe(false)
  })

  it('**关键**：清空后立刻可以再填（"动过手"不是持久状态）', () => {
    // 2026-11-10 真机：退出登录、清空表单后应当马上填回，而不是等几秒
    expect(canAutofill({ passwordValue: '', usernameValue: '' })).toBe(true)
  })
})

describe('decideUsernameFill', () => {
  it('空 → 填', () => {
    expect(decideUsernameFill('', 'alice')).toBe('fill')
    expect(decideUsernameFill('   ', 'alice')).toBe('fill')
  })

  it('同账号 → 跳过（避免无谓 input 事件）', () => {
    expect(decideUsernameFill('alice', 'alice')).toBe('skip-same')
    expect(decideUsernameFill('  alice  ', 'alice')).toBe('skip-same')
  })

  it('别的账号 → **绝不覆盖**', () => {
    expect(decideUsernameFill('bob', 'alice')).toBe('skip-other')
  })
})

describe('调度阶梯', () => {
  it('前几档足够密（修"清空后等 3 秒才填"）', () => {
    // 老项目原来只有 120/1000/3000，实测表现为"清空表单后要等 3 秒"
    expect(FILL_LADDER_MS.slice(0, 4)).toEqual([120, 300, 700, 1500])
  })

  it('阶梯单调递增且覆盖到 30 秒', () => {
    for (let i = 1; i < FILL_LADDER_MS.length; i += 1) {
      expect(FILL_LADDER_MS[i]).toBeGreaterThan(FILL_LADDER_MS[i - 1] as number)
    }
    expect(FILL_LADDER_MS[FILL_LADDER_MS.length - 1]).toBe(30000)
  })

  it('补偿只有两档（再多就是自旋）', () => {
    expect(FILL_FOLLOW_UP_MS).toHaveLength(2)
    expect(FILL_FOLLOW_UP_MS).toEqual([200, 600])
  })

  it('去抖 100ms', () => {
    expect(FILL_SIGNAL_DEBOUNCE_MS).toBe(100)
  })
})

describe('shouldRetryLater', () => {
  it('只有 no-form 值得稍后重试', () => {
    expect(shouldRetryLater('no-form')).toBe(true)
  })

  it('已填 / 用户有输入 / 无凭据 / 不支持的表单都不重试', () => {
    // user-input-present 重试会变成"跟用户抢输入"——必须明确不重试
    expect(shouldRetryLater('filled')).toBe(false)
    expect(shouldRetryLater('user-input-present')).toBe(false)
    expect(shouldRetryLater('no-credential')).toBe(false)
    expect(shouldRetryLater('unsupported-form')).toBe(false)
    expect(shouldRetryLater('stale')).toBe(false)
  })
})
