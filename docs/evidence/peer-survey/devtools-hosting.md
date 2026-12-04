# Hosting DevTools in our own view hierarchy vs. patching the kernel

**Scope.** Can BaoFlashBrowserNext stop maintaining DevTools kernel patches by hosting the
DevTools frontend itself — and if so, at what cost?

**Method.** Every mechanical claim below was read out of the local trees:

- Electron: `D:\electron-build-142\cr\src\electron` — **this tree already contains our
  patches 0010/0011/0012**. `git status` in that repo shows exactly three modified files
  (`shell/browser/ui/inspectable_web_contents.cc`, `..._view.cc`, `..._view.h`). Where a
  behaviour comes from *our* patch rather than upstream I say so explicitly, and I quote the
  upstream line numbers via `git show HEAD:<file>`.
- Chromium 142: `D:\electron-build-142\cr\src\content`, `...\chrome`, `...\ui\views`,
  `...\third_party\blink`, `...\third_party\devtools-frontend`.
- Our app: `app/src/main/devtools.ts`, `app/src/main/browser-window.ts`,
  `app/src/main/kernel-features.ts`, plus `docs/kernel/0010..0012`, `docs/adr/0005`,
  `docs/reports/2026-11-28-devtools-handoff.md`.

Nothing under `D:\electron-build-142` was modified.

**Reading note.** `shell/browser/browser.cc` was requested as a source for "DevTools frontend
paths". It contains **zero** DevTools references (255 lines, `grep -c evtools` = 0). The
frontend URL lives in `shell/browser/ui/inspectable_web_contents.cc:78-84` and the
`devtools://` response stack in `shell/browser/ui/devtools_ui*.cc` +
`shell/browser/electron_web_ui_controller_factory.cc`. I cite those instead.

---

## Q1 — What exactly does `openDevTools({mode})` do, docked vs undocked?

### 1.1 Entry point

`shell/browser/api/electron_api_web_contents.cc:2839-2867`:

```cpp
void WebContents::OpenDevTools(gin::Arguments* args) {
  if (type_ == Type::kRemote) return;
  if (!enable_devtools_) return;

  std::string state;
  if (type_ == Type::kWebView || type_ == Type::kBackgroundPage || !owner_window())
    state = "detach";                       // 2847-2850
  ...
  options.Get("mode", &state);              // 2857  (an explicit mode wins)
  options.Get("activate", &activate);
  options.Get("title", &title);
  inspectable_web_contents_->SetDockState(state);        // 2864
  inspectable_web_contents_->SetDevToolsTitle(...);
  inspectable_web_contents_->ShowDevTools(activate);     // 2866
}
```

So `mode` is not a switch inside the DevTools plumbing; it is reduced to two member
variables before anything is created.

### 1.2 `SetDockState` — where `mode` is interpreted

`shell/browser/ui/inspectable_web_contents.cc:396-403`:

```cpp
void InspectableWebContents::SetDockState(const std::string& state) {
  if (state == "detach") { can_dock_ = false; }
  else {
    can_dock_ = true;
    dock_state_ = (state.empty() || IsValidDockState(state)) ? state : "right";
  }
}
```

with `kValidDockStates = {"bottom","left","right","undocked"}` (`:160-165`).

Consequences that matter for everything below:

| `mode` passed | `can_dock_` | `dock_state_` | frontend URL gets `can_dock=` |
|---|---|---|---|
| `'left'` / `'right'` / `'bottom'` | `true` | that side | `true` |
| `'undocked'` | `true` | `"undocked"` | `true` (still re-dockable) |
| `'detach'` | `false` | (untouched) | empty |
| omitted / `''` | `true` | last used, default `"right"` | `true` |

`'undocked'` and `'detach'` differ **only** in `can_dock_` — same window, same code path. The
docs say the same thing in prose (`docs/api/web-contents.md:1948-1949`: *"In `undocked` mode
it's possible to dock back. In `detach` mode it's not."*).

### 1.3 The DevTools WebContents is created here

`shell/browser/ui/inspectable_web_contents.cc:416-446`:

```cpp
void InspectableWebContents::ShowDevTools(bool activate) {
  if (embedder_message_dispatcher_) {                       // 417  already open?
    if (managed_devtools_web_contents_) view_->ShowDevTools(activate);
    return;
  }
  activate_ = activate;
  embedder_message_dispatcher_ =
      DevToolsEmbedderMessageDispatcher::CreateForDevToolsFrontend(this);  // 427-428

  if (!external_devtools_web_contents_) {                   // 430  <-- the gate that
    managed_devtools_web_contents_ = content::WebContents::Create(  //     Q2 hinges on
        content::WebContents::CreateParams(web_contents_->GetBrowserContext()));  // 431-432
    managed_devtools_web_contents_->SetDelegate(this);      // 433
    api::WebContents::FromOrCreate(isolate, managed_devtools_web_contents_.get()); // 436
  }

  Observe(GetDevToolsWebContents());                        // 440
  AttachTo(content::DevToolsAgentHost::GetOrCreateFor(web_contents_.get())); // 441
  GetDevToolsWebContents()->GetController().LoadURL(
      GetDevToolsURL(can_dock_), content::Referrer(),
      ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());    // 443-445
}
```

Three things worth pinning down:

- The DevTools WebContents is created **in the inspected page's `BrowserContext`** (`:432`).
  That is why DevTools preferences (language, `currentDockState`) are per-Session/partition —
  the app already documents this in `app/src/main/devtools.ts:11-30`.
- `GetDevToolsURL()` (`:151-155`) formats `:78-84`:
  `devtools://devtools/bundled/devtools_app.html?remoteBase=…&can_dock=<true|''>&…&experiments=true`.
- The frontend document is served by Electron's own WebUI, not by Chromium's: `devtools://`
  is registered in `shell/browser/electron_browser_client.cc:738,744`;
  `electron_web_ui_controller_factory.cc` maps host `chrome::kChromeUIDevToolsHost` to
  `shell/browser/ui/devtools_ui.cc:15-23`, which installs `BundledDataSource` +
  `ThemeDataSource`; `devtools_ui_bundle_data_source.cc:126` serves the actual bytes through
  `content::DevToolsFrontendHost::GetFrontendResourceBytes()`.
- `DevToolsFrontendHost::Create()` is (re)created for the frontend's main frame in
  `InspectableWebContents::RenderFrameHostChanged` (`:980-989`) and that is what carries the
  `setIsDocked` / `setInspectedPageBounds` messages back to us
  (`content/browser/devtools/devtools_frontend_host_impl.cc:58-64,105-117`).

### 1.4 Where it is attached: `devtools_web_view_`

`shell/browser/ui/inspectable_web_contents_view.cc:74-92` (constructor):

```cpp
InspectableWebContentsView::InspectableWebContentsView(InspectableWebContents* iwc)
    : inspectable_web_contents_(iwc),
      devtools_web_view_(new views::WebView(nullptr)),      // 77
      title_(u"Developer Tools") {
  if (!iwc->is_guest() && iwc->GetWebContents()->GetNativeView()) {
    auto* contents_web_view = new views::WebView(nullptr);  // 81
    contents_web_view->SetWebContents(iwc->GetWebContents());  // 82-83
    contents_web_view_ = contents_web_view;
  } else {
    no_contents_view_ = new views::Label(u"No content under offscreen mode"); // 86
  }
  devtools_web_view_->SetVisible(false);                    // 89
  AddChildViewRaw(devtools_web_view_.get());                // 90
  AddChildViewRaw(GetContentsView());                       // 91
}
```

So the docked DevTools is a **sibling `views::WebView` inside the same `views::View` as the
inspected page**, hidden by default. `ShowDevTools` (`:108-133`) fills it:

```cpp
  } else {
    devtools_web_view_->SetVisible(true);                                  // 127
    devtools_web_view_->SetWebContents(iwc->GetDevToolsWebContents());     // 128-129
    devtools_web_view_->RequestFocus();                                    // 130
    DeprecatedLayoutImmediately();                                         // 131
  }
```

**Important for the app-side options below:** the `views::View` that the app gets as a
`WebContentsView` *is* this `InspectableWebContentsView` —
`shell/browser/api/electron_api_web_contents_view.cc:32-43`:

```cpp
WebContentsView::WebContentsView(v8::Isolate* isolate,
                                 gin_helper::Handle<WebContents> web_contents)
    : View(web_contents->inspectable_web_contents()->GetView()),   // 34
```

Therefore `window.contentView.addChildView(tab.view)` adds the *outer* split container. The
page/DevTools split inside it is owned by the kernel, and `View::setBounds()` on the app side
(`shell/browser/api/electron_api_view.cc:283-287`) only sets the outer rect. This is the single
most important structural fact for Q3.

### 1.5 `SetIsDocked(bool)` — the dock/undock switch

`shell/browser/ui/inspectable_web_contents.cc:746-752` (message handler) forwards to the view;
upstream `shell/browser/ui/inspectable_web_contents_view.cc:186`:

```cpp
void InspectableWebContentsView::SetIsDocked(bool docked, bool activate) {
  CloseDevTools();                                    // upstream:186 -> this file 211 (patched)

  if (!docked) {                                      // 213
    devtools_window_ = std::make_unique<views::Widget>();          // 214
    devtools_window_web_view_ = new views::WebView(nullptr);       // 215
    devtools_window_delegate_ = new DevToolsWindowDelegate(...);   // 216-217
    views::Widget::InitParams params(... TYPE_WINDOW);             // 219-221
    params.bounds = inspectable_web_contents()->dev_tools_bounds();// 223
    devtools_window_->Init(std::move(params));                     // 232
    ...
  }
  ShowDevTools(activate);                             // 237
}
```

So `SetIsDocked(true|false)` is **close-then-show with the same WebContents re-parented**:

| | docked (`true`) | undocked/detached (`false`) |
|---|---|---|
| host view | `devtools_web_view_` (child of the page's own view) | `devtools_window_` (`views::Widget` = own native window) |
| attach call | `devtools_web_view_->SetWebContents(...)` (`:128-129`) | `devtools_window_web_view_->SetWebContents(...)` (`:114-115`) |
| bounds source | `Layout()` math (§1.6) | `dev_tools_bounds()` pref (`:223`, persisting at `:89,101-113,323-347`, saved at `:95-97,158-161`) |
| who asks for it | frontend `setIsDocked(true)` | frontend `setIsDocked(false)`, **or** Electron itself when `!can_dock_` (`inspectable_web_contents.cc:565-566`) |

Who sends `setIsDocked`: the DevTools frontend.
`third_party/devtools-frontend/src/front_end/ui/legacy/DockController.ts:113-141` —
`setDockSide()` sets the body class, then

```ts
Host.InspectorFrontendHost.InspectorFrontendHostInstance.setIsDocked(
    dockSide !== DockState.UNDOCKED, this.setIsDockedResponse.bind(this, eventData));  // 137-138
```

→ `chrome/browser/devtools/devtools_embedder_message_dispatcher.cc:434-435`
(`RegisterHandlerWithCallback("setIsDocked", &Delegate::SetIsDocked)`) → Electron's
`InspectableWebContents::SetIsDocked`.

`can_dock` reaches the frontend only through the URL query param:
`entrypoints/main/MainImpl.ts:412` (`const canDock = Boolean(Runtime.queryParam('can_dock'))`)
→ `:430` `DockController.instance({forceNew: true, canDock})`; and when `!canDock`,
`DockController.ts:56-60` returns early after forcing `#dockSide = UNDOCKED` and **never
listens** to `currentDockState` — which is precisely why Electron has to call
`SetIsDocked(false)` itself in `LoadCompleted` (`inspectable_web_contents.cc:565-566`).

For the docked case Electron instead *pushes* a side into the frontend
(`inspectable_web_contents.cc:614-618`):

```cpp
    std::u16string javascript = base::UTF8ToUTF16(
        "EUI.DockController.DockController.instance().setDockSide(\"" +
        dock_state_ + "\");");
    GetDevToolsWebContents()->GetPrimaryMainFrame()->ExecuteJavaScript(javascript, ...);
```

and the frontend's `setDockSide` immediately calls back `setIsDocked(true)`, which arrives as
`InspectableWebContentsView::SetIsDocked(true, activate_)` → close-then-show.

### 1.6 The layout math

`shell/browser/ui/inspectable_web_contents_view.cc:273-305`:

```cpp
void InspectableWebContentsView::Layout(PassKey) {
  if (!devtools_web_view_->GetVisible()) {            // 274
    if (in_dock_transition_) {                        // 276-279  <-- OUR PATCH (0012)
      LayoutSuperclass<View>(this);
      return;
    }
    SetContentsViewBounds(GetContentsBounds());       // 280
    LayoutSuperclass<View>(this);                     // 282
    return;
  }

  gfx::Rect container_bounds(width(), height());      // 286
  gfx::Rect new_devtools_bounds;
  gfx::Rect new_contents_bounds;
  ApplyDevToolsContentsResizingStrategy(
      strategy_, container_bounds, &new_devtools_bounds, &new_contents_bounds);  // 289-290

  // DevTools cares about the specific position, so we have to compensate RTL
  // layout here.                                             <-- upstream code, NOT 0011
  new_devtools_bounds.set_x(GetMirroredXForRect(new_devtools_bounds));   // 294
  new_contents_bounds.set_x(GetMirroredXForRect(new_contents_bounds));   // 295

  devtools_web_view_->SetBoundsRect(new_devtools_bounds);   // 297
  SetContentsViewBounds(new_contents_bounds);               // 298
  LayoutSuperclass<View>(this);                             // 301
  if (GetDelegate()) GetDelegate()->DevToolsResized();      // 303-304
}
```

And the split itself, `chrome/browser/devtools/devtools_contents_resizing_strategy.cc:35-58`:

```cpp
void ApplyDevToolsContentsResizingStrategy(const DevToolsContentsResizingStrategy& strategy,
                                           const gfx::Rect& container_bounds,
                                           gfx::Rect* new_devtools_bounds,
                                           gfx::Rect* new_contents_bounds) {
  new_devtools_bounds->SetRect(container_bounds.x(), container_bounds.y(),
                               container_bounds.width(), container_bounds.height()); // 40-42
  const gfx::Rect& bounds = strategy.bounds();
  if (bounds.size().IsEmpty() && !strategy.hide_inspected_contents()) {
    new_contents_bounds->SetRect(container_bounds.x(), container_bounds.y(),
                                 container_bounds.width(), container_bounds.height()); // 46-48
    return;                                                                    // 49
  }
  int left  = std::min(bounds.x(),      container_bounds.width());   // 52
  int top   = std::min(bounds.y(),      container_bounds.height());  // 53
  int width = std::min(bounds.width(),  container_bounds.width());   // 54
  int height= std::min(bounds.height(), container_bounds.height());  // 55
  new_contents_bounds->SetRect(left + container_bounds.x(), top + container_bounds.y(),
                               width, height);                                 // 56-57
}
```

**This is the part that surprises people: `right` / `left` / `bottom` do not exist in this
code.** `ApplyDevToolsContentsResizingStrategy` always gives the DevTools view the *whole*
container and clips the page to a rectangle the **frontend** reports. The dock side lives
entirely in the frontend's own HTML:

- `DockController.setDockSide()` toggles `document.body.classList` (`DockController.ts:123-126`)
  which a CSS grid in the frontend turns into "panel on the right / left / bottom".
- `panels/emulation/InspectedPagePlaceholder.ts:48-64` (`dipPageRect()`) measures the
  placeholder element's `getBoundingClientRect()`;
- `:66-82` (`update()`) dispatches those bounds;
- `panels/emulation/AdvancedApp.ts:49-50,166-180` forwards them as
  `InspectorFrontendHost.setInspectedPageBounds(bounds)`;
- landing in `InspectableWebContents::SetInspectedPageBounds`
  (`inspectable_web_contents.cc:669-672`):

```cpp
void InspectableWebContents::SetInspectedPageBounds(const gfx::Rect& rect) {
  if (managed_devtools_web_contents_)                     // 670  <-- note the gate
    view_->SetContentsResizingStrategy(DevToolsContentsResizingStrategy{rect});
}
```

Two consequences:

1. The browser-side split is a **two-rect clip driven by renderer-reported geometry**, so the
   dock side is a *layout request*, not a kernel concept. (Chrome's own window does the same
   thing — `chrome/browser/devtools/devtools_window.cc:1608-1616` stores the same strategy.)
2. `SetInspectedPageBounds` is gated on `managed_devtools_web_contents_`. **With an external
   host (Q2) Electron never resizes the page**, because that member is null.

---

## Q2 — `setDevToolsWebContents()`

### 2.1 Implementation

`shell/browser/ui/inspectable_web_contents.cc:410-414` — the whole thing:

```cpp
void InspectableWebContents::SetDevToolsWebContents(content::WebContents* devtools) {
  if (!managed_devtools_web_contents_)          // 412
    external_devtools_web_contents_ = devtools;  // 413
}
```

plus `:369-374`:

```cpp
content::WebContents* InspectableWebContents::GetDevToolsWebContents() const {
  if (external_devtools_web_contents_) return external_devtools_web_contents_;
  else                                 return managed_devtools_web_contents_.get();
}
```

Binding: `shell/browser/api/electron_api_web_contents.cc:3880-3883` (note: no null check on the
argument — `SetDevToolsWebContents(null)` would dereference null at `:3882`).

**Answer: it does *not* bypass `InspectableWebContents`.** It swaps only the `WebContents`
token. Everything else still runs identically: `Observe(GetDevToolsWebContents())`,
`AttachTo(DevToolsAgentHost)`, `LoadURL(devtools://…?can_dock=…)`, the
`DevToolsEmbedderMessageDispatcher`, `DevToolsFrontendHost`, `LoadCompleted`, preference
handling, `devtools-opened`, extension injection.

What it *does* bypass is **placement**, because every call into `InspectableWebContentsView`
is gated on the managed member:

| site | gate |
|---|---|
| `inspectable_web_contents.cc:418-419` (`ShowDevTools`) | `if (managed_devtools_web_contents_) view_->ShowDevTools(activate);` |
| `inspectable_web_contents.cc:561-562` (`LoadCompleted`) | `if (managed_devtools_web_contents_) view_->ShowDevTools(activate_);` |
| `inspectable_web_contents.cc:670` (`SetInspectedPageBounds`) | `if (managed_devtools_web_contents_)` |
| `inspectable_web_contents.cc:748-749` (`SetIsDocked`) | `if (managed_devtools_web_contents_) view_->SetIsDocked(...)` |
| `inspectable_web_contents.cc:451-454` (`CloseDevTools`) | `if (managed_devtools_web_contents_) { view_->CloseDevTools(); …reset(); }` |

So with an external host: `devtools_web_view_` is never populated, `devtools_window_` is never
created, `is_dock_transition_` never matters, and the page is never resized by the kernel. The
app owns 100% of the geometry.

### 2.2 Can the app lay it out in its own `WebContentsView`?

**Yes.** Docs (`docs/api/web-contents.md:1864-1880`) bless it:

> "By default Electron manages the devtools by creating an internal `WebContents` with native
> view, which developers have very limited control of. With the `setDevToolsWebContents`
> method, developers can use any `WebContents` to show the devtools in it, including
> `BrowserWindow`, `BrowserView` and `<webview>` tag." — `:1873-1877`

and the exact ordering is demonstrated by an in-tree crash fixture,
`spec/fixtures/crash-cases/webview-move-between-windows/index.js:6-20`:

```js
const contentsView = new WebContentsView();
mainWindow.contentView.addChildView(contentsView);
mainWindow.webContents.setDevToolsWebContents(contentsView.webContents);
mainWindow.openDevTools();
contentsView.setBounds({ x: 400, y: 0, width: 400, height: 600 });
```

Ordering constraints I can confirm from source:

- **Must be called before the first `openDevTools()`** (`:412` silently ignores it once
  `managed_devtools_web_contents_` exists).
- **The host `WebContents` must not already be owned by a window** —
  `electron_api_web_contents_view.cc:203-207` rejects `options.webContents` when
  `owner_window() != nullptr`. Construct the view first, *then* `addChildView`, *then*
  attach (`WebContentsView::OnViewAddedToWidget:120-132` is what sets the owner window).
- Once set, the external pointer is only cleared in `WebContentsDestroyed`
  (`inspectable_web_contents.cc:996`), which fires when the host WC dies — after which the next
  `openDevTools()` silently reverts to a managed one.
- Closing does not destroy the host (`docs/api/web-contents.md:1879-1880`).

### 2.3 What breaks — source-grounded

| Capability | Status with a custom host | Evidence |
|---|---|---|
| `devtools-opened` event | **Works** | emitted from `InspectableWebContents::LoadCompleted` → `view_->GetDelegate()->DevToolsOpened()` (`:625-626`), unconditional; JS side `electron_api_web_contents.cc:2229-2252` |
| `devtools-closed` event | **Broken** | only emitted from `InspectableWebContents::WebContentsDestroyed()` (`:991-1004`), i.e. when the *observed* DevTools WC is destroyed. `CloseDevTools()` (`:448-469`) for an external host destroys nothing (the `reset()` is inside `if (managed_devtools_web_contents_)`), so `closeDevTools()` produces **no event**. Fires only if the app destroys its own host WC. |
| `webContents.isDevToolsOpened()` | **Always `false`** | `InspectableWebContents::IsDevToolsViewShowing()` = `managed_devtools_web_contents_ && view_->IsDevToolsViewShowing()` (`:471-473`). Breaks `toggleDevTools()` (`:2946-2951`) and our own `togglePageDevTools()` (`app/src/main/devtools.ts:200`). |
| `webContents.isDevToolsFocused()` | **Always `false`** | `electron_api_web_contents.cc:2902-2910` → `InspectableWebContentsView::IsDevToolsViewFocused()`, which only knows `devtools_window_web_view_` / `devtools_web_view_` (`view:188-195`). Our `closeAfterRemembering()` reads it indirectly via `contents.isDevToolsOpened()` (`devtools.ts:175`). |
| `devtools-focused` event | **Works** | `InspectableWebContents::OnWebContentsFocused` is a `WebContentsObserver` hook on the *observed* DevTools WC (`:1043-1049`) → `DevToolsFocused()` → `electron_api_web_contents.cc:2225-2227` |
| `inspectElement(x,y)` | Works **if DevTools is already open**; the auto-open path uses `OpenDevTools(nullptr)` (`:2953-2963`), i.e. `can_dock_=true` and the default side — wrong for a custom host. Open it yourself first. | `:376-379` + `:2953-2963` |
| DevTools extensions | **Works** | `AddDevToolsExtensionsToClient()` runs in `LoadCompleted` under `ENABLE_ELECTRON_EXTENSIONS`, host-independent (`:621-623,629-667`) |
| `setDevToolsTitle` / `getDevToolsTitle` | Meaningless (no Electron window to title) — consistent with the docs' own note that a title is only visible in `undocked`/`detach` (`docs/api/web-contents.md:1952,1975-1976,1982-1983`) | `:405-408,249-258` |
| `setDevToolsWebContents` twice / after open | Silently ignored | `:412` |
| pass `null` | Null-deref | `electron_api_web_contents.cc:3882` |
| Keyboard (`before-input-event`, Ctrl+Shift+C, F12) | **Improves.** The managed DevTools WC gets `SetDelegate(this)` (`:433`), and `InspectableWebContents::HandleKeyboardEvent` (`:1006-1011`) forwards to the *inspected page's* delegate. A custom host keeps its `api::WebContents` delegate (`InitWithWebContents`: `electron_api_web_contents.cc:1026`), so `PreHandleKeyboardEvent` (`:1445-1465`) fires `before-input-event` normally — the exact thing that does **not** work today and forced us into the injected-`keydown` workaround (`app/src/main/devtools.ts:251-257,278-310`). |
| Popup / context menus | **Reported broken on 39.x** — *not verifiable in our tree*; comes from Electron issues #49753 / #51962 / #52937 / #52981 summarised in `docs/evidence/peer-survey/wco-field-survey.md:457-464` | — |
| `<webview>` as host | Docs claim yes (`:1876`); a peer survey reports it does not connect on 43. **NOT VERIFIED** in this tree. `WebContentsView` is verified above. | — |

**Mode requirement (easy to get wrong).** With a custom host you must open with
`mode:'detach'`. Otherwise `can_dock_` stays `true`, `LoadCompleted` runs the
`SetDockState`/`setDockSide` path (`:571-618`) and the frontend lays itself out as *docked*
(body class + an `InspectedPagePlaceholder` occupying the page half) while nothing in the
browser splits anything and `SetInspectedPageBounds` is dropped at `:670` — a half-drawn
frontend over a full-bleed page.

---

## Q3 — Why does the dock transition scroll the page?

### 3.1 The call chain

```
DockController.setDockSide()                    devtools-frontend .../DockController.ts:113-141
  └─ InspectorFrontendHost.setIsDocked(docked)  :137-138
      └─ "setIsDocked" embedder message         chrome/.../devtools_embedder_message_dispatcher.cc:434-435
          └─ InspectableWebContents::SetIsDocked   inspectable_web_contents.cc:746-752
              └─ InspectableWebContentsView::SetIsDocked   view:197-241
                  └─ CloseDevTools()                       view:211 -> 152-182
                      ├─ devtools_web_view_->SetVisible(false)    view:176
                      └─ DeprecatedLayoutImmediately()            view:178
                  └─ (if undocked) create devtools_window_        view:213-235
                  └─ ShowDevTools(activate)                       view:237
```

Two independent kernel behaviours are stacked in that `CloseDevTools()`.

### 3.2 Step A — the page is briefly laid out at full window width

`CloseDevTools()` sets `devtools_web_view_->SetVisible(false)` and then calls
`DeprecatedLayoutImmediately()`. At that instant `Layout()` takes the *hidden* branch
(upstream `view:246`):

```cpp
  if (!devtools_web_view_->GetVisible()) {
    SetContentsViewBounds(GetContentsBounds());   // page := the entire container
```

`strategy_` is irrelevant in this branch — the page is unconditionally stretched to
`GetContentsBounds()`. Our measured timeline (`docs/reports/2026-11-28-devtools-handoff.md:130`):
`innerWidth` 545 → **1100** → 545 over ~180 ms. This step is **kernel-only**: while DevTools is
docked, the page's `views::WebView` bounds are set by `Layout()` → `SetContentsViewBounds()`
(`view:260-271,298`), never by the app. The app's `setBounds()` lands on the *outer*
`InspectableWebContentsView` (§1.4), so "keep the page view bounds fixed from the app while
toggling" is **not possible** for a docked panel — the app has no handle on the inner rect.

### 3.3 Step B — focus falls through to the page

`views::View::SetVisible(false)` calls `AdvanceFocusIfNecessary()`:
`ui/views/view.cc:631-661`, at `:646`. That is `ui/views/focus/focus_manager.cc:386-401`:

```cpp
  if (focused_view_ && !IsFocusable(focused_view_)) {
    AdvanceFocus(false);            // 396
    if (focused_view_ && !IsFocusable(focused_view_)) ClearFocus();  // 397-399
  }
```

The only other focusable child is the page's `views::WebView`, so focus lands there:
`ui/views/controls/webview/webview.cc:302-306` → `web_contents()->Focus()` →
`content/browser/web_contents/web_contents_impl.cc:6633-6636` →
`third_party/blink/.../web_frame_widget_impl.cc:1786-1795` →
`WebViewImpl::SetPageFocus(true)` (`.../exported/web_view_impl.cc:1984-2014`).

Our patch (0012, `view:167-175` and `:179-180`) blocks exactly this by forcing the page view's
`FocusBehavior` to `NEVER` around the hide, and 0012's first hunk removes the *other* hand-off
in `InspectableWebContents::CloseDevTools` — upstream `inspectable_web_contents.cc:455-456`:

```cpp
    if (!is_guest())
      web_contents_->Focus();
```

(our version keeps the call sites but not the call; see `:456-467` for the comment block).

### 3.4 Where the horizontal scroll itself comes from — and what I could *not* pin down

Honest boundary: steps A and B above are fully source-proven. The final "Blink turns a
narrowing viewport into `scrollX = 675`" link is **not** something I can prove from the local
tree alone, because for a plain, non-editable element — 4399's was
`<a class="skinlk-r">` per `handoff:133` — the two obvious scroll-on-focus paths do **not**
apply:

- `WebViewImpl::SetPageFocus` only calls `UpdateSelectionOnFocus(kRestore)` when
  `element->IsTextControl()` (`web_view_impl.cc:2000-2001`);
- `Document::UpdateSelectionAfterLayout` (`document.cc:8418-8425`) only runs when
  `should_update_selection_after_layout_` is set, which in the tree is armed only for
  `HTMLInputElement` (`html_input_element.cc:589-592`).

What *is* in the tree, and is the most plausible mechanism, is
`Element::UpdateSelectionOnFocus` (`element.cc:7663-7729`). It deliberately suppresses
horizontal motion — but **only for partially-visible elements**:

```cpp
      params->align_x->rect_partial = mojom::blink::ScrollAlignment::Behavior::kNoScroll;  // 7721-7722
      scroll_into_view_util::ScrollRectToVisible(*GetLayoutObject(),
                                                 BoundingBoxForScrollIntoView(), ...);    // 7724-7726
```

against the defaults in `third_party/blink/public/mojom/scroll/scroll_into_view_params.mojom:16-31`:

```
  Behavior rect_visible = kNoScroll;
  Behavior rect_hidden  = kCenter;      // <-- fully-outside elements get CENTERED
  Behavior rect_partial = kClosestEdge;
```

i.e. an element that ends up **entirely** outside the horizontal viewport is centred, which
does scroll horizontally. That matches the measured geometry (element right edge ≈ 900 CSS;
viewport ≈ 531 CSS after docking; measured `scrollX` 675) — but I am labelling this
**inference**, not a proven chain, because I could not find the exact call site that runs this
for a non-editable, not-currently-focused `<a>` on focus restore. The alternative candidates are
(a) scroll anchoring (`.../core/layout/scroll_anchor.cc`, invoked from
`Document::UpdateStyleAndLayout`'s tail at `document.cc:3165-3176`) and (b) the page's own
`resize`/`focus` JS reacting to the 1100→545 change. I did not falsify either.

What is *not* in doubt is the empirical part, which is what the decision needs:

| kernel | open → close, fixed `right` | source |
|---|---|---|
| upstream (0010+0011) | `scrollX` 0 → **675** → **675** | `handoff:147-153` |
| + 0012 | 0 → **0** → **0** | same |
| upstream, `mode:'detach'` | 0, 4/4 runs | `handoff:173-179` |
| upstream, `mode:'bottom'` | 0 in 15/16 runs (1 hit) | `handoff:186` |

### 3.5 Condition, and what the app can avoid

**Condition (as established by our own data):** the page must be *wider than the narrowed
viewport*, and the DevTools view must be **focused** when it is hidden/re-shown. Side docking
guarantees the narrowing; `bottom` only narrows vertically, hence the much lower hit rate —
and the fact that it hits *at all* (1/16 with **no runtime dock change**) is the key data point:

> **Merely never changing the dock side at runtime does not eliminate the bug.** It only
> removes the *setIsDocked* entry point; plain `openDevTools` → `closeDevTools` still runs
> `InspectableWebContentsView::CloseDevTools` (step A + B) and
> `InspectableWebContents::CloseDevTools` (the `web_contents_->Focus()` hand-off).

**What the app controls:**

- which `mode` to open with, and therefore whether the viewport is ever narrowed at all;
- whether it calls `EUI…setDockSide()` at runtime (it does not any more —
  `app/src/main/devtools.ts:296-307`);
- *when* it closes DevTools relative to focus;
- the bounds of the **outer** `WebContentsView` per tab
  (`app/src/main/browser-window.ts:1050,1056,1566,2590,2777`).

**What only the kernel controls:**

- the inner page rect while docked (`Layout()` → `SetContentsViewBounds`);
- the transient full-width pass inside `CloseDevTools()` (step A);
- the focus hand-off performed by `views` when the focused DevTools view hides (step B);
- `web_contents_->Focus()` inside `InspectableWebContents::CloseDevTools`
  (upstream `:455-456`).

The app-side mitigation that *does* exist is the one we already ship: a `devtools-closed`
handler that detects an unrestored viewport and forces a re-layout
(`app/src/main/browser-window.ts:1513-1606`). Per `docs/adr/0005-…:107-109` it cannot pull
`scrollX` back — a later scroll overwrites it. So: **the scroll is kernel-owned; no app-side
arrangement removes it while DevTools is docked.**

---

## Q4 — Is a detached `BrowserWindow` the same `InspectableWebContents`?

**Yes, byte-for-byte the same object.** `mode:'detach'` never leaves
`InspectableWebContents`; it only sets `can_dock_ = false` (§1.2). The difference is one
`unique_ptr` member and which host view is populated (§1.5):

| | docked (`left`/`right`/`bottom`) | `undocked` / `detach` |
|---|---|---|
| `can_dock_` | `true` | `undocked`: `true` / `detach`: `false` |
| `devtools_web_view_` | populated, visible, inside the page's view | empty, hidden |
| `devtools_window_` | `nullptr` | `std::unique_ptr<views::Widget>`, own native window (`view:214-235`) |
| `devtools_window_delegate_` | `nullptr` | `DevToolsWindowDelegate` (`view:27-72`) |
| native window close | n/a | `OnWindowCloseRequested` → `CloseDevTools()` (`view:62-65`) |
| bounds | `Layout()` math | `dev_tools_bounds()` pref (`inspectable_web_contents.cc:89,101-113,323-347`) |
| page viewport affected? | **yes** (clipped to reported rect) | **no** — `SetInspectedPageBounds` still runs (managed WC exists) but the page is full-window anyway |
| DevTools zoom | `GetDevToolsZoomLevel()` per-pref (`:534-540,845-860`) | same |

`DevToolsWindowDelegate` is a `views::ClientView`/`views::WidgetDelegate` pair — a genuine
top-level window owned by the *view*, with `GetDevToolsWindowIcon()` supplied by the app's
`InspectableWebContentsViewDelegate` (`:40-41`, `inspectable_web_contents_view_delegate.cc:10-12`).

**Would hosting DevTools in our own `BrowserWindow` without `setDevToolsWebContents` be
possible? No.** The DevTools `WebContents` is created privately inside
`ShowDevTools` (`inspectable_web_contents.cc:431-432`) and there is no API to hand it to a
window. The one "clever" route — read
`webContents.devToolsWebContents` (`electron_api_web_contents.cc:3885-3890`,
`docs/api/web-contents.md:2430-2436`) and pass it as
`new WebContentsView({ webContents })` — is closed off twice over:

1. `WebContentsView::New` throws `"options.webContents is already attached to a window"` when
   `owner_window() != nullptr` (`electron_api_web_contents_view.cc:203-207`), and
2. `DevToolsOpened` attaches the DevTools WC to the inspected page's window before you could
   ever see it (`electron_api_web_contents.cc:2243-2249`).

So: **either Electron's own `devtools_window_`, or `setDevToolsWebContents` into a host you
own. There is no third path.**

---

## Q5 — Which patches die under each alternative?

Reminder of what each patch does:

| patch | scope | our lines |
|---|---|---|
| **0010** `devtools-dock-right-wco` | `LoadCompleted` WCO guard: let `right` through when `--bao-devtools-dock-right` is present (`inspectable_web_contents.cc:603-611`; `base/command_line.h` include) | 27-line diff (superseded by 0011 in the tree) |
| **0011** `devtools-dock-right-rtl-left` | same guard, but scoped to the `right` branch so the RTL `left` → `undocked` protection survives (`IsAppRTL()`, `application_info.cc:52-57`) | 32-line diff |
| **0012** `devtools-dock-keeps-page-scroll` | `in_dock_transition_` in `SetIsDocked`/`Layout`/`CloseDevTools`, `FocusBehavior::NEVER` around the hide, and removal of `web_contents_->Focus()` in `InspectableWebContents::CloseDevTools` | 105-line diff |

Total in the tree today: 3 files, **61 insertions / 3 deletions**
(`git diff --stat` in `D:\electron-build-142\cr\src\electron`).

### (a) `mode:'detach'` floating window

**Patches removed: all three.** The WCO guard sits inside the `else` branch of
`if (!can_dock_)` (`inspectable_web_contents.cc:565-613`), and `detach` sets
`can_dock_ = false`, so the guard — and therefore both 0010 and 0011 — never runs. 0012's
targets also disappear: `devtools_web_view_` is never shown, so `Layout()`'s DevTools branch is
dead; `CloseDevTools()` takes the `devtools_window_` branch (`view:157-165`), which neither
hides a focused docked view nor re-lays-out the page; and the page viewport was never narrowed.
Measured: `scrollX` 0 in 4/4 (`handoff:173-179`).

*Residual:* 0012's first hunk sits in `InspectableWebContents::CloseDevTools` (upstream
`:455-456` `web_contents_->Focus()`), which still runs for a detached window. Our measurements
say it does not scroll there, because the page is already full-width and unfocused. So the
hunk becomes inert rather than unnecessary-in-principle — a distinction worth keeping if the
patch is ever split.

*Capability lost:* **in-window side-by-side DevTools is gone entirely.** DevTools becomes a
separate OS window: it can be covered by the main window, is not part of the app's view
hierarchy (no border-radius/clip/theming), the close button destroys rather than docks, and
`kernel-features.ts`'s `DockSide` type (`'bottom'|'left'|'right'`) would have to grow or the
`desiredSide()` normalisation (`app/src/main/devtools.ts:107-140`, which explicitly excludes
`undocked`/`detach`) would have to be reversed. This is exactly the option `ADR-0005:58-69`
rejected on product grounds, and the old project used only because it never left that state
(`handoff:159-182`).

### (b) `setDevToolsWebContents` into our own `WebContentsView`

**Patches removed: all three,** with the same reasoning as (a) — the recommended mode is
`'detach'`, so `can_dock_ = false` and every `InspectableWebContentsView` path is gated off by
`managed_devtools_web_contents_` (§2.1). 0012's view-side hunks reference code that simply is
not reachable.

*Capability:* in-window docking **is preserved** — but we now own it. We must implement: the
split layout (page view + host view bounds per frame), the dock-side UI/state (we already have
`devtools.ts`'s `observedSides` / pref machinery to reuse), the toggle key path, and the
loss-of-function workarounds in the table in §2.3 (`isDevToolsOpened()`,
`devtools-closed`, `isDevToolsFocused()` — our `togglePageDevTools()` reads
`contents.isDevToolsOpened()` at `devtools.ts:200`, so it needs a new source of truth).

*Secondary wins:* `before-input-event` starts working on the DevTools host, so the
`console-message`-bridge hack (`devtools.ts:259-310`, and the `0xFFFF0003` crash note at
`:283-291`) can be deleted; `isDevToolsFocused()`'s view-coupled implementation stops being a
liar; and `SetInspectedPageBounds`'s gate stops mattering because we already size the page.

*Risk:* the host lifecycle rules in §2.2 are unforgiving (one-shot attachment, host not
destroyed by `closeDevTools()`, silent fallback to managed after the host dies), and per the
peer survey the DevTools popup-menu regression is known-broken **on 39.x specifically**
(`wco-field-survey.md:457-464, 498-501`) — i.e. the version we ship.

### (c) Keep the built-in docked DevTools, but guarantee it never changes dock side at runtime

**Patches removed: none.**

- **0010/0011 stay.** The WCO rewrite is applied at *open* time in `LoadCompleted`, not on
  dock-side changes (`inspectable_web_contents.cc:584-613`, guarded by
  `IsWindowControlsOverlayEnabled()`); never calling `setDockSide` at runtime changes nothing
  about it. Our app already stopped doing that (`devtools.ts:296-307`) and still needs the
  patch to get `right` at all.
- **0012 stays.** See §3.5 — the `bottom` 1/16 hit with no runtime dock change proves the
  trigger is plain close, not the dock-side switch. `right` is 4/4 regardless.

*So (c) is not an alternative; it is a description of what we already do, plus the hope that
the residual path is rare.* It buys a lower *probability* of the artifact (`bottom` ≪ `right`),
which is already realised today by `kernel-features.ts`'s fallback, not by (c).

### (d) Status quo

**Patches removed: none; capability lost: none.** Cost is the rebase: 3 files / 61 added lines,
touching one function (`LoadCompleted`) plus one view class, against a policy the maintainers
have declared intentional (`wco-field-survey.md:481-486`).

### Decision matrix

| alternative | patches removed | capability lost | risk | effort |
|---|---|---|---|---|
| **(a)** `mode:'detach'` floating window | 0010, 0011, 0012 (all 3) | **Side-by-side DevTools.** Separate OS window: coverable, outside our view tree, no shared chrome/theming; contradicts ADR-0005's product decision; requires rewriting `desiredSide()`/`DockSide` normalisation (`devtools.ts:107-140`) to *allow* a floating state it currently forbids | **Low** (no new code paths, uses Electron's own `devtools_window_`), but a deliberate product downgrade users will read as "DevTools won't open" (`ADR-0005:60-62`) | **S** — flip `mode`, relax `DockSide`, delete 3 patches, rebuild kernel **without** them |
| **(b)** `setDevToolsWebContents` + our own `WebContentsView` | 0010, 0011, 0012 (all 3) | Nothing user-visible **if** we build the split ourselves. What *we* must re-implement or work around: `isDevToolsOpened()` (always false → breaks our toggle), `devtools-closed` (never fires), `isDevToolsFocused()` (always false), `inspectElement` auto-open, dock-side persistence UI, per-frame host layout, host re-creation on `render-process-gone` | **Medium-high.** Attachment is one-shot and silently degrades (§2.2); popup-menu regression is documented broken on **39.x**; native view paints above all HTML; another peer app needed ~8 workarounds. Proven in production by Orca, but on 43+ | **L** — new `devtools-host.ts` module, rewritten toggle/persistence, new smoke tests, plus a kernel rebuild without 0010–0012 |
| **(c)** built-in docked, never change side at runtime | **none** | `right` dock still needs 0010/0011; the scroll still needs 0012 (proven by the `bottom` 1/16 hit and `right` 4/4) | **Low** — it is today's behaviour | **S** — but buys nothing beyond what we already ship |
| **(d)** status quo | — | — | **Medium** — rebase 3 files / 61 lines per Electron bump against an "intentional" upstream policy; 0012 is also the substance of our open upstream #56086 | **S per bump** (already paid; incremental ~2 steps per rebuild, `handoff:41-47`) |

---

## Recommendation candidates

> **Everything in this section is inference** — reasoning over the citations above plus our own
> measurements. No source states these conclusions.

**1. Do not adopt (a). It trades a maintenance cost we have already paid for a product
capability we deliberately chose.** We have the measurements showing `detach` is immune to the
scroll (`handoff:173-179`) and the ADR explicitly considered and rejected it
(`ADR-0005:58-69`). Nothing in the source changes that trade. It is only a fallback if the
kernel patch chain ever becomes unmaintainable — and even then, (b) dominates it, because (b)
also removes the patches while *keeping* docking.

**2. (b) is the only alternative that removes all three patches without losing docking — and it
is a bigger project than it looks.** The two facts that decide it:
- it genuinely bypasses the kernel split (every `InspectableWebContentsView` call is gated on
  `managed_devtools_web_contents_`, §2.1), so 0010/0011/0012 all become dead code, not merely
  unused;
- but it also removes the three things our app currently *reads* from Electron —
  `isDevToolsOpened()`, `devtools-closed`, `isDevToolsFocused()` — and `togglePageDevTools()`
  depends on the first and third (`devtools.ts:200,175`). That is a rewrite of
  `devtools.ts`, not a swap of one call.

The honest pricing: (b) converts a **61-line rebase problem** into a **~300-line layout +
lifecycle module we own**, and it inherits the 39.x popup-menu regression. It is the right
answer if we expect to keep accumulating kernel patches; it is the wrong answer if 0010–0012
are the only ones we would have to carry anyway.

**3. Keep (d), but pre-commit to a trigger for revisiting.** Concretely, the criterion that
should flip us to (b) is not "another Electron bump" but a measurable event: either
(a) the 0010/0011 hunks conflict on two consecutive upstream bumps, or (b) upstream lands
#56086 and we discover 0012 has become the only carry. Until then the patches are cheap
(`git diff --stat`: 3 files, 61 lines) and (b) is the expensive one.

**4. Regardless of which we choose, three app-side facts are worth acting on now:**

- **`kernel-features.ts` is the right seam.** `KERNEL_DOCKS_DEVTOOLS_RIGHT`
  (`app/src/main/kernel-features.ts:21`) already gates `right` and already has a documented
  fallback path; (a) and (b) both land as changes behind that constant plus `desiredSide()`,
  not as a rewrite of `browser-window.ts`.
- **`devtools.ts` is the real cost centre in (b).** Three of its four functions
  (`togglePageDevTools`, `closeAfterRemembering`, `bindDevToolsKeys`) exist *because* Electron
  gives us no first-class DevTools state. Under (b), `bindDevToolsKeys` disappears (native
  `before-input-event` works on our own host) but `closeAfterRemembering`'s entire reason —
  "the frontend knows the dock side and we can't" — is replaced by "we know, we laid it out".
- **The `bottom` 1/16 data point should be promoted out of a footnote.** It is the only
  evidence we have that the scroll is not a side-dock artifact, and it is the single fact that
  makes option (c) a non-option. It currently lives only in
  `handoff:186` and `ADR-0005:45`.

**5. One cheap experiment before committing to anything.** Under (b) the plan requires a host
`WebContents` that must not be navigated and must be re-created per open. Our `WebContentsView`
constructor already refuses an already-owned `webContents`
(`electron_api_web_contents_view.cc:203-207`), and the in-tree fixture
(`spec/fixtures/crash-cases/webview-move-between-windows/index.js`) exercises the exact
attach/detach sequence on our version. A one-day spike that ports
`app/src/main/devtools.ts` to that sequence, with the existing
`app/tests/smoke/devtools-dock-scroll.test.cjs` re-pointed at our own host, would settle the
(b)-vs-(d) question with numbers instead of estimates — in particular whether the popup-menu
regression actually bites on 39.8.10, which is the one caveat I could not check in this tree.

---

## Appendix — what I could not determine from source

1. **The exact Blink call site that performs the horizontal scroll** for a non-editable,
   not-currently-focused element (§3.4). Steps A and B are proven; the renderer-side trigger is
   inferred from `scroll_into_view_params.mojom:28-30` (`rect_hidden = kCenter`) matching the
   measured geometry. Scroll anchoring and page `resize` JS were not falsified.
2. **Whether `<webview>` can host the frontend on 39.8.10.** Docs say yes
   (`docs/api/web-contents.md:1876`); a peer survey reports it cannot on 43
   (`wco-field-survey.md:447-448`). Not tested here; `WebContentsView` *is* verified
   (in-tree fixture).
3. **Whether the DevTools popup/context-menu regression (#49753/#51962 → fixed by
   #52937/#52981) affects 39.8.10.** The survey places 39.x inside the broken window; I could
   not verify that from this tree (no issue data locally).
4. **`show_devtools_`** (named in the task) does not exist in this tree — grep over
   `inspectable_web_contents.{cc,h}` and `electron_api_web_contents.cc` returns nothing. The
   equivalent state is `InspectableWebContentsView::devtools_visible_` (`view.h:86`) plus
   `InspectableWebContents::frontend_loaded_` (`inspectable_web_contents.h:263`).
5. **`dev_tools_bounds` / `can_dock_` / `is_guest()`** exist as named:
   `dev_tools_bounds()` `inspectable_web_contents.h:80-82`, `can_dock_` `:242`, `is_guest()`
   `:59`. `is_guest()` matters here only in the view constructor (`view:79-87`: guests get a
   "No content under offscreen mode" label instead of a page view) and in the removed
   focus hand-off (upstream `inspectable_web_contents.cc:455`).
