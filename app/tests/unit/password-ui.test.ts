import { describe, expect, it } from 'vitest'
import {
  VAULT_NOT_ENABLED_TEXT,
  canEnableVault,
  sortPasswordEntries,
  statusTextFor,
  toPasswordStatusView,
  type PasswordEntryView
} from '../../src/shared/password-ui'
import { VAULT_STATUS_TEXT, type VaultKeyStatus } from '../../src/shared/password-vault'

describe('canEnableVault（三条禁止启用的条件）', () => {
  it('从没建过库 → 可以启用', () => {
    expect(canEnableVault({ status: 'unavailable', initialized: false })).toBe(true)
  })

  it('**已启用 → 不给启用**（不需要重复建库）', () => {
    expect(canEnableVault({ status: 'ok', initialized: true })).toBe(false)
    expect(canEnableVault({ status: 'ok', initialized: false })).toBe(false)
  })

  it('**retrying → 不给启用**（已建过库，再启用会覆盖密钥）', () => {
    expect(
      canEnableVault({ status: 'retrying', initialized: false, issue: 'backend-unavailable' })
    ).toBe(false)
  })

  it('**blocked → 不给启用**（旧密钥还在，建新库会把旧数据永久孤立）', () => {
    expect(canEnableVault({ status: 'blocked', initialized: false, issue: 'decrypt-failed' })).toBe(false)
    expect(canEnableVault({ status: 'blocked', initialized: false, issue: 'corrupt-local' })).toBe(false)
    expect(canEnableVault({ status: 'blocked', initialized: false, issue: 'key-length-mismatch' })).toBe(false)
  })

  it('unavailable 但有 issue（= 建过库但后端不可用）→ 不给启用', () => {
    expect(
      canEnableVault({ status: 'unavailable', initialized: false, issue: 'backend-untrusted' })
    ).toBe(false)
  })
})

describe('toPasswordStatusView', () => {
  it('状态文案取自共享表（界面不自己拼）', () => {
    const view = toPasswordStatusView({ status: 'ok', initialized: true, entryCount: 3 })
    expect(view.text).toBe(VAULT_STATUS_TEXT.ok)
    expect(view.entryCount).toBe(3)
    expect(view.canWrite).toBe(true)
  })

  it('retrying 时不能写、不能启用', () => {
    const view = toPasswordStatusView({
      status: 'retrying', issue: 'timeout', initialized: false, entryCount: 0
    })
    expect(view.canWrite).toBe(false)
    expect(view.canEnable).toBe(false)
    expect(view.text).toContain('没有丢失')
  })

  it('blocked 时不能写、不能启用，且文案说明数据还在', () => {
    const view = toPasswordStatusView({
      status: 'blocked', issue: 'decrypt-failed', initialized: false, entryCount: 5
    })
    expect(view.canWrite).toBe(false)
    expect(view.canEnable).toBe(false)
    expect(view.text).toContain('仍然保留')
    // 条目数照常透出——数据在，只是解不开
    expect(view.entryCount).toBe(5)
  })

  it('每个状态都有文案', () => {
    for (const status of ['ok', 'retrying', 'blocked', 'unavailable'] as VaultKeyStatus[]) {
      expect(toPasswordStatusView({ status, initialized: false, entryCount: 0 }).text).toBeTruthy()
    }
  })
})

describe('statusTextFor（unavailable 的两种语义）', () => {
  it('**从没启用过 → 说「尚未启用」，不说「没有密钥服务」**', () => {
    const text = statusTextFor({ status: 'unavailable', initialized: false })
    expect(text).toBe(VAULT_NOT_ENABLED_TEXT)
    expect(text).toContain('尚未启用')
    // 这条是 2026-12-07 探针抓到的真实 UX 缺陷：
    // 全新安装时不能告诉用户"这台机器没有可用的系统密钥服务"。
    expect(text).not.toContain('没有可用的系统密钥服务')
  })

  it('真没有可信后端 → 说「已停用密码保存」', () => {
    const text = statusTextFor({ status: 'unavailable', issue: 'backend-untrusted', initialized: false })
    expect(text).toContain('没有可用的系统密钥服务')
  })

  it('其它状态照常取共享文案', () => {
    expect(statusTextFor({ status: 'ok', initialized: true })).toBe(VAULT_STATUS_TEXT.ok)
    expect(statusTextFor({ status: 'retrying', issue: 'timeout', initialized: false })).toBe(VAULT_STATUS_TEXT.retrying)
    expect(statusTextFor({ status: 'blocked', issue: 'decrypt-failed', initialized: false })).toBe(VAULT_STATUS_TEXT.blocked)
  })
})

describe('sortPasswordEntries', () => {
  const mk = (host: string, username: string, updatedAt: number): PasswordEntryView => ({
    id: `${host}:${username}`, host, username, title: '', updatedAt
  })

  it('按 host 字母序，同 host 内按更新时间倒序', () => {
    const sorted = sortPasswordEntries([
      mk('b.com', 'x', 1),
      mk('a.com', 'old', 100),
      mk('a.com', 'new', 200)
    ])
    expect(sorted.map((e) => `${e.host}/${e.username}`)).toEqual([
      'a.com/new', 'a.com/old', 'b.com/x'
    ])
  })

  it('不修改入参', () => {
    const input = [mk('b.com', 'x', 1), mk('a.com', 'y', 2)]
    const copy = [...input]
    sortPasswordEntries(input)
    expect(input).toEqual(copy)
  })

  it('空列表返回空', () => {
    expect(sortPasswordEntries([])).toEqual([])
  })
})
