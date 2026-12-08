import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { VIEW_AUTH_FILE, VIEW_LOCK_FILE, createViewGate } from '../../src/main/view-gate'
import type { PasswordVault } from '../../src/main/password-vault'
import { MAX_VIEW_FAILURES, VIEW_LOCK_MS } from '../../src/shared/view-gate'

/**
 * 门禁集成测试（P 系列 P3）。
 *
 * 用**真文件 + 真 PBKDF2**，只有保险库是假的（这里测的不是加密）。
 * 迭代次数在测试里不打折——打折就等于没测真实开销，
 * 而"250k 会让主进程卡住"正是我们要防的。
 */

function makeVault(options: { ready?: boolean; entries?: string[] } = {}): PasswordVault {
  const ready = options.ready ?? true
  const ids = options.entries ?? ['pw_1']
  return {
    snapshot: () => ({
      status: ready ? ('ok' as const) : ('blocked' as const),
      initialized: ready,
      keyFile: '/tmp/key',
      entryCount: ids.length
    }),
    list: () => ids.map((id, i) => ({
      id, host: 'example.com', username: `u${i}`, origin: '', title: '', createdAt: 0, updatedAt: 0
    }))
  } as unknown as PasswordVault
}

let dir: string
const now = 1_700_000_000_000

function makeGate(
  vault = makeVault(),
  clock = { t: now },
  hello?: { available: boolean; result?: string; calls?: string[] }
) {
  return createViewGate({
    userDataDirectory: dir,
    vault,
    now: () => clock.t,
    log: () => {},
    helloAvailable: hello ? () => hello.available : undefined,
    helloVerify: hello
      ? async (_hwnd, message) => {
          hello.calls?.push(message)
          return { verified: (hello.result ?? 'verified') === 'verified', result: hello.result ?? 'verified' }
        }
      : undefined
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bao-viewgate-'))
})

afterEach(() => {
  for (let i = 0; i < 5; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }); break } catch { /* 重试 */ }
  }
})

describe('设置查看密码', () => {
  it('长度不合法被拒绝，不写文件', () => {
    const gate = makeGate()
    expect(gate.setPassword('abc')).toBe('too-short')
    expect(gate.setPassword('')).toBe('empty')
    expect(gate.setPassword('    ')).toBe('whitespace-only')
    expect(gate.isConfigured()).toBe(false)
    expect(existsSync(join(dir, VIEW_AUTH_FILE))).toBe(false)
  })

  it('设置成功后可验证，且**文件里没有明文**', () => {
    const gate = makeGate()
    expect(gate.setPassword('correct horse')).toBe('ok')
    expect(gate.isConfigured()).toBe(true)

    const raw = readFileSync(join(dir, VIEW_AUTH_FILE), 'utf8')
    expect(raw).not.toContain('correct horse')
    const parsed = JSON.parse(raw)
    expect(parsed.version).toBe(1)
    expect(typeof parsed.salt).toBe('string')
    expect(typeof parsed.hash).toBe('string')
    expect(parsed.iterations).toBe(250_000)
  })

  it('两次设置同一密码 → 盐不同（随机盐）', () => {
    const gate = makeGate()
    gate.setPassword('samepass')
    const first = JSON.parse(readFileSync(join(dir, VIEW_AUTH_FILE), 'utf8'))
    gate.setPassword('samepass')
    const second = JSON.parse(readFileSync(join(dir, VIEW_AUTH_FILE), 'utf8'))
    expect(first.salt).not.toBe(second.salt)
    expect(first.hash).not.toBe(second.hash)
  })

  it('重设密码后旧密码失效', async () => {
    const gate = makeGate()
    gate.setPassword('oldpass1')
    gate.setPassword('newpass1')
    const stale = await gate.verify('pw_1', 'oldpass1')
    if (stale.ok) throw new Error('旧密码不该通过')
    expect(stale.code).toBe('denied')
    expect((await gate.verify('pw_1', 'newpass1')).ok).toBe(true)
  })
})

describe('验证', () => {
  it('正确密码通过', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    expect(await gate.verify('pw_1', 'correct horse')).toEqual({ ok: true, code: 'ok' })
  })

  it('**没有会话豁免**：连续两次查看都要各验一次', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    expect((await gate.verify('pw_1', 'correct horse')).ok).toBe(true)
    // 第二次仍然要验（不是"5 分钟内免验"）
    expect(gate.stageFor('pw_1')).toBe('verify')
    expect((await gate.verify('pw_1', 'correct horse')).ok).toBe(true)
  })

  it('错误密码 → denied + 剩余次数递减', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    const first = await gate.verify('pw_1', 'wrong1')
    expect(first.ok).toBe(false)
    if (first.ok) throw new Error('不该通过')
    expect(first.code).toBe('denied')
    expect(first.remainingAttempts).toBe(MAX_VIEW_FAILURES - 1)
  })

  it('成功一次会把失败计数清零', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    await gate.verify('pw_1', 'wrong1')
    await gate.verify('pw_1', 'wrong1')
    expect(gate.remainingAttempts()).toBe(MAX_VIEW_FAILURES - 2)
    await gate.verify('pw_1', 'correct horse')
    expect(gate.remainingAttempts()).toBe(MAX_VIEW_FAILURES)
  })
})

describe('锁定', () => {
  it('连续 5 次失败 → 锁定，第 6 次直接 locked', async () => {
    const clock = { t: now }
    const gate = makeGate(makeVault(), clock)
    gate.setPassword('correct horse')

    for (let i = 0; i < MAX_VIEW_FAILURES - 1; i += 1) {
      const r = await gate.verify('pw_1', 'wrong1')
      expect(r.code).toBe('denied')
    }
    // 第 5 次触发锁定
    const fifth = await gate.verify('pw_1', 'wrong1')
    if (fifth.ok) throw new Error('不该通过')
    expect(fifth.code).toBe('locked')
    expect(fifth.lockedForMs).toBe(VIEW_LOCK_MS)

    // 锁定期内**即使密码正确**也拒绝
    const duringLock = await gate.verify('pw_1', 'correct horse')
    if (duringLock.ok) throw new Error('锁定期内不该通过')
    expect(duringLock.code).toBe('locked')
  })

  it('锁定期内 stageFor 返回 locked', async () => {
    const clock = { t: now }
    const gate = makeGate(makeVault(), clock)
    gate.setPassword('correct horse')
    for (let i = 0; i < MAX_VIEW_FAILURES; i += 1) await gate.verify('pw_1', 'wrong1')
    expect(gate.stageFor('pw_1')).toBe('locked')
  })

  it('**30 分钟后自动解锁**', async () => {
    const clock = { t: now }
    const gate = makeGate(makeVault(), clock)
    gate.setPassword('correct horse')
    for (let i = 0; i < MAX_VIEW_FAILURES; i += 1) await gate.verify('pw_1', 'wrong1')

    clock.t = now + VIEW_LOCK_MS
    expect(gate.stageFor('pw_1')).toBe('verify')
    expect((await gate.verify('pw_1', 'correct horse')).ok).toBe(true)
  })

  it('锁定期内 remainingAttempts 为 0', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    for (let i = 0; i < MAX_VIEW_FAILURES; i += 1) await gate.verify('pw_1', 'wrong1')
    expect(gate.remainingAttempts()).toBe(0)
  })

  it('**失败计数独立存储**（不在业务库里，resetAll 清不掉）', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    await gate.verify('pw_1', 'wrong1')
    expect(existsSync(join(dir, VIEW_LOCK_FILE))).toBe(true)
    // 目录里只有这两个文件，没有数据库
    const files = readdirSync(dir).sort()
    expect(files).toContain(VIEW_LOCK_FILE)
    expect(files).toContain(VIEW_AUTH_FILE)
  })

  it('设置新密码会清空失败计数（否则改完还要等锁定结束）', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    for (let i = 0; i < MAX_VIEW_FAILURES; i += 1) await gate.verify('pw_1', 'wrong1')
    expect(gate.remainingAttempts()).toBe(0)

    gate.setPassword('another one')
    expect(gate.remainingAttempts()).toBe(MAX_VIEW_FAILURES)
    expect(gate.lockedForMs()).toBe(0)
  })
})

describe('判定顺序', () => {
  it('**库不可用排最前**', () => {
    const gate = makeGate(makeVault({ ready: false }))
    expect(gate.stageFor('pw_1')).toBe('vault-unavailable')
  })

  it('**条目不存在排在锁定之前**', () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    expect(gate.stageFor('pw_missing')).toBe('no-entry')
  })

  it('未设置查看密码 → not-configured', () => {
    const gate = makeGate()
    expect(gate.stageFor('pw_1')).toBe('not-configured')
  })

  it('verify 在未配置时返回 not-configured', async () => {
    const gate = makeGate()
    const result = await gate.verify('pw_1', 'whatever')
    if (result.ok) throw new Error('未配置时不该通过')
    expect(result.code).toBe('not-configured')
  })

  it('verify 在库不可用时返回 backend-unavailable，**且不计入失败**', async () => {
    const gate = makeGate(makeVault({ ready: false }))
    const result = await gate.verify('pw_1', 'whatever')
    if (result.ok) throw new Error('库不可用时不该通过')
    expect(result.code).toBe('backend-unavailable')
    expect(gate.remainingAttempts()).toBe(MAX_VIEW_FAILURES)
  })
})

describe('读路径零破坏（与保险库同一条纪律）', () => {
  it('凭据文件损坏时**不改写、不删除**', () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    writeFileSync(join(dir, VIEW_AUTH_FILE), '{ broken json', 'utf8')
    const before = readFileSync(join(dir, VIEW_AUTH_FILE), 'utf8')

    // 读不出来就当作"没配置"，但文件保持原样
    expect(gate.isConfigured()).toBe(false)
    expect(readFileSync(join(dir, VIEW_AUTH_FILE), 'utf8')).toBe(before)
  })

  it('锁文件损坏时按"未锁定"处理，但文件不改动', async () => {
    const gate = makeGate()
    gate.setPassword('correct horse')
    writeFileSync(join(dir, VIEW_LOCK_FILE), 'garbage', 'utf8')
    const before = readFileSync(join(dir, VIEW_LOCK_FILE), 'utf8')
    expect(gate.lockedForMs()).toBe(0)
    expect(readFileSync(join(dir, VIEW_LOCK_FILE), 'utf8')).toBe(before)
  })
})

describe('跨实例（重启后仍然有效）', () => {
  it('密码与锁定状态都持久化', async () => {
    const clock = { t: now }
    const first = makeGate(makeVault(), clock)
    first.setPassword('correct horse')
    await first.verify('pw_1', 'wrong1')

    const second = makeGate(makeVault(), clock)
    expect(second.isConfigured()).toBe(true)
    expect(second.remainingAttempts()).toBe(MAX_VIEW_FAILURES - 1)
    expect((await second.verify('pw_1', 'correct horse')).ok).toBe(true)
  })
})

describe('A 档：Windows Hello', () => {
  it('Hello 可用、没设查看密码 → 阶段是 verify，方式是 hello', () => {
    const gate = makeGate(makeVault(), { t: now }, { available: true })
    expect(gate.stageFor('pw_1')).toBe('verify')
    expect(gate.authMethod()).toBe('hello')
    expect(gate.isConfigured()).toBe(false)
  })

  it('Hello 不可用、没设密码 → not-configured', () => {
    const gate = makeGate(makeVault(), { t: now }, { available: false })
    expect(gate.stageFor('pw_1')).toBe('not-configured')
    expect(gate.authMethod()).toBeUndefined()
  })

  it('**同时有 Hello 与查看密码时优先 Hello**', () => {
    const gate = makeGate(makeVault(), { t: now }, { available: true })
    gate.setPassword('correct horse')
    expect(gate.authMethod()).toBe('hello')
  })

  it('Hello 验证通过 → ok，且把调用消息传给系统对话框', async () => {
    const hello = { available: true, calls: [] as string[] }
    const gate = makeGate(makeVault(), { t: now }, hello)
    const result = await gate.verifyWithHello('pw_1', 0, '查看已保存的密码')
    expect(result).toEqual({ ok: true, code: 'ok' })
    expect(hello.calls).toEqual(['查看已保存的密码'])
  })

  it('**取消不计入失败**（计数保持 0）', async () => {
    const gate = makeGate(makeVault(), { t: now }, { available: true, result: 'canceled' })
    const result = await gate.verifyWithHello('pw_1', 0, 'x')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('不该通过')
    expect(result.code).toBe('cancelled')
    // 关键：没有消耗 C 档的尝试次数
    expect(gate.remainingAttempts()).toBe(MAX_VIEW_FAILURES)
  })

  it('**重试耗尽也不计入失败**（Windows 已节流，不双重惩罚）', async () => {
    const gate = makeGate(makeVault(), { t: now }, { available: true, result: 'retries-exhausted' })
    const result = await gate.verifyWithHello('pw_1', 0, 'x')
    if (result.ok) throw new Error('不该通过')
    expect(result.code).toBe('cancelled')
    expect(gate.remainingAttempts()).toBe(MAX_VIEW_FAILURES)
  })

  it('设备不可用 → backend-unavailable', async () => {
    const gate = makeGate(makeVault(), { t: now }, { available: true, result: 'device-not-present' })
    const result = await gate.verifyWithHello('pw_1', 0, 'x')
    if (result.ok) throw new Error('不该通过')
    expect(result.code).toBe('backend-unavailable')
  })

  it('**判定顺序与 C 档一致**：条目不存在先报，不弹对话框', async () => {
    const hello = { available: true, calls: [] as string[] }
    const gate = makeGate(makeVault(), { t: now }, hello)
    const result = await gate.verifyWithHello('pw_missing', 0, 'x')
    if (result.ok) throw new Error('不该通过')
    expect(result.code).toBe('denied')
    // 没到验证那一步，对话框不该弹
    expect(hello.calls).toEqual([])
  })

  it('锁定期内 Hello 也被拒（锁不区分方式）', async () => {
    const gate = makeGate(makeVault(), { t: now }, { available: true })
    gate.setPassword('correct horse')
    for (let i = 0; i < MAX_VIEW_FAILURES; i += 1) await gate.verify('pw_1', 'wrong')
    const result = await gate.verifyWithHello('pw_1', 0, 'x')
    if (result.ok) throw new Error('锁定期内不该通过')
    expect(result.code).toBe('locked')
  })

  it('没有注入 helloVerify 时返回 backend-unavailable（不崩）', async () => {
    const gate = createViewGate({
      userDataDirectory: dir,
      vault: makeVault(),
      now: () => now,
      log: () => {},
      helloAvailable: () => true
    })
    const result = await gate.verifyWithHello('pw_1', 0, 'x')
    if (result.ok) throw new Error('不该通过')
    expect(result.code).toBe('backend-unavailable')
  })
})
