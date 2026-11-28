// 自证帧（Self-Describing Frame）假设验证探针 v2
// v1 真机结论（2026-11-21）：capturePage 输出几何 = DIP bounds × DPI（不含 zoom），
// 内容密度 = DPI × zoom —— ε 必须拆成 frameScale 与 contentScale 两个字段；
// capturePage(rect) 在 E11 BrowserView 上忽略 rect（返回全帧）；
// 点击回环 k=1（位图命中 ÷ frameScale = DIP 输入坐标）全部 zoom 下 0.5px 命中。
// v2 验证目标：
//   H1 尺度二分：frameScale 恒等于 DPI（跨 zoom 稳定）；contentScale = DPI × zoom
//      （图案像素 = 逻辑尺寸 × contentScale，误差 ≤2px）
//   H2 除法消元（修正版）：模板缩放比 = 两帧 contentScale 之比，误差 ≤1%
//   H3 rect 语义：capturePage(rect) 双坐标系候选（CSS/DIP）探测，记录行为
//   H4 多后端：CDP captureScreenshot ε 一致性（记录性）
//   H5 点击回环：位图命中 ÷ frameScale → DIP → sendInputEvent，落点误差 ≤2 CSS px
// 运行：npm run probe:self-frame （结果写入 tests/electron/self-describing-frame-results.json）
const { app, BrowserView, BrowserWindow, screen } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT_FILE = path.join(__dirname, 'self-describing-frame-results.json');
if (process.platform === 'linux') app.commandLine.appendSwitch('no-sandbox');
app.on('window-all-closed', () => {});
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'bao-self-frame-')));
const watchdog = setTimeout(() => { console.error('[self-frame] TIMEOUT'); app.exit(1); }, 120_000);

// 目标：130×77 CSS px 纯橙色块（130 在 1.25 倍下 = 162.5，故意制造分数像素取整）
const TARGET = { left: 240, top: 140, width: 130, height: 77 };
const FIXTURE = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#102033}
#target{position:absolute;left:${TARGET.left}px;top:${TARGET.top}px;width:${TARGET.width}px;height:${TARGET.height}px;background:#f59e0b}
</style><div id="target"></div>
<script>
window.addEventListener('click', e => { window.__lastClick = { x: e.clientX, y: e.clientY }; });
window.__click = () => window.__lastClick;
</script>`;

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function toRgba(bitmap) {
  const result = Buffer.alloc(bitmap.length);
  for (let i = 0; i < bitmap.length; i += 4) {
    result[i] = bitmap[i + 2]; result[i + 1] = bitmap[i + 1]; result[i + 2] = bitmap[i]; result[i + 3] = bitmap[i + 3];
  }
  return new Uint8Array(result);
}
function orangeBounds(image) {
  const { width, height } = image.getSize(); const pixels = toRgba(image.toBitmap());
  let left = width; let top = height; let right = -1; let bottom = -1;
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const i = (y * width + x) * 4;
    if (pixels[i] > 190 && pixels[i + 1] > 75 && pixels[i + 1] < 190 && pixels[i + 2] < 55) {
      left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
  }
  if (right < left) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}
function pngDims(buf) { return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }; }

app.whenReady().then(async () => {
  const results = { platform: process.platform, dpiScaleFactor: screen.getPrimaryDisplay().scaleFactor, scenarios: [], pass: false };
  const win = new BrowserWindow({ show: true, width: 1280, height: 720 });
  const view = new BrowserView({ webPreferences: { nodeIntegration: false, contextIsolation: true } });
  win.addBrowserView(view);
  const wc = view.webContents;
  await wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(FIXTURE)}`);
  await wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Page.enable');

  const settle = async (bounds, zoom) => {
    view.setBounds({ x: 0, y: 0, ...bounds }); wc.setZoomFactor(zoom);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await delay(30);
      const css = await wc.executeJavaScript('({width:innerWidth,height:innerHeight})');
      if (Math.abs(css.width - bounds.width / zoom) <= 2 && Math.abs(css.height - bounds.height / zoom) <= 2) return css;
    }
    throw new Error(`viewport did not settle: bounds=${JSON.stringify(bounds)} zoom=${zoom}`);
  };
  const captureFull = async () => {
    await delay(80);
    const image = await wc.capturePage();
    return { image, dims: image.getSize() };
  };
  const captureRect = async (rect) => {
    await delay(80);
    const image = await wc.capturePage(rect);
    return { image, dims: image.getSize() };
  };
  const captureCdp = async (cssRect, logicalBounds) => {
    // Electron 11 (CDP 1.3) 对 clip 参数校验不一：三种变体逐个尝试，全败退回全帧
    const variants = [
      { clip: { ...cssRect, scale: 1 }, label: 'clip+scale' },
      { clip: { x: cssRect.x, y: cssRect.y, width: cssRect.width, height: cssRect.height }, label: 'clip' },
      { label: 'full' },
    ];
    for (const v of variants) {
      try {
        const params = { format: 'png', ...(v.clip ? { clip: v.clip } : {}) };
        const shot = await wc.debugger.sendCommand('Page.captureScreenshot', params);
        const dims = pngDims(Buffer.from(shot.data, 'base64'));
        // clip 变体：ε = 位图宽 ÷ 请求 CSS 宽；full 变体：ε = 位图宽 ÷ 逻辑视口宽（与 H1 全帧等价）
        const denom = v.clip ? cssRect.width : logicalBounds.width;
        return { dims, variant: v.label, epsilon: dims.width / denom };
      } catch (error) {
        // 尝试下一个变体
      }
    }
    return { error: 'all captureScreenshot variants rejected' };
  };
  const clickAt = async (x, y) => {
    await wc.executeJavaScript('window.__lastClick = undefined');
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await delay(30);
      const got = await wc.executeJavaScript('window.__click()');
      if (got) return got;
    }
    return null;
  };

  const scenarios = [
    { name: 'zoom-1.0', bounds: { width: 1280, height: 720 }, zoom: 1 },
    { name: 'zoom-1.25', bounds: { width: 1280, height: 720 }, zoom: 1.25 },
    { name: 'zoom-1.5', bounds: { width: 1280, height: 720 }, zoom: 1.5 },
    { name: 'resize-960-zoom-1.25', bounds: { width: 960, height: 540 }, zoom: 1.25 },
  ];
  let reference = null; // zoom-1.0 的 ε 与目标像素宽，作除法消元的分母
  let allPass = true;

  for (const sc of scenarios) {
    const cssViewport = await settle(sc.bounds, sc.zoom);
    const full = await captureFull();
    // v2 尺度二分：frameScale = bitmap ÷ DIP bounds（输入映射用）；
    // contentScale = bitmap ÷ CSS 视口（模板缩放用）
    const epsilonFrame = full.dims.width / sc.bounds.width;
    const epsilonContent = full.dims.width / cssViewport.width;
    const cdp = await captureCdp(TARGET, sc.bounds);
    const box = orangeBounds(full.image);
    if (!box) throw new Error(`${sc.name}: target not found in full frame`);
    const patternPixelWidth = box.width;
    const patternFromEpsilon = TARGET.width * epsilonContent;
    const patternErrPx = Math.abs(patternPixelWidth - patternFromEpsilon);

    // H3 rect 语义探测：v1 实测 rect 被忽略，v2 用 CSS/DIP 两种候选坐标系复验，记录行为
    const rectCandidates = [
      { label: 'css', rect: { ...TARGET } },
      { label: 'dip', rect: { x: TARGET.left * sc.zoom, y: TARGET.top * sc.zoom, width: TARGET.width * sc.zoom, height: TARGET.height * sc.zoom } },
    ];
    let rectBehavior = null;
    for (const cand of rectCandidates) {
      const r = await captureRect(cand.rect);
      const expectedW = cand.rect.width * epsilonContent;
      const cropped = Math.abs(r.dims.width - expectedW) <= 3 && r.dims.width < full.dims.width;
      rectBehavior = { candidate: cand.label, dims: r.dims, expectedW: +expectedW.toFixed(1), cropped };
      if (cropped) break;
    }

    // H2 比率：与 zoom-1.0 参考帧做 contentScale 除法
    let ratioErrPct = null;
    if (reference) {
      const predictedRatio = epsilonContent / reference.epsilonContent;
      const measuredRatio = patternPixelWidth / reference.patternPixelWidth;
      ratioErrPct = Math.abs(predictedRatio - measuredRatio) / measuredRatio * 100;
    } else {
      reference = { epsilonContent, patternPixelWidth };
    }

    // H5 点击回环：位图命中点 ÷ frameScale → DIP 输入坐标（v1 实测 k=1）
    const bitmapHit = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const dipHit = { x: bitmapHit.x / epsilonFrame, y: bitmapHit.y / epsilonFrame };
    const expectedCss = { x: TARGET.left + TARGET.width / 2, y: TARGET.top + TARGET.height / 2 };
    let clickResult = null; let k = null; let clickErrPx = null;
    for (const candidate of [1, sc.zoom, 1 / sc.zoom]) {
      const landed = await clickAt(dipHit.x * candidate, dipHit.y * candidate);
      if (landed && Math.abs(landed.x - expectedCss.x) <= 2 && Math.abs(landed.y - expectedCss.y) <= 2) {
        k = candidate; clickResult = landed;
        clickErrPx = Math.hypot(landed.x - expectedCss.x, landed.y - expectedCss.y);
        break;
      }
    }
    if (!k) { allPass = false; clickErrPx = 'none-of-candidates'; }

    const row = {
      name: sc.name, zoom: sc.zoom, dpiScaleFactor: results.dpiScaleFactor,
      cssViewport,
      logicalSurface: sc.bounds,
      capturePageFull: full.dims,
      epsilonFrame: +epsilonFrame.toFixed(4),
      epsilonContent: +epsilonContent.toFixed(4),
      expectedContentFormula: +(results.dpiScaleFactor * sc.zoom).toFixed(4),
      rectBehavior,
      cdp: cdp.dims ? { variant: cdp.variant, bitmap: cdp.dims, epsilon: +cdp.epsilon.toFixed(4) } : { error: cdp.error },
      patternPixel: box, patternFromEpsilon: +patternFromEpsilon.toFixed(1), patternErrPx: +patternErrPx.toFixed(2),
      ratioErrPct: ratioErrPct === null ? null : +ratioErrPct.toFixed(2),
      clickK: k, clickLanded: clickResult, clickErrCssPx: clickErrPx,
    };
    results.scenarios.push(row);
    console.log(`[self-frame] ${sc.name}: frame=${row.epsilonFrame} content=${row.epsilonContent} formula=${row.expectedContentFormula} rect=${rectBehavior.candidate}/cropped=${rectBehavior.cropped} cdp=${cdp.dims ? row.cdp.epsilon + ' (' + cdp.variant + ')' : cdp.error} patternErr=${row.patternErrPx}px ratioErr=${row.ratioErrPct}% k=${row.clickK} clickErr=${row.clickErrCssPx}`);

    // 判定（v2）：frameScale==DPI、图案=逻辑×contentScale、比率≤1%、点击回环成立
    const frameOk = Math.abs(epsilonFrame - results.dpiScaleFactor) < 0.01;
    const patternOk = patternErrPx <= 2;
    const ratioOk = ratioErrPct === null || ratioErrPct <= 1;
    const contentFormula = Math.abs(epsilonContent - results.dpiScaleFactor * sc.zoom) < 0.02;
    if (!frameOk || !patternOk || !ratioOk || !k) allPass = false;
    console.log(`[self-frame]   frameScale==DPI=${frameOk} pattern=${patternOk}(err ${row.patternErrPx}px) ratio=${ratioOk} contentScale==DPI×zoom=${contentFormula} click=${!!k}`);
  }

  results.pass = allPass;
  fs.writeFileSync(OUT_FILE, JSON.stringify(results, null, 2));
  console.log(`[self-frame] RESULT=${allPass ? 'PASS' : 'FAIL'} written: ${OUT_FILE}`);
  clearTimeout(watchdog); win.destroy(); app.exit(allPass ? 0 : 1);
}).catch((error) => {
  clearTimeout(watchdog);
  try { fs.writeFileSync(OUT_FILE, JSON.stringify({ pass: false, fatal: String(error?.stack ?? error) }, null, 2)); } catch {}
  console.error('[self-frame] FAIL:', error?.stack ?? error); app.exit(1);
});
