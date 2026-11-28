// Child Electron process for probe 29-hxjy-dom.
//
// The `ppapi-flash-*` switches must be appended BEFORE app ready, which the
// probe host cannot do, so this runs in its own Electron process (same pattern
// as lib/flash-tear-off-child.cjs).
//
// It deliberately reproduces the *shipping app's* tab environment, because the
// question it answers is "why does the 87 app run 火线精英 while a bare
// BrowserWindow probe shows a black window":
//   - `persist:` partition (the app's tab session, i.e. the user's real cookies)
//   - BrowserView (the app's tab container), contextIsolation + plugins
//   - the production tab preload when a build is present
//
// Usage: electron hxjy-dom-child.cjs <projectRoot>
'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, BrowserView, session } = require('electron');

const root = process.argv[2] || process.cwd();

function emit(tag, value) {
  process.stdout.write('HXJY: ' + tag + ' ' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n');
}

function findFlash() {
  const candidates = [
    path.join(root, 'plugins', 'win64', 'pepflashplayer64.dll'),
    'D:\\electron-build-142\\flashprobe\\pepflashplayer64.dll',
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function findPreload() {
  const candidates = [
    path.join(root, 'release', 'webview-preload.cjs'),
    path.join(root, 'release', 'preload', 'webview-preload.js'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const flash = findFlash();
if (flash) {
  // Flash switches must be in place before app ready.
  app.commandLine.appendSwitch('allow-command-line-plugins');
  app.commandLine.appendSwitch('ppapi-flash-path', flash);
  app.commandLine.appendSwitch('ppapi-flash-version', '29.0.0.171');
  app.commandLine.appendSwitch(
    'register-pepper-plugins',
    flash + '#Shockwave Flash#Shockwave Flash 29.0 r0#29.0.0.171;application/x-shockwave-flash#swf#spl'
  );
}
emit('setup', { flash, preload: findPreload(), electron: process.versions.electron, chrome: process.versions.chrome });

const GAME_URL = process.env.PROBE_URL || 'https://news.4399.com/hxjy/';
const WAIT_GAME_MS = parseInt(process.env.PROBE_GAME_WAIT || '45000', 10);

const preload = findPreload();
const tabPrefs = {
  plugins: true,
  contextIsolation: true,
  webSecurity: true,
  backgroundThrottling: false,
};
if (preload) tabPrefs.preload = preload;

const INSPECT = `(function(){
  try {
    var out = {};
    out.href = location.href;
    out.activeXIn = ('ActiveXObject' in window);
    out.activeXType = typeof window.ActiveXObject;
    out.swfobjectType = typeof window.swfobject;
    try {
      var p = navigator.plugins['Shockwave Flash'];
      out.flashDesc = p ? p.description : null;
      out.flashFile = p ? p.filename : null;
    } catch (e) { out.flashErr = String(e); }
    var el = document.getElementById('testplayer1');
    out.hasTest1 = !!el;
    if (el) {
      out.test1Type = typeof el.checkflash;
      try { out.callResult = String(el.checkflash()); } catch (e) { out.callError = String(e); }
    }
    var player = document.getElementById('Player');
    out.playerOuterLen = player ? (player.outerHTML || '').length : -1;
    out.playerInnerLen = player ? (player.innerHTML || '').length : -1;
    out.playerData = player ? (player.getAttribute('data') || '') : '';
    out.embeds = document.embeds.length;
    var all = document.querySelectorAll('embed,object');
    out.allTags = [];
    for (var i = 0; i < all.length; i++) {
      out.allTags.push(all[i].tagName + '#' + (all[i].id || '') + ':' +
        (all[i].getAttribute('src') || all[i].getAttribute('data') || ''));
    }
    return JSON.stringify(out);
  } catch (e) { return 'ERR ' + String(e); }
})()`;

app.whenReady().then(async () => {
  const sess = session.fromPartition('persist:');
  try {
    sess.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.141 Safari/537.36'
    );
  } catch (e) { emit('ua-failed', String(e)); }

  const win = new BrowserWindow({ width: 1280, height: 860, show: true, webPreferences: { plugins: true } });
  const view = new BrowserView({ webPreferences: tabPrefs });
  win.setBrowserView(view);

  const gamePages = [];
  const consoleLog = [];

  function watch(wc, tag) {
    wc.on('console-message', (_e, _lvl, message, line, source) => {
      if (/重试了|checkflash|flashVersion/.test(String(message))) {
        consoleLog.push(tag + ' ' + message + ' @' + (source || '') + ':' + line);
      }
    });
    if (typeof wc.setWindowOpenHandler === 'function') {
      wc.setWindowOpenHandler(({ url }) => {
        emit('window-open', url);
        // A popup cannot be inspected through BrowserView, but it must still
        // get plugins:true — otherwise the game page has no Flash at all.
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 1280,
            height: 860,
            show: false,
            webPreferences: { plugins: true, contextIsolation: true, backgroundThrottling: false },
          },
        };
      });
    }
    wc.on('did-create-window', (child) => {
      const cwc = child.webContents;
      gamePages.push(cwc);
      emit('game-window', cwc.getURL());
      watch(cwc, 'game');
    });
  }

  watch(view.webContents, 'tab');
  emit('loading', GAME_URL);
  view.webContents.loadURL(GAME_URL).catch((e) => emit('load-failed', String(e)));

  // Wait for a popup game window (or fall back to the tab itself). 4399 only
  // opens it on interaction, so nudge a play link once if nothing happened.
  const started = Date.now();
  let clicked = false;
  while (Date.now() - started < 90000) {
    if (gamePages.length > 0) break;
    if (!clicked && Date.now() - started > 12000) {
      clicked = true;
      try {
        const clickedHref = await view.webContents.executeJavaScript(
          `(function(){
             var a = document.querySelector('a[href*="play-sid"], a[href*="/yxhxjy/"], .play-btn, .start-game');
             if (a) { a.click(); return a.href || a.className || 'clicked'; }
             return 'none';
           })()`, true);
        emit('nudge', String(clickedHref));
      } catch (e) { emit('nudge-failed', String(e)); }
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const target = gamePages[0] || view.webContents;
  emit('target', target.getURL());

  // Give Flash time to boot (mirrors the probe: 6 retries x 100 ms is ~0.6 s,
  // but the loader/JS handshake needs a few seconds in a cold profile).
  await new Promise((r) => setTimeout(r, WAIT_GAME_MS));

  try {
    const result = await target.executeJavaScript(INSPECT, true);
    emit('inspect', result);
  } catch (e) {
    emit('inspect-failed', String(e));
  }

  emit('console', consoleLog.slice(0, 12));
  emit('retries', consoleLog.filter((l) => l.includes('重试了')).length);
  process.stdout.write('PROBE_RESULT: ' + JSON.stringify({ done: true }) + '\n');
  app.exit(0);
}).catch((e) => {
  emit('fatal', String(e));
  app.exit(1);
});

setTimeout(() => {
  emit('watchdog', 'timeout');
  app.exit(4);
}, 180000);
