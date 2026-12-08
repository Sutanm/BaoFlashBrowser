import { describe, expect, it, vi } from 'vitest'
import { createPasswordSavePrompt, promptAction } from '../../src/main/password-save-prompt'
import type { PasswordVault } from '../../src/main/password-vault'
import type { PasswordSavePrompt } from '../../src/shared/password-prompt'

/**
 * 保存提示服务的测试（P2-UI Phase B）。
 *
 * 保险库用**假实现**：这里测的是"提示的时序与边界"，不是加密。
 * 加密与存储已在 `password-vault-crypto.test.ts` 用真 SQLite 覆盖。
 */

interface FakeVault extends PasswordVault {
  saved: Array<{ host: string; username: string; password: string }>
}

function makeVault(options: { initialized?: boolean; entries?: { host: string; username: string }[] } = {}): FakeVault {
  const saved: Array<{ host: string; username: string; password: string }> = []
  const initialized = options.initialized ?? true
  const entries = options.entries ?? []
  const vault = {
    saved,
    snapshot: () => ({
      status: initialized ? ('ok' as const) : ('unavailable' as const),
      initialized,
      keyFile: '/tmp/key',
      entryCount: entries.length
    }),
    save: (input: { host: string; username: string; password: string }) => {
      saved.push(input)
      return { ok: true, id: 'pw_x' }
    },
    list: () => entries.map((e, i) => ({
      id: `pw_${i}`, host: e.host, username: e.username, origin: '', title: '', createdAt: 0, updatedAt: 0
    }))
  } as unknown as FakeVault
  return vault
}

function makeService(vault: FakeVault) {
  const events: Array<PasswordSavePrompt | undefined> = []
  const service = createPasswordSavePrompt({ vault, onChange: (p) => events.push(p) })
  return { service, events }
}

describe('offer：什么时候弹提示', () => {
  it('正常候选 → 弹，且投影含 host/账号', () => {
    const vault = makeVault()
    const { service, events } = makeService(vault)
    expect(service.offer({ host: 'example.com', username: 'alice', password: 'S3cret' })).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ host: 'example.com', username: 'alice' })
  })

  it('**投影不含明文**', () => {
    const vault = makeVault()
    const { service, events } = makeService(vault)
    service.offer({ host: 'example.com', username: 'alice', password: 'S3cret!秘密' })
    // 整个投影序列化后不能出现密码
    expect(JSON.stringify(events)).not.toContain('S3cret')
    expect(JSON.stringify(service.current())).not.toContain('S3cret')
  })

  it('**保险库没启用 → 不弹**（用户点了保存却存不进去，那是骗人）', () => {
    const vault = makeVault({ initialized: false })
    const { service, events } = makeService(vault)
    expect(service.offer({ host: 'example.com', username: 'a', password: 'x' })).toBe(false)
    expect(events).toHaveLength(0)
  })

  it('没有明文 / 没有 host → 不弹', () => {
    const vault = makeVault()
    const { service } = makeService(vault)
    expect(service.offer({ host: 'example.com', username: 'a', password: '' })).toBe(false)
    expect(service.offer({ host: '', username: 'a', password: 'x' })).toBe(false)
  })

  it('host 归一化（去 www.、小写）', () => {
    const vault = makeVault()
    const { service } = makeService(vault)
    service.offer({ host: 'WWW.Example.COM', username: 'a', password: 'x' })
    expect(service.current()?.host).toBe('example.com')
  })
})

describe('answer：保存与丢弃', () => {
  it('save → 写进保险库，提示消失', () => {
    const vault = makeVault()
    const { service, events } = makeService(vault)
    service.offer({ host: 'example.com', username: 'alice', password: 'S3cret' })
    const id = service.current()?.id as string

    expect(service.answer(id, 'save')).toBe(true)
    expect(vault.saved).toHaveLength(1)
    expect(vault.saved[0]).toMatchObject({ host: 'example.com', username: 'alice', password: 'S3cret' })
    expect(service.current()).toBeUndefined()
    expect(events[events.length - 1]).toBeUndefined()
  })

  it('dismiss → 什么都不写，提示消失', () => {
    const vault = makeVault()
    const { service } = makeService(vault)
    service.offer({ host: 'example.com', username: 'alice', password: 'S3cret' })
    const id = service.current()?.id as string

    expect(service.answer(id, 'dismiss')).toBe(true)
    expect(vault.saved).toHaveLength(0)
    expect(service.current()).toBeUndefined()
  })

  it('**迟到回答被拒绝**（提示已被新候选替换）', () => {
    const vault = makeVault()
    const { service } = makeService(vault)
    service.offer({ host: 'a.com', username: 'u1', password: 'p1' })
    const staleId = service.current()?.id as string

    // 新候选把它顶掉
    service.offer({ host: 'b.com', username: 'u2', password: 'p2' })
    expect(service.current()?.host).toBe('b.com')

    // 用户点的是上一条的按钮
    expect(service.answer(staleId, 'save')).toBe(false)
    // 关键：不能把 b.com 的凭据当成 a.com 的存进去
    expect(vault.saved).toHaveLength(0)
    expect(service.current()?.host).toBe('b.com')
  })

  it('没有提示时的回答 → false', () => {
    const vault = makeVault()
    const { service } = makeService(vault)
    expect(service.answer('pp_none', 'save')).toBe(false)
    expect(vault.saved).toHaveLength(0)
  })

  it('重复回答同一个 id → 第二次 false（已经消费掉了）', () => {
    const vault = makeVault()
    const { service } = makeService(vault)
    service.offer({ host: 'example.com', username: 'a', password: 'x' })
    const id = service.current()?.id as string
    expect(service.answer(id, 'save')).toBe(true)
    expect(service.answer(id, 'save')).toBe(false)
    expect(vault.saved).toHaveLength(1)
  })
})

describe('clear', () => {
  it('清掉提示并广播', () => {
    const vault = makeVault()
    const { service, events } = makeService(vault)
    service.offer({ host: 'example.com', username: 'a', password: 'x' })
    service.clear()
    expect(service.current()).toBeUndefined()
    expect(events[events.length - 1]).toBeUndefined()
  })

  it('没有提示时 clear 不重复广播', () => {
    const vault = makeVault()
    const { service, events } = makeService(vault)
    service.clear()
    expect(events).toHaveLength(0)
  })
})

describe('promptAction（按钮文案）', () => {
  it('保险库里有同 host 同账号 → update', () => {
    const vault = makeVault({ entries: [{ host: 'example.com', username: 'alice' }] })
    expect(promptAction(vault, {
      id: 'x', host: 'example.com', username: 'alice', origin: '', title: '', action: 'save'
    })).toBe('update')
  })

  it('没有 → save', () => {
    const vault = makeVault({ entries: [{ host: 'other.com', username: 'alice' }] })
    expect(promptAction(vault, {
      id: 'x', host: 'example.com', username: 'alice', origin: '', title: '', action: 'update'
    })).toBe('save')
  })
})
