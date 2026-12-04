# Peer survey: Min (minbrowser/min) vs. BaoFlashBrowserNext

**Subject:** how a mature Electron browser structures window chrome, content views, tab lifecycle,
dragging, and DevTools — and where that differs from our kernel-patched approach.

**Source inspected (local clone, not re-fetched):**

- Path: `C:\Users\95470\AppData\Local\Temp\peers\min`
- Commit: `ef39979f39a6cc6b578736d951eac7f5aa31db93`
- Commit date: `2026-11-15 17:59:35 -0600`
- Subject: `Install FPM for redhat build`
- Repo version: `1.35.8`, Electron `45.3.2` (`package.json:5-7`)
- Clone is **shallow** (`.git/shallow` present, `git rev-list --count HEAD` = 1), so no history/blame
  archaeology was possible. All citations are against the working tree at that SHA.
- `dist/` is not committed (built by `scripts/build*.js`), so all citations are hand-written source
  under `main/`, `js/`, `css/`, `pages/` — not minified bundles.

**Our side (context used for the "we do Y" half of each verdict):** Electron 39.8.10 / Chromium 142,
`titleBarStyle:'hidden'` + `titleBarOverlay` (WCO), `WebContentsView` per tab, custom patch suite
0001–0012 (PPAPI path/sandbox, hidden-view drag regions #51200, #50688, #53031 detached-view bounds,
0007 clone, 0008 resize-band DPI, 0010–0012 DevTools dock_state forced `right`→`undocked` under WCO
plus the dock-transition horizontal-scroll fix).

---

## 1. Window chrome

**Verdict: Min creates its main window as a `BaseWindow` with `titleBarStyle:'hidden'` and **no**
`titleBarOverlay`, and draws minimise/maximise/close as **custom HTML+SVG buttons** in the renderer.
We use WCO so that Windows draws the native system buttons inside our tab strip. The difference
matters because WCO is exactly the precondition for most of our chrome-adjacent kernel patches
(0010/0011/0012), and Min sidesteps that entire class by owning the buttons itself — at the cost of
reimplementing every caption-button behaviour (hover states, restore glyph, double-click-to-maximise
semantics, DPI-tuned hit areas) in CSS/JS.**

### 1a. Window creation — `BaseWindow`, not `BrowserWindow`

`main/main.js:196-209`:

```js
function createWindowWithBounds (bounds, customArgs) {
  const newWin = new BaseWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: (process.platform === 'win32' ? 400 : 320), // controls take up more horizontal space on Windows
    minHeight: 350,
    titleBarStyle: settings.get('useSeparateTitlebar') ? 'default' : 'hidden',
    trafficLightPosition: { x: 12, y: 10 },
    icon: __dirname + '/icons/icon256.png',
    frame: settings.get('useSeparateTitlebar'),
    alwaysOnTop: settings.get('windowAlwaysOnTop'),
    backgroundColor: '#fff', // the value of this is ignored, but setting it seems to work around https://github.com/electron/electron/issues/10559
  })
```

Key points:

- **`titleBarOverlay` never appears anywhere in the repo.** A repo-wide search for
  `titleBarOverlay`, `WindowControlsOverlay`, `navigator.windowControlsOverlay`, and
  `setTitleBarOverlay` returns **zero hits**. So Min is *not* a WCO app.
- Because there is no `titleBarOverlay`, `titleBarStyle:'hidden'` on Windows yields **no system
  window controls at all** — Min supplies them. (Electron documents this: with `titleBarStyle:
  'hidden'` and no `titleBarOverlay`, on Windows/Linux "no window controls will be shown";
  <https://www.electronjs.org/docs/latest/api/structures/base-window-options>.)
- `frame: settings.get('useSeparateTitlebar')` — so the frameless path (`frame:false`) and the
  "native separate title bar" path are the **same boolean**, flipped at runtime only via restart.
- `BaseWindow` (not `BrowserWindow`) means the window has **no implicit `webContents`**; content is
  attached as `WebContentsView`s. Comment at `main/main.js:211-215`:

```js
  // windows and linux always use a menu button in the upper-left corner instead
  // if frame: false is set, this won't have any effect, but it does apply on Linux if "use separate titlebar" is enabled
  if (process.platform !== 'darwin') {
    newWin.setMenuBarVisibility(false)
  }
```

### 1b. The Windows-specific path: `useSeparateTitlebar`

The setting is read in exactly three renderer/main places, all treating it as a binary
"frameless custom chrome" vs "native title bar" switch:

- `main/main.js:203` (`titleBarStyle`) and `main/main.js:206` (`frame`) — cited above.
- `js/windowControls.js:4-6`: `if (settings.get('useSeparateTitlebar') === true) { document.body.classList.add('separate-titlebar') }`.
- `js/webviews.js:8`: `var hasSeparateTitlebar = settings.get('useSeparateTitlebar')` — feeds the
  **navbar height** used to compute web-content bounds (48 vs 36 px; see §6).
- `js/navbar/menuButton.js:25`: `if (!settings.get('useSeparateTitlebar') && (window.platformType === 'windows' || window.platformType === 'linux')) { showSecondaryMenu() }`
  — the in-chrome hamburger menu (which hosts minimise/maximise when frameless) is **disabled** when
  a native title bar exists.

UI for the toggle: `pages/settings/index.html:179-185` → `pages/settings/settings.js:306-317`, which
writes the setting and then calls `showRestartRequiredBanner()` — i.e. **the setting is
restart-only**, unlike our runtime WCO toggling.

### 1c. Custom caption buttons (HTML, not native)

Markup — `index.html:16-38` (abridged; full inline SVG per glyph):

```html
<div class="windows-caption-buttons">
  <div class="element caption-minimise">
    <svg><line x1="1" y1="5.5" x2="11" y2="5.5" /></svg>
  </div>
  <div class="element caption-maximize">
    <svg><rect x="1.5" y="1.5" width="9" height="9" /></svg>
  </div>
  <div class="element caption-restore">
    <svg><rect x="1.5" y="3.5" width="7" height="7" />
      <polyline points="3.5,3.5 3.5,1.5 10.5,1.5 10.5,8.5 8.5,8.5" /></svg>
  </div>
  <div class="element caption-close">
    <svg><path d="M1,1 l 10,10 M1,11 l 10,-10" /></svg>
  </div>
</div>
```

Styling / hit area — `css/windowControls.css:60-115`:

```css
body.windows:not(.separate-titlebar) {
  --control-space-right: 138px;      /* reserved strip width in the tab strip */
}
.windows-caption-buttons { display: none; }
body.windows:not(.separate-titlebar) .windows-caption-buttons {
  display: flex; position: absolute; top: var(--control-space-top); right: 0; z-index: 10;
}
.windows-caption-buttons .element { line-height: 36px; width: 36px; ... }
.windows-caption-buttons .element.caption-close:hover { background-color: #e81123; }
```

Behaviour wiring — `js/windowControls.js:39-61`:

```js
  if (window.platformType === 'windows') {
    updateCaptionButtons()
    captionMinimize.addEventListener('click', function (e) { ipc.invoke('minimize') })
    captionMaximize.addEventListener('click', function (e) { ipc.invoke('maximize') })
    captionRestore.addEventListener('click', function (e) {
      if (windowIsFullscreen) { ipc.invoke('setFullScreen', false) } else { ipc.invoke('unmaximize') }
    })
    captionClose.addEventListener('click', function (e) { ipc.invoke('close') })
  }
```

The maximize/restore glyph swap is driven by IPC from real window events, not by the click handler —
`js/windowControls.js:27-37` + `main/main.js:287-293` (`maximize`/`unmaximize` →
`sendIPCToWindow`).

Note the deliberate manual re-send on the main side, because the `ipc.handle('maximize')` path can
race the event: `main/remoteActions.js:79-95`:

```js
ipc.handle('minimize', function (e) {
  windows.windowFromContents(e.sender).win.minimize()
  // workaround for https://github.com/minbrowser/min/issues/1662
  e.sender.send('minimize')
})
```

**Tradeoff comments Min actually left:** none about WCO tradeoffs (they never had WCO). The
chrome-related comments are about *drag regions* and *resize edges* — see §4 and §6.

---

## 2. Web content containers — `WebContentsView` only, no `<webview>` tag

**Verdict: Min uses `WebContentsView` exclusively, in the **main process only**. There is no
`<webview>` tag and no `BrowserView` anywhere. The renderer owns the *layout arithmetic*; the main
process owns the *views*. Bounds cross the boundary as plain `{x,y,width,height}` JSON over IPC.
Tab switching is **detach/attach (`removeChildView`/`addChildView`)**, not hide/show and not destroy.
We do the same container choice, but our view geometry is pushed by our own patched path;
Min's equivalent struggles are documented in app code (next-tick bounds, detached-on-close).**

### 2a. No `<webview>`, no `BrowserView`

Repo-wide searches (zero hits): `<webview`, `createElement('webview')`, `getElementsByTagName('webview')`,
`new BrowserView`. `dist/` is absent, and the source never references a webview tag. The four
`BrowserView` string hits are **stale comments only** — vestigial history, not code:

- `js/webviews.js:379`: `// electron normally does this automatically (...), but it doesn't work for BrowserViews`
- `js/webviewGestures.js:5,18`: `// this is temporarily disabled until we find a way to make it work with BrowserViews`
- `js/keybindings.js:5`: `- If a BrowserView is focused, a before-input-event is generated ...`

These are misleading if read as current design; the actual container is `WebContentsView`.

### 2b. The process boundary

**Main process creates and owns views.** `main/viewManager.js:9-18`:

```js
function createWebContentsView (preferences, contents) {
  const view = new WebContentsView({ webPreferences: preferences, ...(contents ? { webContents: contents } : {}) })
```

`main/viewManager.js:20-41` is the default web-preference set (pay attention to `sandbox: true`,
`contextIsolation: true`, `nodeIntegration: false`, `nodeIntegrationInSubFrames: true`, and a shared
`preload`):

```js
      preload: __dirname + '/dist/preload.js',
      contextIsolation: true,
      sandbox: true,
      ...
      // match Chrome's default for anti-fingerprinting purposes (Electron defaults to 0)
      minimumFontSize: 6,
```

**Renderer computes bounds, main applies them.** `js/webviews.js:152-178` is the single source of
geometry truth:

```js
  getViewBounds: function () {
    if (webviews.viewFullscreenMap[webviews.selectedId]) {
      return { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
    } else {
      if (!hasSeparateTitlebar && (window.platformType === 'linux' || window.platformType === 'windows') && !windowIsMaximized && !windowIsFullscreen) {
        var navbarHeight = 48
      } else {
        var navbarHeight = 36
      }
      const viewMargins = webviews.viewMargins
      let position = {
        x: 0 + Math.round(viewMargins[3]),
        y: 0 + Math.round(viewMargins[0]) + navbarHeight,
        width: window.innerWidth - Math.round(viewMargins[1] + viewMargins[3]),
        height: window.innerHeight - Math.round(viewMargins[0] + viewMargins[2]) - navbarHeight
      }
      return position
    }
  },
```

Throttled push on every window resize — `js/webviews.js:369-375`:

```js
window.addEventListener('resize', throttle(function () {
  if (webviews.placeholderRequests.length > 0) {
    // can't set view bounds if the view is hidden
    return
  }
  webviews.resize()
}, 75))
```

and `js/webviews.js:320-322`:

```js
  resize: function () {
    ipc.send('setBounds', { id: webviews.selectedId, bounds: webviews.getViewBounds() })
  },
```

IPC handlers — `main/viewManager.js:342-375` (`createView`, `destroyView`, `destroyAllViews`,
`setView`, `setBounds`, `focusView`, `hideCurrentView`), e.g. `main/viewManager.js:365-367`:

```js
ipc.on('setBounds', function (e, args) {
  setBounds(args.id, args.bounds)
})
```

So: **layout numbers originate in the renderer (CSS/DOM space); the authoritative view objects live
in main.** Note that the renderer's arithmetic is entirely CSS-pixel `window.innerWidth/Height`-based —
main never converts units or consults `display.scaleFactor` (see §6).

### 2c. Tab switching = detach / attach, never destroy

`main/viewManager.js:278-293`:

```js
function setView (id, senderContents) {
  const win = windows.windowFromContents(senderContents).win

  // changing views can cause flickering, so we only want to call it if the view is actually changing
  // see https://github.com/minbrowser/min/issues/1966
  if (windows.getState(win).selectedView !== viewMap[id]) {
    //remove all prior views
    win.getContentView().children.slice(1).forEach(child => win.getContentView().removeChildView(child))
    if (viewStateMap[id].loadedInitialURL) {
      win.getContentView().addChildView(viewMap[id])
    } else {
      win.getContentView().removeChildView(viewMap[id])
    }
    windows.getState(win).selectedView = id
  }
}
```

Critical structural facts:

- **`children.slice(1)` — child index 0 is the browser-UI view, every other child is a tab view.**
  This also explains `main/main.js:526-528`:
  ```js
  function getWindowWebContents (win) {
    return win.getContentView().children[0].webContents
  }
  ```
  The "which child is the chrome" question is answered by **index**, not by an id/handle.
- **At most one tab view is attached at a time.** All others are *removed from the tree but kept
  alive* in `viewMap`. This is why Min structurally cannot have our `#53031` (detached-view bounds)
  or `#51200` (hidden-view drag regions) class of bug: there is no stack of overlapping views to
  mis-order or mis-size; only the selected one is in the tree and it is re-`setBounds` on the same
  IPC call that attaches it (`ipc.on('setView')` at `main/viewManager.js:354-363` calls `setView`
  **then immediately** `setBounds(args.id, args.bounds)`).
- `destroyView` (`main/viewManager.js:255-270`) removes from the tree and calls
  `view.webContents.destroy()` — used only for real tab closes and crashes, not tab switches.
- Note the interesting startup subtlety: a brand-new view is *not* attached until its first URL
  loads, `main/viewManager.js:377-391`:
  ```js
  function loadURLInView (id, url, win) {
    // wait until the first URL is loaded to set the background color so that new tabs can use a custom background
    if (!viewStateMap[id].loadedInitialURL) {
      ...
      // If the view has no URL, it won't be attached yet
      if (win && id === windows.getState(win).selectedView) {
        win.getContentView().addChildView(viewMap[id])
      }
    }
  ```
  The rationale is visual (avoid a white flash before the page defines its own background).

### 2d. Multi-window: views outlive windows

`main/windowManagement.js:21-25`:

```js
    window.on('close', function() {
      // detach WebContentsViews to ensure they aren't destroyed when the window is closed
      window.getContentView().children.slice(1).forEach(child => window.getContentView().removeChildView(child))
      windows.openWindows.find(w => w.win === window).closed = true
    })
```

Views are only destroyed when the *last* window goes away (`main/windowManagement.js:38-45`).

---

## 3. Tab lifecycle: background/hidden tabs, throttling, visibility

**Verdict: Min does **nothing** about background throttling or visibility state. There is no
`setBackgroundThrottling`, no `webContents.setVisibilityState`, no `view.setVisible` — zero hits for
all three across `main/`, `js/`, `pages/`, `css/`. Hidden tabs are simply **detached from the view
tree and left running**. We also do not rely on those APIs, but we had to patch around hidden-view
drag regions and detached bounds; Min's answer is a renderer-side "placeholder" (a blurred screenshot
PNG) plus a strict "don't touch bounds while detached" rule.**

Evidence of *absence* (all zero hits, repo-wide, source only):
`setBackgroundThrottling`, `backgroundThrottling`, `setVisibilityState`, `setVisible`,
`setBackgroundThrottling`. The only "throttle" hits are the generic `window.throttle` util
(`js/default.js:60-83`) and the resize throttle at `js/webviews.js:369`.

The only Chromium switch Min sets is a *flicker* workaround, not throttling — `main/main.js:66-67`:

```js
// workaround for flicker when focusing app (https://github.com/electron/electron/issues/17942)
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows', 'true')
```

### 3a. The "placeholder" mechanism (Min's answer to hidden tabs)

Because a detached view can't be sized or captured, the renderer keeps a cached screenshot as a
visual stand-in. `js/webviews.js:262-288`:

```js
  requestPlaceholder: function (reason) {
    if (reason && !webviews.placeholderRequests.includes(reason)) {
      webviews.placeholderRequests.push(reason)
    }
    if (webviews.placeholderRequests.length >= 1) {
      var associatedTab = tasks.getTaskContainingTab(webviews.selectedId).tabs.get(webviews.selectedId)
      var img = associatedTab.previewImage
      ...
    }
    setTimeout(function () {
      // wait to make sure the image is visible before the view is hidden
      // make sure the placeholder was not removed between when the timeout was created and when it occurs
      if (webviews.placeholderRequests.length > 0) {
        ipc.send('hideCurrentView')
        webviews.emitEvent('view-hidden', webviews.selectedId)
      }
    }, 0)
  },
```

`requestPlaceholder` is reference-counted by *reason string* (`'editMode'`, `'taskOverlay'`,
`'passwordViewer'`, `'managerSetup'` — `js/navbar/tabEditor.js:26`, `js/taskOverlay/taskOverlay.js:186`,
`js/passwordManager/passwordViewer.js:117`, `js/passwordManager/managerSetup.js:49`), so overlapping
UI surfaces can't double-hide or prematurely re-show the view.

Two explicit "can't do that while hidden" comments — the second is the important one:

- `js/webviews.js:18-21`:
  ```js
  if (webviews.placeholderRequests.length > 0 && !(options && options.forceCapture === true)) {
    // capturePage doesn't work while the view is hidden
    return
  }
  ```
- `js/webviews.js:369-373` (cited in §2b): `// can't set view bounds if the view is hidden`.

### 3b. Background tabs keep their WebContents

Background tabs are **not** destroyed or discarded. `webviews.destroy()` is only called from tab
close, task close, and the crash handler (`js/browserUI.js:77,87`; `js/taskOverlay/taskOverlay.js:54`;
`js/webviews.js:445`). Throttling is left entirely to Chromium defaults.

### 3c. Electron-webContents side effects Min deliberately skips while hidden

- Printing: `js/menuRenderer.js:33-37`
  ```js
  } else if (webviews.placeholderRequests.length === 0) {
    // work around #1281 - calling print() when the view is hidden crashes on Linux in Electron 12
    webviews.callAsync(tabs.getSelected(), 'executeJavaScript', 'window.print()')
  }
  ```
- Find-in-page is torn down when its tab hides — `js/findinpage.js:98-108`
  (`webviews.bindEvent('view-hidden', ...)` → `findinpage.end()`).

---

## 4. Window dragging: pure `-webkit-app-region: drag` in CSS — no IPC drag loop

**Verdict: Min uses `-webkit-app-region: drag` only, declared in CSS, with no manual
`setBounds`/`screenX` drag loop and no `mousedown`→IPC armature anywhere. Hit testing is left to
Chromium. We patched Chromium (#51200) because drag regions on *hidden* views misbehave; Min avoids
that by never leaving a drag region on a detached view — the drag region lives in the chrome view
(child 0), which is never detached.**

Declaration — `css/windowControls.css:8-45`:

```css
.window-drag-area { display: none; }

/* On Windows, draggable regions aren't clickable, so the drag region is a separate area above the tabstrip */
body.windows:not(.maximized):not(.fullscreen):not(.separate-titlebar) .window-drag-area,
body.linux:not(.maximized):not(.fullscreen):not(.separate-titlebar) .window-drag-area {
  display: block;
  position: fixed;
  /* leave an empty space around the edges of the drag area so that the window can be resized */
  top: 3px;
  left: 3px;
  width: calc(100% - 6px);
  height: 12px;
  -webkit-app-region: drag;
}

body.mac:not(.separate-titlebar):not(.fullscreen) .window-drag-area {
  display: block; position: fixed; top: 0; left: 0; width: 100%; height: 7px;
  -webkit-app-region: drag;
}
```

That comment at line 17 is the single most transferable observation in this survey:

> `/* On Windows, draggable regions aren't clickable, so the drag region is a separate area above the tabstrip */`

Min does **not** try to make the tab strip itself draggable on Windows. It carves out a dedicated
12 px-high, 3 px-inset strip and keeps all interactive chrome below/inside it. That is precisely the
constraint our #51200 patch works around from the Chromium side.

Opt-outs are also CSS-only: `css/tabEditor.css:25` (`#tab-editor-input { ... -webkit-app-region: no-drag; }`).

Additional drag regions in DOM (all chrome-view only, never in tab views):
`index.html:14` (`.window-drag-area`), `index.html:113` (`#navbar` has class `windowDragHandle`),
`index.html:116` (`#mac-window-drag-area`), `index.html:155` (`#switch-task-button`),
`index.html:236` (`.simulated-navbar` inside the task overlay).

**No manual drag loop exists.** `js/default.js:106-140` is not a drag implementation — it is a
*click-suppression* guard so that releasing a window drag over the tab strip doesn't also select a
tab:

```js
/* prevent a click event from firing after dragging the window */

window.addEventListener('load', function () {
  var isMouseDown = false
  var isDragging = false
  var distance = 0
  ...
  var dragHandles = document.getElementsByClassName('windowDragHandle')
  for (var i = 0; i < dragHandles.length; i++) {
    dragHandles[i].addEventListener('mousemove', function (e) {
      if (isMouseDown) {
        isDragging = true
        distance += Math.abs(e.movementX) + Math.abs(e.movementY)
      }
    })
  }
  document.body.addEventListener('click', function (e) {
    if (isDragging && distance >= 10.0) {
      e.stopImmediatePropagation()
      isDragging = false
    }
  }, true)
})
```

No `setBounds` call is driven by mouse coordinates anywhere (the only `setBounds` IPC senders are
`js/webviews.js:321` resize and `:236-240` `setView`).

---

## 5. DevTools — default (docked-right) mode, inside the tab's own `WebContentsView`

**Verdict: Min opens DevTools for the **page** via `webContents.toggleDevTools()` with **no `mode`
argument**, i.e. Electron's default **docked-right** behaviour, and because the page lives in a
`WebContentsView` that occupies exactly the content rectangle, the docked panel is contained inside
that view and can never touch the window chrome. It never calls `setDevToolsWebContents`, never sets
a dock mode, and has **no comments about docked-DevTools problems** — while we had to patch
`inspectable_web_contents.cc` (0010/0011/0012) to stop Electron forcing `right`→`undocked` under WCO
and to stop the dock transition scrolling the page horizontally.**

Complete inventory of DevTools usage in the repo (8 hits total):

| Location | Code | Meaning |
| --- | --- | --- |
| `main/menu.js:320-337` | `label: l('appMenuInspectPage')` … `sendIPCToWindow(window, 'inspectPage')` | menu item, `Ctrl+Shift+I`, plus hidden duplicate bound to `F12` |
| `js/menuRenderer.js:49-51` | `ipc.on('inspectPage', function () { webviews.callAsync(tabs.getSelected(), 'toggleDevTools') })` | **the actual page-inspect call — no `mode`** |
| `main/menu.js:352-359` | `getWindowWebContents(focusedWindow).toggleDevTools()` | dev-mode only ("Inspect Browser"), toggles DevTools **on the chrome view** |
| `main/menu.js:361-366` | `placesWindow.webContents.openDevTools({ mode: 'detach' })` | dev-mode only, hidden places service window |
| `main/main.js:549` | `// translateWindow.webContents.openDevTools({mode: 'detach'})` | commented out |
| `main/menu.js:383-393` | `contents[i].isDevToolsFocused()` / `closeDevTools()` | macOS Cmd+W closes a focused DevTools window instead of the browser window |
| `main/main.js:299-304` | `// if the devtools for this window are focused, this check will be false, and we keep the focused class on the window` | focus-class bookkeeping, not docking |
| `main/main.js:385-388` | (same macOS Cmd+W block context) | see above |

So the *only* `mode` values in the repo are `'detach'` on two **auxiliary** windows; the user-facing
page inspector uses the default dock mode. `setDevToolsWebContents` — **zero hits repo-wide**.

Corroborating evidence that a docked panel inside a tab view is the expected everyday state: the
macOS Cmd+W handler specifically checks whether a *DevTools* has focus
(`main/menu.js:383-393`), and the window `blur` handler has to distinguish "DevTools took focus" from
"the app lost focus" — `main/main.js:299-304`:

```js
  newWin.on('blur', function () {
    // if the devtools for this window are focused, this check will be false, and we keep the focused class on the window
    if (BaseWindow.getFocusedWindow() !== newWin) {
      sendIPCToWindow(newWin, 'blur')
    }
  })
```

**Why this matters for us (labelled as inference, since the relevant logic lives in Electron's
`inspectable_web_contents.cc`, not in the Min repo):** Electron's WCO-driven
`dock_state "right" -> "undocked"` rewrite can only trigger for a window that enables the Window
Controls Overlay. Min never sets `titleBarOverlay` (§1a, zero hits), so that code path is inert for
Min *by construction* — Min did not solve the docked-right problem, it never enters the state that
produces it. Our product deliberately wants WCO **and** docked-right DevTools, i.e. exactly the
intersection Min refuses to occupy. That is a structural, not incidental, difference.

---

## 6. Frameless resize bands, DPI, `setResizable`, minimum sizes

**Verdict: Min has **no** DPI-aware resize-band logic and never calls `setResizable`; it relies on
Electron's default `thickFrame: true` for Windows edge-resize, and reserves edge space in **CSS** so
its drag overlay can't eat the hit area. The only DPI-adjacent code is `Math.round()` on the
renderer-computed view rect, plus a hardcoded navbar-height switch. Our 0008 patch exists because we
needed resize-band behaviour correct under WCO + fractional DPI; Min simply does not attempt it.**

Searches with **zero hits** across all source: `setResizable`, `scaleFactor`, `getScaleFactor`,
`thickFrame`. No `screen.getPrimaryDisplay().scaleFactor` reads; the only `screen` usage is work-area
clamping at window creation — `main/main.js:179-190` (and the issue link there,
`https://github.com/minbrowser/min/issues/904`).

### 6a. Resize edges are preserved by shrinking the drag overlay

`css/windowControls.css:20-28` (quoted in full in §4) — the operative comments:

```css
  /* leave an empty space around the edges of the drag area so that the window can be resized */
  top: 3px;
  left: 3px;
  width: calc(100% - 6px);
  height: 12px;
```

i.e. a 3 px inset on top/left/right (and the overlay is only 12 px tall). On Windows the resize hit
area comes from the default `WS_THICKFRAME` style that Electron applies to frameless windows, which
Min never disables.

### 6b. Minimum sizes

`main/main.js:201-202`:

```js
    minWidth: (process.platform === 'win32' ? 400 : 320), // controls take up more horizontal space on Windows
    minHeight: 350,
```

The Windows delta (400 vs 320) exists purely to fit the **custom caption buttons + tab strip** —
reinforcing §1c: the buttons are HTML of fixed 36 px-per-glyph width, and the reserved strip is
hardcoded at 138 px (`css/windowControls.css:60-62`).

### 6c. Rounding

The renderer rounds the view rect to integers, `js/webviews.js:169-174`:

```js
      let position = {
        x: 0 + Math.round(viewMargins[3]),
        y: 0 + Math.round(viewMargins[0]) + navbarHeight,
        width: window.innerWidth - Math.round(viewMargins[1] + viewMargins[3]),
        height: window.innerHeight - Math.round(viewMargins[0] + viewMargins[2]) - navbarHeight
      }
```

`Math.round` on the **margins**, then integer subtraction from `window.innerWidth/Height`
(CSS pixels). There is no conversion to device pixels and no `display.scaleFactor` term. **Inference:**
at 125 %/150 % scaling this can leave a ≤1 px seam or 1 px overlap between chrome and page; Min
accepts that rather than snapping to a DPI grid.

### 6d. The bounds-staleness workarounds (closest analogue to our #53031 patch)

`main/main.js:244-265` — note *both* comments:

```js
  const winBounds = newWin.getContentBounds()

  mainView.setBounds({x: 0, y: 0, width: winBounds.width, height: winBounds.height})
  newWin.contentView.addChildView(mainView)

  // sometimes getContentBounds doesn't provide correct bounds until after the window has finished loading
  mainView.webContents.once('did-finish-load', function () {
    const winBounds = newWin.getContentBounds()
    mainView.setBounds({x: 0, y: 0, width: winBounds.width, height: winBounds.height})
  })
  ...
  newWin.on('resize', function () {
    // The result of getContentBounds doesn't update until the next tick
    setTimeout(function () {
      const winBounds = newWin.getContentBounds()
      mainView.setBounds({x: 0, y: 0, width: winBounds.width, height: winBounds.height})
    }, 0)
  })
```

This is the app-level sibling of our kernel-level detached-view-bounds fix: **Min's mitigation is
"set bounds again, later"** (twice at startup, `setTimeout(…, 0)` on resize, 75 ms throttle on the
renderer's `setBounds` push).

### 6e. Navbar height changes with maximise/fullscreen

`js/webviews.js:161-165` (quoted in §2b) — `48` px when frameless and *not* maximized/fullscreen,
otherwise `36`; the corresponding CSS knob is `--control-space-top: 12px`
(`css/windowControls.css:12-15`) and the caption buttons are re-anchored to it
(`css/windowControls.css:68-74`). The state itself arrives via window events →
`main/main.js:287-293` → `js/webviews.js:397-415`.

---

## 7. Other places Min avoids a bug class we patched

### 7a. Crash handling — destroy and rebuild the view

`js/webviews.js:437-451`:

```js
webviews.bindEvent('crashed', function (tabId, isKilled) {
  var url = tabs.get(tabId).url

  tabs.update(tabId, {
    url: webviews.internalPages.error + '?ec=crash&url=' + encodeURIComponent(url)
  })

  // the existing process has crashed, so we can't reuse it
  webviews.destroy(tabId)
  webviews.add(tabId)

  if (tabId === tabs.getSelected()) {
    webviews.setSelected(tabId)
  }
})
```

Note it uses the legacy `'crashed'` event (Electron's `render-process-gone` is the modern one;
`render-process-gone`/`unresponsive`/`child-process-gone` have **zero** hits). No crash-loop guard, no
`webContents.reloadIgnoringCache` retry logic. Crash recovery is entirely "throw the WebContents away
and make a new one", which is only cheap because the tab state lives in the renderer's `tabs` model.

### 7b. One shared preload for every content view; no `contextBridge` at all

`scripts/buildPreload.js:6-14` concatenates seven renderer preload modules into a single
`dist/preload.js`, and `main/viewManager.js:28` points every content view at that one file. So Min has
**no per-view preload selection problem** — there is exactly one preload artifact for all web content.

`contextBridge` has **zero hits repo-wide**. Web content talks to the browser UI through
`ipcRenderer.send` inside the preload (`js/preload/default.js:3-4`) and through a `postMessage` relay
for internal `min://` pages (`js/util/settings/settingsPreload.js:1-19`:

```js
window.addEventListener('message', function (e) {
  if (!e.origin.startsWith('min://')) { return }
  if (e.data && e.data.message && e.data.message === 'getSettingsData') {
    ipc.send('getSettingsData')
  }
  ...
})
```

This is a deliberate `sandbox: true` + `contextIsolation: true` + "no bridge object" posture: the
page gets no privileged object, only specific channels.

### 7c. One generic method-call IPC instead of an API surface

Instead of exposing N typed messages, Min forwards arbitrary `webContents` calls —
`main/viewManager.js:398-431` (`ipc.on('callViewMethod')`, which also handles promises and returns
through `async-call-result`) with the renderer wrapper at `js/webviews.js:341-363`
(`callAsync(id, method, args, callback)`). This means "add a feature that touches tabs" rarely needs
new main-process code — useful contrast to our per-feature IPC, though it is a
security-of-API-surface question, not a bug class.

### 7d. Keyboard shortcuts are routed through one funnel regardless of focus owner

`js/keybindings.js:1-6`:

```js
/*
There are three possible ways that keybindings can be handled.
 Shortcuts that appear in the menubar are registered in main.js, and send IPC messages to the window (which are handled by menuRenderer.js)
 - If the browser UI is focused, a before-input-event is generated in the main process and forwarded to here.
  - If a BrowserView is focused, a before-input-event is generated from the webContents and forwarded to here.
 */
```

Both paths land in the same `beforeInputEventHandler` (`js/keybindings.js:106-168`), fed by
`main/main.js:349-351` (chrome view) and the `before-input-event` view event (content views).

### 7e. Content-blocking "swap the view" trick (JS-off views can't be toggled in place)

`main/viewManager.js:222-246` — a genuinely transferable Electron limitation workaround:

```js
  /*
  the JS setting can only be set when the view is created, so swap the view on navigation if the setting value changed
  ...
  */
  view.webContents.on('did-start-navigation', function (event) {
    if (event.isMainFrame && !event.isSameDocument) {
      const hasJS = viewStateMap[id].hasJS
      const shouldHaveJS = (!(settings.get('filtering')?.contentTypes?.includes('script'))) || event.url.startsWith('min://')
      if (hasJS !== shouldHaveJS) {
        setTimeout(function () {
          view.webContents.stop()
          ...
          destroyView(id)
          const newView = createView(existingViewId, id, Object.assign({}, webPreferences, { javascript: shouldHaveJS }), boundsString, events)
          loadURLInView(id, event.url, currentWindow)
```

Same pattern for popups handed to tabs: a popup's `webContents` is adopted by a real tab view by
passing `{ webContents }` into `new WebContentsView` (`main/viewManager.js:10`,
`main/viewManager.js:56-62`, `main/viewManager.js:118-136`) — a "clone/adopt" equivalent that needs no
Chromium patch because view construction accepts an existing `webContents`.

### 7f. Views are hidden before modal UI, always in the same order

`js/webviews.js:280-287` (quoted in §3a) uses `setTimeout(…, 0)` *after* making the placeholder image
visible before calling `hideCurrentView`, with the explicit comment
`// wait to make sure the image is visible before the view is hidden`. This ordering discipline is
the renderer-side analogue of our hidden-view transition patches.

---

## Transferable ideas

Ranked by (a) patch surface removed and (b) risk to our product. Constraints respected: we **want**
docked-right DevTools, and we **want** WCO with native system buttons in our tab strip.

### Tier 1 — high patch-surface reduction, low risk

1. **Treat tab views as detach/attach, never as a stack.** (a) Retires the whole hidden-view /
   multi-view family: **#51200 drag regions on hidden views, #53031 detached-view bounds, 0008
   resize-band DPI** all become unreachable if only the selected tab view is in the tree and its
   bounds are (re)applied in the same IPC that attaches it. Min does exactly this at
   `main/viewManager.js:284-292` + `main/viewManager.js:354-356`. (b) Low risk — it's pure
   composition logic with no Electron-version coupling; the cost is that we must own our own
   "placeholder" surface (see #3) for transitions. **Caveat:** we must keep WCO, which Min does not
   use, so this does not by itself remove the WCO↔DevTools patches (0010–0012).

2. **Index/handle discipline for the chrome view.** Min's `children[0]` is the chrome view
   (`main/main.js:526-528`, `main/viewManager.js:285`). Our equivalent would be an explicit chrome-view
   handle rather than "first child", but the *pattern* — chrome view is a `WebContentsView` child,
   not a `BrowserWindow.webContents` — is worth confirming against our implementation, because it
   makes the "tab views are children 1..n" invariant checkable in code review rather than by patch.

3. **Reference-counted placeholder for "hide the page view" surfaces** (`js/webviews.js:262-311`).
   (a) Removes the need for kernel help when overlays (task switcher, edit mode, modals) need the page
   hidden. (b) Low risk; it's renderer code. Directly relevant if any of our #51200 work exists to
   make overlays behave while a view is hidden.

### Tier 2 — medium reduction, medium risk

4. **Put the Windows drag strip *outside* the interactive chrome, in CSS only** (the
   `/* On Windows, draggable regions aren't clickable */` comment, `css/windowControls.css:17-28`).
   (a) Would let us stop depending on #51200 for the *chrome-side* drag semantics. (b) **Medium risk
   to us:** our product requirement is a custom tab strip with native WCO buttons *inside* it, so a
   dedicated 12 px drag band above the tab strip is a visible design change, and WCO's overlay
   rectangle must still be carved out. Adopt the *rule* ("never rely on a drag region that overlaps
   interactive chrome") rather than the exact 12 px layout.

5. **Double-set bounds on startup + next-tick on resize** (`main/main.js:249-265`).
   (a) Cheap insurance that may reduce flakiness our #53031 patch also addresses at the kernel level.
   (b) Low risk, but it is a workaround, not a fix — keep #53031 unless we remove the underlying
   cause.

6. **Crash = destroy + recreate the view, state held outside the view** (`js/webviews.js:437-451`).
   (a) No kernel surface at all. (b) Low risk. Min's version is minimal (legacy `'crashed'` event, no
   loop guard); if we adopt it we should use `render-process-gone` and add a retry budget.

### Tier 3 — informational; do **not** adopt blindly

7. **One shared, concatenated preload with no `contextBridge`** (`scripts/buildPreload.js`,
   zero `contextBridge` hits). Clean, but it is a security-posture decision (page gets raw
   `ipcRenderer.send` channels) and our Flash/PPAPI work may need channel diversity. Not a patch-surface
   win for us.

8. **Generic `callViewMethod` IPC** (`main/viewManager.js:398-431`). Saves per-feature main-process
   code; broadens the IPC attack surface. Not recommended.

9. **Do not copy Min's chrome model wholesale.** Min has no WCO, so it reimplements caption buttons
   (`index.html:16-38`, `css/windowControls.css:60-115`) and pays for it in
   hardcoded reserved widths (138 px), a platform-dependent `minWidth` (400 vs 320,
   `main/main.js:201`), and a restart-only setting. Our WCO choice buys native button rendering,
   correct system hit-testing/DPI behaviour and accessibility for free — which is exactly why our
   patch surface concentrates in DevTools docking rather than in chrome. **Keep WCO; mine Min for
   §2/§3/§7 patterns, not for §1.**

### Explicit non-findings (no evidence in repo)

- No `titleBarOverlay` / WCO usage anywhere → no WCO tradeoff discussion exists to learn from.
- No `setDevToolsWebContents`, no DevTools `mode` other than `'detach'`, no comments about docked
  DevTools problems.
- No `setBackgroundThrottling`, `setVisibilityState`, or `setVisible`.
- No `setResizable`, no `thickFrame` override, no `scaleFactor`/DPI-aware geometry.
- No manual IPC/`setBounds` window-drag loop.
- No `<webview>` tag and no `BrowserView` (only stale comments).
- Repo history unavailable (shallow clone, depth 1) — nothing can be said about *why* past changes
  were made beyond the comments quoted above.
