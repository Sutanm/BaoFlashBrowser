### Background

Closing a **docked** DevTools panel leaves the inspected page horizontally scrolled, and the
page does not scroll back. On sites that declare `html { overflow-x: hidden }` — which is most
real sites — the user has no horizontal scrollbar, so they cannot scroll back manually either.
The visible result is "content stops halfway across the window, the right part is blank", and
the page is only recoverable by navigating or reloading.

### Environment

- **Electron: `45.5.0` (current stable)** — reproduced 3/3
- Also reproduced on `39.8.10` (EOL) and on the `main` branch source (same code, no guards)
- Chrome: `156.0.8078.109`, Node: `24.22.3`
- OS: `Windows 10.0.26300 x64`
- Trigger: page wider than the viewport **and** `html{overflow-x:hidden}` **and** DevTools
  opened with `mode: 'right'` (or `'left'`)

### Reproduction

Self-contained: two `data:` URLs, no network access, no third-party site.

```js
// repro.js — run with: <path-to>/electron.exe repro.js
const { app, BrowserWindow, WebContentsView } = require('electron')

const SHELL = `<!doctype html><meta charset="utf-8"><title>shell</title>
<style>body{margin:0;font:14px sans-serif;background:#222;color:#eee}input{margin:8px;width:400px}</style>
<input id="addr" value="address bar">`

const PAGE = `<!doctype html><meta charset="utf-8"><title>page</title>
<style>
  html, body { margin: 0; padding: 0; overflow-x: hidden; }
  #wide { width: 1800px; height: 40px; background: #0a7; }
  #spacer { height: 200px; }
  #target { position: absolute; left: 1150px; top: 100px; width: 380px; height: 80px; background: #06c; }
</style>
<div id="wide"></div>
<div id="spacer"></div>
<a id="target" href="#" tabindex="0">remembered element</a>`

const READ_EXPR = [
  '({',
  '  w: innerWidth,',
  '  x: Math.round(window.scrollX),',
  '  active: document.activeElement ? (document.activeElement.tagName + "#" + (document.activeElement.id || "")) : ""',
  '})'
].join('\n')

// Let Blink remember #target while keeping focus and scroll position clean.
// focus() itself calls scrollIntoView, hence the blur() + scrollTo(0, 0) after it.
const ARM_EXPR = [
  '(() => {',
  '  const el = document.getElementById("target")',
  '  el.focus()',
  '  el.blur()',
  '  window.scrollTo(0, 0)',
  '  return document.activeElement.tagName',
  '})()'
].join('\n')

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 760, show: true })
  const view = new WebContentsView()
  win.contentView.addChildView(view)
  view.setBounds({ x: 0, y: 60, width: 1100, height: 700 })   // top 60px = "toolbar"

  const page = view.webContents
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SHELL))
  await page.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE))
  await wait(600)

  await page.executeJavaScript(ARM_EXPR)
  await wait(200)

  // Focus the shell: the user pressed F12 from the toolbar.
  win.focus()
  win.webContents.focus()
  await wait(400)

  const read = () => page.executeJavaScript(READ_EXPR)
  console.log('before ', await read())

  page.openDevTools({ mode: 'right' })
  await wait(2000)
  console.log('docked ', await read())

  page.closeDevTools()
  await wait(1800)
  console.log('after  ', await read())

  await app.quit()
})
```

Three conditions are required, and each one on its own is not enough:

1. **Focus must be outside the page** when the dock happens (a shell/toolbar focus). Otherwise
   hiding the focused DevTools view has no focus to hand over to the page.
2. **The page must hold an element that Blink remembers but that is not currently focused.**
   `el.focus(); el.blur()` produces exactly that: after `blur()`, `document.activeElement` is
   `<body>` again, yet Blink keeps the element as `previouslyFocusedElement`. This mirrors a
   real site where the user clicked an ad/input earlier and then scrolled back.
3. **That element must sit outside the narrowed viewport**, with `html{overflow-x:hidden}` on
   the page, so restoring focus necessarily scrolls sideways while the user gets no scrollbar.

(I got this wrong on the first attempts: focusing an element and leaving it focused breaks
condition 1, and a synthetic page without a "previously focused" element breaks condition 2 —
both silently produce no repro.)

### Expected

`window.scrollX` stays `0` before, during and after closing docked DevTools.

### Actual — Electron 45.5.0 (current stable), 3/3 runs identical

```
before  { w: 1100, x: 0,   active: 'BODY#' }
docked  { w: 545,  x: 0,   active: 'BODY#' }
after   { w: 1100, x: 430, active: 'A#target' }     <-- expected x: 0
```

Electron `39.8.10` produces the identical output (`x: 430`).

Note the `active` field: on unpatched Electron focus ends up on `A#target` inside the page, and
that is exactly what triggers Blink's `scrollIntoView`.

With the patch below, the same script prints:

```
before  { w: 1100, x: 0, active: 'BODY#' }
docked  { w: 545,  x: 0, active: 'BODY#' }
after   { w: 1100, x: 0, active: 'BODY#' }
```

### Analysis

Two separate paths hand focus to the inspected page while DevTools is being torn down.

**1. `InspectableWebContents::CloseDevTools()` unconditionally focuses the page**

```cpp
// shell/browser/ui/inspectable_web_contents.cc
embedder_message_dispatcher_.reset();
if (!is_guest())
  web_contents_->Focus();
```

This runs *while* the DevTools view is going away. Handing focus to the page makes Blink
restore the previously focused element and scroll it into view. The focus is dropped again right
after this call, so the hand-off does not achieve anything — it only causes the scroll.

(The same statement is still present on `main`.)

**2. Hiding the focused DevTools view makes `views` transfer focus to the page**

```cpp
// shell/browser/ui/inspectable_web_contents_view.cc
devtools_web_view_->SetVisible(false);      // this view currently holds focus
devtools_web_view_->SetWebContents(nullptr);
FlushPendingRootLayout(this);               // `DeprecatedLayoutImmediately()` on older branches
```

`views` moves focus to the next focusable view, i.e. `contents_web_view_`. Same outcome, second
path.

**Why Chromium itself is unaffected:** Chrome's `DevToolsWindow::SetIsDocked()` returns early
when the dock state did not change and never tears the frontend down and rebuilds it; page
layout there is synchronous as well. `InspectableWebContents` is Electron-specific, and the
inspected page rect arrives asynchronously from the DevTools frontend
(`SetInspectedPageBounds` → `SetContentsResizingStrategy`), which is what creates the window in
which the page rect momentarily falls back to the full container.

**A related variant (scrolled while still docked):** changing the dock side goes through
`InspectableWebContentsView::SetIsDocked()`, implemented as close-then-show:

```cpp
void InspectableWebContentsView::SetIsDocked(bool docked, bool activate) {
  CloseDevTools();          // Layout() then takes the "DevTools hidden" branch
  ...
  ShowDevTools(activate);
}
```

The layout flush inside `CloseDevTools()` makes `Layout()` call
`SetContentsViewBounds(GetContentsBounds())`, i.e. the page is briefly laid out at the full
window width (measured `innerWidth` 545 → 1100 → 545 within ~180 ms). Combined with the focus
hand-off, the page scrolls sideways while DevTools is still docked. Fixing the focus hand-off
alone does not cover this variant.

### Suggested fix

Do not hand focus to the page during teardown, and do not let the page rect jump back to the
full window width during a dock transition.

```diff
--- a/shell/browser/ui/inspectable_web_contents.cc
+++ b/shell/browser/ui/inspectable_web_contents.cc
@@ -453,8 +453,10 @@ void InspectableWebContents::CloseDevTools() {
       managed_devtools_web_contents_.reset();
     }
     embedder_message_dispatcher_.reset();
-    if (!is_guest())
-      web_contents_->Focus();
+    // Focusing the page here makes Blink restore the last focused element and
+    // scroll it into view. The focus is dropped again right after anyway, so
+    // leave restoring focus to the embedder, which also knows whether the
+    // window is in the foreground.
   }
 }
```

```diff
--- a/shell/browser/ui/inspectable_web_contents_view.cc
+++ b/shell/browser/ui/inspectable_web_contents_view.cc
@@ -164,9 +164,14 @@ void InspectableWebContentsView::CloseDevTools() {
     devtools_window_delegate_ = nullptr;
   } else {
+    // Hiding a focused view makes views transfer focus to the inspected page.
+    if (contents_web_view_)
+      contents_web_view_->SetFocusBehavior(views::View::FocusBehavior::NEVER);
     devtools_web_view_->SetVisible(false);
     devtools_web_view_->SetWebContents(nullptr);
     FlushPendingRootLayout(this);
+    if (contents_web_view_ && !in_dock_transition_)
+      contents_web_view_->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
   }
 }
```

```diff
 void InspectableWebContentsView::SetIsDocked(bool docked, bool activate) {
+  const bool was_transitioning = in_dock_transition_;
+  in_dock_transition_ = true;
   CloseDevTools();
   ...
   ShowDevTools(activate);
+  in_dock_transition_ = was_transitioning;
+  if (contents_web_view_)
+    contents_web_view_->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
 }
```

```diff
 void InspectableWebContentsView::Layout(PassKey) {
   if (!devtools_web_view_->GetVisible()) {
+    // Don't stretch the page back to the full window width mid-transition.
+    if (in_dock_transition_) {
+      LayoutSuperclass<View>(this);
+      return;
+    }
     SetContentsViewBounds(GetContentsBounds());
```

plus `bool in_dock_transition_ = false;` in `inspectable_web_contents_view.h`.
That is 46 lines across 3 files. I am happy to open a PR with it if you want it.

### Verification

Same script, same page, only the binary differs (3 runs each, identical results):

| Electron | before | docked | after |
| --- | --- | --- | --- |
| `45.5.0` stock | 0 | 0 | **430** |
| `39.8.10` stock | 0 | 0 | **430** |
| with the patch above (`39.8.10` base) | 0 | 0 | **0** |

Pixel-level check as well (`webContents.capturePage()` against a pre-dock baseline): 74.9% of
pixels differ without the patch, 0.3% with it (0.3% is carousel/animation noise).

### Notes

- Our app uses a frameless window with `titleBarStyle: 'hidden'` + `titleBarOverlay`, which
  needs a workaround for #35715 to get a right dock at all — but *this* issue is unrelated to
  WCO: the reproduction above uses a plain window.
- Related but distinct: #35715 (WCO forces `right` → `undocked`), #50807 (DevTools re-attaches
  on open), #49847 (docked DevTools and draggable regions).
