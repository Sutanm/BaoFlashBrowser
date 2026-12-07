import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import {
  canReadEntries,
  canWriteEntries,
  isVaultKeyFile,
  normalizeVaultHost,
  retryDelayMs,
  shouldKeepRetrying,
  shouldRotateKeyOnReadFailure,
  statusForIssue,
  validateVaultEntry,
  type VaultEntryMeta,
  type VaultKeyFile,
  type VaultKeyIssue,
  type VaultKeyStatus
} from '../shared/password-vault'
import {
  clearVaultEntries,
  deleteVaultEntry,
  listVaultEntries,
  readVaultCiphertext,
  saveVaultEntry
} from './db/passwords'
import type { Database } from './db/sqlite'

/**
 * 密码保险库（P 系列 P2）。
 *
 * ## 结构
 *
 * ```
 * 明文
 *  └─ AES-256-GCM(DEK) ──→ 密文 BLOB ──→ 业务 SQLite 的 password_entries
 *        ↑
 *   随机 32B DEK
 *        └─ safeStorage.encryptStringAsync ──→ 独立文件 password-key.json
 * ```
 *
 * **两层不是冗余**：safeStorage 是"OS 帮我们保管钥匙"，DEK 是"数据用哪把钥匙"。
 * 分开的价值在于**换载体时不用重加密全部条目**——只要把 DEK 重新包一次。
 *
 * ## 三条铁律（老项目 2026-09-20 事故换来的）
 *
 * 那次事故：DPAPI 探测在启动风暴中超时 → 被判定"后端失配" → 代码执行
 * "解不开就轮换" → **唯一 wrap key 被销毁** → DEK 再也解不出 → 三个功能同时失效。
 *
 * 本模块的对应防护：
 *   1. **读路径零破坏**：`loadKey()` 任何失败都**不写、不删、不轮换**密钥文件；
 *   2. **失败二分**：transient → `retrying` + 有限退避；deterministic → `blocked` 等用户；
 *   3. **唯一销毁路径**：只有 `rebuild()`（带 `REBUILD` 确认词）会删密钥文件。
 *
 * ## 为什么不用自研 keyring
 *
 * 老项目的 `keyring-win-dpapi.ts` 是 PowerShell 子进程 + .NET `ProtectedData`。
 * 那个子进程正是上面超时的来源。Electron 45 的 `safeStorage` 异步 API 已在
 * P2 前置实测可用（见 docs/kickoff/p-series-password.md §4.1），
 * **无子进程 = 无超时误判面**。
 */

/** `safeStorage` 的最小接口（便于单测注入假实现）。 */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
  getSelectedStorageBackend?(): string
}

export interface PasswordVaultOptions {
  /** `userData` 目录。密钥文件放在它下面，**不在** `db/` 里。 */
  readonly userDataDirectory: string
  readonly safeStorage: SafeStorageLike
  /** 业务库；`undefined` 表示存储不可用（此时保险库整体不可写）。 */
  readonly db: () => Database | undefined
  readonly now?: () => number
  /** 诊断输出（默认 `console`）；测试里可静音。 */
  readonly log?: (message: string, error?: unknown) => void
}

/** 密钥文件名（与数据库分离）。 */
export const VAULT_KEY_FILE = 'password-key.json'

/** 加密格式版本号（正文第一个字节）。 */
const ENC_VERSION = 1
/** GCM IV 长度（12 字节是推荐值）。 */
const IV_LENGTH = 12
/** GCM tag 长度。 */
const TAG_LENGTH = 16
/** DEK 长度。 */
const DEK_LENGTH = 32

/**
 * 加密一条明文。
 *
 * 格式：`[版本 1B][IV 12B][tag 16B][密文]`。
 * 版本号打头是为了将来换算法时能识别旧数据，而不是"解不开就当坏了"。
 */
export function encryptWithDek(dek: Buffer, plaintext: string): Uint8Array {
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', dek, iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return new Uint8Array(Buffer.concat([Buffer.from([ENC_VERSION]), iv, tag, body]))
}

/**
 * 解密一条。
 *
 * 返回 `undefined` 表示**这条解不开**（版本不认识 / 长度不对 / tag 校验失败）。
 * 调用方据此把状态置 `blocked`——但**绝不删数据**。
 */
export function decryptWithDek(dek: Buffer, blob: Uint8Array): string | undefined {
  if (!(blob instanceof Uint8Array)) return undefined
  if (blob.length < 1 + IV_LENGTH + TAG_LENGTH) return undefined
  if (blob[0] !== ENC_VERSION) return undefined
  const iv = Buffer.from(blob.subarray(1, 1 + IV_LENGTH))
  const tag = Buffer.from(blob.subarray(1 + IV_LENGTH, 1 + IV_LENGTH + TAG_LENGTH))
  const body = Buffer.from(blob.subarray(1 + IV_LENGTH + TAG_LENGTH))
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}

export interface VaultStatusSnapshot {
  readonly status: VaultKeyStatus
  readonly issue?: VaultKeyIssue
  /** 是否已建库（密钥文件存在且 DEK 可用）。 */
  readonly initialized: boolean
  /** 密钥文件路径（诊断用；不含密钥内容）。 */
  readonly keyFile: string
  /** 已保存条目数（不解密）。 */
  readonly entryCount: number
  /** safeStorage 报的后端名（诊断用）。 */
  readonly backend?: string
}

export interface SaveResult {
  readonly ok: boolean
  readonly id?: string
  /** 失败原因（稳定码）。 */
  readonly reason?: 'not-ready' | 'invalid' | 'no-store' | 'write-failed'
}

export interface RevealResult {
  readonly ok: boolean
  readonly password?: string
  readonly reason?: 'not-ready' | 'missing' | 'decrypt-failed'
}

/**
 * 读后端名。**必须容错**：`getSelectedStorageBackend()` 在 typings 里标了
 * `@platform linux`，Windows 实测返回 `'unknown'`，但别的平台/版本可能直接没有
 * 这个方法甚至抛错——后端名只是诊断与"弱保护判定"用，不该让启动失败。
 */
function readBackend(safeStorage: SafeStorageLike): string | undefined {
  try {
    return safeStorage.getSelectedStorageBackend?.()
  } catch {
    return undefined
  }
}

export function createPasswordVault(options: PasswordVaultOptions) {
  const log =
    options.log ??
    ((message: string, error?: unknown) => {
      // **只在真有 error 时传第二个参数**：否则 `console.warn(msg, undefined)`
      // 会在每行日志尾部多打一个 `undefined`（2026-12-07 用户报的）。
      if (error === undefined) console.warn(message)
      else console.warn(message, error)
    })
  const now = options.now ?? (() => Date.now())
  const keyFile = join(options.userDataDirectory, VAULT_KEY_FILE)

  /** 内存里的 DEK。**只在这个模块里存在**，不导出、不进任何快照。 */
  let dek: Buffer | undefined
  let status: VaultKeyStatus = 'unavailable'
  let issue: VaultKeyIssue | undefined
  let backend: string | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAttempt = 0

  function clearRetry(): void {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = undefined
  }

  function setFailure(next: VaultKeyIssue): void {
    issue = next
    status = statusForIssue(next)
    log(`[vault] 密钥不可用：${next}（状态 ${status}；数据未改动）`)
  }

  function readKeyFile(): VaultKeyFile | 'missing' | 'corrupt' {
    if (!existsSync(keyFile)) return 'missing'

    // ⚠️ **两个 catch 必须分开**——这是失败二分的原型场景：
    //   - 读不到（占用/权限/IO）→ **瞬时**，值得退避重试；
    //   - 读到了但内容不是合法 JSON → **确定性**，重试一万次也一样。
    //
    // 2026-12-07 实测踩过：把两者合成一个 catch 按 read-failed 处理，
    // 损坏的密钥文件会一直停在 `retrying`，用户永远看不到"需要你决策"。
    let text: string
    try {
      text = readFileSync(keyFile, 'utf8')
    } catch (error) {
      log('[vault] 密钥文件读取失败（瞬时，稍后重试）', error)
      throw Object.assign(new Error('read-failed'), { issue: 'read-failed' as VaultKeyIssue })
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      log('[vault] 密钥文件内容损坏（确定性，等用户决策）', error)
      return 'corrupt'
    }
    return isVaultKeyFile(parsed) ? parsed : 'corrupt'
  }

  /** 用 safeStorage 解出 DEK。失败时抛带 `issue` 的错误。 */
  async function unwrapDek(file: VaultKeyFile): Promise<Buffer> {
    let decrypted: { result: string; shouldReEncrypt: boolean }
    try {
      decrypted = await options.safeStorage.decryptStringAsync(Buffer.from(file.wrappedDek, 'base64'))
    } catch (error) {
      // safeStorage 抛错 = 密文与钥匙对不上（或后端变了）→ **确定性**。
      // 这是"停下等用户"的信号，绝不能据此轮换。
      log('[vault] safeStorage 解密失败（数据保留，等用户决策）', error)
      throw Object.assign(new Error('decrypt-failed'), { issue: 'decrypt-failed' as VaultKeyIssue })
    }

    let dekBytes: Buffer
    try {
      dekBytes = Buffer.from(decrypted.result, 'base64')
    } catch {
      throw Object.assign(new Error('corrupt-local'), { issue: 'corrupt-local' as VaultKeyIssue })
    }
    if (dekBytes.length !== DEK_LENGTH) {
      throw Object.assign(new Error('key-length-mismatch'), { issue: 'key-length-mismatch' as VaultKeyIssue })
    }

    // `shouldReEncrypt`：OS 换了钥匙/安全级别变化。**重包同一个 DEK**，
    // 不是销毁也不是轮换——条目密文完全不受影响。
    if (decrypted.shouldReEncrypt) {
      try {
        const rewrapped = await options.safeStorage.encryptStringAsync(dekBytes.toString('base64'))
        writeKeyFile({
          version: 1,
          wrappedDek: rewrapped.toString('base64'),
          backend: readBackend(options.safeStorage),
          createdAt: file.createdAt
        })
        log('[vault] 已按 shouldReEncrypt 重新包装 DEK（条目未变）')
      } catch (error) {
        // 重包失败**不影响本次可用**：DEK 已在内存，旧文件仍然有效。
        log('[vault] 重新包装 DEK 失败（不影响本次使用）', error)
      }
    }

    return dekBytes
  }

  /** 原子写密钥文件（临时文件 + rename）。失败只抛，不动旧文件。 */
  function writeKeyFile(file: VaultKeyFile): void {
    const directory = dirname(keyFile)
    mkdirSync(directory, { recursive: true })
    const temp = `${keyFile}.tmp-${process.pid}-${now()}`
    writeFileSync(temp, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temp, keyFile)
    } catch (error) {
      try {
        unlinkSync(temp)
      } catch {
        /* 清理失败不影响主流程 */
      }
      throw error
    }
  }

  /** 安排一次退避重试（**有限**：退避用尽后停下等用户动作触发）。 */
  function scheduleRetry(): void {
    clearRetry()
    if (!shouldKeepRetrying(status)) return
    const delay = retryDelayMs(retryAttempt)
    if (delay === undefined) {
      // 退避用尽：保持 retrying，等下一次显式调用（用户操作/下次启动）。
      log('[vault] 退避已用尽，等待下次显式重试')
      return
    }
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void loadKey()
    }, delay)
    retryTimer.unref?.()
  }

  /**
   * 加载密钥。**幂等**：已就绪直接返回当前状态。
   *
   * 这是唯一会碰密钥文件的读路径，**任何失败都不写、不删、不轮换**。
   */
  async function loadKey(): Promise<VaultStatusSnapshot> {
    if (status === 'ok' && dek) return snapshot()

    // 1) 有没有可信后端
    let available = false
    try {
      available = await options.safeStorage.isAsyncEncryptionAvailable()
    } catch {
      available = false
    }
    if (!available) {
      // 分不清"还没 ready"与"真没有"：按瞬时处理，让退避去试。
      // 若一直不可用，用户会在 UI 上看到"正在重连"而不是"已损坏"。
      setFailure('backend-unavailable')
      scheduleRetry()
      return snapshot()
    }

    backend = readBackend(options.safeStorage)
    // Linux `basic_text` = 明文兜底，达不到"可信密钥后端"的要求。
    // 按 11-22 审计裁决：**默认停用保存**，不拿弱保护硬存。
    if (backend === 'basic_text') {
      setFailure('backend-untrusted')
      return snapshot()
    }

    // 2) 读密钥文件
    let file: VaultKeyFile | 'missing' | 'corrupt'
    try {
      file = readKeyFile()
    } catch (error) {
      const kind = (error as { issue?: VaultKeyIssue }).issue ?? 'read-failed'
      setFailure(kind)
      scheduleRetry()
      return snapshot()
    }

    if (file === 'missing') {
      // 没建库：不是失败，是"还没初始化"。用 unavailable 表达"不可读写"，
      // 但 issue 留空——UI 据此显示"尚未启用"而不是"出错了"。
      dek = undefined
      status = 'unavailable'
      issue = undefined
      return snapshot()
    }
    if (file === 'corrupt') {
      setFailure('corrupt-local')
      return snapshot()
    }

    // 3) 解 DEK
    try {
      dek = await unwrapDek(file)
      status = 'ok'
      issue = undefined
      retryAttempt = 0
      clearRetry()
      log('[vault] 密钥已就绪')
    } catch (error) {
      const kind = (error as { issue?: VaultKeyIssue }).issue ?? 'decrypt-failed'
      dek = undefined
      setFailure(kind)
      if (status === 'retrying') scheduleRetry()
    }
    return snapshot()
  }

  function snapshot(): VaultStatusSnapshot {
    const db = options.db()
    let entryCount = 0
    if (db) {
      try {
        entryCount = listVaultEntries(db).length
      } catch {
        entryCount = 0
      }
    }
    return {
      status,
      issue,
      initialized: status === 'ok' && dek !== undefined,
      keyFile,
      entryCount,
      backend
    }
  }

  /**
   * 建库（首次启用）。已存在密钥文件时**什么都不做**——绝不覆盖。
   */
  async function initVault(): Promise<VaultStatusSnapshot> {
    if (existsSync(keyFile)) {
      // 已有密钥：只加载，不重建。这是"读路径零破坏"的另一面。
      return loadKey()
    }
    const available = await options.safeStorage.isAsyncEncryptionAvailable().catch(() => false)
    if (!available) {
      setFailure('backend-unavailable')
      return snapshot()
    }
    const nextBackend = readBackend(options.safeStorage)
    if (nextBackend === 'basic_text') {
      setFailure('backend-untrusted')
      return snapshot()
    }

    const fresh = randomBytes(DEK_LENGTH)
    const wrapped = await options.safeStorage.encryptStringAsync(fresh.toString('base64'))
    writeKeyFile({
      version: 1,
      wrappedDek: wrapped.toString('base64'),
      backend: nextBackend,
      createdAt: now()
    })
    dek = fresh
    backend = nextBackend
    status = 'ok'
    issue = undefined
    retryAttempt = 0
    log('[vault] 已建库')
    return snapshot()
  }

  /** 保存一条。只有 `ok` 且库可用时才写。 */
  function save(input: {
    host: string
    username: string
    password: string
    origin?: string
    title?: string
  }): SaveResult {
    if (!canWriteEntries(status) || !dek) return { ok: false, reason: 'not-ready' }
    const problem = validateVaultEntry(input)
    if (problem) return { ok: false, reason: 'invalid' }
    const db = options.db()
    if (!db) return { ok: false, reason: 'no-store' }

    try {
      const passwordEnc = encryptWithDek(dek, input.password)
      const id = saveVaultEntry(db, {
        host: normalizeVaultHost(input.host),
        username: input.username,
        origin: input.origin ?? '',
        title: (input.title ?? '').slice(0, 200),
        passwordEnc
      })
      return { ok: true, id }
    } catch (error) {
      log('[vault] 保存失败', error)
      return { ok: false, reason: 'write-failed' }
    }
  }

  /** 读出一条明文。只有 `ok` 时能读。 */
  function reveal(id: string): RevealResult {
    if (!canReadEntries(status) || !dek) return { ok: false, reason: 'not-ready' }
    const db = options.db()
    if (!db) return { ok: false, reason: 'not-ready' }
    const blob = readVaultCiphertext(db, id)
    if (!blob) return { ok: false, reason: 'missing' }
    const password = decryptWithDek(dek, blob)
    if (password === undefined) {
      // 解不开：**不删数据**，只报失败。
      return { ok: false, reason: 'decrypt-failed' }
    }
    return { ok: true, password }
  }

  /** 列表（不含明文）。 */
  function list(): VaultEntryMeta[] {
    const db = options.db()
    if (!db) return []
    try {
      return listVaultEntries(db)
    } catch {
      return []
    }
  }

  function remove(id: string): boolean {
    const db = options.db()
    if (!db) return false
    try {
      return deleteVaultEntry(db, id)
    } catch {
      return false
    }
  }

  /** 只清条目、**不动密钥**。 */
  function clearEntries(): number {
    const db = options.db()
    if (!db) return 0
    try {
      return clearVaultEntries(db)
    } catch {
      return 0
    }
  }

  /**
   * **唯一的销毁路径**。
   *
   * 调用方必须先用 `confirmsRebuild()` 校验确认词——本函数只做销毁动作，
   * 不做确认词校验（那样会让"忘了校验"变成一次静默的数据毁灭）。
   */
  function rebuild(): VaultStatusSnapshot {
    clearRetry()
    dek = undefined
    status = 'unavailable'
    issue = undefined
    retryAttempt = 0

    const db = options.db()
    if (db) {
      try {
        clearVaultEntries(db)
      } catch (error) {
        log('[vault] 重建时清空条目失败', error)
      }
    }

    // 删密钥文件：这是**唯一**会删它的地方。
    // `shouldRotateKeyOnReadFailure()` 恒 false，所以任何读失败都到不了这里。
    if (existsSync(keyFile) && !shouldRotateKeyOnReadFailure(issue ?? 'decrypt-failed')) {
      try {
        unlinkSync(keyFile)
      } catch (error) {
        log('[vault] 重建时删除密钥文件失败', error)
      }
    }
    log('[vault] 已重建（旧密钥与条目已清除）')
    return snapshot()
  }

  /** 释放定时器（测试/退出时调用）。 */
  function dispose(): void {
    clearRetry()
    dek = undefined
  }

  return {
    loadKey,
    initVault,
    snapshot,
    save,
    reveal,
    list,
    remove,
    clearEntries,
    rebuild,
    dispose,
    get keyFile(): string {
      return keyFile
    }
  }
}

export type PasswordVault = ReturnType<typeof createPasswordVault>
