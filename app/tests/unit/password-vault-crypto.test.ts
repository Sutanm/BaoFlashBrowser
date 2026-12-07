import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  VAULT_KEY_FILE,
  createPasswordVault,
  decryptWithDek,
  encryptWithDek,
  type SafeStorageLike
} from '../../src/main/password-vault'
import { createPasswordEntriesTable, listVaultEntries } from '../../src/main/db/passwords'
import { Database } from '../../src/main/db/sqlite'
import { REBUILD_CONFIRM_WORD, confirmsRebuild } from '../../src/shared/password-vault'

/**
 * 保险库集成测试（P 系列 P2）。
 *
 * **用真 SQLite + 真文件**，只有 `safeStorage` 是假的——因为它是 OS 服务，
 * 在 CI/无桌面环境不可靠；而它恰好是本模块**唯一**的外部依赖，
 * 所以用接口注入就能把整条链路（密钥文件、加密、条目表）都测到。
 *
 * 覆盖重点是**三条铁律**（老项目 2026-09-20 事故换来的）：
 *   1. 读路径零破坏；2. 失败二分；3. REBUILD 唯一销毁路径。
 */

/** 可控的假 safeStorage：模拟正常、瞬时失败、确定性失败、弱后端。 */
function makeFakeSafeStorage(mode: {
  available?: boolean
  backend?: string
  failDecrypt?: boolean
  shouldReEncrypt?: boolean
} = {}): SafeStorageLike & { encryptCalls: number } {
  const state = {
    available: mode.available ?? true,
    backend: mode.backend ?? 'dpapi',
    failDecrypt: mode.failDecrypt ?? false,
    shouldReEncrypt: mode.shouldReEncrypt ?? false,
    encryptCalls: 0
  }
  return {
    get encryptCalls() {
      return state.encryptCalls
    },
    async isAsyncEncryptionAvailable() {
      return state.available
    },
    async encryptStringAsync(plainText: string) {
      state.encryptCalls += 1
      // 模拟 OS 包装：可逆、带前缀（不需要真加密，测的是协议不是密码学）
      return Buffer.from(`os:${plainText}`, 'utf8')
    },
    async decryptStringAsync(encrypted: Buffer) {
      if (state.failDecrypt) throw new Error('Error while decrypting the ciphertext provided')
      const text = encrypted.toString('utf8')
      if (!text.startsWith('os:')) throw new Error('bad ciphertext')
      return { result: text.slice(3), shouldReEncrypt: state.shouldReEncrypt }
    },
    getSelectedStorageBackend() {
      return state.backend
    },
    // 测试里需要中途改状态
    set available(v: boolean) {
      state.available = v
    },
    set failDecrypt(v: boolean) {
      state.failDecrypt = v
    }
  } as SafeStorageLike & { encryptCalls: number; available: boolean; failDecrypt: boolean }
}

let dir: string
let db: Database
let vaults: ReturnType<typeof createPasswordVault>[]

function makeVault(safeStorage: SafeStorageLike) {
  const vault = createPasswordVault({
    userDataDirectory: dir,
    safeStorage,
    db: () => db,
    log: () => {}
  })
  vaults.push(vault)
  return vault
}

function keyFilePath(): string {
  return join(dir, VAULT_KEY_FILE)
}

function readKeyFileRaw(): string {
  return readFileSync(keyFilePath(), 'utf8')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bao-vault-'))
  db = new Database(join(dir, 'test.sqlite3'))
  createPasswordEntriesTable(db)
  vaults = []
})

afterEach(() => {
  for (const vault of vaults) vault.dispose()
  try {
    db.close()
  } catch {
    /* 已关闭 */
  }
  for (let i = 0; i < 5; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      break
    } catch {
      /* 重试 */
    }
  }
})

/* ------------------------------------------------------------------ *
 * 加解密原语
 * ------------------------------------------------------------------ */

describe('AES-256-GCM 加解密原语', () => {
  const dek = Buffer.alloc(32, 7)

  it('往返正确（含中文与特殊字符）', () => {
    const plain = 'S3cret!密码-中文-🔐'
    const blob = encryptWithDek(dek, plain)
    expect(decryptWithDek(dek, blob)).toBe(plain)
  })

  it('**同一明文两次加密的密文不同**（决定了密文不能当去重键）', () => {
    const a = encryptWithDek(dek, 'same-plaintext')
    const b = encryptWithDek(dek, 'same-plaintext')
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false)
    // 但都能解开
    expect(decryptWithDek(dek, a)).toBe('same-plaintext')
    expect(decryptWithDek(dek, b)).toBe('same-plaintext')
  })

  it('换钥匙解不开（返回 undefined，不抛）', () => {
    const blob = encryptWithDek(dek, 'x')
    expect(decryptWithDek(Buffer.alloc(32, 8), blob)).toBeUndefined()
  })

  it('密文被篡改解不开', () => {
    const blob = encryptWithDek(dek, 'payload')
    const tampered = Uint8Array.from(blob)
    tampered[tampered.length - 1] ^= 0xff
    expect(decryptWithDek(dek, tampered)).toBeUndefined()
  })

  it('版本号不认识 / 长度不足 → undefined', () => {
    const blob = encryptWithDek(dek, 'x')
    const wrongVersion = Uint8Array.from(blob)
    wrongVersion[0] = 99
    expect(decryptWithDek(dek, wrongVersion)).toBeUndefined()
    expect(decryptWithDek(dek, new Uint8Array(10))).toBeUndefined()
    expect(decryptWithDek(dek, new Uint8Array(0))).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ *
 * 建库与往返
 * ------------------------------------------------------------------ */

describe('建库与往返', () => {
  it('首次建库 → 保存 → 读出明文', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    const snapshot = await vault.initVault()
    expect(snapshot.status).toBe('ok')
    expect(snapshot.initialized).toBe(true)

    const saved = vault.save({ host: 'example.com', username: 'alice', password: 'S3cret!pass' })
    expect(saved.ok).toBe(true)

    const revealed = vault.reveal(saved.id as string)
    expect(revealed).toEqual({ ok: true, password: 'S3cret!pass' })
  })

  it('密钥文件独立于数据库', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    expect(keyFilePath().endsWith(VAULT_KEY_FILE)).toBe(true)
    // 密钥不在 db 目录里
    expect(keyFilePath().includes('/db/')).toBe(false)
    const raw = JSON.parse(readKeyFileRaw())
    expect(raw.version).toBe(1)
    expect(typeof raw.wrappedDek).toBe('string')
    // **密钥文件里不能有明文 DEK**：wrappedDek 是 base64 过的 safeStorage 产物，
    // 解出来应是假实现的 `os:` 前缀（真环境下是 DPAPI 密文），而不是裸 base64 的 DEK。
    expect(Buffer.from(raw.wrappedDek, 'base64').toString('utf8').startsWith('os:')).toBe(true)
  })

  it('同 host + 同账号 → 覆盖而不是新增', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()

    const first = vault.save({ host: 'example.com', username: 'alice', password: 'old-pass' })
    const second = vault.save({ host: 'www.example.com', username: 'alice', password: 'new-pass' })

    expect(second.id).toBe(first.id)
    expect(listVaultEntries(db)).toHaveLength(1)
    expect(vault.reveal(second.id as string).password).toBe('new-pass')
  })

  it('不同账号 / 不同子域 → 分别新增', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'a' })
    vault.save({ host: 'example.com', username: 'bob', password: 'b' })
    vault.save({ host: 'a.example.com', username: 'alice', password: 'c' })
    expect(listVaultEntries(db)).toHaveLength(3)
  })

  it('空 host / 空密码被拒绝，不写库', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    expect(vault.save({ host: '', username: 'a', password: 'x' }).reason).toBe('invalid')
    expect(vault.save({ host: 'example.com', username: 'a', password: '' }).reason).toBe('invalid')
    expect(listVaultEntries(db)).toHaveLength(0)
  })

  it('列表不含明文', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    const listed = vault.list()
    expect(listed).toHaveLength(1)
    expect(JSON.stringify(listed)).not.toContain('S3cret')
  })
})

/* ------------------------------------------------------------------ *
 * 铁律 1：读路径零破坏
 * ------------------------------------------------------------------ */

describe('铁律 1：读路径零破坏', () => {
  it('**密钥文件损坏时，文件内容一字不改**', async () => {
    const safe = makeFakeSafeStorage()
    const vault = makeVault(safe)
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    vault.dispose()

    // 把密钥文件改成非法 JSON（模拟损坏）
    const corrupted = '{ this is not json'
    writeFileSync(keyFilePath(), corrupted, 'utf8')

    const fresh = makeVault(makeFakeSafeStorage())
    const snapshot = await fresh.loadKey()

    // 状态是"确定性失败 → 等用户"
    expect(snapshot.status).toBe('blocked')
    expect(snapshot.issue).toBe('corrupt-local')
    // **关键断言**：文件没被改写、没被删除
    expect(readFileSync(keyFilePath(), 'utf8')).toBe(corrupted)
    // 条目还在
    expect(listVaultEntries(db)).toHaveLength(1)
  })

  it('**safeStorage 解不开时，密钥文件与条目都不动**', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    vault.dispose()
    const before = readKeyFileRaw()

    // 模拟"换了机器/后端变了"：解不开
    const broken = makeVault(makeFakeSafeStorage({ failDecrypt: true }))
    const snapshot = await broken.loadKey()

    expect(snapshot.status).toBe('blocked')
    expect(snapshot.issue).toBe('decrypt-failed')
    expect(readKeyFileRaw()).toBe(before)
    expect(listVaultEntries(db)).toHaveLength(1)
  })

  it('读失败后仍然能读到条目元数据（数据没丢）', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    vault.dispose()

    const broken = makeVault(makeFakeSafeStorage({ failDecrypt: true }))
    await broken.loadKey()
    // blocked 状态下 list 仍然返回元数据（只是解不开明文）
    expect(broken.list()).toHaveLength(1)
    // 但 reveal 必须拒绝
    const id = broken.list()[0]?.id as string
    expect(broken.reveal(id)).toEqual({ ok: false, reason: 'not-ready' })
  })

  it('**已有密钥时 initVault 不覆盖**（第二次调用不重新生成 DEK）', async () => {
    const safe = makeFakeSafeStorage()
    const vault = makeVault(safe)
    await vault.initVault()
    const afterFirst = readKeyFileRaw()
    const encryptCallsAfterFirst = safe.encryptCalls

    // 再调一次 initVault
    const again = await vault.initVault()
    expect(again.status).toBe('ok')
    expect(readKeyFileRaw()).toBe(afterFirst)
    expect(safe.encryptCalls).toBe(encryptCallsAfterFirst)
  })
})

/* ------------------------------------------------------------------ *
 * 铁律 2：失败二分
 * ------------------------------------------------------------------ */

describe('铁律 2：失败二分', () => {
  it('后端暂时不可用 → retrying（不是 blocked）', async () => {
    const vault = makeVault(makeFakeSafeStorage({ available: false }))
    const snapshot = await vault.loadKey()
    expect(snapshot.status).toBe('retrying')
    expect(snapshot.issue).toBe('backend-unavailable')
  })

  it('**retrying 期间不能写**（否则会用不同钥匙加密，制造解不开的数据）', async () => {
    const vault = makeVault(makeFakeSafeStorage({ available: false }))
    await vault.loadKey()
    const result = vault.save({ host: 'example.com', username: 'a', password: 'x' })
    expect(result).toEqual({ ok: false, reason: 'not-ready' })
    expect(listVaultEntries(db)).toHaveLength(0)
  })

  it('确定性失败 → blocked（不是 retrying，不自动重试）', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.dispose()
    const broken = makeVault(makeFakeSafeStorage({ failDecrypt: true }))
    const snapshot = await broken.loadKey()
    expect(snapshot.status).toBe('blocked')
  })

  it('Linux basic_text 后端 → unavailable，**默认停用保存**', async () => {
    const vault = makeVault(makeFakeSafeStorage({ backend: 'basic_text' }))
    const snapshot = await vault.initVault()
    expect(snapshot.status).toBe('unavailable')
    expect(snapshot.issue).toBe('backend-untrusted')
    // 没有建出密钥文件
    expect(() => readKeyFileRaw()).toThrow()
  })

  it('未建库时是 unavailable 但**没有 issue**（UI 显示"尚未启用"而非"出错了"）', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    const snapshot = await vault.loadKey()
    expect(snapshot.status).toBe('unavailable')
    expect(snapshot.issue).toBeUndefined()
    expect(snapshot.initialized).toBe(false)
  })

  it('瞬时失败恢复后能自动就绪', async () => {
    const safe = makeFakeSafeStorage({ available: false }) as ReturnType<typeof makeFakeSafeStorage> & {
      available: boolean
    }
    const vault = makeVault(safe)
    await vault.initVault()
    expect(vault.snapshot().status).toBe('retrying')

    // 后端恢复
    safe.available = true
    const snapshot = await vault.initVault()
    expect(snapshot.status).toBe('ok')
  })
})

/* ------------------------------------------------------------------ *
 * 铁律 3：REBUILD 唯一销毁路径
 * ------------------------------------------------------------------ */

describe('铁律 3：REBUILD 是唯一销毁路径', () => {
  it('确认词必须精确匹配', () => {
    expect(confirmsRebuild(REBUILD_CONFIRM_WORD)).toBe(true)
    expect(confirmsRebuild('rebuild')).toBe(false)
    expect(confirmsRebuild('')).toBe(false)
  })

  it('rebuild 清空条目并删除密钥文件', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    expect(listVaultEntries(db)).toHaveLength(1)

    const snapshot = vault.rebuild()

    expect(snapshot.status).toBe('unavailable')
    expect(listVaultEntries(db)).toHaveLength(0)
    expect(() => readKeyFileRaw()).toThrow() // 文件已删
  })

  it('rebuild 后可以重新建库并正常工作', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'old' })
    vault.rebuild()

    const snapshot = await vault.initVault()
    expect(snapshot.status).toBe('ok')
    const saved = vault.save({ host: 'example.com', username: 'alice', password: 'new' })
    expect(vault.reveal(saved.id as string).password).toBe('new')
  })

  it('**clearEntries 不删密钥**（与 rebuild 的区别）', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    const keyBefore = readKeyFileRaw()

    expect(vault.clearEntries()).toBe(1)

    expect(listVaultEntries(db)).toHaveLength(0)
    // 密钥文件还在、内容没变
    expect(readKeyFileRaw()).toBe(keyBefore)
    // 保险库仍然可用
    expect(vault.snapshot().status).toBe('ok')
  })
})

/* ------------------------------------------------------------------ *
 * shouldReEncrypt（密钥轮换）
 * ------------------------------------------------------------------ */

describe('shouldReEncrypt：重包同一个 DEK，不动条目', () => {
  it('重包后旧密文仍可解（DEK 没变）', async () => {
    const vault = makeVault(makeFakeSafeStorage())
    await vault.initVault()
    const saved = vault.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    const cipherBefore = Buffer.from(
      db.get('SELECT password_enc FROM password_entries WHERE id = ?', saved.id as string)?.password_enc as Uint8Array
    )
    vault.dispose()

    // 带 shouldReEncrypt 加载
    const rewrapping = makeVault(makeFakeSafeStorage({ shouldReEncrypt: true }))
    const snapshot = await rewrapping.loadKey()
    expect(snapshot.status).toBe('ok')

    // 条目密文一字未变
    const cipherAfter = Buffer.from(
      db.get('SELECT password_enc FROM password_entries WHERE id = ?', saved.id as string)?.password_enc as Uint8Array
    )
    expect(cipherAfter.equals(cipherBefore)).toBe(true)
    // 且仍能解开
    expect(rewrapping.reveal(saved.id as string).password).toBe('S3cret')
  })
})

/* ------------------------------------------------------------------ *
 * 跨重启
 * ------------------------------------------------------------------ */

describe('跨重启', () => {
  it('重建 vault 实例后仍能解开旧条目（密钥文件持久化）', async () => {
    const first = makeVault(makeFakeSafeStorage())
    await first.initVault()
    const saved = first.save({ host: 'example.com', username: 'alice', password: 'S3cret' })
    first.dispose()

    const second = makeVault(makeFakeSafeStorage())
    const snapshot = await second.loadKey()
    expect(snapshot.status).toBe('ok')
    expect(second.reveal(saved.id as string).password).toBe('S3cret')
  })
})
