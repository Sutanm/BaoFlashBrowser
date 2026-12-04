# Field survey: custom window chrome on Windows + WCO with docked DevTools

**Scope.** How real shipping Electron apps build custom window chrome on Windows, whether
anyone actually ships Window Controls Overlay (WCO) *together with* docked DevTools, and
whether our `--bao-devtools-dock-right` source patch is really necessary.

**Date of survey.** 2026-12-01. Electron `main` pinned at commit
[`38b526c84ab96e96c25fc91a4f1e570f48a2c44d`](https://github.com/electron/electron/commit/38b526c84ab96e96c25fc91a4f1e570f48a2c44d)
(2026-11-30) for `main` line references; the `39-x-y` branch is cited separately because we
ship **Electron 39.8.10** (release published 2026-05-05,
[releases/tag/v39.8.10](https://github.com/electron/electron/releases/tag/v39.8.10)).

**Evidence discipline.** Every claim below is tagged:

- **[src]** — read directly from source I fetched (raw.githubusercontent / sparse clone). File:line given.
- **[issue]** — read from the GitHub REST API (body, comments, timeline). Issue/PR number given.
- **[docs]** — read from Electron's own `docs/` tree in the clone.
- **[2nd]** — blog, Stack Overflow, or an unverified comment. Explicitly secondhand.

Anything I could not verify is marked **NOT VERIFIED**. There is a fair amount of that:
proprietary apps (Slack, Discord, Notion, Obsidian, Figma, Teams) are closed-source and I did
**not** disassemble their `app.asar`, so for those I only report what a public first-party
statement or source file actually shows.

---

## Summary table of apps

| App | Windows chrome strategy | Uses WCO? | Evidence |
|---|---|---|---|
| **VS Code** | `titleBarStyle:'hidden'` + `titleBarOverlay` (WCO), with a user override to draw its own buttons or hide them | **Yes — the flagship WCO adopter** | [src] `windowImpl.ts` L192/199/241/247-254/527-570, `window.ts` L405-409/457-475/486-503, `titlebarpart.css` L389-414 (links below) |
| **teams-for-linux** (= Microsoft Teams client, reverse-engineered wrapper) | `titleBarStyle:'hidden'` + `titleBarOverlay`, transparent overlay over Teams' own 48px bar | **Yes**, opt-in via `window.titleBar:"integrated"` | [src] [`app/mainAppWindow/titleBar.js`](https://github.com/IsmaelMartinez/teams-for-linux/blob/main/app/mainAppWindow/titleBar.js) whole file; `browserWindowManager.js` L120-121 |
| **Hyper** | `frame: false` on Win/Linux, `frame:true`+`hiddenInset` on macOS → fully custom HTML chrome | **No** | [src] [`app/ui/window.ts`](https://github.com/vercel/hyper/blob/canary/app/ui/window.ts) L42-46 |
| **VS Code, `window.controlsStyle: custom\|hidden`** | `frame:false`-style path: VS Code draws its own 138px caption container with CSS icons, or hides it | No (WCO switched off) | [src] `window.ts` L470-474/495-500, `titlebarpart.css` L411-419 |
| **Orca** (`stablyai/orca`) | Hosts page DevTools in its **own `WebContentsView`** instead of using Electron's docking | N/A (solves a different axis) | [issue] [PR #33003](https://github.com/stablyai/orca/pull/33003) merged 2026-10-25; [src] `src/main/browser/browser-guest-devtools-dock.ts` |
| **Microsoft Teams** (official Windows client) | Believed WCO, per teams-for-linux's own comment "the way the official Windows client looks" | **Likely yes, NOT VERIFIED** | [2nd] code comment in `titleBar.js` L5-7 |
| **Slack** | unknown | **NOT VERIFIED** | No first-party source found. `frame:false`+custom buttons is the common belief, but I found no primary evidence. |
| **Discord** | unknown | **NOT VERIFIED** | Only a Stack Overflow question citing "Electron apps like Github Desktop or Discord" as custom-titlebar examples — [2nd] [SO 76249862](https://stackoverflow.com/questions/76249862) |
| **Notion** | unknown | **NOT VERIFIED** | Only a Notion-hosted blog page about client theming — [2nd], and it does not name the chrome API |
| **Obsidian** | unknown | **NOT VERIFIED** | `help.obsidian.md` renders client-side; raw markdown not fetchable. No public source. |
| **Figma desktop** | unknown | **NOT VERIFIED** | Only a third-party Chinese design-system article — [2nd] |
| **Brave** | Not an Electron app — it is Chromium with its own `views` frame | N/A | Out of scope; Brave's Windows tab-strip chrome is native `views`, not Electron `BrowserWindow` options. |
| **Telegram Desktop** | Not Electron at all (C++/Qt) | N/A | Out of scope. |

**Bottom line on Q1:** the only *large* production app I could positively confirm as a WCO
adopter is **VS Code**, plus **teams-for-linux**. VS Code is also the most instructive,
because it *tried WCO, hit exactly our DevTools problem, and chose to live with undocked
DevTools rather than keep a docked-right capability* (§3). Hyper is the clean counter-example
of the `frame:false` school.

---

## Q2 — Known downsides and limitations of WCO

### 2.1 What Electron's own docs admit

- **App content cannot occupy the button region.** [docs] `docs/tutorial/custom-title-bar.md`
  L141-145: *"When `titleBarOverlay` is enabled, the window controls become exposed in their
  default position, and **DOM elements cannot use the area underneath this region**."*
  This is the root cause of every DevTools overlap bug in §3.
- **Only three knobs exist.** [docs] same file L153-155: *"The height, color (Windows Linux),
  and symbol colors (Windows) of the window controls can be customized further by setting
  `titleBarOverlay` to an object."* Confirmed by [docs] `docs/api/structures/base-window-options.md`
  L103: the object accepts **only** `color`, `symbolColor`, `height`.
  ⇒ **No control over button order, shape, corner radius, spacing, or which buttons exist.**
- **Hard prerequisite.** [docs] L147-150: `titleBarOverlay` requires `titleBarStyle != 'default'`.
- **`setTitleBarOverlay()` throws if WCO is off.** [src] `shell/browser/native_window_views.cc`
  L502-504 → `args->ThrowTypeError("Titlebar overlay is not enabled")`. So you cannot
  pre-configure colours before enabling WCO.
- **Linux layout is OS/DM-decided, not app-decided.** [docs] `docs/breaking-changes.md` L801:
  frameless+WCO windows *"now adopt the native title bar layout and user settings on Linux …
  controls will appear on the left side of the frame on RTL systems, and **only the close
  button will be visible by default on GNOME** … use the CSS variables
  `env(titlebar-area-x, 0px)` and `env(titlebar-area-width, 100%)` to constrain your app's
  title bar content to a safe area."* (Windows equivalent advice in `custom-title-bar.md` L65-72.)
- **Hit-testing is a native non-client region.** [src] `shell/browser/ui/views/win_frame_view.cc`
  L83-95 `NonClientHitTest()` returns HTMINBUTTON/HTMAXBUTTON/HTCLOSE for points inside the
  caption container, and L61-77 `TargetForRect()` deliberately routes non-HTCLIENT hits back
  into the view. That is *why* page content under the buttons cannot receive mouse events.
- **Windows captions are Electron-drawn `views`, not real Win32 buttons.** [src]
  `shell/browser/ui/views/win_caption_button_container.cc` builds `WinCaptionButton`s, and
  `shell/browser/ui/win/electron_desktop_window_tree_host_win.cc` L148-157 has an explicit
  workaround to synthesize `SC_MINIMIZE`/`SC_MAXIMIZE`/`SC_RESTORE` because Chromium cannot get
  them from `DefWindowProc` for HT* codes. Cosmetic consequence: the buttons are Electron's
  approximation of the system chrome, which is why users notice mismatches.

### 2.2 Accessibility (one genuinely good bit)

[src] `win_caption_button_container.cc` passes real accessible names via
`l10n_util::GetStringUTF16(IDS_APP_ACCNAME_MINIMIZE)` etc. So WCO buttons **are** exposed to
screen readers with localized names — something a hand-rolled `frame:false` HTML button set
must reimplement itself. This is a real, if modest, advantage of WCO over `frame:false`.

### 2.3 Known bug reports (all [issue], all verified via API)

| # | Title | Relevance |
|---|---|---|
| [#52208](https://github.com/electron/electron/issues/52208) | `titleBarOverlay` height resolves incorrectly after Windows DPI scaling | **high-DPI** — exactly the complaint you'd expect |
| [#51014](https://github.com/electron/electron/issues/51014) | `titleBarOverlay: rgba(0,0,0,0)` makes controls fall back to default background | transparency limits |
| [#48193](https://github.com/electron/electron/issues/48193) | Wrong symbol hover background with transparent `titleBarOverlay` | **hover behaviour** cannot be styled |
| [#45958](https://github.com/electron/electron/issues/45958) | Dark mode not respected on Windows with `titleBarOverlay`+`titleBarStyle` | theming |
| [#43030](https://github.com/electron/electron/issues/43030) | Ability to hide `titleBarOverlay` (buttons stay visible in fullscreen/kiosk on Linux; fine on Windows) | no runtime visibility toggle |
| [#32966](https://github.com/electron/electron/issues/32966) | `titleBarOverlay` prevents dragging the `BrowserWindow` | **hit-testing vs drag regions** |
| [#54025](https://github.com/electron/electron/issues/54025) | `ready-to-show` never fires for hidden windows with `titleBarOverlay` on Windows (44.4.x regression) | lifecycle interaction |
| [#53530](https://github.com/electron/electron/issues/53530) | WCO CSS vars don't work with `BaseWindow`/`WebContentsView` (fixed by [#53812](https://github.com/electron/electron/pull/53812)) | **directly relevant to option (d)** |
| [#51393](https://github.com/electron/electron/issues/51393) | `matchMedia('(display-mode: window-controls-overlay)')` returns false while other WCO signals report active | inconsistent WCO signalling |
| [#31352](https://github.com/electron/electron/issues/31352) | Window overlay controls ignore `maximizable`/`minimizable` (older) | state sync |

**RTL.** WCO itself is RTL-aware in Electron: [src] `win_frame_view.cc` L253-254 uses
`GetMirroredRect()`, and the DevTools workaround keys off `IsAppRTL()` (§3). VS Code
independently re-implements the mirroring by deciding `primaryWindowControlsLocation`
from `Intl.Locale().textInfo.direction` ([src] `titlebarPart.ts` L582-592). So: RTL *works*,
but every app must handle it, and the button side is not app-controllable.

---

## Q3 — Status of electron/electron #35715, #35754, and #56086

### #35715 — "Allow for opening docked DevTools, even if WCO is enabled"

- **Closed, `state_reason: completed`, closed 2022-09-22 by `codebytere`.** [issue]
  <https://github.com/electron/electron/issues/35715>
- Filed 2022-09-18 by `whzard`. The report is worth quoting because it is *exactly* our
  situation: *"#35209 has introduced a change that forces a `'detach'` state for DevTools, if
  they are opened on a WC in a window with the Window Controls Overlay enabled … I must
  emphasize, the detached state is not a default, but **forced**, which means you cannot
  override this even with `webContents.openDevTools({ mode: 'bottom' })`."*
- **Maintainer statement:** [issue] timeline + comment — `codebytere`, 2022-09-21:
  *"@wheezard you make a good point - opened a PR to enable your use case :)"*
- **Linked PR: [#35754](https://github.com/electron/electron/pull/35754) "fix: allow docking
  DevTools with WCO"**, merged 2022-09-22. Release note: *"Fixed an issue where DevTools could
  not be docked with Windows Control Overlay enabled."*
  The **entire** diff (I fetched `pulls/35754/files`) is a 9/−8 reorder in
  `shell/browser/api/electron_api_web_contents.cc::OpenDevTools`: it moved the
  `options.Get("mode", &state)` parsing **after** the WCO block, so an explicit `mode`
  wins. No new API, no new option.
- Related: [#34129](https://github.com/electron/electron/issues/34129) "WCO on Windows occludes
  dev tools" and the original fix [#35209](https://github.com/electron/electron/pull/35209)
  (*"This change matches Chromium behavior for WCO by opening DevTools in detached mode if WCO
  is enabled"*). Both closed.

**⚠️ The fix has since been silently undone by a refactor.** This is the single most important
finding of the survey.

In 2022 the WCO override lived in `OpenDevTools()` *before* option parsing, which is why
PR #35754's reorder fixed it. Today the override lives in
`InspectableWebContents::LoadCompleted()` — a *different function, later in the lifecycle* —
where the "was `mode` explicit?" information no longer exists:

- [src] `main` `shell/browser/ui/inspectable_web_contents.cc` L505-536
- [src] **`39-x-y`** `shell/browser/ui/inspectable_web_contents.cc` **L573-589** — same code,
  and note it is a **sibling** of the `if (dock_state_.empty())` block at L560-572, not inside it:

```cpp
// 39-x-y, shell/browser/ui/inspectable_web_contents.cc
559:  } else {
560:    if (dock_state_.empty()) {            // <-- pref-restore only
            ... currentDockState from prefs ...
572:    }
573: #if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
581:      if (win && win->IsWindowControlsOverlayEnabled()) {
582:        if (IsAppRTL() && dock_state_ == "left") {
583:          dock_state_ = "undocked";
584:        } else if (dock_state_ == "right") {
585:          dock_state_ = "undocked";
586:        }
587:      }
589: #endif
```

And `openDevTools({mode:'right'})` has already set `dock_state_ = "right"` by then — [src]
`39-x-y` `shell/browser/api/electron_api_web_contents.cc` L2829-2839 (option parsing, then
`SetDockState(state)`), with `SetDockState` at `inspectable_web_contents.cc` L395-402 writing
`dock_state_` directly (`kValidDockStates = {"bottom","left","right","undocked"}` at L160).

⇒ On **both** `main` and `39.x`, an explicit `mode:'right'` is *still* rewritten to `undocked`
when WCO is on. The PR-#35754 escape hatch no longer escapes.

**Maintainer confirmation that this is intentional and permanent** (§2, [issue]
[#51159](https://github.com/electron/electron/issues/51159), which I fetched because it is
titled *"Window Controls Overlay + DevTools dock-right not sticking"*, opened 2026-04-20 against
**v39.2.6** — the same line we ship):

> `codebytere`, 2026-08-23, closing as `not_planned`:
> *"this is intentional: with window controls overlay enabled we force right/left-docked
> devtools to undocked because the docked layout collides with the overlay (see
> inspectable_web_contents.cc). same conclusion as #48388, so closing."*

Supporting: [#48388](https://github.com/electron/electron/issues/48388) was closed
`not_planned` 2026-01-29 for inactivity after maintainers repeatedly asked for a fiddle repro
(the reporter's repo: `s3nix-sys/electron-overlaytitlebar-app-issue`).

One user-level workaround exists and is confirmed by a maintainer: **dock manually from the
DevTools frontend's own "Dock side" menu after opening**. That path calls `SetIsDocked()`
directly and does not pass through `LoadCompleted()`, so it sticks — but [issue]
`deepak1556` in [microsoft/vscode#168454](https://github.com/microsoft/vscode/issues/168454)
(2024-06-14) says the resulting overlap *"will not [be] resolved anytime soon"*:
*"unless you have manually docked it to the overlapping position devtools by default would be
undocked. The overlapping position in the runtime will not resolved anytime soon."*

### #56086 — "Closing docked DevTools horizontally scrolls the inspected page"

- [issue] <https://github.com/electron/electron/issues/56086> — created **2026-11-28**,
  **state: `open`** at the time of this survey, 1 comment.
- Caveat: the only comment is the `github-actions[bot]` **issue-template-check** auto-close
  notice (*"This issue was automatically closed because its body does not follow any of this
  repository's issue templates"*), while the API reports `state: open`. Treat the state as
  **unstable / possibly about to be reaped**.
- Substance: reports `scrollX` 0 → 430 after closing **side**-docked DevTools, on Electron
  **45.5.0 and 39.8.10**, unrecoverable on `html{overflow-x:hidden}` pages. Root cause
  identified as `InspectableWebContents::CloseDevTools()` unconditionally calling
  `web_contents_->Focus()`, plus `InspectableWebContentsView::CloseDevTools()` hiding the
  focused DevTools view so `views` moves focus to the page → Blink restores the remembered
  element and scrolls it into view. It includes a proposed 46-line patch across 3 files.
- **Attribution note:** this issue is authored by a user whose text matches our project
  (same 39.8.10 reproduction, links back to #35715, references "a toolbar `WebContents`").
  It is effectively **our own upstream report**, so it is not independent corroboration of the
  bug — but it *is* a live, well-evidenced public record of it.

---

## Q4 — Full blast radius of the WCO flag

`IsWindowControlsOverlayEnabled()` is defined at [src] `shell/browser/native_window.h`
**L401-409**:

```cpp
bool IsWindowControlsOverlayEnabled() const {
  bool valid_titlebar_style = title_bar_style() == TitleBarStyle::kHidden
#if BUILDFLAG(IS_MAC)
                              || title_bar_style() == TitleBarStyle::kHiddenInset
#endif
      ;
  return valid_titlebar_style && titlebar_overlay_;
}
```

Note it is true on **macOS** too (`hidden`/`hiddenInset` + `titleBarOverlay`), even though WCO
buttons are a Windows/Linux concept.

Every call site in the tree (sparse clone of `shell/`, `docs/`, `lib/`; `main` @`38b526c`).
This was produced by grepping the whole clone, so it should be exhaustive:

| File:line | What the flag changes |
|---|---|
| `shell/browser/native_window.h:401` | the predicate itself |
| `shell/browser/native_window_views.cc:502` | `SetTitleBarOverlay()` **throws** when WCO off |
| `shell/browser/native_window_views.cc:1118` | `SetMinimizable()` → refresh caption buttons |
| `shell/browser/native_window_views.cc:1138` | `SetMaximizable()` → refresh caption buttons |
| `shell/browser/native_window_views.cc:1176` | `SetClosable()` → refresh caption buttons |
| `shell/browser/native_window_views.cc:1367` | `SetHasShadow()` → `SetWantsFrame(... \|\| IsWindowControlsOverlayEnabled())` — **WCO forces a frame layout that changes how shadow/border and resize insets are computed** |
| `shell/browser/native_window_views.cc:2042` | Linux: use `FreedesktopNavButtonProvider` for native-looking buttons |
| `shell/browser/native_window_views_win.cc:641` | `ResetWindowControls()` after un-minimize — button pressed states |
| `shell/browser/ui/win/electron_desktop_window_tree_host_win.cc:157` | `UseCustomCaptionButtons()` → Chromium handles caption mouse events itself to synthesize `SC_*` commands |
| `shell/browser/ui/views/win_frame_view.cc:30` | **constructs** `WinCaptionButtonContainer` |
| `shell/browser/ui/views/win_frame_view.cc:67` | `TargetForRect()` — routes non-HTCLIENT hits into the caption container |
| `shell/browser/ui/views/win_frame_view.cc:83` | `NonClientHitTest()` — HTMIN/HTMAX/HTCLOSE for the caption rect |
| `shell/browser/ui/views/win_frame_view.cc:144` | `Layout()` → `LayoutWindowControlsOverlay()` |
| `shell/browser/ui/views/win_frame_view.cc:167` | `FrameTopBorderThicknessPx()` — **maximized WCO windows get zero top border** |
| `shell/browser/ui/views/win_frame_view.cc:215` | `LayoutCaptionButtons()` — hide container when WCO off |
| `shell/browser/ui/views/win_frame_view.cc:243-257` | computes `SetWindowControlsOverlayRect()` + `NotifyLayoutWindowControlsOverlay()` |
| `shell/browser/ui/views/win_caption_button_container.cc:88,175` | tooltips updated per WCO |
| `shell/browser/ui/views/electron_frame_view_layout_linux.cc:35,70,170` | Linux frame geometry |
| `shell/browser/ui/views/electron_frame_view_linux.cc:75,124,189,273,322-325` | Linux caption buttons + overlay rect |
| **`shell/browser/ui/inspectable_web_contents.cc:527`** | **the DevTools `right`/`left` → `undocked` rewrite** (L527-533) |

Plus the plumbing that only *feeds* WCO (not behaviour switches, listed for completeness):
`native_window.cc:151-154,546-550,738-740`, `native_window.h:304-305,351`,
`electron_api_web_contents_view.cc:181,191-192,361,378,391-424`,
`electron_api_web_contents.cc:3604`, `native_window_mac.mm:1491,1505,1836`,
`native_window_mac.h:157`, `osr_web_contents_view.h:81`, `native_window_observer.h:100`,
`options_switches.h:138` (`ktitleBarOverlay`), `electron_api_base_window.cc:937-940,1266`.

### How big is that blast radius, honestly?

**Structurally large, behaviourally narrow.** ~20 genuine `IsWindowControlsOverlayEnabled()`
decision points, but they cluster into four groups:

1. **Caption button lifecycle** (construct / layout / hit-test / refresh / reset) — unavoidable,
   that *is* WCO.
2. **Windows frame geometry** — `win_frame_view.cc:167` (zero top border when maximized) and
   `native_window_views.cc:1367` (frame insets from shadow). This is the one that bites
   silently: **maximized-WCO windows are laid out differently from restored ones**, which
   shows up as the classic "1px gap / content shifted when maximized" class of bug.
3. **Linux-specific** — 6 call sites, irrelevant to us.
4. **DevTools** — exactly **one** call site, `inspectable_web_contents.cc:527`.

So the DevTools problem is **one line of policy in one function**, not deep entanglement.
That matters for Q6: patching it is a small, well-isolated change — but it is *policy* the
maintainers have now publicly declared intentional (#51159), so it will keep conflicting
on rebase.

### Q4b — What Electron's docs say about WCO + DevTools

Exactly one sentence, in [docs] `docs/api/web-contents.md` **L2022**:

> *"On Windows and Linux, if Window Controls Overlay is enabled and the DevTools would dock over
> the window controls (`right`, or `left` in RTL layouts), it will be opened with
> `mode: 'undocked'` to avoid overlapping the controls."*

I grepped the whole `docs/` tree for `devTools|DevTools|devtools` co-occurring with
`overlay|WCO|titleBar` — this line is the **only** hit. There is nothing in
`docs/tutorial/custom-title-bar.md`, nothing in `base-window-options.md`, nothing in the WCO
sections, and the sentence does not mention that an explicit `mode` cannot override it
(which §3 shows is true).

---

## Q5 — Does anyone solve custom-tab-strip + native-buttons WITHOUT WCO?

Yes. Three distinct verified patterns, in increasing order of effort.

### (i) `frame: false` + hand-rolled HTML caption buttons — **Hyper**

[src] [`app/ui/window.ts`](https://github.com/vercel/hyper/blob/canary/app/ui/window.ts) L42-46:

```ts
titleBarStyle: 'hiddenInset',
// we want to go frameless on Windows and Linux
frame: process.platform === 'darwin',
transparent: process.platform === 'darwin',
```

So Hyper uses the native frame + a macOS `hiddenInset` title bar on macOS only, and goes fully
frameless with self-drawn chrome on Windows/Linux. The renderer supplies its own
minimise/maximise/close that call the corresponding `BrowserWindow` methods.

### (ii) `frame:false` + IPC to `win.minimize()/maximize()/close()` — the documented generic pattern

[2nd] Quasar's official Electron guide spells the whole recipe out —
`frame: false` in `BrowserWindow`, then
`ipcMain.on('window:minimize', e => BrowserWindow.fromWebContents(e.sender)?.minimize())`,
`'window:toggle-maximize'`, etc.). <https://quasar.dev/quasar-cli-vite/developing-electron-apps/frameless-electron-window>
This is not a single famous app, but it is the pattern the ecosystem reaches for, and it is
identical to what Hyper does.

### (iii) `frame:false`-equivalent *inside* a WCO-capable app — **VS Code itself**

This is the most useful example because it proves a WCO app can switch WCO **off** at runtime
while keeping its custom title bar. [src] `src/vs/platform/window/common/window.ts` L405-409
defines `WindowControlsStyle { NATIVE, CUSTOM, HIDDEN }`; L457-475 resolves it; L486-503:

```ts
export function useWindowControlsOverlay(configurationService): boolean {
    if (isWeb) return false;
    if (hasNativeTitlebar(configurationService)) return false;
    if (!isMacintosh) {
        const setting = getWindowControlsStyle(configurationService);
        if (setting === WindowControlsStyle.CUSTOM || setting === WindowControlsStyle.HIDDEN) {
            return false; // explicitly disabled by choice
        }
    }
    return true;
}
```

and [src] `titlebarpart.css` L411-419 shows VS Code reserving space for caption buttons it
draws itself when WCO is off:

```css
.monaco-workbench.windows:not(.web) .part.titlebar .window-controls-container, ... {
	width: calc(138px / var(--zoom-factor, 1));
}
```

The `window.controlsStyle` setting that drives this is real and supported — it was renamed
from `window.titleControlsStyle` in [PR microsoft/vscode#243085](https://github.com/microsoft/vscode/pull/243085)
(2025-03-10), and its `custom`/`hidden` values are what `useWindowControlsOverlay()` keys off.

**Historical arc, and it is instructive:** VS Code originally gated WCO behind
`window.experimental.windowControlsOverlay.enabled`, then **removed that setting** in
[PR microsoft/vscode#188793](https://github.com/microsoft/vscode/pull/188793) (closed/merged
2023-08-01) making WCO unconditional on Windows. When users asked for it back *specifically to
get docked-right DevTools* ([#200794](https://github.com/microsoft/vscode/issues/200794),
opened 2023-12-14), `deepak1556` (Electron maintainer, VS Code) pushed back twice:

> 2024-01-05: *"The user can still position the developer tools to the right side using snap
> layout on the undocked devtools. Given bringing back the setting is not trivial and the issue
> can be worked around I am not in favor of bringing back the setting."*

The issue was closed `completed` 2024-02-26 with the reporter switching to macOS. Note what
VS Code did **not** do: it never patched Electron to force docked-right under WCO.

### Pattern that is NOT viable

`titleBarStyle:'hidden'` **without** `titleBarOverlay` on Windows gives you **no window
controls at all** — [docs] `base-window-options.md` L95: *"On Windows and Linux, when combined
with `titleBarOverlay: true` it will activate the Window Controls Overlay … otherwise **no
window controls will be shown**."* So "hidden style on Windows, native frame elsewhere" isn't a
thing; on Windows it is WCO or `frame:false` or the default frame.

---

## Q6 — Practical alternatives for us, with tradeoffs

### (a) `frame: false` + custom HTML caption buttons

Like Hyper (Q5-i). **You lose** native hover/pressed states, snap-layouts flyout on the
maximise button, Aero Snap/snap-groups reliability, system menu on right-click, correct
DPI/borderless-rounding, and a11y names — each of which Electron's WCO path gets for free
([src] `win_caption_button_container.cc` accessible names; `electron_desktop_window_tree_host_win.cc:148-157`
SC_* synthesis). You also inherit the drag-region trap: [docs]
`docs/tutorial/custom-window-interactions.md` — *"draggable areas ignore all pointer events …
a button element that overlaps a draggable region will not emit mouse clicks."*
**You gain** total visual control and — decisively — **DevTools docking becomes a non-issue**,
because `IsWindowControlsOverlayEnabled()` is false, so `inspectable_web_contents.cc:527` never
fires and `openDevTools({mode:'right'})` works with zero patching.

### (b) Native frame, `titleBarStyle: 'default'`

Zero work, zero patches, correct everything. Cost: the tab strip moves below a real Windows
title bar — a visibly "old-fashioned" look, and duplicated vertical chrome. Given the product
is a *browser*, this is the one option that changes the identity of the UI. It is, however,
the only option with **no** maintenance exposure to Electron internals.

### (c) Keep WCO as-is (with or without our patch)

Keep today's look. If we drop the patch we must accept undocked DevTools — which is precisely
what **VS Code**, the largest WCO adopter, chose (#200794, §Q5-iii). If we keep the patch we
own a rebase hazard against a policy that maintainers have now declared intentional (#51159).
Also note our patch does not address the separate `scrollX` regression (#56086) or the
maximized-border geometry (`win_frame_view.cc:167`).

### (d) Keep WCO, host DevTools in our own view via `setDevToolsWebContents()`

This is **proven in production**. `stablyai/orca`
[PR #33003](https://github.com/stablyai/orca/pull/33003) — *"feat(browser): dock DevTools in the
browser pane, with dock side, resizing and pop-out"*, **merged 2026-10-25** — replaces
`openDevTools({mode:'detach'})` with a `WebContentsView` the app lays out itself. Key [src] from
`src/main/browser/browser-guest-devtools-dock.ts`:

```ts
const view = new WebContentsView()
view.setVisible(false)
window.contentView.addChildView(view)
guest.setDevToolsWebContents(view.webContents)
guest.openDevTools()
```

API contract, [docs] `docs/api/web-contents.md` L1977-2005: *"The `devToolsWebContents` must not
have done any navigation, and it should not be used for other purposes after the call … closing
the DevTools does not destroy the `devToolsWebContents`, it is the caller's responsibility to
destroy"*. The docs explicitly bless `WebContentsView` as a host (L1985).

**Documented caveats — all real, all from the Orca source and Electron issue tracker:**

1. **`<webview>` cannot host the frontend.** Orca's own comment: *"A `<webview>` can't host the
   frontend on Electron 43 (it never connects), so the host is a `WebContentsView`."*
2. **Closing leaves a frozen host.** *"`closeDevTools()` leaves a custom host attached and
   frozen; destroying the host detaches it."* You must destroy + recreate the view per open.
3. **One-shot attachment.** *"Each open needs a fresh host: Electron loads the frontend only into
   one that never navigated."*
4. **Must close first if already open.** *"Electron ignores a custom host while its own DevTools
   window exists"* → `guest.closeDevTools()` before attaching.
5. **Page crash kills the frontend permanently** — Orca re-creates the view on
   `render-process-gone` → `dom-ready` and restores bounds.
6. **Popup/context menus were broken** — [issue] [#49753](https://github.com/electron/electron/issues/49753)
   (regression in 39+), [#51962](https://github.com/electron/electron/issues/51962) (42.4.0
   regression), fixed by [#52937](https://github.com/electron/electron/pull/52937) /
   [#52981](https://github.com/electron/electron/pull/52981) (in 42.10.0 / 43.4.1).
   **Note the version range — 39.x is in the broken window.**
7. **A native view paints above all HTML.** Orca tracks the placeholder rect per frame,
   and *hides* the view + `capturePage()`s a snapshot when an overlay or drag is on top.
   Bounds must be `devicePixelRatio`-aware.
8. **WCO CSS env vars don't reach child views** — [issue]
   [#53530](https://github.com/electron/electron/issues/53530), fixed only in
   [#53812](https://github.com/electron/electron/pull/53812) (Sept 2026, i.e. not in 39.x).

**Why (d) sidesteps our bug entirely (inference from source, not from a doc):** with a custom
host you open with `mode:'detach'`, so `SetDockState("detach")` sets `can_dock_ = false`
([src] `inspectable_web_contents.cc` L395-402 / Q3), and the WCO rewrite at L573-589 is inside
`if (can_dock_)`. **The WCO→undocked policy never runs.** You then own the layout, so "dock
right" means "put the view on the right".

---

## What this implies for us

> **Everything in this section is inference** from the evidence above, not a quoted claim.

- **Our symptom is real, current, and officially intended.** The `right → undocked` rewrite is
  a deliberate policy in `inspectable_web_contents.cc` and `codebytere` said on 2026-08-23 that
  it is *"intentional"* (#51159). It is not a bug we can wait out. VS Code — the biggest WCO
  adopter — gave up on docked-right DevTools rather than patch it (#200794). So the patch is
  **necessary if, and only if, docked-right DevTools is a product requirement**; there is no
  config-only escape on 39.8.10.

- **But the *cheapest* escape may be one line, not a patch.** PR #35754's original fix was just
  "parse `mode` after the WCO block". A ~10-line patch that moves the `IsWindowControlsOverlayEnabled()`
  block at `39-x-y:573-589` back under the `if (dock_state_.empty())` guard — i.e. only apply
  the undock policy when the user has *not* asked for a side — would restore the documented
  2022 behaviour with far less conflict surface than patching `CloseDevTools()` focus and
  layout. Worth pricing before committing to the current 3-file/46-line patch.

- **Option (d) is the only option that removes the conflict permanently.** Orca proves
  `setDevToolsWebContents()` + `WebContentsView` ships in production (merged 2026-10-25). It
  also kills #56086 (no `CloseDevTools()` focus hand-off, because we control visibility) and
  the dock-side-jump variant. Price it honestly though: the 8 caveats above are all things Orca
  had to write code for, and caveat 6 (popup menus) is **known-broken on 39.x**, our exact
  version — so (d) on 39.8.10 means carrying our own fix for DevTools popups until we reach
  42.10/43.4.1+.

- **`frame:false` (option a) is the only path with zero Electron-internals exposure**, and it
  is what Hyper ships. The price is reimplementing snap layouts, hover states, and a11y — and
  losing the WM_NCHITTEST-based caption behaviour that
  `electron_desktop_window_tree_host_win.cc:148-157` exists to synthesize. For a *browser*,
  losing reliable snap layouts on the maximise button is a real UX regression, not a cosmetic one.

- **Do not treat "VS Code does WCO" as validation of our stack.** VS Code's WCO is
  unconditional and its answer to DevTools is "use undocked + OS snap layouts". If our product
  requirement is genuinely docked DevTools, we are **ahead of** the largest WCO adopter here,
  and we should expect zero upstream help — which is exactly what #35715's closure, #48388's
  `not_planned`, and #51159's `not_planned` all demonstrate.

---

## Appendix — sources

**Electron source (verified by fetch)**
- Sparse clone of `electron/electron` @ `38b526c84ab96e96c25fc91a4f1e570f48a2c44d`, paths `shell/`, `docs/`, `lib/`.
- `39-x-y` branch, raw: `raw.githubusercontent.com/electron/electron/39-x-y/shell/browser/ui/inspectable_web_contents.cc`
  and `.../shell/browser/api/electron_api_web_contents.cc`.
- Key files: `shell/browser/native_window.h` (L401), `shell/browser/ui/inspectable_web_contents.cc` (L214, L395-402, L505-536, L559-595),
  `shell/browser/api/electron_api_web_contents.cc` (L4581-4648), `shell/browser/ui/views/win_frame_view.cc` (L30-258),
  `shell/browser/ui/views/win_caption_button_container.cc`, `shell/browser/native_window_views.cc` (L498-505, L1115-1180, L1360-1372, L2038-2043),
  `shell/browser/native_window_views_win.cc` (L636-645), `shell/browser/ui/win/electron_desktop_window_tree_host_win.cc` (L148-158).

**Electron docs (verified)**
- <https://github.com/electron/electron/blob/main/docs/tutorial/custom-title-bar.md> (L65-72, L141-150, L153-155, L176-180)
- <https://github.com/electron/electron/blob/main/docs/api/structures/base-window-options.md> (L95, L103)
- <https://github.com/electron/electron/blob/main/docs/api/web-contents.md> (L1973-2005, L2022)
- <https://github.com/electron/electron/blob/main/docs/tutorial/custom-window-interactions.md>
- <https://github.com/electron/electron/blob/main/docs/breaking-changes.md> (L801)

**Electron issues / PRs (verified via REST API)**
- [#34129](https://github.com/electron/electron/issues/34129) WCO occludes devtools (closed)
- [#35209](https://github.com/electron/electron/pull/35209) fix: WCO occlusion of DevTools (merged)
- [#35715](https://github.com/electron/electron/issues/35715) Epic: allow docked DevTools with WCO (closed completed 2022-09-22)
- [#35754](https://github.com/electron/electron/pull/35754) fix: allow docking DevTools with WCO (merged 2022-09-22)
- [#43030](https://github.com/electron/electron/issues/43030), [#45958](https://github.com/electron/electron/issues/45958), [#48193](https://github.com/electron/electron/issues/48193), [#48388](https://github.com/electron/electron/issues/48388), [#49753](https://github.com/electron/electron/issues/49753), [#51014](https://github.com/electron/electron/issues/51014), [#51159](https://github.com/electron/electron/issues/51159), [#51393](https://github.com/electron/electron/issues/51393), [#51962](https://github.com/electron/electron/issues/51962), [#52208](https://github.com/electron/electron/issues/52208), [#53530](https://github.com/electron/electron/issues/53530), [#54025](https://github.com/electron/electron/issues/54025), [#56086](https://github.com/electron/electron/issues/56086)
- [#52937](https://github.com/electron/electron/pull/52937) / [#52981](https://github.com/electron/electron/pull/52981) popup menus for `setDevToolsWebContents` (in 42.10.0 / 43.4.1); [#53812](https://github.com/electron/electron/pull/53812) WCO geometry to `WebContentsView`
- [#50646](https://github.com/electron/electron/issues/50646) / [#50807](https://github.com/electron/electron/issues/50807) `SetDockState` allowlist + pref-restore

**VS Code (verified by fetch / API)**
- <https://github.com/microsoft/vscode/blob/main/src/vs/platform/windows/electron-main/windowImpl.ts> (L192-199, L241-254, L276-280, L527-570)
- <https://github.com/microsoft/vscode/blob/main/src/vs/platform/window/common/window.ts> (L405-409, L457-475, L486-503)
- <https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/parts/titlebar/titlebarPart.ts> (L235-238, L580-615)
- <https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/parts/titlebar/media/titlebarpart.css> (L389-419)
- [PR #188793](https://github.com/microsoft/vscode/pull/188793) remove WCO experimental setting (2023-08-01)
- [#150521](https://github.com/microsoft/vscode/issues/150521), [#159966](https://github.com/microsoft/vscode/issues/159966), [#165454](https://github.com/microsoft/vscode/issues/165454), [#167183](https://github.com/microsoft/vscode/issues/167183), [#168454](https://github.com/microsoft/vscode/issues/168454) (18 comments — the authoritative thread), [#197988](https://github.com/microsoft/vscode/issues/197988), [#198766](https://github.com/microsoft/vscode/issues/198766), [#200794](https://github.com/microsoft/vscode/issues/200794)

**Other apps**
- Hyper: <https://github.com/vercel/hyper/blob/canary/app/ui/window.ts> (L42-46)
- teams-for-linux: <https://github.com/IsmaelMartinez/teams-for-linux/blob/main/app/mainAppWindow/titleBar.js>; `browserWindowManager.js` (L102-137, L166-218)
- Orca: [PR #33003](https://github.com/stablyai/orca/pull/33003); `src/main/browser/browser-guest-devtools-dock.ts`, `.../browser-guest-devtools-close-shortcut.ts`, `src/renderer/.../use-browser-devtools-dock-bounds.ts`

**Secondhand (used only where marked [2nd])**
- Quasar frameless-window recipe: <https://quasar.dev/quasar-cli-vite/developing-electron-apps/frameless-electron-window>
- Stack Overflow on WCO 1px gap: <https://stackoverflow.com/questions/76249862>
- Stack Overflow "How can I change the docking of devtools in VS Code": <https://stackoverflow.com/questions/75460317> (its accepted workaround — toggling `window.experimental.windowControlsOverlay.enabled` — is **obsolete** since #188793 removed the setting)
- vscode-vibrancy-continued [#49](https://github.com/illixion/vscode-vibrancy-continued/issues/49) (third-party extension blog-level detail)
