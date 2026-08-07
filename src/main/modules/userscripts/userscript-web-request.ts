// GM_webRequest OBSERVATION-ONLY observer.
// Never intercepts or modifies requests: before-request events are dispatched
// from session-manager's SINGLE onBeforeRequest listener (Electron 11 webRequest
// listeners replace each other on re-registration, so only one may exist);
// onCompleted / onErrorOccurred are unoccupied and registered here directly.
// Events are filtered by the script's @match rules and URLs are redacted.

import { compileRules, matchesUrl } from './userscript-matcher';
import { redactUrlForLog } from './userscript-request';
import type { GmWebRequestEvent } from '../../../shared/userscript-types';

export interface WebRequestRegistration {
  wcId: number;
  documentId: string;
  scriptId: string;
}

export interface WebRequestObserver {
  attach(sess: Electron.Session): void;
  notifyBeforeRequest(details: { url: string; method: string }): void;
  register(r: WebRequestRegistration): void;
  unregister(wcId: number, documentId: string, scriptId: string): void;
  /** Drop every registration belonging to a destroyed view. */
  unregisterForWc(wcId: number): void;
  setMatch(scriptId: string, match: string[]): void;
  setSend(send: (wcId: number, channel: string, payload: unknown) => void): void;
}

export function createWebRequestObserver(): WebRequestObserver {
  const registrations = new Map<string, WebRequestRegistration>();
  const matches = new Map<string, ReturnType<typeof compileRules>>();
  let send: (wcId: number, channel: string, payload: unknown) => void = () => {};
  let attached = false;

  const dispatch = (
    phase: GmWebRequestEvent['phase'],
    details: { url: string; method: string; statusCode?: number; error?: string },
  ): void => {
    for (const [key, reg] of Array.from(registrations)) {
      const rules = matches.get(reg.scriptId);
      if (!rules || !matchesUrl(rules, details.url)) continue;
      const event: GmWebRequestEvent = {
        phase,
        url: redactUrlForLog(details.url),
        method: details.method,
        statusCode: details.statusCode,
        error: details.error,
      };
      try {
        send(reg.wcId, 'userscript:web-request-event', { scriptId: reg.scriptId, documentId: reg.documentId, event });
      } catch {
        // View gone: drop every registration belonging to this wc (lazy cleanup).
        for (const [k, r] of registrations) {
          if (r.wcId === reg.wcId) registrations.delete(k);
        }
      }
    }
  };

  return {
    attach(sess) {
      if (attached) return;
      attached = true;
      sess.webRequest.onCompleted({ urls: ['*://*/*'] }, (details: Electron.OnCompletedListenerDetails) => {
        dispatch('completed', {
          url: String(details.url ?? ''),
          method: String(details.method ?? ''),
          statusCode: details.statusCode,
        });
      });
      sess.webRequest.onErrorOccurred({ urls: ['*://*/*'] }, (details: Electron.OnErrorOccurredListenerDetails) => {
        dispatch('error-occurred', {
          url: String(details.url ?? ''),
          method: String(details.method ?? ''),
          error: String(details.error ?? ''),
        });
      });
    },
    notifyBeforeRequest(details) {
      dispatch('before-request', { url: details.url, method: details.method });
    },
    register(r) {
      registrations.set(`${r.wcId}:${r.documentId}:${r.scriptId}`, r);
    },
    unregister(wcId, documentId, scriptId) {
      registrations.delete(`${wcId}:${documentId}:${scriptId}`);
    },
    unregisterForWc(wcId) {
      for (const [key, r] of registrations) {
        if (r.wcId === wcId) registrations.delete(key);
      }
    },
    setMatch(scriptId, match) {
      matches.set(scriptId, compileRules({ match }));
    },
    setSend(fn) {
      send = fn;
    },
  };
}
