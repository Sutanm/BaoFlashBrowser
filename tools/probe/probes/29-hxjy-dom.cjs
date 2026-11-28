// Probe 29 · 火线精英（news.4399.com/hxjy）Flash 初始化环境对照
//
// 背景：裸 BrowserWindow 探针在 87 / 140 / 142 上跑火线精英都是黑屏，
// 站点 flashopen2.js 的 `#testplayer1.checkflash()` 轮询失败 6 次后静默放弃。
// 但主项目 87 上这个游戏是可以进的，说明差异在「环境」而不在版本。
//
// 本探针 spawn 独立 Electron 子进程，用**生产 tab 环境**（persist: 分区 +
// BrowserView + 生产 preload）复现同一页面，输出判据：
//   - `ActiveXObject` 是否存在（决定 flashopen2.js 走哪个分支）
//   - `#testplayer1` 是否被创建、`checkflash()` 是否可调用
//   - `#Player` 是否被 4399 微端 SDK 填充
//   - 页面重试次数（0 = 初始化成功）
//
// `ppapi-flash-*` 必须在 app ready 前设置，故走子进程（同 47-flash-tear-off）。
'use strict';

const path = require('path');
const { spawn } = require('child_process');
const { waitFor } = require('../lib/timeout.cjs');

module.exports = {
  id: '29-hxjy-dom',
  name: '火线精英 Flash 初始化环境（persist: + BrowserView）',
  needsElectron: true,
  timeoutMs: 170_000,

  async run(ctx) {
    const childPath = path.join(__dirname, '..', 'lib', 'hxjy-dom-child.cjs');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    const child = spawn(process.execPath, [childPath, ctx.root], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });

    try {
      await waitFor(() => stdout.includes('PROBE_RESULT:'), {
        timeoutMs: 150_000,
        intervalMs: 250,
        label: 'hxjy child result',
      });
    } catch (error) {
      return {
        ok: false,
        summary: 'hxjy child did not report a result',
        detail: { error: error.message, stderr: stderr.slice(-2000), stdout: stdout.slice(-2000) },
      };
    }

    const line = stdout.split('\n').find((l) => l.startsWith('HXJY: inspect ')) || '';
    let inspect = null;
    try { inspect = JSON.parse(line.replace('HXJY: inspect ', '')); } catch { /* keep null */ }

    const retriesLine = stdout.split('\n').find((l) => l.startsWith('HXJY: retries ')) || '';
    const retries = parseInt(retriesLine.replace('HXJY: retries ', ''), 10);

    const ok = Boolean(inspect) && inspect.hasTest1 === true && retries === 0;
    const summary = inspect
      ? `testplayer1=${inspect.hasTest1} checkflash=${inspect.test1Type || '-'} Player=${inspect.playerInnerLen} retries=${Number.isNaN(retries) ? '?' : retries}`
      : 'no inspect payload';

    return {
      ok,
      summary,
      detail: { inspect, retries, console: stdout.split('\n').filter((l) => l.startsWith('HXJY: console ')) },
    };
  },
};
