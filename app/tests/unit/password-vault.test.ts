import { describe, expect, it } from 'vitest'
import {
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  REBUILD_CONFIRM_WORD,
  RETRY_DELAYS_MS,
  VAULT_STATUS_TEXT,
  canReadEntries,
  canWriteEntries,
  confirmsRebuild,
  isDeterministicIssue,
  isTransientIssue,
  isVaultKeyFile,
  normalizeVaultHost,
  retryDelayMs,
  shouldKeepRetrying,
  shouldRotateKeyOnReadFailure,
  statusForIssue,
  upsertActionFor,
  validateVaultEntry,
  type VaultEntryMeta,
  type VaultKeyIssue
} from '../../src/shared/password-vault'

describe('失败二分（09-20 事故的直接防护）', () => {
  it('瞬时原因：后端不可用 / 超时 / 读失败', () => {
    for (const issue of ['backend-unavailable', 'timeout', 'read-failed'] as VaultKeyIssue[]) {
      expect(isTransientIssue(issue)).toBe(true)
      expect(isDeterministicIssue(issue)).toBe(false)
    }
  })

  it('确定性原因：解不开 / 文件坏 / 长度不对', () => {
    for (const issue of ['decrypt-failed', 'corrupt-local', 'key-length-mismatch'] as VaultKeyIssue[]) {
      expect(isDeterministicIssue(issue)).toBe(true)
      expect(isTransientIssue(issue)).toBe(false)
    }
  })

  it('每个原因都恰好落在一类里（不存在两头都不是的）', () => {
    const all: VaultKeyIssue[] = [
      'backend-unavailable', 'backend-untrusted', 'timeout', 'read-failed',
      'decrypt-failed', 'corrupt-local', 'key-length-mismatch'
    ]
    for (const issue of all) {
      const t = isTransientIssue(issue)
      const d = isDeterministicIssue(issue)
      // backend-untrusted 是"不可用"，两类都不是
      if (issue === 'backend-untrusted') {
        expect(t).toBe(false)
        expect(d).toBe(false)
      } else {
        expect(t !== d).toBe(true)
      }
    }
  })
})

describe('statusForIssue', () => {
  it('瞬时 → retrying', () => {
    expect(statusForIssue('timeout')).toBe('retrying')
    expect(statusForIssue('backend-unavailable')).toBe('retrying')
    expect(statusForIssue('read-failed')).toBe('retrying')
  })

  it('确定性 → blocked（数据保留，停下等用户）', () => {
    expect(statusForIssue('decrypt-failed')).toBe('blocked')
    expect(statusForIssue('corrupt-local')).toBe('blocked')
    expect(statusForIssue('key-length-mismatch')).toBe('blocked')
  })

  it('无可信后端 → unavailable（停用保存，而不是弱保护硬存）', () => {
    expect(statusForIssue('backend-untrusted')).toBe('unavailable')
  })
})

describe('重试退避', () => {
  it('四个档位与老项目 K1–K4 同构', () => {
    expect(RETRY_DELAYS_MS).toEqual([0, 3000, 10000, 30000])
  })

  it('按次取延迟，用尽返回 undefined（**有限**，不自旋）', () => {
    expect(retryDelayMs(0)).toBe(0)
    expect(retryDelayMs(3)).toBe(30000)
    expect(retryDelayMs(4)).toBeUndefined()
    expect(retryDelayMs(-1)).toBeUndefined()
    expect(retryDelayMs(1.5)).toBeUndefined()
  })

  it('只有 retrying 需要继续重试', () => {
    expect(shouldKeepRetrying('retrying')).toBe(true)
    expect(shouldKeepRetrying('ok')).toBe(false)
    expect(shouldKeepRetrying('blocked')).toBe(false)
    expect(shouldKeepRetrying('unavailable')).toBe(false)
  })
})

describe('读写门禁', () => {
  it('只有 ok 能读', () => {
    expect(canReadEntries('ok')).toBe(true)
    expect(canReadEntries('retrying')).toBe(false)
    expect(canReadEntries('blocked')).toBe(false)
    expect(canReadEntries('unavailable')).toBe(false)
  })

  it('只有 ok 能写（retrying 期间写会制造解不开的数据）', () => {
    expect(canWriteEntries('ok')).toBe(true)
    expect(canWriteEntries('retrying')).toBe(false)
    expect(canWriteEntries('blocked')).toBe(false)
    expect(canWriteEntries('unavailable')).toBe(false)
  })
})

describe('销毁路径是唯一的', () => {
  it('确认词精确匹配', () => {
    expect(confirmsRebuild('REBUILD')).toBe(true)
    expect(confirmsRebuild('rebuild')).toBe(false)
    expect(confirmsRebuild(' REBUILD')).toBe(false)
    expect(confirmsRebuild('')).toBe(false)
    expect(confirmsRebuild(undefined)).toBe(false)
    expect(REBUILD_CONFIRM_WORD).toBe('REBUILD')
  })

  it('**读失败永远不轮换密钥**——这条是 09-20 事故的反例断言', () => {
    const all: VaultKeyIssue[] = [
      'backend-unavailable', 'backend-untrusted', 'timeout', 'read-failed',
      'decrypt-failed', 'corrupt-local', 'key-length-mismatch'
    ]
    for (const issue of all) {
      expect(shouldRotateKeyOnReadFailure(issue)).toBe(false)
    }
  })
})

describe('normalizeVaultHost', () => {
  it('抹掉 www. 与大小写', () => {
    expect(normalizeVaultHost('WWW.Example.COM')).toBe('example.com')
    expect(normalizeVaultHost('example.com.')).toBe('example.com')
    expect(normalizeVaultHost('  Example.com ')).toBe('example.com')
  })

  it('不折叠子域（与 Chrome 的 signon_realm 语义一致）', () => {
    expect(normalizeVaultHost('a.example.com')).not.toBe(normalizeVaultHost('b.example.com'))
  })
})

describe('validateVaultEntry', () => {
  const ok = { host: 'example.com', username: 'alice', password: 'S3cret' }

  it('正常条目通过', () => {
    expect(validateVaultEntry(ok)).toBeUndefined()
  })

  it('空 host / 空密码拒绝', () => {
    expect(validateVaultEntry({ ...ok, host: '' })).toBe('empty-host')
    expect(validateVaultEntry({ ...ok, host: '   ' })).toBe('empty-host')
    // "www." 归一化后为空，也是空 host
    expect(validateVaultEntry({ ...ok, host: 'www.' })).toBe('empty-host')
    expect(validateVaultEntry({ ...ok, password: '' })).toBe('empty-password')
  })

  it('超长拒绝', () => {
    expect(validateVaultEntry({ ...ok, password: 'a'.repeat(MAX_PASSWORD_LENGTH + 1) })).toBe('password-too-long')
    expect(validateVaultEntry({ ...ok, username: 'a'.repeat(MAX_USERNAME_LENGTH + 1) })).toBe('username-too-long')
  })

  it('边界值刚好通过', () => {
    expect(validateVaultEntry({ ...ok, password: 'a'.repeat(MAX_PASSWORD_LENGTH) })).toBeUndefined()
    expect(validateVaultEntry({ ...ok, username: 'a'.repeat(MAX_USERNAME_LENGTH) })).toBeUndefined()
  })

  it('空用户名允许（站点可能只有密码框）', () => {
    expect(validateVaultEntry({ ...ok, username: '' })).toBeUndefined()
  })
})

describe('upsertActionFor（去重键是 host + username）', () => {
  const existing: VaultEntryMeta[] = [
    { id: 'e1', host: 'example.com', username: 'alice', origin: 'https://example.com', title: 'x', createdAt: 1, updatedAt: 1 },
    { id: 'e2', host: 'a.example.com', username: 'alice', origin: 'https://a.example.com', title: 'y', createdAt: 2, updatedAt: 2 }
  ]

  it('同 host 同账号 → update', () => {
    expect(upsertActionFor(existing, { host: 'example.com', username: 'alice' })).toEqual({ action: 'update', id: 'e1' })
  })

  it('host 归一化参与比较', () => {
    expect(upsertActionFor(existing, { host: 'www.example.com', username: 'alice' })).toEqual({ action: 'update', id: 'e1' })
  })

  it('同 host 不同账号 → insert', () => {
    expect(upsertActionFor(existing, { host: 'example.com', username: 'bob' })).toEqual({ action: 'insert' })
  })

  it('不同子域 → insert（不折叠）', () => {
    expect(upsertActionFor(existing, { host: 'b.example.com', username: 'alice' })).toEqual({ action: 'insert' })
  })

  it('空列表 → insert', () => {
    expect(upsertActionFor([], { host: 'example.com', username: 'alice' })).toEqual({ action: 'insert' })
  })
})

describe('isVaultKeyFile', () => {
  const good = { version: 1, wrappedDek: 'AAAA', createdAt: 1 }

  it('正常形状通过', () => {
    expect(isVaultKeyFile(good)).toBe(true)
    expect(isVaultKeyFile({ ...good, backend: 'dpapi' })).toBe(true)
  })

  it('版本不对拒绝', () => {
    expect(isVaultKeyFile({ ...good, version: 2 })).toBe(false)
    expect(isVaultKeyFile({ ...good, version: undefined })).toBe(false)
  })

  it('wrappedDek 缺失/空/非字符串拒绝', () => {
    expect(isVaultKeyFile({ ...good, wrappedDek: '' })).toBe(false)
    expect(isVaultKeyFile({ ...good, wrappedDek: 1 })).toBe(false)
  })

  it('createdAt 非数字拒绝', () => {
    expect(isVaultKeyFile({ ...good, createdAt: '1' })).toBe(false)
    expect(isVaultKeyFile({ ...good, createdAt: Number.NaN })).toBe(false)
  })

  it('非对象拒绝', () => {
    expect(isVaultKeyFile(null)).toBe(false)
    expect(isVaultKeyFile('x')).toBe(false)
    expect(isVaultKeyFile([])).toBe(false)
  })
})

describe('VAULT_STATUS_TEXT', () => {
  it('每个状态都有文案，且如实说明数据还在', () => {
    for (const status of ['ok', 'retrying', 'blocked', 'unavailable'] as const) {
      expect(VAULT_STATUS_TEXT[status]).toBeTruthy()
    }
    // 这两条是 09-20 的用户体验教训：不能让用户以为数据丢了
    expect(VAULT_STATUS_TEXT.retrying).toContain('没有丢失')
    expect(VAULT_STATUS_TEXT.blocked).toContain('仍然保留')
  })
})
