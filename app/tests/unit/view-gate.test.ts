import { describe, expect, it } from 'vitest'
import {
  MAX_VIEW_FAILURES,
  VIEW_LOCK_MS,
  VIEW_PASSWORD_MAX,
  VIEW_PASSWORD_MIN,
  VIEW_PBKDF2_ITERATIONS,
  VIEW_AUTH_TEXT,
  authCodeForHello,
  computeFailOutcome,
  countsAsFailure,
  preferredAuthMethod,
  isViewLocked,
  validateViewPassword,
  viewGateStage,
  type ViewAuthCode
} from '../../src/shared/view-gate'

describe('countsAsFailure（哪些失败不该惩罚用户）', () => {
  it('密码错 → 计入', () => {
    expect(countsAsFailure('denied')).toBe(true)
  })

  it('**取消对话框不计入**（用户主动放弃，不是输错）', () => {
    expect(countsAsFailure('cancelled')).toBe(false)
  })

  it('**账户锁定不计入**（系统层面的事，与我们无关）', () => {
    expect(countsAsFailure('account-locked')).toBe(false)
  })

  it('**通道不可用不计入**（否则用户被锁 30 分钟后才发现不是自己的问题）', () => {
    expect(countsAsFailure('backend-unavailable')).toBe(false)
  })

  it('locked 本身不是新的失败尝试', () => {
    expect(countsAsFailure('locked')).toBe(false)
  })

  it('未配置也不是失败', () => {
    expect(countsAsFailure('not-configured')).toBe(false)
  })

  it('只有 denied 计入——遍历全部码确认', () => {
    const all: ViewAuthCode[] = ['ok', 'cancelled', 'denied', 'account-locked', 'backend-unavailable', 'locked', 'not-configured']
    expect(all.filter(countsAsFailure)).toEqual(['denied'])
  })
})

describe('computeFailOutcome', () => {
  const now = 1_000_000

  it('前 4 次不锁，剩余次数递减', () => {
    expect(computeFailOutcome(0, now)).toEqual({ failCount: 1, lockedUntil: null, remainingAttempts: 4 })
    expect(computeFailOutcome(1, now)).toEqual({ failCount: 2, lockedUntil: null, remainingAttempts: 3 })
    expect(computeFailOutcome(3, now)).toEqual({ failCount: 4, lockedUntil: null, remainingAttempts: 1 })
  })

  it('**第 5 次立刻锁**（不再多给一次机会）', () => {
    expect(computeFailOutcome(4, now)).toEqual({
      failCount: MAX_VIEW_FAILURES,
      lockedUntil: now + VIEW_LOCK_MS,
      remainingAttempts: 0
    })
  })

  it('锁定时长是 30 分钟', () => {
    expect(VIEW_LOCK_MS).toBe(30 * 60 * 1000)
  })

  it('已超额时仍然续锁', () => {
    const result = computeFailOutcome(9, now)
    expect(result.lockedUntil).toBe(now + VIEW_LOCK_MS)
  })
})

describe('isViewLocked', () => {
  it('未锁定', () => {
    expect(isViewLocked(null, 1000)).toEqual({ locked: false, lockedForMs: 0 })
  })

  it('锁定中返回剩余毫秒', () => {
    expect(isViewLocked(5000, 1000)).toEqual({ locked: true, lockedForMs: 4000 })
  })

  it('**到期即解锁**（边界：等于 now 时已解锁）', () => {
    expect(isViewLocked(1000, 1000)).toEqual({ locked: false, lockedForMs: 0 })
    expect(isViewLocked(999, 1000)).toEqual({ locked: false, lockedForMs: 0 })
  })
})

describe('validateViewPassword', () => {
  it('合法密码通过', () => {
    expect(validateViewPassword('abc123')).toBeUndefined()
    expect(validateViewPassword('a'.repeat(VIEW_PASSWORD_MIN))).toBeUndefined()
    expect(validateViewPassword('a'.repeat(VIEW_PASSWORD_MAX))).toBeUndefined()
  })

  it('空 / 纯空白拒绝', () => {
    expect(validateViewPassword('')).toBe('empty')
    expect(validateViewPassword('    ')).toBe('whitespace-only')
    expect(validateViewPassword('\t\n')).toBe('whitespace-only')
  })

  it('太短 / 太长拒绝', () => {
    expect(validateViewPassword('a'.repeat(VIEW_PASSWORD_MIN - 1))).toBe('too-short')
    expect(validateViewPassword('a'.repeat(VIEW_PASSWORD_MAX + 1))).toBe('too-long')
  })

  it('**不做复杂度要求**（复杂度规则只会让用户写在便利贴上）', () => {
    // 纯数字、纯字母都算合法——本机视图解锁不该有复杂度门槛
    expect(validateViewPassword('123456')).toBeUndefined()
    expect(validateViewPassword('aaaaaa')).toBeUndefined()
  })
})

describe('viewGateStage（判定顺序固定）', () => {
  const base = { vaultReady: true, entryExists: true, locked: false, configured: true }

  it('全部就绪 → verify', () => {
    expect(viewGateStage(base)).toBe('verify')
  })

  it('**库不可解密排最前**（没钥匙时谈其它都是空的）', () => {
    expect(viewGateStage({ ...base, vaultReady: false, entryExists: false })).toBe('vault-unavailable')
  })

  it('**条目不存在排在锁定之前**（锁定期内查看不存在的条目，应报"没有这条"）', () => {
    // 反过来的话用户会以为这里真有东西
    expect(viewGateStage({ ...base, entryExists: false, locked: true })).toBe('no-entry')
  })

  it('锁定优先于"未配置"', () => {
    expect(viewGateStage({ ...base, locked: true, configured: false })).toBe('locked')
  })

  it('未配置 → not-configured', () => {
    expect(viewGateStage({ ...base, configured: false })).toBe('not-configured')
  })
})

describe('常量与文案', () => {
  it('迭代次数 250k（与老项目一致）', () => {
    expect(VIEW_PBKDF2_ITERATIONS).toBe(250_000)
  })

  it('每个码都有文案', () => {
    for (const code of Object.keys(VIEW_AUTH_TEXT) as ViewAuthCode[]) {
      expect(VIEW_AUTH_TEXT[code]).toBeTruthy()
    }
  })

  it('锁定时长文案里能看出"多了"而不是"坏了"', () => {
    expect(VIEW_AUTH_TEXT.locked).toContain('次数过多')
  })
})

describe('preferredAuthMethod（Hello 优先）', () => {
  it('**Hello 可用就优先用它**（不让用户另记口令）', () => {
    expect(preferredAuthMethod({ helloAvailable: true, configured: true })).toBe('hello')
    expect(preferredAuthMethod({ helloAvailable: true, configured: false })).toBe('hello')
  })

  it('Hello 不可用才退回查看密码', () => {
    expect(preferredAuthMethod({ helloAvailable: false, configured: true })).toBe('password')
  })

  it('两种都没有 → undefined', () => {
    expect(preferredAuthMethod({ helloAvailable: false, configured: false })).toBeUndefined()
  })
})

describe('viewGateStage：Hello 可用时不需要设置查看密码', () => {
  const base = { vaultReady: true, entryExists: true, locked: false, configured: false }

  it('**只开 Hello、没设密码 → 可以验证**（once）', () => {
    expect(viewGateStage({ ...base, helloAvailable: true })).toBe('verify')
  })

  it('两种都没有 → not-configured', () => {
    expect(viewGateStage({ ...base, helloAvailable: false })).toBe('not-configured')
    expect(viewGateStage(base)).toBe('not-configured')
  })

  it('判定顺序不变：条目不存在仍排在前面', () => {
    expect(viewGateStage({ ...base, entryExists: false, helloAvailable: true })).toBe('no-entry')
  })
})

describe('authCodeForHello（Hello 永不产生 denied）', () => {
  it('verified → ok', () => {
    expect(authCodeForHello('verified')).toBe('ok')
  })

  it('**取消 / 重试耗尽 → cancelled，不计入失败**', () => {
    // Windows 内部已做节流，我们再记一笔等于双重惩罚
    expect(authCodeForHello('canceled')).toBe('cancelled')
    expect(authCodeForHello('retries-exhausted')).toBe('cancelled')
    expect(countsAsFailure(authCodeForHello('canceled'))).toBe(false)
    expect(countsAsFailure(authCodeForHello('retries-exhausted'))).toBe(false)
  })

  it('设备/策略类问题 → backend-unavailable，也不计入失败', () => {
    for (const result of ['device-not-present', 'not-configured', 'disabled-by-policy', 'device-busy', 'unavailable']) {
      expect(authCodeForHello(result)).toBe('backend-unavailable')
      expect(countsAsFailure(authCodeForHello(result))).toBe(false)
    }
  })

  it('**任何 Hello 结果都不会产生 denied**（这是"不计数"的结构保证）', () => {
    const all = ['verified', 'canceled', 'retries-exhausted', 'device-not-present',
                 'not-configured', 'disabled-by-policy', 'device-busy', 'unavailable', '???']
    for (const result of all) {
      expect(authCodeForHello(result)).not.toBe('denied')
      expect(countsAsFailure(authCodeForHello(result))).toBe(false)
    }
  })
})
