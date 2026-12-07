import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { isBrowserEngine } from '../../shared/engine'
import { sanitizeSetting, SETTING_COLUMNS, settingsFromRows } from '../../shared/settings'
import type { SettingKey, SettingValue, Settings } from '../../shared/settings'
import type { BrowserEngine, EngineRules } from '../../shared/engine'
import { sanitizeSession, sessionFromPayload } from '../../shared/session'
import { BOOKMARK_BAR_ROOT, BOOKMARK_OTHER_ROOT, checkBookmarkUpdate, checkPlacement, childrenOf, descendantIds, isPermanentRoot, nextPosition, titleFor } from '../../shared/bookmarks'
import type { BookmarkChanges, BookmarkKind, BookmarkNode } from '../../shared/bookmarks'
import { IMPORTED_FOLDER_TITLE, uniqueFolderTitle } from '../../shared/bookmark-import'
import type { ImportedNode as ParsedNode, ParsedBookmarks } from '../../shared/bookmark-import'
import type { SessionSnapshot } from '../../shared/session'
import type { HistoryEntry, HistoryQuery, HistoryQueryResult } from '../../shared/history'
import {
  addDownloadFailure, addDownloadFileState, addDownloadManagementFields, addDownloadSavedPath, addDownloadSourceUrl,
  createDownloadResumeTable, createDownloadsTable
} from './downloads'
import { createPasswordEntriesTable } from './passwords'
import { Database, DatabaseError, toDatabaseError } from './sqlite'
import type { Row } from './sqlite'

/**
 * 业务库：文件布局、PRAGMA、迁移器与各表的读写原语（架构 §4 数据）。
 *
 * 本文件**不 import electron**：路径由调用方（`main/storage.ts`）从 `app.getPath('userData')`
 * 解析后传进来。这样存储合同可以在不启动 GUI 的进程里验证（实际做法见 `tests/data/`）。
 *
 * 数据库布局：
 * ```
 * <userData>/db/browser.sqlite3                业务库（WAL）
 * <userData>/db/backups/browser-v<n>-<ts>.sqlite3   迁移前快照
 * <userData>/engine-rules.json                  M1 遗留，导入成功后改名保留
 * <userData>/engine-rules.json.migrated-1      迁移备份（不删除）
 * ```
 */

export const SCHEMA_VERSION = 13
/** 一次性导入的幂等锚点：以库里的标记为准，而不是 JSON 文件是否还在。 */
const IMPORT_MARKER = 'migration.engine-rules@1'
/**
 * 遗留规则导入步骤的版本号。
 *
 * 归档文件名（`engine-rules.json.migrated-<n>`）钉住的是**导入步骤**，不是 schema 版本：
 * schema 以后还会继续升，但那份归档永远属于 v1 的导入，改名会让已有用户的数据看起来"丢了"。
 */
const LEGACY_IMPORT_VERSION = 1

/**
 * 「上次退出是否正常」的标记键（`meta` 表）。
 *
 * 崩溃恢复判定只需要一个布尔，但它必须和会话载荷**分开存**：启动时先把它改回 `crash`
 * （武装），正常退出时写 `clean`。进程被硬杀时来不及写 `clean`，下次启动据此认出
 * "上次没正常退出"。存在载荷内部也行，但那样每次武装都要重写整份会话。
 */
const SESSION_EXIT_KEY = 'session.last-exit'

/**
 * 收藏夹树展开状态的键（`meta` 表）。
 *
 * 为什么放 `meta` 而不是 `settings`：它不是"用户偏好设置"，而是界面的**上次状态**——
 * 设置页里没有它的位置，也不该出现在设置项的枚举里；`settings` 表的每个键都要在
 * `sanitizeSetting()` 里有一个受控取值域，塞一个 JSON 数组进去会把那张表变成杂物间。
 */
const BOOKMARKS_EXPANDED_KEY = 'bookmarks.expanded'
/** 展开状态的条目上限：几百个收藏夹也用不到这么多，超过就是脏数据。 */
const MAX_EXPANDED_IDS = 512
/** 历史是可清理的本机舒适度数据：限制体积，避免数据库随长期使用无限增长。 */
const MAX_HISTORY_VISITS = 5_000
const HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000

export type SessionExitState = 'clean' | 'crash' | 'pending'

export interface StorePaths {
  directory: string
  database: string
  backups: string
}

export interface OpenedStore {
  db: Database
  paths: StorePaths
  settings: Settings
  rules: EngineRules
  /**
   * 收藏夹全量（含两个永久根）。
   *
   * 为什么进内存快照：外壳的每次状态广播都要带它（星标要立刻知道当前页有没有收藏），
   * 而收藏夹是**进程级**数据——每次广播读一遍库等于把导航路径压在 SQLite 上。
   * 写入成功后由 `main/storage.ts` 用返回值覆盖这份缓存，库里与内存里永远是同一代数据。
   */
  bookmarks: BookmarkNode[]
  /**
   * 收藏夹树的展开状态；`undefined` = 从来没记录过（界面用自己的默认展开集）。
   *
   * 进内存快照的理由与 `bookmarks` 相同：每次状态广播都要带它，而它只在用户点箭头时变。
   */
  bookmarksExpanded?: string[]
  /** 上次退出时的会话快照（没有、损坏或版本不符时为 `undefined`）。 */
  session?: SessionSnapshot
  /** 上次退出的方式；`undefined` 表示没有记录（首次运行或旧库）。 */
  sessionExit?: SessionExitState
  /** 打开前库里的版本（0 = 新建）。 */
  previousVersion: number
  /** 迁移前快照（仅在旧库升级时生成）。 */
  backupFile?: string
  /** 遗留规则导入的结局。 */
  legacy: 'none' | 'imported' | 'already' | 'empty' | 'failed'
}

export function storePaths(userDataDirectory: string): StorePaths {
  const directory = join(userDataDirectory, 'db')
  return {
    directory,
    database: join(directory, 'browser.sqlite3'),
    backups: join(directory, 'backups')
  }
}

function userVersion(db: Database): number {
  const row = db.pragma<{ user_version: number }>('PRAGMA user_version')
  const value = Number(row?.user_version ?? 0)
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '').replace('Z', 'Z')
}

/** v1：设置、迁移标记、站点引擎规则。 */
function migrateToV1(db: Database): void {
  db.exec(`
    CREATE TABLE settings(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE meta(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE engine_rules(
      host TEXT PRIMARY KEY,
      engine TEXT NOT NULL CHECK (engine IN ('ppapi', 'ruffle')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
}

/**
 * v2：会话恢复的单行载荷（M2 会话恢复）。
 *
 * 为什么整份 JSON 存一行而不是一张标签表：会话是**整体替换**的可重建数据，
 * 不是可查询的业务实体；一行写入天然原子，恢复时也只需要一次读。
 * 校验与版本判定在 `shared/session.ts`（进内存前完成，坏载荷整份丢弃）。
 */
function migrateToV2(db: Database): void {
  db.exec(`
    CREATE TABLE session(
      id INTEGER PRIMARY KEY CHECK (id = 0),
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
}

/**
 * v3：收藏夹树（M2「书签与历史」，形态按 C5-S3 一步到位）。
 *
 * 为什么是树而不是扁平列表：用户明确裁决按 Chrome/Edge 的文件夹形态做，扁平升树要数据迁移 + UI 重写。
 * 两个永久根（bar / other）直接落在表里且 `parent_id IS NULL` 只允许它们——这样"横条渲染谁的子节点"
 * 不需要额外配置项，也不会出现第三个游离的顶层节点。
 *
 * 为什么排序位是整数列：收藏夹规模是几百条量级，移动时整组重排比引入 fractional index 简单得多，
 * 而且坏数据（1,2,2,5）一眼能看出来。
 */
function migrateToV3(db: Database): void {
  db.exec(`
    CREATE TABLE bookmarks(
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      position INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('folder', 'url')),
      title TEXT NOT NULL,
      url TEXT,
      added_at INTEGER NOT NULL,
      CHECK ((kind = 'url' AND url IS NOT NULL) OR (kind = 'folder' AND url IS NULL)),
      CHECK (parent_id IS NOT NULL OR id IN ('bar', 'other'))
    );
    CREATE INDEX bookmarks_parent ON bookmarks(parent_id, position);
  `)
  const now = Date.now()
  db.run(
    "INSERT INTO bookmarks(id, parent_id, position, kind, title, url, added_at) VALUES(?, NULL, 0, 'folder', ?, NULL, ?)",
    BOOKMARK_BAR_ROOT,
    '收藏夹栏',
    now
  )
  db.run(
    "INSERT INTO bookmarks(id, parent_id, position, kind, title, url, added_at) VALUES(?, NULL, 1, 'folder', ?, NULL, ?)",
    BOOKMARK_OTHER_ROOT,
    '其他收藏夹',
    now
  )
}

/**
 * v4：浏览历史。URL 实体与访问实体分开，避免标题/访问次数在每次访问上重复。
 * 查询层把“同一 URL、同一本地自然日”合成一行，与 Chromium BrowsingHistoryService 的
 * HistoryEntry 语义一致；原始 visits 仍保留，才能精确删除这一行代表的全部访问。
 */
function migrateToV4(db: Database): void {
  db.exec(`
    CREATE TABLE history_urls(
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '',
      visit_count INTEGER NOT NULL DEFAULT 0,
      typed_count INTEGER NOT NULL DEFAULT 0,
      last_visit_at INTEGER NOT NULL
    );
    CREATE TABLE history_visits(
      id INTEGER PRIMARY KEY,
      url_id INTEGER NOT NULL REFERENCES history_urls(id) ON DELETE CASCADE,
      visited_at INTEGER NOT NULL
    );
    CREATE INDEX history_visits_time ON history_visits(visited_at DESC);
    CREATE INDEX history_visits_url_time ON history_visits(url_id, visited_at DESC);
  `)
}

/** v5：给历史 URL 保存已经通过页面会话抓取的 favicon（data URL）。 */
function migrateToV5(db: Database): void {
  db.exec('ALTER TABLE history_urls ADD COLUMN favicon TEXT')
}
/** 迁移步骤：按版本号递增执行，只跑比库里 `user_version` 新的那些。 */
const MIGRATIONS: ReadonlyArray<{ version: number; apply: (db: Database) => void }> = [
  { version: 1, apply: migrateToV1 },
  { version: 2, apply: migrateToV2 },
  { version: 3, apply: migrateToV3 },
  { version: 4, apply: migrateToV4 },
  { version: 5, apply: migrateToV5 },
  { version: 6, apply: createDownloadsTable },
  { version: 7, apply: createDownloadResumeTable },
  { version: 8, apply: addDownloadSavedPath },
  { version: 9, apply: addDownloadSourceUrl },
  { version: 10, apply: addDownloadFailure },
  { version: 11, apply: addDownloadManagementFields },
  { version: 12, apply: addDownloadFileState },
  { version: 13, apply: createPasswordEntriesTable }
]

/**
 * 把 M1 的 `engine-rules.json` 导入 `engine_rules` 表。
 *
 * 幂等：以 `meta` 标记为准。用户之后在库里删掉某条规则，不会因为 JSON 还在就被复活。
 * 解析失败时**不写标记、不改名**，下次启动重试——迁移失败不能把用户数据吃掉。
 */
function importLegacyRules(db: Database, file: string | undefined): OpenedStore['legacy'] {
  const marked = db.get('SELECT value FROM meta WHERE key = ?', IMPORT_MARKER)
  if (marked) return 'already'
  if (!file || !existsSync(file)) {
    db.run('INSERT INTO meta(key, value) VALUES(?, ?)', IMPORT_MARKER, 'no-legacy-file')
    return 'none'
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    console.warn(`[store] 无法解析遗留站点规则，本次不导入（下次启动重试）：${file}`, error)
    return 'failed'
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn(`[store] 遗留站点规则格式不对，本次不导入（下次启动重试）：${file}`)
    return 'failed'
  }
  const now = Date.now()
  let imported = 0
  const insert = 'INSERT INTO engine_rules(host, engine, created_at, updated_at) VALUES(?, ?, ?, ?) ' +
    'ON CONFLICT(host) DO NOTHING'
  /**
   * 规则与迁移标记必须**同一个事务**（2026-11-26 审计）：只写进去一半时，下次启动会看到
   * "没有标记但有部分规则"，于是重新导入——虽然 `ON CONFLICT DO NOTHING` 让重跑是幂等的，
   * 但"部分生效"这种中间态不该在磁盘上出现过。
   */
  db.transaction(() => {
    for (const [host, engine] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isBrowserEngine(engine) || !host) continue
      db.run(insert, host, engine, now, now)
      imported += 1
    }
    db.run('INSERT INTO meta(key, value) VALUES(?, ?)', IMPORT_MARKER, String(imported))
  })
  console.info(`[store] 已导入 ${imported} 条站点引擎规则。`)
  return imported === 0 ? 'empty' : 'imported'
}

/** 迁移成功后把遗留文件改名保留（不删除）。改名失败不影响数据：标记已经写进库。 */
function archiveLegacyRules(file: string | undefined): string | undefined {
  if (!file || !existsSync(file)) return undefined
  let target = `${file}.migrated-${LEGACY_IMPORT_VERSION}`
  if (existsSync(target)) target = `${file}.migrated-${LEGACY_IMPORT_VERSION}-${stamp()}`
  try {
    renameSync(file, target)
    console.info(`[store] 遗留站点规则已归档：${target}`)
    return target
  } catch (error) {
    console.warn('[store] 遗留站点规则改名失败（数据已导入，下次启动补做）。', error)
    return undefined
  }
}

export interface OpenStoreOptions {
  /** `app.getPath('userData')`。 */
  userData: string
  /** 遗留 JSON 路径；默认 `<userData>/engine-rules.json`。 */
  legacyRulesFile?: string
  /** 迁移前快照的保留份数。 */
  keepBackups?: number
}

export async function openStore(options: OpenStoreOptions): Promise<OpenedStore> {
  const paths = storePaths(options.userData)
  mkdirSync(paths.backups, { recursive: true })
  const legacy = options.legacyRulesFile ?? join(options.userData, 'engine-rules.json')
  const db = new Database(paths.database)
  try {
    const previousVersion = userVersion(db)
    if (previousVersion > SCHEMA_VERSION) {
      throw toDatabaseError(new Error(
        `数据库版本 ${previousVersion} 高于当前应用支持的 ${SCHEMA_VERSION}，请升级应用后再打开这份数据。`
      ))
    }
    let backupFile: string | undefined
    let legacyResult: OpenedStore['legacy'] = 'none'
    if (previousVersion < SCHEMA_VERSION) {
      // 旧库升级才备份；新建库没有可丢的数据。
      if (previousVersion > 0) {
        backupFile = join(paths.backups, `browser-v${previousVersion}-${stamp()}.sqlite3`)
        await db.snapshotTo(backupFile)
      }
      db.transaction(() => {
        for (const step of MIGRATIONS) {
          if (step.version > previousVersion) step.apply(db)
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }

    // 遗留规则导入**不在迁移事务里**，而且每次打开都跑：
    // - 导入失败（JSON 坏了）不写标记，下次启动会重试（审计 P2：之前失败也提交 user_version，
    //   之后再也不进导入分支，等于永久放弃用户数据）；
    // - 标记已写但归档没成功（文件还在）时，也在这里补做归档。
    legacyResult = importLegacyRules(db, legacy)
    if (legacyResult === 'imported' || legacyResult === 'empty' ||
        (legacyResult === 'already' && existsSync(legacy))) {
      archiveLegacyRules(legacy)
    }

    // 轻量自检：能发现"文件在但页损坏"（例如断电/杀进程落在坏扇区）。
    // 设置规模的库是毫秒级；历史数据长到十万行后要改成定期检查。
    const check = db.pragma<{ quick_check: string }>('PRAGMA quick_check')
    if (check?.quick_check !== 'ok') {
      throw toDatabaseError(new Error(`数据库自检失败：${String(check?.quick_check)}`))
    }

    return {
      db,
      paths,
      settings: readSettings(db),
      rules: readRules(db),
      bookmarks: readBookmarks(db),
      bookmarksExpanded: readBookmarksExpanded(db),
      session: readSession(db),
      sessionExit: readSessionExit(db),
      previousVersion,
      backupFile,
      legacy: legacyResult
    }
  } catch (error) {
    db.close()
    throw toDatabaseError(error)
  }
}

export function readSettings(db: Database): Settings {
  const rows = db.all('SELECT key, value FROM settings')
  return settingsFromRows(rows.map((row) => ({ key: String(row.key), value: String(row.value) })))
}

/** 写一条设置并返回最新快照；失败抛 `DatabaseError`（调用方决定如何降级）。 */
export function writeSetting(db: Database, key: SettingKey, value: unknown): Settings {
  const sanitized = sanitizeSetting(key, value)
  if (!sanitized) throw new DatabaseError(`非法的设置项：${String(key)}`, 'INVALID_SETTING')
  db.run(
    'INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    sanitized.key,
    String(sanitized.value),
    Date.now()
  )
  return readSettings(db)
}

/** 删除用户写入的偏好，读取时自然回落到当前版本的默认值。 */
export function resetSettings(db: Database): Settings {
  db.run('DELETE FROM settings')
  return settingsFromRows([])
}

export function readRules(db: Database): EngineRules {
  const rules: Record<string, BrowserEngine> = {}
  for (const row of db.all('SELECT host, engine FROM engine_rules')) {
    const host = String(row.host ?? '')
    if (host && isBrowserEngine(row.engine)) rules[host] = row.engine
  }
  return rules
}

export function writeRule(db: Database, host: string, engine: BrowserEngine): EngineRules {
  const now = Date.now()
  db.run(
    'INSERT INTO engine_rules(host, engine, created_at, updated_at) VALUES(?, ?, ?, ?) ' +
      'ON CONFLICT(host) DO UPDATE SET engine = excluded.engine, updated_at = excluded.updated_at',
    host,
    engine,
    now,
    now
  )
  return readRules(db)
}

export function deleteRule(db: Database, host: string): EngineRules {
  db.run('DELETE FROM engine_rules WHERE host = ?', host)
  return readRules(db)
}

/**
 * 清除全部站点引擎规则（分类清理的「规则」档）。
 *
 * 单条 `DELETE` 本身就是原子的，不需要事务；返回删除后的空规则表，
 * 调用方据此更新内存快照（避免"库里清了、内存还留着旧规则"）。
 */
export function clearEngineRules(db: Database): EngineRules {
  db.run('DELETE FROM engine_rules')
  return readRules(db)
}

function historyDayKey(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function refreshHistoryUrl(db: Database, urlId: number): void {
  const row = db.get(
    'SELECT COUNT(*) AS count, MAX(visited_at) AS last_visit_at FROM history_visits WHERE url_id = ?',
    urlId
  )
  const count = Number(row?.count ?? 0)
  if (count <= 0) {
    db.run('DELETE FROM history_urls WHERE id = ?', urlId)
    return
  }
  db.run(
    'UPDATE history_urls SET visit_count = ?, last_visit_at = ? WHERE id = ?',
    count,
    Number(row?.last_visit_at ?? 0),
    urlId
  )
}

/** 记录一次已经提交成功的 http(s) 主框架导航。调用方负责排除内部页和失败导航。 */
export function recordHistoryVisit(
  db: Database,
  url: string,
  title = '',
  visitedAt = Date.now(),
  typed = false
): number {
  const cleanUrl = url.trim().slice(0, 8_192)
  if (!cleanUrl || !Number.isFinite(visitedAt)) {
    throw new DatabaseError('非法的历史记录参数', 'INVALID_HISTORY')
  }
  const cleanTitle = title.trim().slice(0, 1_024)
  return db.transaction(() => {
    db.run(
      `INSERT INTO history_urls(url, title, visit_count, typed_count, last_visit_at)
       VALUES(?, ?, 0, 0, ?)
       ON CONFLICT(url) DO UPDATE SET
         title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE history_urls.title END,
         last_visit_at = MAX(history_urls.last_visit_at, excluded.last_visit_at)`,
      cleanUrl,
      cleanTitle,
      Math.trunc(visitedAt)
    )
    const urlId = Number(db.get('SELECT id FROM history_urls WHERE url = ?', cleanUrl)?.id)
    if (!Number.isInteger(urlId) || urlId <= 0) throw new DatabaseError('历史 URL 写入失败', 'HISTORY_URL')
    const inserted = db.run(
      'INSERT INTO history_visits(url_id, visited_at) VALUES(?, ?)',
      urlId,
      Math.trunc(visitedAt)
    )
    db.run(
      `UPDATE history_urls
       SET visit_count = visit_count + 1,
           typed_count = typed_count + ?,
           last_visit_at = MAX(last_visit_at, ?)
       WHERE id = ?`,
      typed ? 1 : 0,
      Math.trunc(visitedAt),
      urlId
    )

    const cutoff = Date.now() - HISTORY_RETENTION_MS
    db.run('DELETE FROM history_visits WHERE visited_at < ?', cutoff)
    db.run(
      `DELETE FROM history_visits WHERE id IN (
         SELECT id FROM history_visits ORDER BY visited_at DESC, id DESC LIMIT -1 OFFSET ?
       )`,
      MAX_HISTORY_VISITS
    )
    db.run('DELETE FROM history_urls WHERE id NOT IN (SELECT DISTINCT url_id FROM history_visits)')
    // 修正受保留策略影响后的聚合值；最多 5000 行，插入时这次扫描仍是有界的。
    db.exec(`
      UPDATE history_urls SET
        visit_count = (SELECT COUNT(*) FROM history_visits WHERE url_id = history_urls.id),
        last_visit_at = (SELECT MAX(visited_at) FROM history_visits WHERE url_id = history_urls.id)
    `)
    return inserted.lastInsertRowid
  })
}

/** 标题通常晚于 did-navigate 到达，只更新仍然存在的 URL，不凭标题事件创建历史。 */
export function updateHistoryTitle(db: Database, url: string, title: string): void {
  const cleanTitle = title.trim().slice(0, 1_024)
  if (!cleanTitle) return
  db.run('UPDATE history_urls SET title = ? WHERE url = ?', cleanTitle, url.trim().slice(0, 8_192))
}

export function updateHistoryFavicon(db: Database, url: string, favicon: string): void {
  const clean = favicon.trim()
  if (!clean.startsWith('data:image/') || clean.length > 1_000_000) return
  db.run('UPDATE history_urls SET favicon = ? WHERE url = ?', clean, url.trim().slice(0, 8_192))
}

/**
 * 历史查询（2026-12-05 审计 P1/P2 重做）。
 *
 * 两条不变量：
 * 1. **一行 = 同一本地自然日 + 同一 URL**（与 Chromium `BrowsingHistoryService` 一致），
 *    分页游标也按"行"走——在 visit 层先 `LIMIT` 会把一行拆到两页，删掉其中一页就不再是
 *    「删掉这一行代表的全部访问」。
 * 2. **图标只读一次**：`favicon` 存在 `history_urls` 上，旧实现在 visit 层 JOIN 后再在 JS 里
 *    聚合，于是同一个图标随每次访问被物化一次（实测 1001 条访问、约 87 KB 图标时单次查询
 *    堆增量 83 MiB）。现在聚合在 SQL 里做，`GROUP BY` 之后每个 URL 的图标只出现一次，
 *    而且页外行根本不会被物化。
 *
 * `visitIds` / `timestamps` 仍然只按**本页的行**补齐：删除需要整行语义（见
 * `removeHistoryVisits`），但没必要为 200 行之外的数据付内存。
 */
export function queryHistory(db: Database, input: HistoryQuery = {}): HistoryQueryResult {
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(input.limit) || 200)))
  const before = Number.isFinite(input.before) ? Math.trunc(input.before as number) : Number.MAX_SAFE_INTEGER
  const beforeId = Number.isFinite(input.beforeId) ? Math.trunc(input.beforeId as number) : Number.MAX_SAFE_INTEGER
  const search = typeof input.search === 'string' ? input.search.trim().slice(0, 256) : ''
  const pattern = `%${search.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
  /**
   * `date(v.visited_at/1000, 'unixepoch', 'localtime')` 与 `historyDayKey()` 是**同一个口径**
   * （本地自然日）。`HAVING` 里拿聚合后的 `last_visit_at` / `last_visit_id` 做游标比较，
   * 与 JS 层原来的 `lastVisitedAt < before || (=== before && id < beforeId)` 逐字对应。
   */
  const rows = db.all(
    `SELECT u.id AS url_id,
            u.url,
            u.title,
            u.favicon,
            MAX(v.visited_at) AS last_visit_at,
            MAX(v.id) AS last_visit_id
     FROM history_visits v JOIN history_urls u ON u.id = v.url_id
     WHERE (? = '' OR u.title LIKE ? ESCAPE '\\' OR u.url LIKE ? ESCAPE '\\')
     GROUP BY date(v.visited_at / 1000, 'unixepoch', 'localtime'), u.id
     HAVING last_visit_at < ? OR (last_visit_at = ? AND last_visit_id < ?)
     ORDER BY last_visit_at DESC, last_visit_id DESC
     LIMIT ?`,
    search,
    pattern,
    pattern,
    before,
    before,
    beforeId,
    limit + 1
  )
  // 多取一行只为判断"还有没有下一页"，绝不把它返回给调用方。
  const reachedBeginning = rows.length <= limit
  const page = reachedBeginning ? rows : rows.slice(0, limit)
  const entries: HistoryEntry[] = page.map((row) => ({
    id: Number(row.last_visit_id),
    url: String(row.url ?? ''),
    title: String(row.title ?? '') || String(row.url ?? ''),
    ...(typeof row.favicon === 'string' && row.favicon ? { favicon: row.favicon } : {}),
    lastVisitedAt: Number(row.last_visit_at),
    visitIds: [],
    timestamps: []
  }))
  attachVisitIds(db, page, entries)
  const last = reachedBeginning ? undefined : entries.at(-1)
  return {
    entries,
    reachedBeginning,
    ...(last ? { nextBefore: last.lastVisitedAt, nextBeforeId: last.id } : {}),
    storage: 'ready'
  }
}

/** 地址栏建议用的一行历史（比 `HistoryEntry` 少一半字段：下拉只要"画一行 + 排序"）。 */
export interface HistorySuggestionRow {
  url: string
  title: string
  favicon?: string
  /** 用户**自己敲过**这个地址的次数（Chromium 的 `typed_count`）。 */
  typedCount: number
  visitCount: number
  lastVisitedAt: number
}

/**
 * 地址栏建议的历史候选。
 *
 * 与 `queryHistory()` 的区别是**聚合口径**：历史页按「URL × 本地自然日」一行（删除要整行语义），
 * 而地址栏要的是"这个网址一共来过几次"——同一个网址今天来过、昨天来过，在下拉里都只该出现一行。
 * 所以这里直接读 `history_urls` 的聚合列，不做 visit 级分组。
 *
 * 排序放在 SQL 里只做粗排（`typed_count → visit_count → last_visit_at`），最终次序由
 * `shared/omnibox.ts` 的 `rankOmnibox()` 按输入重新算：这里取 `limit` 倍的行数，就是为了
 * 让"标题命中"的那些候选有机会在 JS 层翻上来（SQL 的 LIKE 只负责把无关行筛掉）。
 */
export function queryHistorySuggestions(
  db: Database,
  input: { text?: string; limit?: number } = {}
): HistorySuggestionRow[] {
  const limit = Math.max(1, Math.min(120, Math.trunc(Number(input.limit) || 24)))
  const text = typeof input.text === 'string' ? input.text.trim().slice(0, 256) : ''
  // 与 `queryHistory()` 同一套转义：`%` / `_` / `\` 都是 LIKE 的通配符，不能当字面量放过。
  const pattern = `%${text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
  const rows = db.all(
    `SELECT u.url, u.title, u.favicon, u.typed_count, u.visit_count, u.last_visit_at
     FROM history_urls u
     WHERE u.visit_count > 0
       AND (? = '' OR u.title LIKE ? ESCAPE '\\' OR u.url LIKE ? ESCAPE '\\')
     ORDER BY u.typed_count DESC, u.visit_count DESC, u.last_visit_at DESC
     LIMIT ?`,
    text,
    pattern,
    pattern,
    limit
  )
  return rows.map((row) => ({
    url: String(row.url ?? ''),
    title: String(row.title ?? '') || String(row.url ?? ''),
    ...(typeof row.favicon === 'string' && row.favicon ? { favicon: row.favicon } : {}),
    typedCount: Number(row.typed_count) || 0,
    visitCount: Number(row.visit_count) || 0,
    lastVisitedAt: Number(row.last_visit_at) || 0
  }))
}

/**
 * 给本页的行补上它代表的全部 visit id（删除要用）。
 *
 * 只查本页出现的 `url_id`，再在 JS 里按**本地自然日**归到对应的行：库内 visits 总量有上限
 * （`MAX_HISTORY_VISITS`），而这里只取这些 URL 的访问，代价与页大小同阶。
 */
function attachVisitIds(db: Database, page: readonly Row[], entries: readonly HistoryEntry[]): void {
  if (entries.length === 0) return
  const urlIds = [...new Set(page.map((row) => Number(row.url_id)))].filter(Number.isInteger)
  if (urlIds.length === 0) return
  const placeholders = urlIds.map(() => '?').join(',')
  const visits = db.all(
    `SELECT id, url_id, visited_at FROM history_visits
     WHERE url_id IN (${placeholders})
     ORDER BY visited_at DESC, id DESC`,
    ...urlIds
  )
  const byUrl = new Map<number, Array<{ id: number; visitedAt: number }>>()
  for (const visit of visits) {
    const urlId = Number(visit.url_id)
    const bucket = byUrl.get(urlId)
    const item = { id: Number(visit.id), visitedAt: Number(visit.visited_at) }
    if (bucket) bucket.push(item)
    else byUrl.set(urlId, [item])
  }
  for (const [index, entry] of entries.entries()) {
    const urlId = Number(page[index]?.url_id)
    const bucket = byUrl.get(urlId)
    if (!bucket) continue
    const day = historyDayKey(entry.lastVisitedAt)
    for (const visit of bucket) {
      if (historyDayKey(visit.visitedAt) !== day) continue
      entry.visitIds.push(visit.id)
      entry.timestamps.push(visit.visitedAt)
    }
  }
}

/** 一次 `IN (...)` 里最多绑多少个 id：远低于 SQLite 的变量上限，也够快。 */
const HISTORY_DELETE_BATCH = 400

/**
 * 删除一行历史所代表的**全部** visits；只接受已归一化的正整数 id。
 *
 * 语义是"整行删除"，所以**不能有上限**：旧实现 `.slice(0, 1_000)` 之后仍返回 `true`，
 * 而界面把整行移除了——1001 次访问的那一行删完还留 1 条（2026-12-05 审计实测复现）。
 * 现在按批处理，所有 id 都在**同一个事务**里删完，中途失败整体回滚。
 *
 * 分批而不是一条巨型 `IN`：`MAX_HISTORY_VISITS` 是 5000，一条语句绑 5000 个变量虽然能跑，
 * 但把上限交给 SQLite 的 `SQLITE_MAX_VARIABLE_NUMBER` 会变成"换个绑定就悄悄失败"。
 * 受影响 URL 用集合收齐，每个 URL 只在最后重算一次聚合值。
 */
export function removeHistoryVisits(db: Database, input: readonly number[]): boolean {
  const ids = [...new Set(input.filter((id) => Number.isInteger(id) && id > 0))]
  if (ids.length === 0) return false
  return db.transaction(() => {
    const affected = new Set<number>()
    for (let offset = 0; offset < ids.length; offset += HISTORY_DELETE_BATCH) {
      const batch = ids.slice(offset, offset + HISTORY_DELETE_BATCH)
      const placeholders = batch.map(() => '?').join(',')
      for (const row of db.all(`SELECT DISTINCT url_id FROM history_visits WHERE id IN (${placeholders})`, ...batch)) {
        const urlId = Number(row.url_id)
        if (Number.isInteger(urlId)) affected.add(urlId)
      }
      db.run(`DELETE FROM history_visits WHERE id IN (${placeholders})`, ...batch)
    }
    for (const urlId of affected) refreshHistoryUrl(db, urlId)
    return true
  })
}

export function clearHistory(db: Database): void {
  db.transaction(() => {
    db.run('DELETE FROM history_visits')
    db.run('DELETE FROM history_urls')
  })
}

/**
 * 按**网址**删掉它在历史里的全部访问（地址栏下拉的「删除这一条」）。
 *
 * 为什么按 URL 而不是按 visit id：下拉里一行就是"这个网址"，用户点 ✕ 的意思是这个网址
 * 以后别再建议了——只删最近一次 visit 的话，它下一次访问又会冒出来。Chromium 的
 * `AutocompleteMatch::deletable` 走的也是"删这个 URL 的历史"。
 *
 * 返回被删掉的 URL（不存在时返回 `undefined`），调用方据此判断"是不是白点了一下"。
 */
export function removeHistoryUrl(db: Database, url: string): string | undefined {
  const cleanUrl = url.trim().slice(0, 8_192)
  if (!cleanUrl) return undefined
  return db.transaction(() => {
    const row = db.get('SELECT id FROM history_urls WHERE url = ?', cleanUrl)
    const urlId = Number(row?.id)
    if (!Number.isInteger(urlId) || urlId <= 0) return undefined
    db.run('DELETE FROM history_visits WHERE url_id = ?', urlId)
    db.run('DELETE FROM history_urls WHERE id = ?', urlId)
    return cleanUrl
  })
}

/** 由 visit id 反查地址，IPC 不接受渲染层提交任意 URL。 */
export function historyUrlForVisit(db: Database, visitId: number): string | undefined {
  if (!Number.isInteger(visitId) || visitId <= 0) return undefined
  const row = db.get(
    'SELECT u.url FROM history_visits v JOIN history_urls u ON u.id = v.url_id WHERE v.id = ?',
    visitId
  )
  return typeof row?.url === 'string' ? row.url : undefined
}

/** 设置项的类型化取值（供投影与判定使用）。 */
export function settingValue(settings: Settings, key: SettingKey): SettingValue[SettingKey] {
  return settings[SETTING_COLUMNS[key]]
}

/**
 * 读收藏夹树的展开状态。
 *
 * **坏数据当"没记录"**（返回 `undefined`）而不是空数组：空数组意味着"用户把所有文件夹都
 * 收起了"，界面会照做；而读取失败时让界面用默认展开集更接近用户的预期。
 */
export function readBookmarksExpanded(db: Database): string[] | undefined {
  const row = db.get('SELECT value FROM meta WHERE key = ?', BOOKMARKS_EXPANDED_KEY)
  if (typeof row?.value !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(row.value)
    if (!Array.isArray(parsed)) return undefined
    return sanitizeExpandedIds(parsed)
  } catch {
    return undefined
  }
}

/** 展开状态的归一：只保留非空字符串、去重、封顶。写入与读取共用同一条规则。 */
function sanitizeExpandedIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const trimmed = id.trim()
    if (!trimmed || trimmed.length > 128) continue
    seen.add(trimmed)
    if (seen.size >= MAX_EXPANDED_IDS) break
  }
  return [...seen]
}

/** 写展开状态并返回落盘后的那份（页面/外壳据此更新，不自己猜）。 */
export function writeBookmarksExpanded(db: Database, ids: readonly unknown[]): string[] {
  const sanitized = sanitizeExpandedIds(ids)
  db.run(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    BOOKMARKS_EXPANDED_KEY,
    JSON.stringify(sanitized)
  )
  return sanitized
}

/** 读上次退出的方式。没有记录（首次运行/旧库）返回 `undefined`。 */
export function readSessionExit(db: Database): SessionExitState | undefined {  const row = db.get('SELECT value FROM meta WHERE key = ?', SESSION_EXIT_KEY)
  const value = typeof row?.value === 'string' ? row.value : undefined
  return value === 'clean' || value === 'crash' || value === 'pending' ? value : undefined
}

/**
 * 写上次退出的方式（启动时写 `crash` 武装，正常退出时写 `clean`）。
 *
 * 走 `meta` 表而不是会话载荷：武装发生在启动早期、会话载荷还没准备好；
 * 而且这条标记的写入频率与内容生命周期都和会话完全不同。
 */
export function writeSessionExit(db: Database, state: SessionExitState): void {
  db.run(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    SESSION_EXIT_KEY,
    state
  )
}

/**
 * 清除已保存的会话：会话载荷 + 退出标记。
 *
 * 一个事务里做两件事：清掉载荷但留下 `crash` 标记，会在下次启动产生一条"空会话提示"，
 * 或者反过来留下载荷但没有标记——两种半截状态都不该出现。
 */
export function clearSession(db: Database): void {
  db.transaction(() => {
    db.run('DELETE FROM session')
    db.run('DELETE FROM meta WHERE key = ?', SESSION_EXIT_KEY)
  })
}

/** 读会话载荷。坏 JSON / 坏结构 / 版本不符一律当作「没有会话」，不阻断启动。 */
export function readSession(db: Database): SessionSnapshot | undefined {
  const row = db.get('SELECT payload FROM session WHERE id = 0')
  return sessionFromPayload(typeof row?.payload === 'string' ? row.payload : undefined)
}

/**
 * 写会话载荷（覆盖式）。
 *
 * 写入前再校验一次：会话是**整体替换**的数据，写进去一份坏载荷等于让下次启动少恢复标签，
 * 而校验只有一处实现（`shared/session.ts`），这里不重复规则、只兜住调用方的手误。
 */
export function writeSession(db: Database, snapshot: SessionSnapshot): SessionSnapshot {
  const sanitized = sanitizeSession(snapshot)
  if (!sanitized) throw new DatabaseError('会话载荷未通过校验，拒绝写入', 'INVALID_PARAM')
  db.run(
    'INSERT INTO session(id, payload, updated_at) VALUES(0, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at',
    JSON.stringify(sanitized),
    Date.now()
  )
  return sanitized
}

/** 数据库行 → 节点。`url` 只有 `kind === 'url'` 时存在（表上有 CHECK 兜着）。 */
function bookmarkFromRow(row: Record<string, unknown>): BookmarkNode {
  const kind: BookmarkKind = row.kind === 'folder' ? 'folder' : 'url'
  const url = typeof row.url === 'string' ? row.url : undefined
  return {
    id: String(row.id),
    parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
    position: Number(row.position) || 0,
    kind,
    title: String(row.title ?? ''),
    ...(url === undefined ? {} : { url }),
    addedAt: Number(row.added_at) || 0
  }
}

/** 全量读（节点数量级很小；顺序由调用方按 `parent_id` + `position` 重新组织）。 */
export function readBookmarks(db: Database): BookmarkNode[] {
  return db
    .all('SELECT id, parent_id, position, kind, title, url, added_at FROM bookmarks ORDER BY parent_id, position')
    .map(bookmarkFromRow)
}

/** 把某父节点下的排序位重写成 0..n-1（移动/删除之后必须做，否则会留下空洞）。 */
function writePositions(db: Database, ids: readonly string[]): void {
  ids.forEach((id, index) => db.run('UPDATE bookmarks SET position = ? WHERE id = ?', index, id))
}

export interface AddBookmarkInput {
  parentId: string
  kind: BookmarkKind
  /** 为空时按 `titleFor()` 回落到 host。 */
  title?: string
  /** `kind === 'url'` 必填。 */
  url?: string
  /** 测试与导入时给固定 id；正常调用不传。 */
  id?: string
}

/**
 * 新增一条书签或文件夹。
 *
 * 校验只做存储层该管的：父节点存在且是文件夹、`url`/`kind` 自洽。
 * **地址是否可访问**不在这里判断（那是 UI 与导入器的事，且 URL 合法性规则会变）。
 */
export function addBookmark(db: Database, input: AddBookmarkInput): BookmarkNode {
  const nodes = readBookmarks(db)
  const parent = nodes.find((node) => node.id === input.parentId)
  if (!parent) throw new DatabaseError(`父节点不存在：${input.parentId}`, 'BOOKMARK_PARENT')
  if (parent.kind !== 'folder') throw new DatabaseError('书签只能放进文件夹', 'BOOKMARK_PARENT')
  if (input.kind === 'url' && (!input.url || !input.url.trim())) {
    throw new DatabaseError('网址书签必须带地址', 'BOOKMARK_URL')
  }
  if (input.kind === 'folder' && input.url !== undefined) {
    throw new DatabaseError('文件夹不该带地址', 'BOOKMARK_URL')
  }
  const node: BookmarkNode = {
    id: input.id ?? randomUUID(),
    parentId: input.parentId,
    position: nextPosition(nodes, input.parentId),
    kind: input.kind,
    title: titleFor(input.title ?? '', input.url ?? input.parentId),
    ...(input.kind === 'url' ? { url: (input.url ?? '').trim() } : {}),
    addedAt: Date.now()
  }
  db.run(
    'INSERT INTO bookmarks(id, parent_id, position, kind, title, url, added_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
    node.id,
    node.parentId,
    node.position,
    node.kind,
    node.title,
    node.url ?? null,
    node.addedAt
  )
  return node
}

/** 改名。永久根也允许改名（用户可以把「收藏夹栏」改成自己认得的名字）。 */
export function renameBookmark(db: Database, id: string, title: string): BookmarkNode[] {
  const trimmed = title.trim()
  if (!trimmed) throw new DatabaseError('标题不能为空', 'BOOKMARK_TITLE')
  const result = db.run('UPDATE bookmarks SET title = ? WHERE id = ?', trimmed, id)
  if (Number(result?.changes ?? 0) === 0) throw new DatabaseError(`节点不存在：${id}`, 'BOOKMARK_MISSING')
  return readBookmarks(db)
}

/**
 * 改地址（完整编辑器里的「URL」字段）。
 *
 * 只有 `kind === 'url'` 的节点有地址：表上的 CHECK 也这么约束，所以这里先判类型再写，
 * 免得 `folder` 被写进一个 url 之后在导入/投影阶段炸掉。空地址同样拒绝。
 */
export function updateBookmarkUrl(db: Database, id: string, url: string): BookmarkNode[] {
  const trimmed = url.trim()
  if (!trimmed) throw new DatabaseError('地址不能为空', 'BOOKMARK_URL')
  const row = db.get('SELECT kind FROM bookmarks WHERE id = ?', id)
  if (!row) throw new DatabaseError(`节点不存在：${id}`, 'BOOKMARK_MISSING')
  if (row.kind !== 'url') throw new DatabaseError('文件夹没有地址', 'BOOKMARK_URL')
  db.run('UPDATE bookmarks SET url = ? WHERE id = ?', trimmed, id)
  return readBookmarks(db)
}

/**
 * 移动节点到 `parentId` 的第 `index` 位。
 *
 * 环检测走 `checkPlacement()`（纯函数、有单测）；这里只负责在事务里重排两组排序位。
 * 同父内移动也允许（拖拽排序就是这么来的）。
 */
export function moveBookmark(db: Database, id: string, parentId: string, index: number): BookmarkNode[] {
  const nodes = readBookmarks(db)
  const verdict = checkPlacement(nodes, id, parentId)
  if (!verdict.ok) throw new DatabaseError(`不能移动：${verdict.reason}`, 'BOOKMARK_PLACEMENT')
  db.transaction(() => { applyMove(db, nodes, id, parentId, index) })
  return readBookmarks(db)
}

/**
 * 移动的实际写盘（**不开事务、不读快照**）：给 `moveBookmark` 与 `updateBookmark` 共用。
 *
 * 调用方负责事务边界与 `nodes` 快照的时效性——这正是「编辑收藏」能一次提交三个字段的前提。
 */
function applyMove(
  db: Database,
  nodes: readonly BookmarkNode[],
  id: string,
  parentId: string,
  index: number
): void {
  const node = nodes.find((entry) => entry.id === id) as BookmarkNode | undefined
  if (!node) throw new DatabaseError(`节点不存在：${id}`, 'BOOKMARK_MISSING')
  const oldParentId = node.parentId as string
  const targetIndex = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0
  const siblings = (parent: string): string[] =>
    childrenOf(nodes, parent)
      .filter((entry) => entry.id !== id)
      .map((entry) => entry.id)
  const source = siblings(oldParentId)
  const target = siblings(parentId)
  const at = Math.min(targetIndex, target.length)
  target.splice(at, 0, id)
  db.run('UPDATE bookmarks SET parent_id = ? WHERE id = ?', parentId, id)
  writePositions(db, source)
  writePositions(db, target)
}

/**
 * 一次提交「移动 + 改名 + 改地址」（2026-11-28 审计 P1）。
 *
 * 旧实现是三条独立 SQL（`storage.updateBookmarkData`）：完整编辑器一次提交三个字段，
 * 只要最后一个失败（最典型的是「把文件夹当网址改」），前两个**已经落盘**——用户看到
 * 「保存失败」，库里的名字和位置却变了。
 *
 * 现在：**先整体校验**（`checkBookmarkUpdate`，纯函数），再一次事务写完。任何一步失败都
 * 整体回滚，界面读到的快照与库一致。
 */
export function updateBookmark(db: Database, id: string, changes: BookmarkChanges): BookmarkNode[] {
  const nodes = readBookmarks(db)
  const verdict = checkBookmarkUpdate(nodes, id, changes)
  if (!verdict.ok) throw new DatabaseError(`不能保存：${verdict.reason}`, bookmarkUpdateCode(verdict.reason))
  db.transaction(() => {
    // 顺序无关（都在同一个事务里），按"移动 → 改名 → 改地址"写，便于日志对齐。
    if (changes.parentId !== undefined) {
      applyMove(db, nodes, id, changes.parentId, Number.MAX_SAFE_INTEGER)
    }
    if (changes.title !== undefined) {
      db.run('UPDATE bookmarks SET title = ? WHERE id = ?', changes.title.trim(), id)
    }
    if (changes.url !== undefined) {
      db.run('UPDATE bookmarks SET url = ? WHERE id = ?', changes.url.trim(), id)
    }
  })
  return readBookmarks(db)
}

/** 校验拒绝码 → 存储层错误码（沿用既有 `BOOKMARK_*` 命名，界面按它选文案）。 */
function bookmarkUpdateCode(reason: string): string {
  if (reason === 'missing') return 'BOOKMARK_MISSING'
  if (reason === 'title-empty') return 'BOOKMARK_TITLE'
  if (reason === 'url-empty' || reason === 'url-on-folder') return 'BOOKMARK_URL'
  return 'BOOKMARK_PLACEMENT'
}

/** 删除节点及其整棵子树。删除是幂等的：节点不存在时直接返回当前快照。 */
export function deleteBookmark(db: Database, id: string): BookmarkNode[] {
  if (isPermanentRoot(id)) throw new DatabaseError('永久根不能删除', 'BOOKMARK_ROOT')
  const nodes = readBookmarks(db)
  const node = nodes.find((entry) => entry.id === id)
  if (!node) return nodes
  const doomed = [id, ...descendantIds(nodes, id)]
  const parentId = node.parentId as string
  db.transaction(() => {
    const placeholders = doomed.map(() => '?').join(', ')
    db.run(`DELETE FROM bookmarks WHERE id IN (${placeholders})`, ...doomed)
    writePositions(db, childrenOf(nodes, parentId).filter((entry) => entry.id !== id).map((entry) => entry.id))
  })
  return readBookmarks(db)
}

/** 清除全部收藏夹内容（分类清理的「收藏」档）：保留两个永久根，内容清空。 */
export function clearBookmarks(db: Database): BookmarkNode[] {
  db.transaction(() => {
    db.run('DELETE FROM bookmarks WHERE id NOT IN (?, ?)', BOOKMARK_BAR_ROOT, BOOKMARK_OTHER_ROOT)
    writePositions(db, [BOOKMARK_BAR_ROOT, BOOKMARK_OTHER_ROOT])
  })
  return readBookmarks(db)
}

export interface BookmarkImportResult {
  nodes: BookmarkNode[]
  /** 新建的文件夹数（含「已导入」容器）。 */
  folders: number
  urls: number
}

/**
 * 把解析好的导出树**合并**进库里（`shared/bookmark-import.ts` 的 `ParsedBookmarks`）。
 *
 * 合并规则逐条对齐 Chromium 的 `ProfileWriter::AddBookmarks()`
 * （`chrome/browser/importer/profile_writer.cc:122-226`）：
 * 1. 收藏夹栏**空着** → 书签栏那批直接铺进栏里（跳过"Bookmarks bar"那层套娃），
 *    其余内容进一个新容器；连书签栏都没有（`addAllToTopLevel`）→ 全部铺进栏里。
 * 2. 收藏夹栏**已经有东西** → 全部进新容器（`已导入`），免得把用户现有排布冲掉；
 *    书签栏那批的层级结构原样保留在容器里。
 * 3. 目标父节点下**同名文件夹复用不重建**（`:196-203`）——重复导入同一份文件不该长出一串
 *    `已导入 (1) (2)` 的套娃。
 * 4. 容器名冲突时按 `已导入 (n)` 递增（`:49-71`）。
 *
 * 全部写入在**一个事务**里：导入要么整份完成，要么一条都不留（半份导入比失败更难收拾）。
 * 位置不重排已有条目：新条目一律追加在该父节点末尾（`position` 连续由 `nextPosition` 保证）。
 */
export function importBookmarks(db: Database, parsed: ParsedBookmarks): BookmarkImportResult {
  const nodes = readBookmarks(db)
  const importToTopLevel = childrenOf(nodes, BOOKMARK_BAR_ROOT).length === 0
  const addAllToTopLevel = importToTopLevel && parsed.bar.length === 0
  const now = Date.now()
  /** 每个父节点下一个可用的 position（避免每条都 `readBookmarks()` 一次）。 */
  const nextPositions = new Map<string, number>()
  let folders = 0
  let urls = 0
  let containerId: string | undefined

  const nextPositionOf = (parentId: string): number => {
    const cached = nextPositions.get(parentId)
    if (cached !== undefined) return cached
    const siblings = childrenOf(nodes, parentId)
    return siblings.length === 0 ? 0 : siblings[siblings.length - 1].position + 1
  }

  const insertRow = (parentId: string, kind: BookmarkKind, title: string, url?: string): BookmarkNode => {
    const position = nextPositionOf(parentId)
    const node: BookmarkNode = {
      id: randomUUID(),
      parentId,
      position,
      kind,
      title,
      ...(kind === 'url' ? { url } : {}),
      addedAt: now
    }
    db.run(
      'INSERT INTO bookmarks(id, parent_id, position, kind, title, url, added_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      node.id,
      node.parentId,
      node.position,
      node.kind,
      node.title,
      node.url ?? null,
      node.addedAt
    )
    nextPositions.set(parentId, position + 1)
    // 同一个事务里的后续查询（同名文件夹复用）要看到它，所以同步进内存视图。
    nodes.push(node)
    return node
  }

  /** 目标文件夹下同名文件夹复用，否则新建。 */
  const ensureFolder = (parentId: string, rawTitle: string): string => {
    const title = rawTitle.trim() || '未命名文件夹'
    const existing = childrenOf(nodes, parentId)
      .find((node) => node.kind === 'folder' && node.title.trim() === title)
    if (existing) return existing.id
    folders += 1
    return insertRow(parentId, 'folder', title).id
  }

  const importNode = (parentId: string, node: ParsedNode): void => {
    if (node.kind === 'folder') {
      const id = ensureFolder(parentId, node.title)
      for (const child of node.children ?? []) importNode(id, child)
      return
    }
    urls += 1
    insertRow(parentId, 'url', titleFor(node.title ?? '', node.url ?? ''), (node.url ?? '').trim())
  }

  /**
   * 每个条目该落在哪个父节点下。
   *
   * `inBar` 是"它在导出文件的书签栏里"；只有**栏为空**时它才直接进栏，否则整份进容器。
   */
  const targetOf = (inBar: boolean): string => {
    if (importToTopLevel && (addAllToTopLevel || inBar)) return BOOKMARK_BAR_ROOT
    if (!containerId) {
      containerId = ensureFolder(
        BOOKMARK_BAR_ROOT,
        uniqueFolderTitle(nodes, BOOKMARK_BAR_ROOT, IMPORTED_FOLDER_TITLE)
      )
    }
    return containerId
  }

  db.transaction(() => {
    for (const node of parsed.bar) importNode(targetOf(true), node)
    for (const node of parsed.other) importNode(targetOf(false), node)
  })
  return { nodes: readBookmarks(db), folders, urls }
}
