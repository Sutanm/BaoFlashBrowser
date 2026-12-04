# Peer survey: how four open-source Electron browsers do window chrome, content containers, drag and DevTools

Scope: whether any mature open-source Electron browser actually ships **WCO (Windows Controls Overlay) + docked DevTools**, and how each avoids the problems our project (BaoFlashBrowserNext, Electron 39.8.10, `titleBarStyle:'hidden'` + `titleBarOverlay` + one `WebContentsView` per tab, native PPAPI Flash) solved with custom kernel patches.

## Provenance

All four clones are **shallow single-commit snapshots** (`git rev-parse --is-shallow-repository` → `true`, `git rev-list --count HEAD` → `1`), so per-file `git blame` / history depth is unavailable. Commit date is the real upstream tip date and is the only usable activity signal.

| Repo | HEAD SHA | Tip commit date | Electron (package.json) | Clone dir mtime |
|---|---|---|---|---|
| wexond/browser-base | `d0c46a74d747ea45b6c701d188db1da0c3e18f40` | 2023-06-04 | `13.1.4` | 2026-12-01 23:34 |
| Jelmerro/Vieb | `10c639a0511d3ed3db515fc40174bb4d077cf487` | 2026-11-26 | `45.5.0` | 2026-12-01 23:34 |
| hulufei/electron-as-browser | `518972130fcc52800333c491abc6e200238bdbbf` | 2024-01-09 | `^18.3.7` | 2026-12-01 23:34 |
| EchoHS/GeekezBrowser | `01f980fd40911d41f04d1c70fd9ecb63d5b68b63` | 2026-11-01 | `^45.2.1` | 2026-12-01 23:34 |

Survey date: 2026-12-01. `.git` directory timestamps are clone times, not authored times.

**Activity caveats that change how much weight to give each design:**
- **browser-base is abandoned** (last commit 2023-06-04, Electron 13 — three years stale, predates `WebContentsView` entirely). Its patterns are historically instructive but architecturally obsolete.
- **electron-as-browser is effectively a small, semi-abandoned library** (2024-01-09, Electron 18, `BrowserView` ERA; 1 file of 453 lines is the whole product). Not a shipping browser.
- **Vieb is very much alive** (2026-11-26) and is the highest-signal peer for DevTools design.
- **GeekezBrowser is alive** (2026-11-01) but is a *fingerprint/anti-detect shell*, not a real tabbed browser — see §4.

## Comparison table

| Repo | Window chrome | Content container | Drag | DevTools |
|---|---|---|---|---|
| **wexond/browser-base** | `frame:false` + `titleBarStyle:'hiddenInset'`, **no WCO ever**; custom React `WindowsControls` (min/max/close drawn in HTML, IPC to main) | `BrowserView` per tab, `addBrowserView`/`removeBrowserView` on tab switch, `setBounds` from measured toolbar height | `-webkit-app-region: drag` on titlebar `:before` pseudo-element; plus a `fixDragging()` bounds-nudge "hack" | `openDevTools({mode:'detach'})` everywhere; **every** DevTools call in the repo is `detach` |
| **Vieb** | `frame: argWindowFrame` (default **false**), opt-in native frame via `--window-frame`; **no WCO**; **no custom min/max/close buttons at all** | `<webview>` tags in the renderer (no `BrowserView`/`WebContentsView`), absolutely positioned by CSS from `getBoundingClientRect()`; suspended tabs are replaced by `<div>` placeholders | Extensive, conditional `-webkit-app-region: drag` gated on "which mouse features are disabled"; user-configurable via CSS | **Best-in-class**: DevTools as a real tab/view via `setDevToolsWebContents` + `openDevTools()`; `devtoolsposition` setting = `window`/`split`/`vsplit`/`tab`; main-process DevTools forced `undocked` via Preferences file |
| **electron-as-browser** | No custom options at all — `new BrowserWindow({...winOptions, width, height})`, caller-supplied; example passes **nothing**, so it gets the **native frame** | `BrowserView` per tab + a dedicated control-panel `BrowserView` at the top; `setBounds` + `setAutoResize` | none (native frame is the drag handle); no drag-region CSS anywhere | `openDevTools({mode:'detach'})` only, gated on `options.debug` |
| **GeekezBrowser** | **Only repo that uses WCO**: `titleBarOverlay:{color,symbolColor,height:35}` on all non-darwin; darwin branch swaps to `titleBarStyle:'hiddenInset'` (+ `vibrancy` on macOS ≥ 26), no WCO | **No container at all** — launched profiles are `puppeteer.launch({headless:false, executablePath: chromePath})` external processes; the app's own window is a single normal renderer | `-webkit-app-region: drag` on `.header`, `no-drag` on interactive children; body has 40px top padding for the overlay | none — no `openDevTools` call in the repo; debugging is a `--remote-debugging-port` passed to the spawned Chrome |

---

## 1. wexond/browser-base

**Commit** `d0c46a74d747ea45b6c701d188db1da0c3e18f40`, 2023-06-04, Electron 13.1.4. **Abandoned — treat as historical reference only.**

### 1.1 Window creation
`src/main/windows/app.ts:19-42`:

```ts
this.win = new BrowserWindow({
  frame: false,
  minWidth: 400,
  minHeight: 450,
  width: 900,
  height: 700,
  titleBarStyle: 'hiddenInset',
  backgroundColor: '#ffffff',
```

- `frame: false` — fully frameless. There is **no OS branch at all**: the same options are used on Windows, macOS and Linux. `titleBarStyle:'hiddenInset'` is macOS-only in effect and dead weight elsewhere.
- **No `titleBarOverlay` anywhere in the repo** (verified by repo-wide grep for `titleBarOverlay` → zero matches). **No `transparent`, no `useContentSize`** (the only `transparent` hits are a `Button` prop in `src/renderer/views/credentials/...` and settings dialogs — not window options).
- Platform branching exists only for *layout padding*: `src/renderer/views/app/components/Titlebar/style.ts:39` reserves 78px on the left for the macOS traffic lights: `padding-left: ${platform() === 'darwin' && !isFullscreen ? 78 : 4}px;`

### 1.2 Window controls
Custom HTML buttons — the `react-windows-controls` package (a devDependency, `package.json`: `"react-windows-controls": "1.1.1"`), rendered only on non-darwin. `src/renderer/views/app/components/Titlebar/index.tsx:44-64`:

```tsx
{platform() !== 'darwin' && (
  store.isFullscreen
    ? <FullscreenExitButton ... />
    : <WindowsControls
      style={{ height: ..., WebkitAppRegion: 'no-drag', marginLeft: 8 }}
      onClose={onCloseClick} onMinimize={onMinimizeClick} onMaximize={onMaximizeClick}
```

Handlers are plain IPC (`Titlebar/index.tsx:15-21`) into `src/main/services/messaging.ts:29-43`:

```ts
ipcMain.on(`window-toggle-maximize-${id}`, () => { ... maximize/unmaximize ... });
ipcMain.on(`window-minimize-${id}`, () => { appWindow.win.minimize(); });
ipcMain.on(`window-close-${id}`, () => { appWindow.win.close(); });
```

A hand-rolled constant reserves the button width: `src/constants/design.ts:24` `export const WINDOWS_BUTTON_WIDTH = 45;` — directly comparable to the WCO `height:35` in Geekez, and note it is a hard-coded integer that will not track DPI or OS theme.

### 1.3 Content container
`BrowserView`, one per tab, created in `src/main/view.ts:59-73`, including `plugins: true` (their Flash hook — same era as our PPAPI need) and `setAutoResize({width:true,height:true,horizontal:false,vertical:false})` at `view.ts:282-287`.

Bounds are **measured from the live DOM**, not hard-coded — this is the interesting part. `src/main/view-manager.ts:203-226`:

```ts
const { width, height } = this.window.win.getContentBounds();

const toolbarContentHeight = await this.window.win.webContents
  .executeJavaScript(`
  document.getElementById('app').offsetHeight
`);

const newBounds = {
  x: 0,
  y: this.fullscreen ? 0 : toolbarContentHeight,
  width,
  height: this.fullscreen ? height : height - toolbarContentHeight,
};

if (newBounds !== view.bounds) {
  view.browserView.setBounds(newBounds);
  view.bounds = newBounds;
}
```

(Note the reference-comparison bug at `:222`: `newBounds !== view.bounds` compares two distinct object literals, so it is always `true` — the guard is dead and `setBounds` runs on every call. Not our concern, but it means the "only push when changed" optimization never worked.)

The toolbar height is re-measured reactively via a `ResizeObserver` injected into the renderer (`view-manager.ts:228-245`), which sends `resize-height` back over `ipc-message`. `fixBounds()` is then also called from `resize`, `maximize`, `restore`, `unmaximize`, `enter-full-screen`, `leave-full-screen` (`app.ts:94-112,168-176`).
Inactive tabs are **removed from the window**, not offset offscreen: `view-manager.ts:178-182` `removeBrowserView(selected.browserView)` then `addBrowserView(view.browserView)` — one attached view at a time. Note the Linux-specific workaround in `app.ts:94-101`: on Linux it re-runs `select(...)` instead of `fixBounds()`, i.e. remove/re-add, because bounds alone did not repaint correctly.

### 1.4 Window dragging
CSS app-region on a pseudo-element layer. `src/renderer/views/app/components/Titlebar/style.ts:17-25,41-43`:

```css
&:before { position:absolute; z-index:0; top:4px; left:4px; right:4px; bottom:0; content:''; }
...
&:before { -webkit-app-region: ${isFullscreen ? 'no-drag' : 'drag'}; }
```

Every interactive child opts out with `no-drag` (`Tab/style.ts:102`, `TabGroup/style.ts:20`, `NavigationButtons/style.ts:5`, `AddressBarContainer/style.ts:23`, dialogs, etc.). There is also a nice trick where *disabled* toolbar buttons become drag surface: `ToolbarButton/style.ts:62` `-webkit-app-region: ${disabled ? 'drag' : 'no-drag'};`

**DPI / drag workaround — explicit.** `src/main/windows/app.ts:210-216`:

```ts
public fixDragging() {
  const bounds = this.win.getBounds();
  this.win.setBounds({ height: bounds.height + 1 });
  this.win.setBounds(bounds);
}
```

This is the classic "force the window manager to re-evaluate the drag region / hit-test by resizing ±1px" hack. Its IPC channel survives (`messaging.ts:45-47`) but **all renderer call sites are commented out** — `Titlebar` no longer calls it, `dialogs/dialog.ts:182` `// this.appWindow.fixDragging();`, and `AddressBar/index.tsx:34` and `:116` are both commented. So the hack was written, used, and then disabled without removal. Inference: the team hit a drag/hit-test bug that the nudge only partly fixed.

### 1.5 DevTools
**Every** DevTools open in the repo passes `mode:'detach'` — there is no docked-DevTools path at all:

- `app.ts:159` `// this.webContents.openDevTools({ mode: 'detach' });` (commented out), `:162` live in dev
- `services/dialogs-service.ts:129` `browserView.webContents.openDevTools({ mode: 'detach' });`
- `menus/main.ts:301`, `extension-service-handler.ts:23` — same
- `sessions-service.ts:58` `context.extensions[id].backgroundPage.webContents.openDevTools();` — the one call with no `mode`, on an invisible background page
- `renderer/views/extension-popup/index.ts:72` `webview.openDevTools();` — also no `mode`

No `setDevToolsWebContents`, no custom DevTools window. No comment explains the `detach` choice; it appears to be a blanket policy rather than a documented decision. This is precisely the escape hatch for the Electron "WCO forces DevTools to undocked" behavior we patched: browser-base never docks DevTools, so `inspectable_web_contents.cc` never has to be argued with.

### 1.6 Other bug workarounds
Beyond `fixDragging()`, the repo has no comments matching `workaround|hack|DPI|scaleFactor|throttl|flicker|repaint|hit test`. Blank/white handling is just `backgroundColor:'#ffffff'` on the window. Rebinding of view bounds on Linux (§1.3) is the only platform-conditional repair.

---

## 2. Jelmerro/Vieb

**Commit** `10c639a0511d3ed3db515fc40174bb4d077cf487`, 2026-11-26, Electron 45.5.0. **Live, actively released — highest-signal peer here.**

### 2.1 Window creation
`app/index.js:978-995`:

```js
const windowData = {
    "closable": false,
    "frame": argWindowFrame,
    "height": 600,
    "show": argDebugMode,
    "title": app.getName(),
    "webPreferences": {
        "contextIsolation": false,
        "preload": joinPath(__dirname, "renderer/index.js"),
        "sandbox": false,
        "webviewTag": true
    },
    "width": 800
}
...
mainWindow = new BrowserWindow(windowData)
```

- `frame: argWindowFrame`, default **false**. `--window-frame` / `VIEB_WINDOW_FRAME` opts *into* the native frame. `app/index.js:171`: `--window-frame=<val>    bool (false): Show the native frame around the window.` So the **default is frameless with zero custom window buttons** — a deliberately keyboard-only, "window-manager-agnostic" stance.
- **No `titleBarOverlay` in the repo** (grep: zero matches). **No `transparent`, no `useContentSize`** (grep: zero). **No OS branch** on the main window: one config object for all three platforms.
- `webPreferences.webviewTag: true` at `:988` — the whole architecture depends on the `<webview>` tag.
- `"closable": false` at `:979` reinforces the same stance: even the native close affordance is disabled, and `mainWindow.on("close", e => { e.preventDefault(); ... })` at `:1002-1005` turns the OS close into an IPC message that the renderer maps to `<A-F4>` → `quitall()`.
- Sub-windows are separately frameless: login `:1099` `"frame": false`, notification `:1178` `"frame": false`, plus `displayWindow`/`promptWindow` in the same style.
- Min size is DPI-guarded by hand: `:997-999` `mainWindow.setMinimumSize(Math.floor(Math.min(minWindowSize / argInterfaceScale, minWindowSize)), ...)`, where interface scale is applied via `app.commandLine.appendSwitch("force-device-scale-factor", ...)` at `:415-418`. That is a DPI **scale-injection** mechanism, not a resize-band fix.

### 2.2 Window controls
**Vieb draws no min/max/close buttons whatsoever.** Repo-wide grep for `minimize|window-min|close-button|maximize` in renderer CSS/JS returns only settings names (`windowmaximize`), state save/restore, and `mainWindow.isMinimized()` on second-instance. Closing is a keyboard mapping: `app/renderer/input.js:2848` routes the main-process `window-close` IPC to `<A-F4>` → `quitall()`. Dragging comes from CSS (below). There is no IPC min/max/close loop to audit.

### 2.3 Content container
**`<webview>` tags**, not `BrowserView`/`WebContentsView` (repo-wide grep for `WebContentsView` → zero). Created in `app/renderer/tabs.js:1169` inside `unsuspendPage`, with `:1192` `webview.setAttribute("partition", `persist:${sessionName}`)` and `:1176-1183`:

```js
let prefs = "spellcheck=true,transparent=true,backgroundColor=#33333300,"
...
webview.setAttribute("allowpopups", "true")
webview.setAttribute("webpreferences", prefs)
```

Bounds are computed from live DOM `getBoundingClientRect()` and pushed as **inline CSS** — there is no main-process `setBounds` at all, because webviews are DOM nodes. `app/renderer/pagelayout.js:107-121`:

```js
const containerPos = pagelayout.getBoundingClientRect()
...
page.style.left = `${Math.round(dimensions.x - containerPos.x)}px`
page.style.top  = `${Math.round(dimensions.y - containerPos.y)}px`
page.style.width  = `${Math.round(dimensions.width)}px`
page.style.height = `${Math.round(dimensions.height)}px`
```

Note the explicit `Math.round` on every coordinate — integral-pixel snapping to avoid subpixel seams, which is the DOM-side analogue of our DPI rounding concerns.

**Hiding inactive tabs — this is a genuinely different design.** There is no offscreen/`setVisible`/destroy dance. `app/colors/default.css:209-211`:

```css
.webview {position: absolute;pointer-events: none;z-index: -1;}
...
#page-container, #current-page, .visible-page {z-index: 0;display: flex; ...}
```

so non-visible pages are pushed behind (`z-index:-1`) and made inert (`pointer-events:none`); visibility is a class toggle (`pagelayout.js:130-142` sets `.visible-page`, and for non-visible real pages syncs their geometry to the container). Suspended tabs go further: `tabs.js:169-205` `suspendTab` calls `page.closeDevTools()` (`:177`), then **`page.replaceWith(placeholder)`** (`:197`) swapping the `<webview>` for a `<div>` with the attributes replayed; `tabs.js:183-184` `placeholder.classList.add("webview")`. Unsuspending rebuilds a fresh `<webview>` (`:1169`). So "hide" is really "demote to a div placeholder", and destroy is explicit.

### 2.4 Window dragging
The most elaborate drag-region system of the four. `app/colors/default.css:282-295` contains ~14 conditional selectors of the shape:

```css
#app.mousedisabled-drag:not(.mouse-modeselector) #mode-container {-webkit-app-region: drag;}
#app.mousedisabled-drag:not(.mouse-url) #url {-webkit-app-region: drag;}
#app.mousedisabled-drag:not(.mouse-switchtab):not(.mouse-newtab):not(.mouse-closetab):not(.mouse-scrolltabs) #tabs {-webkit-app-region: drag;}
#app[current-mode=insert].mousedisabled-drag:not(.mouse-pageininsert) .webview, ... {-webkit-app-region: drag;}
```

toggled from `app/renderer/settings.js:1817-1827`:

```js
for (const mouseSetting of mouseFeatures) { document.body.classList.add/remove(`mouse-${mouseSetting}`) }
document.body.classList.toggle("mousedisabled-drag",
    allSettings.mousedisabledbehavior === "drag")
```

and `#logo` is always draggable (`default.css:176`). The mechanism is documented at length in `app/pages/help.html:1053-1062`, including the explicit statement that the whole *page* becomes a drag region in insert mode and that any selector can be overridden by a colorscheme: *"To undo a drag region use 'no-drag' as the value in CSS."*

**Comment relevance to our hidden-view bug:** Vieb's answer to "a page must not keep contributing drag/bad hit-testing" is to keep drag regions in CSS and pointer-events off for hidden pages — but note this is a `<webview>` (same renderer, real DOM layout). Our bug class (a *hidden `WebContentsView`* still contributing `-webkit-app-region` drag rects) **cannot arise** here because Vieb never detaches views from the compositor; it demotes them to divs. That is a design escape, not a fix. No comment mentions DPI rounding or hit-testing for drag regions.

### 2.5 DevTools — the standout design
Vieb is the only peer that makes DevTools a **first-class, dockable view** instead of always detaching.

Position is a setting with four values. `app/renderer/settings.js:118-119` and `:461`:

```js
/** @type {"window"|"split"|"vsplit"|"tab"} */
"devtoolsposition": "window",
...
"devtoolsposition": ["window", "split", "vsplit", "tab"],
```

Dispatch in `app/renderer/command.js:1107-1142`:

```js
const openDevTools = async(src, userPosition = null, trailingArgs = null) => {
    const position = userPosition || getSetting("devtoolsposition")
    const {add} = require("./pagelayout"); const {addTab} = require("./tabs")
    if (position === "window") { currentPage()?.openDevTools() }
    else if (position === "tab")     { await addTab({"devtools": true, src}) }
    else if (position === "vsplit")  { ... addTab({"devtools": true, src}); add(id, "hor", getSetting("splitright")) }
    else if (position === "split")   { ... addTab({"devtools": true, src}); add(id, "ver", getSetting("splitbelow")) }
```

The split/tab paths are implemented by **redirecting DevTools into a second `<webview>`** — `app/index.js:2683-2691`:

```js
ipcMain.on("add-devtools", (_, pageId, devtoolsId) => {
    const page = webContents.fromId(pageId)
    const devtools = webContents.fromId(devtoolsId)
    if (page && devtools) {
        page.setDevToolsWebContents(devtools)
        page.openDevTools()
        devtools.executeJavaScript("window.location.reload()").catch(() => null)
    }
})
```

fed from `app/renderer/tabs.js:1241-1244` on the devtools tab's `dom-ready`. So `setDevToolsWebContents` + a *tiled split layout* replaces Electron's docked DevTools — the split is Vieb's own layout engine (`pagelayout.js`), not Chromium's dock, which sidesteps the `inspectable_web_contents.cc` dock-side logic entirely. **Inference:** this is why Vieb can offer a visually "docked" DevTools without touching the kernel.

Two comments are directly about our problems:

1. Main-process DevTools are forced undocked **in the Chromium preferences file, before launch** — `app/index.js:443-488`, called at `:503` `applyDevtoolsSettings(joinPath(argDatafolder, "Preferences"))`:

```js
// Undock main process devtools to prevent window size issues
if (undock) {
    preferences.electron.devtools.preferences.currentDockState = `"undocked"`
}
```

and the corresponding changelog entry, `CHANGELOG.md:1003`: *"Main process devtools are now always undocked to prevent window size issues"*. This is the same underlying Chromium behavior we hit — Vieb chose to obey it and pre-seed the preference instead of patching the kernel.

2. Other DevTools preference tweaks at `app/index.js:464-478`, with comments: source maps off *"as they leak internal structure to the webserver"*, release notes off, timestamps on, and `disablePausedStateOverlay = "true"` — *"Disable the paused overlay which prevents interaction with other pages"*. That last one is a UI-blocking bug worked around via preference, not code.

Also relevant: `command.js:1144-1147` `/** Open the internal devtools of the app, not the webview one. */` → `ipcRenderer.send("open-internal-devtools")` → `index.js:2692-2693` `mainWindow?.webContents.openDevTools({"mode": "detach"})`. Even the one place Vieb *does* touch dock mode, it explicitly says `detach`.

`inspectElement` deliberately ignores `devtoolsposition` and forces a window — `help.html:1650`: *"The devtoolsposition is not used when inspecting an element, as it will open a devtools window."*

### 2.6 Other bug workarounds (explicit comments)
- `app/index.js:3301-3304` and `:3341-3344`, both verbatim:
  ```js
  // Temporary code as a last resort workaround for:
  // https://github.com/electron/electron/issues/20333
  // Will eventually just use sendInputEvent in the from renderer directly
  ```
  (synthetic keyboard/mouse input routing through the main process).
- `app/rimraf.js:78`: *"Workaround for window EPERM errors, just retry a lot of times till it works."*
- `CHANGELOG.md:834`: *"Exception popup on Linux when quitting if using window frame borders"* — a frameless-vs-framed divergence they had to fix.
- `CHANGELOG.md:756`: *"Self closing tabs not being cleaned up correctly due to Electron devtools close call being unsafe"* — matches the defensive `try/catch` around `view.closeDevTools()` in `pagelayout.js:262-271` (*"Webview already destroyed by the page, most often happens when a page closes itself."*).
- `CHANGELOG.md:1025`: *"White background on some pages that load page styling async and in reloaded iframes"* — the only white/blank-flash note, and it is a page-level fix, not a compositor one.
- No comments matching `throttl`, `scaleFactor`, `repaint`, `flicker`, or resize-band width. DPI handling is limited to `force-device-scale-factor` injection and `Math.round` on layout (above).

---

## 3. hulufei/electron-as-browser

**Commit** `518972130fcc52800333c491abc6e200238bdbbf`, 2024-01-09, Electron ^18.3.7. **Small library (453 LOC total), semi-abandoned — weak evidence for "how a mature peer does it", but a clean minimal reference.**

### 3.1 Window creation
It does **not** decide. `index.js:65-69`:

```js
this.win = new BrowserWindow({
  ...winOptions,
  width,
  height
});
```

`winOptions` is a pass-through (`index.js:45` `@param {object} [options.winOptions] - options for BrowserWindow`). The only shipped example passes **no** `winOptions` at all — `example/main.js:8-14` sets only `controlHeight`, `controlPanel`, `startPage`, `blankTitle`, `debug`. Net effect: the example gets a **plain native-framed window**. So: no `frame`, no `titleBarStyle`, no `titleBarOverlay` (repo-wide grep: zero), no `transparent`, no `useContentSize`, and **no OS branch whatsoever** anywhere in the file.

### 3.2 Window controls
**Native frame only.** No custom buttons: `example/renderer/control.html` is a bare `<div id="app">`, and `example/renderer/style.css:20-25` merely reserves space for the OS buttons in the native title bar:

```css
.tabs { display:flex; align-items:center; height:32px; margin-left:90px; margin-right:32px; ... }
```

(`margin-left:90px` for the macOS traffic lights / Windows icon area). There is no min/max/close IPC channel in `channels` (`index.js:111-156`). No `-webkit-app-region` anywhere in the repo (grep: zero matches outside the vendored docs' `split.js` gutter-dragging library).

### 3.3 Content container
`BrowserView` per tab, plus a **second `BrowserView` dedicated to the control panel** — a two-layer layout. `index.js:80-94`:

```js
this.controlView = new BrowserView({ webPreferences: { contextIsolation:false, nodeIntegration:true, webSecurity:false, ...controlReferences } });
// BrowserView should add to window before setup
this.win.addBrowserView(this.controlView);
this.controlView.setBounds(this.getControlBounds());
this.controlView.setAutoResize({ width: true });
```

Tab views: `index.js:391-398`, then `:413` `view.setAutoResize({ width: true, height: true });`

Bounds math is simple and synchronous — `index.js:202-227`:

```js
getControlBounds() {
  const contentBounds = this.win.getContentBounds();
  return { x:0, y:0, width: contentBounds.width, height: this.options.controlHeight || 130 };
}
setContentBounds() {
  const [contentWidth, contentHeight] = this.win.getContentSize();
  const controlBounds = this.getControlBounds();
  if (this.currentView) {
    this.currentView.setBounds({ x:0, y: controlBounds.y + controlBounds.height,
      width: contentWidth, height: contentHeight - controlBounds.height });
  }
}
```

Pushed on tab switch via the `currentViewId` setter (`:244-250` calls `setContentBounds()`), on new tab load (`:367`), and grown by `setAutoResize` on window resize. Control height is **a fixed caller-supplied number** (`controlHeight: 99` in the example) — the polar opposite of browser-base's DOM measurement, and a known source of mismatch when the panel reflows. Note it mixes `getContentBounds()` (control) and `getContentSize()` (content) — inconsistent units for the same layout.

Hiding inactive tabs: **detach from the window**, exactly like browser-base. `index.js:374-379`:

```js
setCurrentView(viewId) {
  if (!viewId) return;
  this.win.removeBrowserView(this.currentView);
  this.win.addBrowserView(this.views[viewId]);
  this.currentViewId = viewId;
}
```

Close destroys: `:445-452` `view.webContents.destroy()`. There is an explicit leak note at `:73` — `// Prevent browser views garbage collected` for the `this.views = {}` registry — and `:181` `// Prevent BrowserView memory leak on close`.

### 3.4 Window dragging
None. No `-webkit-app-region`, no manual `setBounds`/`setPosition` drag loop, no drag-related comments. The native frame handles it. (`docs/assets/split.js` is vendored documentation-site JS, unrelated.)

### 3.5 DevTools
`mode: 'detach'` only, and only when the caller opts into `debug`:

- `index.js:191-194` (control panel): `if (this.options.debug) { this.controlView.webContents.openDevTools({ mode: 'detach' }); ... }`
- `index.js:369-371` (each tab's webContents): `if (this.options.debug) { webContents.openDevTools({ mode: 'detach' }); }`

No `setDevToolsWebContents`, no custom DevTools window, no comment justifying `detach`. Again: never docked ⇒ the WCO/DevTools interaction never occurs.

### 3.6 Other bug workarounds
No `workaround|hack|DPI|scaleFactor|throttl|flicker|repaint|hit test` comments. The only defensive notes are the two GC/leak comments above and `:287` `// Prevent addEventListeners on same webContents when enter urls in same tab` plus the `__IS_INITIALIZED__` mark (`:288-291`).

---

## 4. EchoHS/GeekezBrowser

**Commit** `01f980fd40911d41f04d1c70fd9ecb63d5b68b63`, 2026-11-01, Electron ^45.2.1. **Live, but not a tabbed browser** — read this one carefully before drawing conclusions.

### 4.1 Window creation — the only WCO user
`src/main/index.js:3676-3691`:

```js
const materialOptions = getMainWindowMaterialOptions(process.platform, systemVersion);
const win = new BrowserWindow({
    width: Math.round(width * 0.5), height: Math.round(height * 0.601), minWidth: 900, minHeight: 600,
    title: "GeekEZ Browser",
    icon: resolveWindowIconPath(),
    ...(process.platform !== 'darwin'
        ? { titleBarOverlay: { color: '#1e1e2d', symbolColor: '#ffffff', height: 35 } }
        : {}),
    ...materialOptions,
    webPreferences: { preload: ..., contextIsolation: true, nodeIntegration: false, spellcheck: false }
});
```

Branching is delegated to `src/main/native-glass.js:12-26`:

```js
function getMainWindowMaterialOptions(platform, systemVersion) {
    if (supportsNativeGlass(platform, systemVersion)) {
        return { backgroundColor: '#00000000', titleBarStyle: 'hiddenInset',
                 vibrancy: 'under-window', visualEffectState: 'active' };
    }
    return { backgroundColor: '#1e1e2d', titleBarStyle: 'hidden' };
}
```

with `supportsNativeGlass` = `platform === 'darwin' && majorVersion >= 26` (`native-glass.js:1-10`).

So the OS matrix is:
- **Windows and Linux**: `titleBarStyle:'hidden'` + `titleBarOverlay:{color,symbolColor,height:35}` → **real WCO**. This is the only one of the four peers that ships WCO.
- **macOS ≥ 26**: `titleBarStyle:'hiddenInset'` + `vibrancy:'under-window'` + transparent background, **no** `titleBarOverlay`.
- **macOS < 26**: `titleBarStyle:'hidden'`, solid `#1e1e2d`.

**No `frame:` option at all** (grep for `frame:`/`'frame'` in main → zero), **no `transparent`**, **no `useContentSize`** in window options. WCO height is a literal `35`, and the renderer hard-codes `body { padding-top: 40px !important; }` — `src/renderer/index.html:148`. **Inference:** the 40px is the WCO reservation (35 + 5 breathing room), but nothing in the code says so and the two literals are duplicated in different processes, so they can drift; on the macOS branch where no WCO exists, the same 40px still applies.

### 4.2 Window controls
**Native WCO** — the OS draws min/max/close over the custom renderer. There is no HTML min/max/close button and no min/max/close IPC handle anywhere (grep for `minimize|window-min|window-max` in main/renderer returns only settings text about the app's *close-to-tray* behavior and `--start-maximized` for spawned profiles). The preload (`src/preload/index.js`, 33 lines, all `ipcRenderer.invoke`) exposes no window-control API.

WCO colors are theme-reactive, main-process side — `src/main/index.js:4494-4508`:

```js
ipcMain.handle('set-title-bar-color', (e, colors) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (supportsNativeGlass(process.platform, systemVersion)) { win.setBackgroundColor('#00000000'); return; }
    if (process.platform === 'win32') {
        try { win.setTitleBarOverlay({ color: colors.bg, symbolColor: colors.symbol }); } catch (error) { }
    }
    win.setBackgroundColor(colors.bg);
});
```

driven from the UI store's `setTheme` (`src/renderer/src/store/useUIStore.js:104-111`) with a per-theme `{bg, symbol}` map. Note the guard is `process.platform === 'win32'` while the constructor created the overlay for **all non-darwin** — a small inconsistency (on Linux the overlay is created but its colors are never updated).

### 4.3 Content container
**None.** Repo-wide grep for `WebContentsView|addBrowserView|BrowserView|webviewTag` in `src/` → **zero matches**. The app window is a single ordinary renderer window (`win.loadFile(path.join(__dirname, '../renderer/index.html'))`, `:3698`).

The actual browsing surfaces are **external Chrome processes driven by Puppeteer** — `src/main/index.js:6202-6212`:

```js
browser = await puppeteer.launch({
    headless: false, executablePath: chromePath, userDataDir: userDataDir,
    args: launchArgs, defaultViewport: null,
    ignoreDefaultArgs: ['--enable-automation'], pipe: false, dumpio: false, env: env
});
```

with `launchArgs` built at `:6096-6117`. Window placement of those external Chromes is done over CDP `Browser.setWindowBounds` (`:3297-3300`), not Electron view bounds.

So Geekez's WCO is **not** an example of WCO-over-tab-content: the WCO window contains only Vue UI (profile list, modals, toolbar). It never has to compose an overlay with per-tab native views. That is a crucial scope difference from our project.

### 4.4 Window dragging
`-webkit-app-region` on the header strip, with interactive children opting out. `src/renderer/index.html:224` `.header { ... -webkit-app-region: drag; }`; `:149` `body { -webkit-app-region: no-drag; }`; `:213` `button, input, textarea, select, .icon-btn, .profile-item, .modal-content, .lang-btn, .import-menu-dropdown, .menu-item, .logo { -webkit-app-region: no-drag; }`. Also per-component opt-outs: `src/renderer/src/components/AdvancedSettings.vue:163` and `WebDavSettings.vue:232-234` (`.sync-dialog-overlay`, `.sync-dialog *`), and the guard popup `src/main/guard/popup.html:12`.

No manual drag loop, no `setPosition`/`setBounds` for dragging, and **no comment about drag regions, DPI rounding or hit-testing**.

### 4.5 DevTools
**No `openDevTools` call and no `setDevToolsWebContents` anywhere in `src/`** (grep: the only `devtools` hits are `chrome-extension|devtools:` URL filters at `passkeys.js:146`, i18n strings, and `package-lock.json`'s `devtools-protocol`). There is no custom DevTools window and no docked-DevTools handling to study. Debugging for profiles is instead a `--remote-debugging-port` handed to the spawned Chrome (`:6137-6147`, with a loud console banner warning it raises automation-detection risk) — external `chrome://inspect` or Puppeteer attach, not in-app DevTools.

### 4.6 Other bug workarounds (explicit comments)
The most directly analogous to our bug list is a **background-throttling** fix — but it is at the *Chrome flag* level, not the Electron view level. `src/main/index.js:6107-6113`:

```js
// 性能优化参数
'--no-first-run',                    // 跳过首次运行向导
'--no-default-browser-check',        // 跳过默认浏览器检查
'--disable-session-crashed-bubble',  // 隐藏恢复会话提示气泡
'--disable-background-timer-throttling', // 防止后台标签页被限速
'--disable-backgrounding-occluded-windows',
'--disable-renderer-backgrounding',
```

(*prevent background tabs from being throttled* / *prevent occluded windows from being backgrounded* / *prevent renderer backgrounding*). Same problem class as our background-view throttling patch — solved by Chromium switches on the spawned process rather than by kernel patch.

A second one is a hidden/blank-window fix over CDP, `:3287-3296`:

```js
// Chromium can finish launching with a valid page but a hidden window
// on Windows. A short minimize/restore transition reliably activates
// the native window once its handle has been created.
if (nudge) {
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await sleep(80);
}
```

That is a deliberate minimize→restore nudge (80 ms) to force native window realization — structurally the same class of hack as browser-base's `fixDragging()` ±1px bounds nudge.

Also notable for WCO context: macOS 26+ glass mode is explicitly handled in CSS with a comment — `src/renderer/index.html:156`: `/* macOS 26+: let the native under-window material remain visible below the web UI. */` guarded by `html[data-native-glass="true"]`.

No comments matching `DPI`, `scaleFactor`, `flicker`, `repaint`, or `hit test`.

---

## Cross-repo synthesis

| Question | browser-base | Vieb | electron-as-browser | GeekezBrowser |
|---|---|---|---|---|
| Uses WCO (`titleBarOverlay`)? | No | No | No | **Yes** (non-darwin) |
| Native frame? | No (`frame:false`) | Opt-in via `--window-frame` | **Yes** (default) | No (`titleBarStyle` only) |
| Custom HTML min/max/close? | **Yes** (`react-windows-controls` + IPC) | **No buttons at all** | No | No (WCO native) |
| Container | `BrowserView` | `<webview>` | `BrowserView` ×2 layers | **none** (external Chrome via Puppeteer) |
| Hides inactive tabs by | `removeBrowserView` | z-index + pointer-events, or `<div>` placeholder | `removeBrowserView` | n/a |
| Drag mechanism | CSS `app-region` on `:before` | CSS `app-region`, conditional & user-themeable | native frame | CSS `app-region` on `.header` |
| Docked-DevTools support | No — all `detach` | **Yes, via `setDevToolsWebContents` into its own split/tab layout** | No — all `detach` | No DevTools at all |
| Explicit kernel/Electron bug workarounds | `fixDragging()` ±1px nudge (now dead code) | Preferences pre-seed, input-event workaround, `try/catch` around `closeDevTools` | none | `--disable-background-*` flags, minimize→restore nudge |

## What none of them do

**No peer ships WCO *and* Chromium-docked DevTools at the same time.** The two capabilities appear exclusively in different repos, and each repo escapes the conflict by giving up one of the two:

1. **GeekezBrowser is the only WCO user, and it has no in-app DevTools at all** (§4.5). Its WCO window holds only Vue UI; browsing happens in separate Puppeteer-launched Chrome processes with `--remote-debugging-port`. It therefore never faces our `inspectable_web_contents.cc` dock-side problem — because there is no inspected view in the WCO window to dock DevTools into. It also has no `WebContentsView`, so it also dodges the hidden-view-drag-region and detached-view-bounds bug classes entirely.

2. **Vieb is the only peer with a genuinely docked DevTools experience, and it does not use WCO at all** (§2.1, §2.5). It gets "docked" DevTools by *not using Chromium's dock*: `setDevToolsWebContents` redirects the DevTools webContents into a **second `<webview>` placed by Vieb's own split/tab layout engine** (`devtoolsposition: window|split|vsplit|tab`). Its only encounter with the Electron dock-side behavior is the opposite direction — it forces the *main-process* DevTools to `undocked` via the Chromium Preferences file, with the comment *"Undock main process devtools to prevent window size issues"*. **Inference:** Vieb's split-based DevTools is the design that would let us drop patch 0010/0011 — but it requires abandoning native per-tab views for `<webview>`, which is incompatible with our `WebContentsView`-per-tab architecture (and with our native PPAPI Flash assumptions, since `<webview>` is a renderer-side tag).

3. **browser-base and electron-as-browser avoid the problem by having no docked DevTools whatsoever** — every single DevTools call in both repos passes `mode:'detach'`; neither contains a single `setDevToolsWebContents`.

Consequently, **our patches 0010/0011 (WCO ⇒ DevTools dock side forced to undocked) address a code path that none of these four projects occupies**. There is no peer precedent to copy; the closest analogue is Vieb's decision to sidestep the dock entirely rather than patch it.

The same pattern holds for our other kernel patches:

- **Horizontal-scroll on DevTools dock/undock (0012):** no peer has any comment or code about it. Unsurprising — without a docked DevTools there is nothing to scroll. `no evidence found`.
- **Hidden `WebContentsView` still contributing drag regions:** none of these repos can hit this. The two `BrowserView`-based peers *detach* views from the window (`removeBrowserView`) rather than hiding them in place, and Vieb's `<webview>` hiding is a CSS `z-index`/`pointer-events` demotion plus `<div>` placeholders. `no evidence found` for the bug or a fix.
- **Detached view bounds:** browser-base's `BrowserView` bounds handling is the only comparable mechanism, and it re-measures the toolbar from the DOM via `executeJavaScript('...offsetHeight')` plus a `ResizeObserver` (`view-manager.ts:203-245`) instead of trusting a constant; electron-as-browser trusts a caller-supplied `controlHeight` integer and mixes `getContentBounds()`/`getContentSize()`. Neither discusses detached/discarded views.
- **Frameless resize band too narrow at 150% DPI:** `no evidence found` in any of the four. No peer mentions resize bands, hit-test margins, or scaling of the frameless border. browser-base and electron-as-browser use plain `frame:false`/native frame, Geekez uses `titleBarStyle` with `minWidth:900`, Vieb injects `force-device-scale-factor` but only to scale its own UI.
- **Background view throttling:** only GeekezBrowser touches it, and only as Chromium command-line switches on a *spawned external Chrome* (`--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`, `:6107-6116`). That mitigation is not available to us for in-process `WebContentsView`s, so our patch remains without peer precedent.

**Net assessment:** the two peers worth continued study are Vieb (DevTools-as-split-view architecture, drag-region policy, preference-level dodge of Electron's dock behavior) and — with heavy discounting — browser-base (the `fixDragging()` ±1px nudge and the DOM-measured toolbar height are the closest prior art to our bounds/hit-testing problems, but it is a 2023 Electron 13 snapshot and its nudge hack was ultimately disabled). GeekezBrowser is a valid WCO reference for *chrome-only* windows but not for WCO-over-native-tab-views; electron-as-browser is a minimal `BrowserView` tutorial and contributes nothing on drag, DevTools, or DPI.
