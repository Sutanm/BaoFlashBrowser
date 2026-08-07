// Userscript runtime wiring: single manager instance for the app, created
// once at startup. Scripts are persisted via ScriptStore (electron-store);
// script VALUES stay in-memory until the data-management UI column lands.
// Request/download services use the persist: session.

import { app, BrowserWindow, net, session, webContents } from 'electron';
import path from 'path';
import { mkdirSync } from 'fs';
import { UserscriptManager } from './userscript-manager';
import { ValueStore } from './userscript-store';
import { RequireCache } from './userscript-require-cache';
import { GmRequestService } from './userscript-request-service';
import { GmDownloadService } from './userscript-download-service';
import { ScriptStore, scriptIdFor } from './script-store';
import { parseUserscriptMetadata } from './userscript-parser';
import { compareVersions } from './userscript-versions';
import { createBackgroundRuntime, type BackgroundRuntime } from './userscript-background';
import type { InstalledUserscript } from '../../../shared/userscript-types';
// Bundled built-in userscripts are embedded as text at build time (see
// esbuild.main.config.mjs loader). css-fixer.user.js is generated from
// bundled-scripts/css-fixer-entry.ts by scripts/build-css-fixer.mjs.
import cssFixerSource from './bundled-scripts/css-fixer.user.js';

// Built-in scripts: installed automatically on first launch, then treated
// like any other userscript (editable, disable-able, deletable; a deleted
// built-in returns on the next launch since it is installed when missing).
// Version bumps in the bundled source update non-edited installs, so fixes
// shipped in a new build reach users; scripts the user has saved through
// the editor (edited=true) are never overwritten. Updates are upgrade-only:
// an OLD build (stale dist) must never downgrade a newer stored version.
const BUNDLED_SCRIPTS: Array<{ id: string; source: string }> = [
  {
    id: scriptIdFor('BaoFlash Modern CSS Fixer', 'bao-flash-browser'),
    source: cssFixerSource,
  },
];

function ensureBundledScripts(): void {
  if (!scriptStore) return;
  for (const bundled of BUNDLED_SCRIPTS) {
    const stored = scriptStore.get(bundled.id);
    if (!stored) {
      installUserscript(bundled.source, { id: bundled.id });
      continue;
    }
    if (stored.edited) continue;
    const bundledMetadata = parseUserscriptMetadata(bundled.source);
    const bundledVersion = bundledMetadata?.version ?? '';
    // Updates are upgrade-only: never let a stale (old-build) dist downgrade
    // a newer stored version. @updateHash is the primary signal (content
    // changed -> hash changed -> update), while the version check guarantees
    // a genuinely older build never clobbers a newer store.
    const versionOk = !bundledVersion || compareVersions(bundledVersion, stored.metadata.version) >= 0;
    if (!versionOk) continue;
    const hashChanged = !!bundledMetadata?.updateHash && bundledMetadata.updateHash !== stored.metadata.updateHash;
    const versionBumped = !!bundledVersion && compareVersions(bundledVersion, stored.metadata.version) > 0;
    if (hashChanged || versionBumped) {
      installUserscript(bundled.source, { id: bundled.id, enabled: stored.enabled });
    }
  }
}

// Re-run the built-in install/update pass (used at startup; exported for
// the smoke to simulate an old bundled version appearing).
export { ensureBundledScripts };

let manager: UserscriptManager | null = null;
let requests: GmRequestService | null = null;
let downloads: GmDownloadService | null = null;
let scriptStore: ScriptStore | null = null;
let backgroundRuntime: BackgroundRuntime | null = null;

function fetchText(url: string, persist: Electron.Session): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, redirect: 'follow', session: persist, useSessionCookies: true });
    request.on('response', (response) => {
      if (response.statusCode && response.statusCode >= 400) {
        try { (response as unknown as { resume(): void }).resume(); } catch { /* ignore */ }
        reject(new Error(`require fetch failed: HTTP ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    request.on('error', (error) => reject(error));
    request.end();
  });
}

// Broadcast a change signal to every window so open management pages /
// sidebar panels refresh without a restart (single-source-of-truth is the
// store; the renderer just re-queries).
function broadcastUserscriptsChanged(): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('userscripts:changed');
    }
  } catch { /* no windows yet (init-time reload) */ }
}

function reloadManagerScripts(): void {
  if (!manager || !scriptStore) return;
  manager.loadScripts(scriptStore.list());
  // Script set changed → rebuild the background window so its get-config picks
  // up the new list (simplified: destroy + recreate, new wc re-queries).
  backgroundRuntime?.restart();
  broadcastUserscriptsChanged();
}

export function initUserscriptManager(): UserscriptManager {
  if (manager) return manager;
  const persist = session.fromPartition('persist:');
  const requireCache = new RequireCache({
    fetcher: (url) => fetchText(url, persist),
  });
  requests = new GmRequestService({
    session: persist,
    allowedLoopbackHosts: ['127.0.0.1', 'localhost'],
    maxRedirects: 5,
    maxResponseBytes: 2 * 1024 * 1024,
    defaultTimeoutMs: 15000,
    maxConcurrentPerScript: 4,
    maxConcurrentGlobal: 16,
  });
  const downloadDir = path.join(app.getPath('userData'), 'userscript-downloads');
  mkdirSync(downloadDir, { recursive: true });
  downloads = new GmDownloadService({
    downloadDir,
    session: persist,
    allowedLoopbackHosts: ['127.0.0.1'],
    maxBytes: 8 * 1024 * 1024,
    maxConcurrentPerScript: 4,
  });
  scriptStore = new ScriptStore();
  manager = new UserscriptManager(new ValueStore(), {
    requireCache,
    sendToWc: (wcId, channel, payload) => {
      try {
        for (const wc of webContents.getAllWebContents()) {
          if (wc.id === wcId && !wc.isDestroyed()) wc.send(channel, payload);
        }
      } catch { /* view gone */ }
    },
    persistValues: {
      file: path.join(app.getPath('userData'), 'userscript-values.json'),
      debounceMs: 200,
      urgentBytes: 1024,
    },
  });
  // GM 值跨重启持久化:启动时加载,退出前同步 flush(崩溃/断电可能丢最近 debounce 窗口)
  manager.loadValues(path.join(app.getPath('userData'), 'userscript-values.json'));
  app.on('before-quit', () => {
    backgroundRuntime?.stop();
    manager?.flushValues();
  });
  // Install built-in scripts that are missing or outdated (see
  // ensureBundledScripts: user edits/deletes respected).
  ensureBundledScripts();
  reloadManagerScripts();
  // @background runtime: hidden window hosting background scripts.
  // BAO_USERSCRIPT_PRELOAD_PATH is a test-only override (smoke bundles live in
  // release/tests/, where __dirname has no webview-preload.js).
  backgroundRuntime = createBackgroundRuntime({
    preloadPath: process.env.BAO_USERSCRIPT_PRELOAD_PATH || path.join(__dirname, 'webview-preload.js'),
    manager,
    partition: 'persist:',
  });
  backgroundRuntime.start();
  return manager;
}

export function getUserscriptManager(): UserscriptManager | null {
  return manager;
}

export function getBackgroundRuntime(): BackgroundRuntime | null {
  return backgroundRuntime;
}

export function getRequestService(): GmRequestService | null {
  return requests;
}

export function getDownloadService(): GmDownloadService | null {
  return downloads;
}

// ---------------------------------------------------------------------------
// Script management (stage 2): install / uninstall / enable / update backed
// by the persistent ScriptStore. The manager is reloaded after every change
// so snapshots always reflect the stored list.
// ---------------------------------------------------------------------------

export type UserscriptInstallResult =
  | { ok: true; script: InstalledUserscript; replaced: boolean }
  | { ok: false; error: string };

export function installUserscript(source: string, options?: { enabled?: boolean; id?: string }): UserscriptInstallResult {
  if (!manager || !scriptStore) return { ok: false, error: 'runtime not initialized' };
  const metadata = parseUserscriptMetadata(source);
  if (!metadata) return { ok: false, error: 'no valid // ==UserScript== metadata block' };
  if (metadata.name === '') return { ok: false, error: 'script has no @name' };
  const now = Date.now();
  const baseId = options?.id ?? scriptIdFor(metadata.name, metadata.namespace ?? '');
  const existing = scriptStore.get(baseId);
  let id = baseId;
  let suffix = 2;
  while (scriptStore.get(id) && existing?.id !== id) {
    id = `${baseId}-${suffix}`;
    suffix += 1;
  }
  const replaced = existing !== undefined;
  const script: InstalledUserscript = {
    id,
    source,
    enabled: options?.enabled ?? true,
    metadata,
    installedAt: replaced ? (existing as InstalledUserscript).installedAt : now,
    updatedAt: now,
    revision: (replaced ? (existing as InstalledUserscript).revision : 0) + 1,
  };
  try {
    scriptStore.save(script);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  reloadManagerScripts();
  return { ok: true, script, replaced };
}

export function uninstallUserscript(id: string): boolean {
  if (!scriptStore) return false;
  const removed = scriptStore.remove(id);
  if (removed) {
    manager?.clearScriptValues(id);
    reloadManagerScripts();
  }
  return removed;
}

export function setUserscriptEnabled(id: string, enabled: boolean): boolean {
  if (!scriptStore) return false;
  const script = scriptStore.get(id);
  if (!script) return false;
  scriptStore.save({ ...script, enabled, updatedAt: Date.now() });
  reloadManagerScripts();
  return true;
}

export function updateUserscriptSource(id: string, source: string): UserscriptInstallResult {
  if (!scriptStore) return { ok: false, error: 'runtime not initialized' };
  const existing = scriptStore.get(id);
  if (!existing) return { ok: false, error: 'script not found' };
  const result = installUserscript(source, { enabled: existing.enabled, id });
  if (result.ok) {
    // Mark as user-edited so built-in version updates never overwrite it.
    scriptStore.save({ ...result.script, edited: true });
  }
  return result;
}

// Toggle the user-edited flag (applyUpdate clears it after installing a new
// version, which replaces the user's edits).
export function setUserscriptEdited(id: string, edited: boolean): boolean {
  if (!scriptStore) return false;
  const script = scriptStore.get(id);
  if (!script) return false;
  scriptStore.save({ ...script, edited, updatedAt: Date.now() });
  reloadManagerScripts();
  return true;
}

export function listUserscripts(): InstalledUserscript[] {
  return scriptStore?.list() ?? [];
}

export function getUserscriptSource(id: string): string | undefined {
  return scriptStore?.get(id)?.source;
}

// Manual update service (checkUpdates/applyUpdate) — re-exported here so the
// admin-module smoke bundle can exercise it directly.
export { checkUpdates, applyUpdate } from './userscripts-update';
