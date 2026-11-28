/**
 * 内核能力开关（**跟内核补丁一一对应，改内核时同步改这里**）。
 *
 * 为什么要有这个文件：有些能力只取决于内核有没有打对应补丁，运行期没有任何 API 能探测
 * （未知的命令行开关会被静默忽略，无法据此判断）。与其在运行期猜，不如在这个常量里写明
 * "当前内核具备哪些能力"——这样代码里只有一处真相，测试也能跟着走。
 */

/**
 * 内核是否允许 DevTools 停靠在**右侧**（[`docs/kernel/0009-devtools-dock-right-wco.patch`](../../../docs/kernel/0009-devtools-dock-right-wco.patch)）。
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
export const KERNEL_DOCKS_DEVTOOLS_RIGHT = false
