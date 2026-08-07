// @background persistent runtime: a hidden BrowserWindow that hosts the
// webview preload so background scripts keep running across tab lifecycles.
// Crashes rebuild with exponential backoff (1s→2s→4s→8s→60s); 5 consecutive
// crashes stop the runtime until the user restarts it.

import { BrowserWindow } from 'electron';
import { createCrashTracker } from './userscript-crash-tracker';
import type { UserscriptManager } from './userscript-manager';

// backoffDelayMs 从纯模块 re-export(旧测试兼容)
export { backoffDelayMs } from './userscript-crash-tracker';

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

export interface BackgroundRuntimeOptions {
  preloadPath: string;
  manager: UserscriptManager;
  partition?: string;
}

// 单窗口阶段统一 key(Task 9 窗口池按 scriptId 记账)
const BG_KEY = '__background__';

export function createBackgroundRuntime(options: BackgroundRuntimeOptions): BackgroundRuntime {
  let window: BrowserWindow | null = null;
  let stopped = false;
  let generation = 0;
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;
  const tracker = createCrashTracker();

  const start = (): void => {
    if (window && !window.isDestroyed()) return; // idempotent
    tracker.reset(BG_KEY); // 手动重启清零崩溃计数(P0 修复)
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
      const record = tracker.record(BG_KEY);
      if (record.shouldStop) {
        stop();
        stopped = true;
        return;
      }
      backoffTimer = setTimeout(() => {
        backoffTimer = null;
        start();
      }, record.nextDelayMs);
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
      crashedCount: tracker.crashedCount(BG_KEY),
      stopped,
    }),
    getWcId: () => (window && !window.isDestroyed() ? window.webContents.id : null),
  };
}
