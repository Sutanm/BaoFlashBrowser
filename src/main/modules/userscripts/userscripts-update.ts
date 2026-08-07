// @updateURL manual update service: checkUpdates / applyUpdate.
// Lives in modules/ (not ipc/) so the admin-module smoke bundle can reach it
// directly; the IPC layer only wires channels to it.
// Security: all fetches go through GmRequestService with @connect validation;
// the update source host must also pass updateHostAllowed (see userscript-versions).

import { compareVersions, updateHostAllowed } from './userscript-versions';
import { parseUserscriptMetadata } from './userscript-parser';
import { getRequestService, installUserscript, listUserscripts, setUserscriptEdited } from './index';
import type { InstalledUserscript } from '../../../shared/userscript-types';

const UPDATER_SCRIPT_ID = '__platform_updater__';
// pageUrl must parse (new URL('') throws → connectAllows returns false): a
// data: URL has origin 'null', so same-origin can never match and only the
// @connect list gates — same semantics as the @background runtime.
const UPDATER_PAGE_URL = 'data:text/html;charset=utf-8,';

export interface UserscriptUpdateInfo {
  id: string;
  name: string;
  currentVersion: string;
  latestVersion: string;
  updateUrl: string;
}

interface LatestVersion {
  ok: boolean;
  version?: string;
  /** The script body to install (body path, or manifest-resolved updateURL path). */
  bodyText?: string;
  error?: string;
}

async function fetchText(connect: string[], url: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const requests = getRequestService();
  if (!requests) return { ok: false, error: 'not-ready' };
  const result = await requests.request(-1, UPDATER_SCRIPT_ID, UPDATER_PAGE_URL, connect, { method: 'GET', url });
  if (!result.ok) return { ok: false, error: result.error ?? 'network' };
  return { ok: true, text: result.response?.responseText ?? '' };
}

// Dual path (P1-4): try a JSON manifest { version, updateURL? } first; when it
// carries updateURL, resolve it against the updateUrl base (A14) and re-fetch
// the real script body. Non-JSON bodies are treated as the script itself.
async function fetchLatestVersion(script: InstalledUserscript, updateUrl: string): Promise<LatestVersion> {
  if (!updateHostAllowed(script.metadata.connect, script.metadata.match, updateUrl)) {
    return { ok: false, error: 'host-not-allowed' };
  }
  const fetched = await fetchText(script.metadata.connect, updateUrl);
  if (!fetched.ok) return fetched;

  let json: { version?: unknown; updateURL?: unknown } | null = null;
  try {
    const parsed = JSON.parse(fetched.text) as { version?: unknown; updateURL?: unknown };
    if (parsed && typeof parsed === 'object') json = parsed;
  } catch { /* not JSON → body path */ }

  if (json && typeof json.version === 'string' && json.version) {
    if (typeof json.updateURL === 'string' && json.updateURL) {
      let bodyUrl: string;
      try {
        bodyUrl = new URL(json.updateURL, updateUrl).href;
      } catch {
        return { ok: false, error: 'invalid-manifest-url' };
      }
      const body = await fetchText(script.metadata.connect, bodyUrl);
      if (!body.ok) return body;
      const meta = parseUserscriptMetadata(body.text);
      if (!meta) return { ok: false, error: 'invalid-script-body' };
      return { ok: true, version: meta.version, bodyText: body.text };
    }
    // JSON manifest without updateURL has no installable artifact.
    return { ok: false, error: 'invalid-manifest' };
  }

  const meta = parseUserscriptMetadata(fetched.text);
  if (!meta) return { ok: false, error: 'invalid-script-body' };
  return { ok: true, version: meta.version, bodyText: fetched.text };
}

// Serial by design (N8): updates are not performance-critical; the single
// in-flight fetch occupies at most one global concurrency slot.
export async function checkUpdates(): Promise<{ updates: UserscriptUpdateInfo[] }> {
  const updates: UserscriptUpdateInfo[] = [];
  for (const script of listUserscripts()) {
    if (script.edited) continue; // P1-5: user-edited scripts are never auto-overwritten
    const updateUrl = script.metadata.updateUrl;
    if (!updateUrl) continue;
    const latest = await fetchLatestVersion(script, updateUrl);
    if (!latest.ok || !latest.version) continue;
    if (compareVersions(latest.version, script.metadata.version) > 0) {
      updates.push({
        id: script.id,
        name: script.metadata.name,
        currentVersion: script.metadata.version,
        latestVersion: latest.version,
        updateUrl,
      });
    }
  }
  return { updates };
}

export async function applyUpdate(id: string): Promise<{ ok: boolean; error?: string }> {
  const script = listUserscripts().find((entry) => entry.id === id);
  if (!script) return { ok: false, error: 'not-found' };
  if (script.edited) return { ok: false, error: 'edited' };
  const updateUrl = script.metadata.updateUrl;
  if (!updateUrl) return { ok: false, error: 'no-update-url' };
  const latest = await fetchLatestVersion(script, updateUrl);
  if (!latest.ok) return { ok: false, error: latest.error ?? 'fetch-failed' };
  if (!latest.version || !latest.bodyText || compareVersions(latest.version, script.metadata.version) <= 0) {
    return { ok: false, error: 'no-new-version' };
  }
  const installed = installUserscript(latest.bodyText, { enabled: script.enabled, id });
  if (!installed.ok) return { ok: false, error: installed.error };
  // The new version replaced the user's edits: clear the edited flag.
  setUserscriptEdited(id, false);
  return { ok: true };
}
