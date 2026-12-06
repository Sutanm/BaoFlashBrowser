import { DOWNLOAD_HISTORY_LIMIT, isDownloadFailure } from '../../shared/downloads'
import type { DownloadEntry, DownloadState } from '../../shared/downloads'
import type { Database } from './sqlite'

export interface DownloadResumeData {
  url: string
  target: string
  token: string
  etag: string
}

export interface StoredDownload {
  entry: DownloadEntry
  resume?: DownloadResumeData
  savedPath?: string
  savedFileKey?: string
  sourceUrl?: string
  directUrl?: string
}

export function createDownloadsTable(db: Database): void {
  db.exec(`
    CREATE TABLE downloads(
      id INTEGER PRIMARY KEY CHECK (id > 0),
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('progressing', 'paused', 'interrupted', 'completed', 'cancelled', 'failed', 'stopped')),
      received_bytes INTEGER NOT NULL CHECK (received_bytes >= 0),
      total_bytes INTEGER CHECK (total_bytes > 0)
    );
  `)
}

export function createDownloadResumeTable(db: Database): void {
  db.exec(`
    CREATE TABLE download_resume(
      id INTEGER PRIMARY KEY REFERENCES downloads(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      target TEXT NOT NULL,
      token TEXT NOT NULL,
      etag TEXT NOT NULL
    );
  `)
}

export function addDownloadSavedPath(db: Database): void {
  db.exec('ALTER TABLE downloads ADD COLUMN saved_path TEXT')
}

export function addDownloadSourceUrl(db: Database): void {
  db.exec('ALTER TABLE downloads ADD COLUMN source_url TEXT')
}

export function addDownloadFailure(db: Database): void {
  db.exec('ALTER TABLE downloads ADD COLUMN failure TEXT')
}

export function addDownloadManagementFields(db: Database): void {
  db.exec(`
    ALTER TABLE downloads ADD COLUMN started_at INTEGER;
    ALTER TABLE downloads ADD COLUMN direct_url TEXT;
  `)
}

export function addDownloadFileState(db: Database): void {
  db.exec(`
    ALTER TABLE downloads ADD COLUMN file_trashed INTEGER NOT NULL DEFAULT 0 CHECK (file_trashed IN (0, 1));
    ALTER TABLE downloads ADD COLUMN saved_file_key TEXT;
  `)
}

export function deleteDownloadRecords(db: Database, ids: number[]): void {
  db.transaction(() => {
    for (const id of ids) db.run('DELETE FROM downloads WHERE id = ?', id)
  })
}

function pruneFinishedDownloads(db: Database): void {
  db.run(`DELETE FROM downloads WHERE id IN (
    SELECT id FROM downloads WHERE state IN ('completed', 'cancelled', 'failed', 'stopped')
    AND NOT EXISTS (SELECT 1 FROM download_resume WHERE download_resume.id = downloads.id)
    ORDER BY id DESC LIMIT -1 OFFSET ?
  )`, DOWNLOAD_HISTORY_LIMIT)
}

export function recoverDownloads(db: Database): StoredDownload[] {
  return db.transaction(() => {
    db.run("UPDATE downloads SET state = 'stopped' WHERE state IN ('progressing', 'paused', 'interrupted')")
    pruneFinishedDownloads(db)
    return db.all(`SELECT downloads.*, url, target, token, etag FROM downloads
      LEFT JOIN download_resume USING(id) ORDER BY id`)
      .map((row) => ({
        entry: {
          id: Number(row.id),
          name: String(row.name),
          source: String(row.source),
          state: row.state as DownloadState,
          receivedBytes: Number(row.received_bytes),
          totalBytes: row.total_bytes === null ? null : Number(row.total_bytes),
          canResume: false,
          ...(row.file_trashed === 1 ? { fileTrashed: true } : {}),
          ...(typeof row.started_at === 'number' ? { startedAt: row.started_at } : {}),
          ...(isDownloadFailure(row.failure) ? { failure: row.failure } : {})
        },
        resume: row.url === null ? undefined : {
          url: String(row.url), target: String(row.target), token: String(row.token), etag: String(row.etag)
        },
        savedPath: typeof row.saved_path === 'string' ? row.saved_path : undefined,
        savedFileKey: typeof row.saved_file_key === 'string' ? row.saved_file_key : undefined,
        sourceUrl: typeof row.source_url === 'string' ? row.source_url : undefined,
        directUrl: typeof row.direct_url === 'string' ? row.direct_url : undefined
      }))
  })
}

export function writeDownload(db: Database, { entry, resume, savedPath, savedFileKey, sourceUrl, directUrl }: StoredDownload): void {
  db.transaction(() => {
    db.run(`INSERT INTO downloads(id, name, source, state, received_bytes, total_bytes, saved_path, source_url, failure, started_at, direct_url, file_trashed, saved_file_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, state = excluded.state,
        received_bytes = excluded.received_bytes, total_bytes = excluded.total_bytes, saved_path = excluded.saved_path,
        failure = excluded.failure, file_trashed = excluded.file_trashed, saved_file_key = excluded.saved_file_key`,
    entry.id, entry.name, entry.source, entry.state, entry.receivedBytes, entry.totalBytes,
    entry.state === 'completed' ? savedPath ?? null : null, sourceUrl ?? null, entry.failure ?? null,
    entry.startedAt ?? null, directUrl ?? null, entry.fileTrashed ? 1 : 0, savedFileKey ?? null)
    if (resume) {
      db.run(`INSERT INTO download_resume(id, url, target, token, etag) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING`, entry.id, resume.url, resume.target, resume.token, resume.etag)
    } else {
      db.run('DELETE FROM download_resume WHERE id = ?', entry.id)
    }
    if (entry.state === 'completed' || entry.state === 'cancelled' || entry.state === 'failed' || entry.state === 'stopped') {
      pruneFinishedDownloads(db)
    }
  })
}
