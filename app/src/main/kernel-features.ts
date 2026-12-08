/**
 * 内核能力开关（**跟内核补丁一一对应，改内核时同步改这里**）。
 *
 * 为什么要有这个文件：有些能力只取决于内核有没有打对应补丁，运行期没有任何 API 能探测
 * （未知的命令行开关会被静默忽略，无法据此判断）。与其在运行期猜，不如在这个常量里写明
 * "当前内核具备哪些能力"——这样代码里只有一处真相，测试也能跟着走。
 */

/**
 * 内核是否允许 DevTools 停靠在**右侧**（[`docs/kernel/0010-devtools-dock-right-wco.patch`](../../../docs/kernel/0010-devtools-dock-right-wco.patch)）。
 *
 * 背景：Electron 在 WCO（`titleBarStyle:'hidden'` + `titleBarOverlay`）开启时，会把 DevTools 的
 * `right` 停靠强制改成 `undocked`（`inspectable_web_contents.cc` 的 `LoadCompleted()`，上游到
 * v47 nightly 都没改）。应用侧唯一的绕法是运行期调 `EUI.DockController…setDockSide('right')`，
 * 但 2026-11-28 实测：**运行期改停靠侧会让页面顶部一块不再重绘**（4399 窗口化时右半边整片白，
 * `capturePage()` 也是白的，说明是页面自己的绘制问题；只开关不改侧时完全正常）。
 *
 * 所以：内核打上 0009（并给应用启动加 `--bao-devtools-dock-right`）后，把这里改成 `true`，
 * 右侧停靠就走"打开时直接右侧"的原生路径——既不弹窗、也不跳、也不白边。
 */
export const KERNEL_DOCKS_DEVTOOLS_RIGHT = true

/**
 * 内核是否把 `window.open` 的**用户手势**透给 `setWindowOpenHandler` 的 `details.userGesture`
 * （`docs/kernel/0014-156-window-open-user-gesture.patch`）。
 *
 * 背景：Chromium 在 `render_frame_host_impl.cc:10677` 已经把
 * `effective_transient_activation_state` 算好并交给 embedder 的 `CanCreateWindow`，但
 * Electron 的 `OnWillCreateWindow` 没接这一参，所以 JS 侧只拿得到「同站」这类替代判据。
 *
 * **`true`（2026-12-07 起）**：0014 已编进运行时（tag 追加 `+window-open-user-gesture`），
 * 通道探针 `scripts/probe-window-open-gesture.cjs` 三组场景 PASS，含**跨站 iframe**：
 * 那是 `webContents.on('input-event')` 永远收不到的场景（OOPIF 有自己的 RenderWidgetHost），
 * 也是「4399 频道页 → 100bt 游戏帧」这条链唯一可行的判据来源。
 *
 * 回退：换回不带 0014 的运行时必须同时把它改回 `false`，否则每个弹窗都会被判成无手势
 * （`details.userGesture` 是 `undefined`）而进拦截队列。
 */
export const KERNEL_EXPOSES_WINDOW_OPEN_GESTURE = true

/**
 * 内核是否暴露 `session.setDefaultZoomLevel(level)`（会话级默认缩放，
 * `docs/kernel/0016-156-session-default-zoom-level.patch`）。
 *
 * 背景：「默认缩放」原先由 `webPreferences.zoomFactor`（Electron 的
 * `default_zoom_factor_`）实现。默认档 ≠ 100% 时，**每次导航**都会把一个 per-host 档位
 * 写进分区 Preferences（每访问一个 host 一条）；「恢复所有站点缩放」之后再打开旧站点
 * 又会缩回旧档，配进 `webPreferences` 的只是"下一次导航用的默认值"。
 *
 * **`true`（2026-12-08 起）**：0016 已编进运行时（tag 追加
 * `+session-default-zoom-level`）。应用侧用会话级默认档更新页面，per-host 表保持干净；
 * 回退到不带 0016 的运行时必须改回 `false`（代码会退回逐页 `setZoomLevel` 的旧路径）。
 */
export const KERNEL_EXPOSES_SESSION_DEFAULT_ZOOM = true
