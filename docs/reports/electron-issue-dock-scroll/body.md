### Background

`closeDevTools()` on a **docked** DevTools leaves the inspected page horizontally scrolled.
The page does not scroll back, and on sites that declare `html { overflow-x: hidden }`
(the vast majority of real sites) the user cannot scroll back manually either — no horizontal
scrollbar is shown. The visible result is "content stops halfway, the right side is blank",
recoverable only by navigating or reloading.

### Environment

- Electron: `39.8.10` (logic is the same on `main`)
- OS: `Windows 10.0.26300 x64`
- Trigger: page wider than the viewport **and** `html{overflow-x:hidden}` **and** DevTools
  opened with `mode: 'right'` (or `'left'`)

### Reproduction

```js
// repro.js — run with: <path-to>/electron.exe repro.js
const { app, BrowserWindow, WebContentsView } = require('electron')

const targetUrl = process.argv[2] || 'https://www.4399.com/'

const SHELL = `<!doctype html><meta charset="utf-8">
<style>body{margin:0;background:#222;color:#eee}input{margin:8px;width:400px}</style>
<input id="addr" value="address bar">`

const READ_EXPR = [
  '({',
  '  w: innerWidth,',
  '  x: Math.round(window.scrollX),',
  '  docW: document.documentElement.scrollWidth,',
  '  active: document.activeElement ? (document.activeElement.tagName + "." + String(document.activeElement.className || "")) : ""',
  '})'
].join('\n')

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 760, show: true })
  const view = new WebContentsView()
  win.contentView.addChildView(view)
  view.setBounds({ x: 0, y: 60, width: 1100, height: 700 })   // 60px "toolbar", rest is the page

  const page = view.webContents
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SHELL))
  await page.loadURL(targetUrl)
  await wait(2500)

  // Focus lives outside the page — like a user pressing F12 from the toolbar.
  win.focus()
  win.webContents.focus()
  await wait(400)

  const read = () => page.executeJavaScript(READ_EXPR)
  const before = await read()
  console.log(`scrollXBefore=${before.x} innerWidth=${before.w} docW=${before.docW} active=${before.active}`)
  if (!(before.docW > before.w + 200)) {
    console.log('SKIP: page is not wider than the viewport')
    await app.quit()
    return
  }

  page.openDevTools({ mode: 'right' })
  await wait(2000)
  const docked = await read()
  console.log(`scrollXDocked=${docked.x} innerWidth=${docked.w} active=${docked.active}`)

  page.closeDevTools()
  await wait(1800)
  const after = await read()
  console.log(`scrollXAfter=${after.x} innerWidth=${after.w} active=${after.active}`)

  console.log(docked.x !== 0 || after.x !== 0
    ? `REPRODUCED: page scrolled horizontally (docked=${docked.x}, after=${after.x})`
    : 'OK: page kept its scroll position')
  await app.quit()
})
```

**Note on the URL:** this reproduces with a real page. I could not build a self-contained
synthetic page that reproduces, and I want to be upfront about why rather than ship a fixture
that silently does nothing. Three conditions all have to hold at once:

1. when the dock happens, `document.activeElement` must **not** already be inside the page
   (otherwise hiding the DevTools view has no focus to hand over) — a shell/toolbar focus
   satisfies this, which is what the code above does;
2. the page must have an element that Blink remembers from earlier interaction, so that when
   the page does receive focus it restores that element and calls `scrollIntoView`;
   on `4399.com` that is a 450px-wide empty `<a class="skinlk-r">` ad hotspot;
3. the page must be wider than the viewport with `html{overflow-x:hidden}`.

My synthetic attempts satisfied (1) and (3) but not (2): an explicit `.focus()` leaves
`activeElement` inside the page, so condition (1) no longer holds. I would be happy to add a
self-contained reproduction if you can tell me a reliable way to make Blink hold a
"previously focused but currently unfocused" element in a plain page.

### Expected

`window.scrollX` stays `0` before, during and after closing docked DevTools.

### Actual (stock 39.8.10, reproduced 2/2 runs)

```
scrollXBefore=0   innerWidth=1100  docW=1483  active=BODY.
scrollXDocked=0   innerWidth=545               active=BODY.
scrollXAfter=398  innerWidth=1100              active=A.skinlk-r     <-- scrolled
```

With the patch below, the same script prints `scrollXAfter=0` and `active=BODY.skinbody`.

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
restore the previously focused element and scroll it into view. Note the focus is dropped again
right after this call, so the hand-off does not even achieve anything.

**2. Hiding the focused DevTools view makes `views` move focus to the page**

```cpp
// shell/browser/ui/inspectable_web_contents_view.cc
devtools_web_view_->SetVisible(false);      // this view currently holds focus
devtools_web_view_->SetWebContents(nullptr);
DeprecatedLayoutImmediately();
```

`views` transfers focus to the next focusable view, i.e. `contents_web_view_`. Same outcome.

**Why Chromium itself is not affected:** Chrome's `DevToolsWindow::SetIsDocked()` returns early
when the dock state did not change and never tears the frontend down and rebuilds it; page
layout is also synchronous there. `InspectableWebContents` is Electron-specific, and the
inspected page rect comes from the DevTools frontend asynchronously
(`SetInspectedPageBounds` → `SetContentsResizingStrategy`), which is what creates the window in
which the page rect momentarily falls back to the full container.

**A related variant (scrolled while *docked*):** changing the dock side goes through
`InspectableWebContentsView::SetIsDocked()`, which is close-then-show:

```cpp
void InspectableWebContentsView::SetIsDocked(bool docked, bool activate) {
  CloseDevTools();          // Layout() then takes the "DevTools hidden" branch
  ...
  ShowDevTools(activate);
}
```

The `DeprecatedLayoutImmediately()` inside `CloseDevTools()` makes `Layout()` run
`SetContentsViewBounds(GetContentsBounds())`, i.e. the page is briefly laid out at the full
window width (measured `innerWidth` 545 → 1100 → 545). That bogus resize, combined with the
focus hand-off, scrolls the page while DevTools is still docked. This variant needs the
async-page-rect host, which is why the script above exercises the simpler close path; the fix
is the same.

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
+    // leave it to the embedder to restore focus deliberately.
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
     DeprecatedLayoutImmediately();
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
That is 46 lines across 3 files; I can open a PR with it if you want it.

### Verification

Same script, same page, only the binary differs:

| Electron | before | docked | after |
| --- | --- | --- | --- |
| 39.8.10 stock | 0 | 0 | **398** |
| with the patch above | 0 | 0 | **0** |

Pixel-level check as well (`webContents.capturePage()` vs. a pre-dock baseline): 74.9% of pixels
differ without the patch, 0.3% with it (0.3% is carousel/animation noise).

### Notes

- Our app uses a frameless window with `titleBarStyle: 'hidden'` + `titleBarOverlay`, which
  needs a workaround for #35715 to get a right dock at all — but *this* issue is unrelated to
  WCO: the reproduction above uses a plain window.
- Related but distinct: #35715 (WCO forces `right` → `undocked`), #50807 (DevTools re-attaches
  on open), #49847 (docked DevTools and draggable regions).
