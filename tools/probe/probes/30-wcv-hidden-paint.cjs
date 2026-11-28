'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { withTimeout } = require('../lib/timeout.cjs');

const TARGET_URL = 'data:text/html,<body style="background:%23ff0000">';

async function captureRedFrame(webContents, timeoutMs) {
  const started = Date.now();
  let attempts = 0;
  let lastResult;
  while (Date.now() - started < timeoutMs) {
    attempts += 1;
    try {
      const image = await withTimeout(webContents.capturePage(), 1000, 'capturePage');
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
      const pixel = Array.from(bitmap.subarray(offset, offset + 4));
      const red = pixel[2] === 255 && pixel[1] === 0 && pixel[0] === 0 && pixel[3] === 255;
      if (red) return { red, width, height, attempts, ms: Date.now() - started };
      lastResult = { width, height, pixel };
    } catch (error) {
      lastResult = { error: error.message };
    }
    await delay(100);
  }
  return { red: false, attempts, ms: Date.now() - started, lastResult };
}

async function runCase(Window, WebContentsView, disableThrottling) {
  const win = new Window({ show: false, width: 300, height: 200 });
  const view = new WebContentsView();
  try {
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 300, height: 200 });
    await withTimeout(view.webContents.loadURL(TARGET_URL), 3000, 'load probe fixture');
    if (win.isVisible()) throw new Error('Host unexpectedly visible before throttling change');
    if (disableThrottling) view.webContents.setBackgroundThrottling(false);
    await delay(500);
    win.show();
    const result = await captureRedFrame(view.webContents, 5000);
    if (result.red) return result;
    view.setBounds({ x: 0, y: 0, width: 290, height: 190 });
    return { ...result, afterResize: await captureRedFrame(view.webContents, 1500) };
  } finally {
    if (!view.webContents.isDestroyed()) view.webContents.close();
    if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = {
  id: '30-wcv-hidden-paint',
  name: 'WebContentsView renders after disabling throttling while hidden (Electron #52844)',
  needsElectron: true,
  timeoutMs: 50000,

  async run() {
    const { BaseWindow, BrowserWindow, WebContentsView } = require('electron');
    if (!BaseWindow || !WebContentsView) {
      return { ok: true, summary: 'Skipped: this Electron does not provide WebContentsView' };
    }
    const detail = {
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      platform: process.platform,
      arch: process.arch,
      cases: [],
    };
    for (const Window of [BaseWindow, BrowserWindow]) {
      for (const disableThrottling of [false, true]) {
        const result = await runCase(Window, WebContentsView, disableThrottling);
        detail.cases.push({ host: Window.name, disableThrottling, ...result });
      }
    }
    const passed = detail.cases.filter((result) => result.red).length;
    return {
      ok: passed === detail.cases.length,
      summary: `${passed}/${detail.cases.length} cases captured fixture pixels without resize`,
      detail,
    };
  },
};
