import { randomUUID } from 'node:crypto'
import { normalizeVaultHost, upsertActionFor } from '../../shared/password-vault'
import type { VaultEntryMeta } from '../../shared/password-vault'
import type { Database } from './sqlite'

/**
 * 密码条目的**存储层**（P 系列 P2）。
 *
 * ## 为什么密文进业务库、密钥进独立文件
 *
 * 这是主流做法（Chrome 的 `Login Data` + `Local State` 同构）：
 * 数据库会被备份、同步、导出，而**密钥不该跟着走**——否则备份包泄露 = 密码全泄。
 *
 * ## 为什么 `UNIQUE(host, username)`
 *
 * 去重键必须是 `host + username`：`deterministicCipher = false`
 * （safeStorage/DPAPI 之下同一明文两次加密的密文不同），**密文不能当去重键**。
 * 把唯一约束下沉到库里，可以挡住应用层的竞态（两次并发保存同一账号）。
 *
 * `host` 存的是**归一化后**的值（去 `www.`、小写）：应用层用
 * `normalizeVaultHost()` 比较，库里也按同一形态存，两边不会对不上。
 */

/** 一条存储的条目：元数据 + 密文。 */
export interface StoredVaultEntry extends VaultEntryMeta {
  /** AES-256-GCM 密文（版本号 + IV + tag + 正文，见 `main/password-vault.ts`）。 */
  readonly passwordEnc: Uint8Array
}

/** v13：密码条目表。 */
export function createPasswordEntriesTable(db: Database): void {
  db.exec(`
    CREATE TABLE password_entries(
      id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      username TEXT NOT NULL,
      origin TEXT NOT NULL,
      title TEXT NOT NULL,
      password_enc BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(host, username)
    );
    CREATE INDEX password_entries_host ON password_entries(host);
  `)
}

interface PasswordRow {
  id: string
  host: string
  username: string
  origin: string
  title: string
  password_enc: Uint8Array
  created_at: number
  updated_at: number
}

function toEntry(row: PasswordRow): StoredVaultEntry {
  return {
    id: String(row.id),
    host: String(row.host),
    username: String(row.username),
    origin: String(row.origin),
    title: String(row.title),
    passwordEnc: row.password_enc instanceof Uint8Array ? row.password_enc : new Uint8Array(),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

/** 读出全部元数据（**不解密**，供去重与 UI 列表用）。 */
export function listVaultEntries(db: Database): VaultEntryMeta[] {
  const rows = db.all(
    'SELECT id, host, username, origin, title, created_at, updated_at FROM password_entries ORDER BY updated_at DESC'
  ) as unknown as Omit<PasswordRow, 'password_enc'>[]
  return rows.map((row) => ({
    id: String(row.id),
    host: String(row.host),
    username: String(row.username),
    origin: String(row.origin),
    title: String(row.title),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }))
}

/** 按 id 读密文。`undefined` 表示没有这条。 */
export function readVaultCiphertext(db: Database, id: string): Uint8Array | undefined {
  const row = db.get('SELECT password_enc FROM password_entries WHERE id = ?', id) as
    | { password_enc?: Uint8Array }
    | undefined
  return row?.password_enc instanceof Uint8Array ? row.password_enc : undefined
}

/**
 * 保存一条（同 host + 同账号则覆盖密文，保留原 id 与创建时间）。
 *
 * 返回该条目的 id。**不校验明文**——校验在 `shared/password-vault.ts` 的
 * `validateVaultEntry()`，加密在 `main/password-vault.ts`。
 */
export function saveVaultEntry(
  db: Database,
  input: {
    host: string
    username: string
    origin: string
    title: string
    passwordEnc: Uint8Array
  }
): string {
  const host = normalizeVaultHost(input.host)
  const now = Date.now()
  const existing = upsertActionFor(listVaultEntries(db), { host, username: input.username })

  if (existing.action === 'update' && existing.id) {
    db.run(
      'UPDATE password_entries SET password_enc = ?, origin = ?, title = ?, updated_at = ? WHERE id = ?',
      input.passwordEnc,
      input.origin,
      input.title,
      now,
      existing.id
    )
    return existing.id
  }

  const id = `pw_${randomUUID()}`
  db.run(
    'INSERT INTO password_entries(id, host, username, origin, title, password_enc, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    host,
    input.username,
    input.origin,
    input.title,
    input.passwordEnc,
    now,
    now
  )
  return id
}

/** 删除一条。返回是否真的删了。 */
export function deleteVaultEntry(db: Database, id: string): boolean {
  const result = db.run('DELETE FROM password_entries WHERE id = ?', id)
  return result.changes > 0
}

/**
 * 清空全部条目。
 *
 * **这是"清空密码"的路径，不是"重建保险库"**：
 * 重建要同时销毁密钥文件（由 `main/password-vault.ts` 显式做），
 * 这里只删条目。两者分开是刻意的——只清条目时密钥还在，
 * 用户之后还能恢复（如果他留了密钥备份的话）。
 */
export function clearVaultEntries(db: Database): number {
  const result = db.run('DELETE FROM password_entries')
  return result.changes
}
