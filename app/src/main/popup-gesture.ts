/*
 * 弹窗闸门（B1）的「手势」来源。
 *
 * 判定本身在 `popup-policy.ts`（纯函数）；这里只负责**拿到**手势并回答两个问题：
 *
 *  1. 这个 WebContents 此刻有没有「可用的用户手势」？
 *  2. 放行之后要不要把它消费掉（一次手势只放行一个窗口请求）？
 *
 * 两个来源，按内核能力自动选择（`kernel-features.ts` 的常量是唯一开关）：
 *
 * - **内核补丁 0014 到位**：`setWindowOpenHandler` 的 `details.userGesture` 直接来自
 *   Chromium 的 `effective_transient_activation_state`（`render_frame_host_impl.cc:10677`），
 *   这是权威值——它已经含了「可信事件」与「transient_allow_popup_」两条旁路。
 * - **补丁未到位**（今天的交付运行时）：退化成「最近一次真实输入」的时间窗。
 *
 * ## 兜底方案的能力边界（2026-12-07 实测，**重要**）
 *
 * `input-event` 只覆盖**顶层文档与同源子帧**，**收不到跨站 iframe（OOPIF）里的输入**：
 *
 * ```
 * 点击顶层文档        → mouseDown +1
 * 点击同源 iframe      → mouseDown +1
 * 点击 cross-site 帧   → 0（scripts/probes/probe-input-oopif.cjs）
 * ```
 *
 * 原因是这个事件由 `RenderWidgetHostImpl` 的 observer 链上抛（`render_widget_host_impl.cc:2973`），
 * 而 OOPIF 有自己的 RenderWidgetHost，输入直接进渲染进程，不经过本 WebContents 的这一链。
 *
 * 后果：**「4399 频道页 → 100bt 跨站游戏帧」这类目标场景，兜底方案恒判「无手势」**，
 * 弹窗会被闸门拦掉（`scripts/probes/probe-4399-100bt.cjs` 实机复现：点了【开始】仍是 `已拦截（no-gesture）`）。
 * 所以内核补丁 0014 不是「优化」，而是这条链路的**必要条件**——它取的是 Chromium 在
 * 发起帧上算好的 `effective_transient_activation_state`，跨站帧同样有值。
 *
 * 兜底仍然保留：它让「顶层页面 / 同源 iframe」上的弹窗在补丁到位前就能按手势工作，
 * 也让 `tests/smoke` 之外的手工调试有一条路。补丁进二进制后把
 * `KERNEL_EXPOSES_WINDOW_OPEN_GESTURE` 改成 `true`，这段自动让位。
 */
import { app } from 'electron'
import { GestureClock, isGestureInputType } from './popup-policy'
import { KERNEL_EXPOSES_WINDOW_OPEN_GESTURE } from './kernel-features'
import type { WebContents } from 'electron'

/**
 * 冒烟专用：把每个窗口请求都当成「有手势」。
 *
 * 为什么需要它：冒烟里的点击是 `executeJavaScript(code, true)`——Electron 在渲染侧建立了
 * transient activation，页面自己的 `window.open` 于是合法；但主进程侧**收不到任何真实输入**
 * （`input-event` 不触发），内核补丁 0014 又还没进二进制。没有这个开关，所有依赖弹窗的用例
 * 都会被闸门拦掉，红得没有信息量。
 *
 * 只给测试用：与 `BAO_DISCARD_TTL_MS` / `BAO_DEVTOOLS_REFRESH_MS` 同类，**打包版一律不生效**。
 * 判断「无手势真的被拦」的用例反过来关掉它跑（`tests/smoke/popup.test.cjs` 的两段式）。
 */
const trustEveryOpen = process.env.BAO_SMOKE_TRUST_GESTURE === '1' && !app.isPackaged

/** 每个页面视图一份：标签、弹窗、子窗口各自独立。 */
const clocks = new WeakMap<WebContents, GestureClock>()
const bound = new WeakSet<WebContents>()

function clockOf(contents: WebContents): GestureClock {
  let clock = clocks.get(contents)
  if (!clock) {
    clock = new GestureClock()
    clocks.set(contents, clock)
  }
  return clock
}

/**
 * 给一个页面视图装手势记录。幂等：同一个 WebContents 重复调用不会重复挂监听。
 *
 * 只挂 `input-event`（主进程侧、不需要 preload）：这是唯一能在**不重建内核**的前提下
 * 观测真实输入的位置。`before-input-event` 只能看到键盘，鼠标点击拿不到。
 */
export function trackUserGestures(contents: WebContents): void {
  if (bound.has(contents)) return
  bound.add(contents)
  const clock = clockOf(contents)
  contents.on('input-event', (_event, input) => {
    if (isGestureInputType(input.type)) clock.note(input.type)
  })
  // 换文档就清空：上一页残存的手势不该放行下一页的弹窗。
  contents.on('did-navigate', () => clock.reset())
  contents.on('destroyed', () => clocks.delete(contents))
}

/**
 * 这个窗口请求有没有手势。
 *
 * @param opener 发起请求的页面视图（标签的 view / 弹窗的 webContents）
 * @param fromKernel `details.userGesture`（补丁 0014）；`undefined` = 补丁没给，走兜底
 */
export function hasUserGesture(opener: WebContents, fromKernel?: boolean): boolean {
  if (trustEveryOpen) return true
  if (KERNEL_EXPOSES_WINDOW_OPEN_GESTURE) return fromKernel === true
  if (fromKernel === true) return true
  return clockOf(opener).peek()
}

/**
 * 消费手势。只在**真的开了一个窗口**之后调用（allow 分支），
 * 对齐 Chromium 的 `ConsumeTransientUserActivation`。
 */
export function consumeUserGesture(opener: WebContents, fromKernel?: boolean): void {
  if (KERNEL_EXPOSES_WINDOW_OPEN_GESTURE) return
  if (fromKernel === true) return
  clockOf(opener).consume()
}

/** 测试与诊断用：清掉某个视图的手势状态。 */
export function resetUserGestures(contents: WebContents): void {
  clockOf(contents).reset()
}
