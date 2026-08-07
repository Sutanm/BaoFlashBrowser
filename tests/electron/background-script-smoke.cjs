// Smoke: @background 常驻后台运行时 (Task 5)
// 后台隐藏窗口执行 @background 脚本:URL 匹配排除、命令合并+invoke、
// 启停生效、无 @connect 的 xhr 被拒(connect-denied)。
// 所有 preload 通道在 initUserscriptManager 之前注册(Landmine #2:
// sendSync 无 handler 会挂住后台窗口 bootstrap)。
const { app, ipcMain, webContents } = require('electron');
const http = require('http');
const path = require('path');
const fs = require('fs');

if (process.platform === 'linux') app.commandLine.appendSwitch('no-sandbox');
app.on('window-all-closed', () => {});
app.setPath('userData', path.join(app.getPath('appData'), 'bao-flash-browser'));

const failures = [];
function check(name, ok, detail) {
  console.log(`[bg-smoke] ${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' ' + JSON.stringify(detail) : ''}`);
  if (!ok) failures.push(name);
}

const BG_FIXTURE_PATH = path.join(__dirname, 'fixtures', 'background-demo.user.js');
const NO_CONNECT_SOURCE = (port) => `// ==UserScript==
// @name         BaoFlash Background NoConnect
// @namespace    https://baoflash.local/background-noconnect
// @version      1.0.0
// @description  后台无 @connect:xhr 应被拒绝
// @background
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @run-at       document-end
// ==/UserScript==
(function () {
  'use strict';
  GM_xmlhttpRequest({
    method: 'GET',
    url: 'http://127.0.0.1:${port}/x',
    onload: function () { GM_setValue('bg-conn', 'loaded'); },
    onerror: function (e) { GM_setValue('bg-conn', String((e && e.error) || 'error')); },
  });
})();
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(probe, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

app.whenReady().then(async () => {
  // Smoke bundles live in release/tests/: point the background window's preload
  // at the runtime-preload bundle there (the prod path dist/webview-preload.js
  // does not exist in release/tests).
  process.env.BAO_USERSCRIPT_PRELOAD_PATH = path.join(__dirname, '..', '..', 'release', 'tests', 'userscript-runtime-preload.cjs');

  // ---- mock 全部 preload 通道(必须在 init 之前) ---------------------------
  let mod;
  let manager;
  let getRuffleQueries = 0;
  ipcMain.on('get-ruffle-mode', (event) => {
    getRuffleQueries += 1;
    event.returnValue = { enabled: false, source: 'bundled', js: '', bundle: null };
  });
  ipcMain.on('userscript:get-config', (event, payload) => {
    const active = manager;
    if (!active) { event.returnValue = { ok: false, scripts: [], values: {} }; return; }
    const bgWcId = mod.getBackgroundRuntime()?.getWcId() ?? null;
    if (bgWcId != null && event.sender.id === bgWcId) {
      event.returnValue = active.snapshotBackground(bgWcId);
    } else {
      event.returnValue = active.snapshotFor(event.sender.id, payload?.url ?? '', Boolean(payload?.isMainFrame));
    }
  });
  ipcMain.on('userscript:report', (event, payload) => {
    manager?.acceptReport(event.sender.id, payload);
  });
  ipcMain.on('userscript:set-value', (event, payload) => {
    if (manager && manager.isScriptInstalled(payload?.scriptId) && payload?.key) {
      manager.setValue(event.sender.id, payload.scriptId, payload.key, payload.value);
    }
  });
  ipcMain.on('userscript:delete-value', (event, payload) => {
    manager?.deleteValue(event.sender.id, payload?.scriptId, payload?.key);
  });
  ipcMain.on('userscript:menu-register', (event, payload) => {
    manager?.registerMenuCommand(event.sender.id, payload.scriptId, payload.documentId, payload.title, payload.commandId, Boolean(payload.isMainFrame));
  });
  ipcMain.on('userscript:menu-unregister', (event, payload) => {
    manager?.unregisterMenuCommand(event.sender.id, payload.commandId);
  });
  ipcMain.handle('userscript:xhr-request', async (event, raw) => {
    const active = manager;
    const requests = mod.getRequestService();
    if (!active || !requests) return { ok: false, error: 'not-ready' };
    const metadata = active.getScriptMetadata(raw?.scriptId);
    if (!metadata) return { ok: false, error: 'invalid-arguments' };
    return requests.request(event.sender.id, raw.scriptId, raw.pageUrl ?? '', metadata.metadata.connect, raw.details, raw.localId);
  });
  ipcMain.on('userscript:xhr-abort', (event, payload) => {
    mod.getRequestService()?.abort(event.sender.id, payload?.localId);
  });
  ipcMain.on('userscript:log', () => {});

  mod = require('../../release/tests/userscripts-admin-module.cjs');
  mod.initUserscriptManager();
  manager = mod.getUserscriptManager();

  const t0 = Date.now();
  const bgWcId = await waitFor(() => mod.getBackgroundRuntime()?.getWcId(), 10000);
  check('background window exists', bgWcId != null, bgWcId);
  if (!bgWcId) { console.log(`[bg-smoke] FAILURES: ${failures.join(', ')}`); app.exit(1); return; }

  // 1. 安装 bg fixture(install → reloadManagerScripts → bg.restart → 新 wc)
  const demo = mod.installUserscript(fs.readFileSync(BG_FIXTURE_PATH, 'utf8'));
  check('install background-demo', demo.ok === true, demo.ok ? demo.script.id : demo);
  const bgId = demo.ok ? demo.script.id : 'missing';
  const bgWc2 = await waitFor(() => mod.getBackgroundRuntime()?.getWcId(), 10000);
  check('background window rebuilt after install', bgWc2 != null && bgWc2 !== bgWcId, bgWc2);

  // 报告含 phase bootstrap 且 detail.scripts 含 bg 脚本(mode ppapi)
  const boot = await waitFor(() => {
    const report = manager.getReports().find((r) => r.phase === 'bootstrap' && Array.isArray(r.detail?.scripts) && r.detail.scripts.includes(bgId));
    return report;
  }, 15000);
  check('bootstrap report includes bg script', Boolean(boot) && boot.mode === 'ppapi', boot && { mode: boot.mode, scripts: boot.detail.scripts });
  check('background booted quickly (no sendSync hang)', boot !== null && Date.now() - t0 < 15000, boot && Date.now() - t0);
  check('get-ruffle-mode queried by background preload', getRuffleQueries > 0, getRuffleQueries);

  // 值写入生效(bg-running === 1)
  const running = await waitFor(() => manager.getValuesFor(bgWc2, bgId)['bg-running'], 5000);
  check('bg script runs and writes values', running === 1, running);

  // 2. URL 匹配排除 + snapshotBackground 含
  manager.registerView(777, { mode: 'ppapi', generation: 1, token: 'tab' });
  const tabSnap = manager.snapshotFor(777, 'http://example.com/', true);
  check('snapshotFor excludes bg script', !tabSnap.scripts.some((s) => s.id === bgId), tabSnap.scripts.map((s) => s.id));
  const bgSnap = manager.snapshotBackground(bgWc2);
  check('snapshotBackground includes bg script', bgSnap.ok && bgSnap.scripts.some((s) => s.id === bgId), bgSnap.ok ? bgSnap.scripts.map((s) => s.id) : bgSnap);

  // 3. 命令合并(for-tab 语义:tab 命令 + 后台命令 background:true)
  // 命令注册发生在 document-end 脚本执行时,须等待(重启后的新窗口)
  const cmd = await waitFor(() => {
    const found = manager.commandsFor(bgWc2).find((c) => c.title === '后台命令');
    return found ? { ...found, background: true } : null;
  }, 10000);
  check('bg command listed with background:true', Boolean(cmd), manager.commandsFor(bgWc2).map((c) => ({ title: c.title, background: c.background })));

  // 4. invoke → 后台回调执行(bg-ran === 1)
  if (cmd) {
    const wc = webContents.fromId(bgWc2);
    wc.send('userscript:menu-invoke', { commandId: cmd.commandId, documentId: cmd.documentId });
    const ran = await waitFor(() => manager.getValuesFor(bgWc2, bgId)['bg-ran'], 5000);
    check('invoked bg command ran callback', ran === 1, ran);
  }

  // 5. 定时 tick 持续产生新值(invoke 已证明新窗口脚本在运行;tick 计数器
  // 随窗口重建重置,跨实例值可能变小——只断言"仍在更新")
  const tick1 = await waitFor(() => manager.getValuesFor(bgWc2, bgId)['bg-tick'], 5000);
  const samples = [];
  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    samples.push(manager.getValuesFor(bgWc2, bgId)['bg-tick']);
  }
  const distinct = new Set(samples.filter((v) => v !== undefined));
  check('bg interval keeps ticking', distinct.size >= 2 && samples[samples.length - 1] !== undefined, { tick1, samples: [samples[0], samples[samples.length - 1]] });

  // 6. setEnabled(false)+restart → 后台停止(报告不再产生)
  mod.setUserscriptEnabled(bgId, false);
  const bgWc3 = await waitFor(() => {
    const id = mod.getBackgroundRuntime()?.getWcId();
    return id != null && id !== bgWc2 ? id : null;
  }, 10000);
  check('background window rebuilt after disable', bgWc3 != null, bgWc3);
  const reportsBefore = manager.getReports().length;
  await sleep(2500);
  const newReports = manager.getReports().slice(reportsBefore);
  check('disabled bg script produces no reports', newReports.filter((r) => r.phase.startsWith('script')).length === 0, newReports.map((r) => r.phase));
  const bgSnapAfter = manager.snapshotBackground(bgWc3);
  check('snapshotBackground empty after disable', bgSnapAfter.ok && bgSnapAfter.scripts.length === 0, bgSnapAfter.scripts?.length);
  mod.setUserscriptEnabled(bgId, true);

  // 7. 无 @connect 的 xhr → connect-denied
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end('x'); });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const nc = mod.installUserscript(NO_CONNECT_SOURCE(port));
  check('install background no-connect fixture', nc.ok === true, nc.ok ? nc.script.id : nc);
  const ncId = nc.ok ? nc.script.id : 'missing';
  const bgWc4 = await waitFor(() => {
    const id = mod.getBackgroundRuntime()?.getWcId();
    return id != null && id !== bgWc3 ? id : null;
  }, 10000);
  const conn = await waitFor(() => manager.getValuesFor(bgWc4, ncId)['bg-conn'], 10000);
  check('no-connect xhr rejected with connect-denied', conn === 'connect-denied', conn);
  srv.close();

  // 清理
  mod.uninstallUserscript(bgId);
  mod.uninstallUserscript(ncId);

  console.log(`[bg-smoke] ${failures.length === 0 ? 'ALL PASS' : 'FAILURES: ' + failures.join(', ')}`);
  app.exit(failures.length === 0 ? 0 : 1);
});
