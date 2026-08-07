// @background persistent runtime: a hidden BrowserWindow that hosts the
// webview preload so background scripts keep running across tab lifecycles.
// Crashes rebuild with exponential backoff (1s→2s→4s→8s→60s); 5 consecutive
// crashes stop the runtime until the user restarts it.

import { BrowserWindow } from 'electron';
import type { UserscriptManager } from './userscript-manager';

export interface BackgroundRuntimeStatus {
  running: boolean;
  crashedCount: number;
  stopped: boolean;
}

export interface BackgroundRuntime {
  start(): void;
  stop(): void;
  restart(): void;
  getStatus(): BackgroundRuntimeStatus;
  getWcId(): number | null;
}

// Pure backoff schedule, unit-testable without Electron:
// attempt 1..4 → 1000/2000/4000/8000 ms; >=5 → 60s cap.
export function backoffDelayMs(attempt: number): number {
  if (!Number.isFinite(attempt) || attempt <= 0) return 1000;
  if (attempt >= 5) return 60_000;
  return 1000 * 2 ** (attempt - 1);
}

export interface BackgroundRuntimeOptions {
  preloadPath: string;
  manager: UserscriptManager;
  partition?: string;
}

const STOP_AFTER_CRASHES = 5;

export function createBackgroundRuntime(options: BackgroundRuntimeOptions): BackgroundRuntime {
  let window: BrowserWindow | null = null;
  let crashedCount = 0;
  let stopped = false;
  let generation = 0;
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;

  const start = (): void => {
    if (window && !window.isDestroyed()) return; // idempotent
    stopped = false;
    generation += 1; // each rebuild gets a fresh generation (P1-7)
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        plugins: false,
        nodeIntegration: false,
        spellcheck: false,
        // Hidden windows throttle timers by default; background scripts rely
        // on accurate setInterval timing, so disable throttling.
        backgroundThrottling: false,
        partition: options.partition ?? 'persist:',
      },
    });
    window = win;
    const wcId = win.webContents.id;
    options.manager.registerView(wcId, { mode: 'ppapi', generation, token: 'background', kind: 'background' });
    win.webContents.on('render-process-gone', () => {
      crashedCount += 1;
      if (crashedCount >= STOP_AFTER_CRASHES) {
        stop();
        stopped = true;
        return;
      }
      backoffTimer = setTimeout(() => {
        backoffTimer = null;
        start();
      }, backoffDelayMs(crashedCount));
    });
    void win.loadURL('data:text/html;charset=utf-8,');
  };

  const stop = (): void => {
    if (backoffTimer) {
      clearTimeout(backoffTimer);
      backoffTimer = null;
    }
    if (window && !window.isDestroyed()) {
      const wcId = window.webContents.id;
      options.manager.unregisterView(wcId);
      window.destroy();
    }
    window = null;
  };

  return {
    start,
    stop,
    restart: () => {
      stop();
      start();
    },
    getStatus: () => ({
      running: Boolean(window && !window.isDestroyed()),
      crashedCount,
      stopped,
    }),
    getWcId: () => (window && !window.isDestroyed() ? window.webContents.id : null),
  };
}
