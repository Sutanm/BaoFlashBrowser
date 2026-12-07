/*
 * 弹窗闸门（B1）：纯判定层，不 import electron。
 *
 * 判据来自 Chromium 156 的四层模型（`components/blocked_content/popup_blocker.cc` 是第三层）：
 * 站点内容设置 → 用户手势 → 允许/拒绝。**「同站」不参与判定**——那是我们 M1 自己加的替代
 * 判据，已于 2026-12-07 裁决移除（`docs/discussions/2026-12-07-popup-policy-plan.md`）。
 *
 * 为什么单独成模块：这张表是「哪种新窗口请求会真的建窗口」的唯一权威，散进
 * `guardContents` 就只能靠真 Electron 撞出来。判定顺序本身是合同，单测按顺序断言。
 */

/** Chromium `WindowOpenDisposition` 里会走到我们的那几个（Electron 只给这四个值加 other）。 */
export type WindowOpenDisposition =
  | 'default'
  | 'foreground-tab'
  | 'background-tab'
  | 'new-window'
  | 'other'

export interface WindowOpenInput {
  readonly url: string
  readonly features: string
  readonly disposition: WindowOpenDisposition
  readonly hasPostBody: boolean
  readonly userGesture: boolean
  /** 顶层 origin 的站点设置；`null` = 没有例外，走默认（Chromium 的 CONTENT_SETTING_BLOCK + 手势例外）。 */
  readonly siteSetting: 'allow' | 'block' | null
}

export type WindowOpenDecision =
  /** 放行：让 Chromium 真建窗口，`window.open` 拿到真句柄、保留 `window.opener`。 */
  | { readonly action: 'popup'; readonly reason: 'gesture' | 'site-allow' }
  /** 开新标签，不建窗口；`window.open` 返回 null（与 Chrome 的差别见方案 §6.3）。 */
  | { readonly action: 'tab' }
  /** 拒绝，进「已拦截弹窗」队列。 */
  | { readonly action: 'block'; readonly reason: 'scheme' | 'site-block' | 'no-gesture' }

/**
 * 「有 features」= 带窗口特性（`width=` 等）或 POST 表单。
 *
 * 注意 `disposition === 'new-window'` **不能**单独当判据：Electron 对
 * `<a target="_blank">` 与无 features 的 `window.open` 都给 `foreground-tab`，
 * 实测见方案 §1；带上 features 才会是 `new-window`。
 */
function wantsWindow(features: string, hasPostBody: boolean): boolean {
  return features.trim() !== '' || hasPostBody
}

/**
 * 判定顺序（顺序即合同）：
 *
 * 1. 非 http(s) → `scheme`（`file:`、`about:blank`、自定义协议、带内联凭据都归这里）。
 * 2. 站点「始终允许」→ `popup/site-allow`（连无手势也放行，同 Chromium 的 ALLOW 例外）。
 * 3. 站点「阻止」→ `block/site-block`（连有手势也拦）。
 * 4. 无手势 → `block/no-gesture`（**含无 features 的情况**：Chrome 的拦截器同样把
 *    `NEW_FOREGROUND_TAB` 算进拦截范围，见 `popup_blocker.cc:96`）。
 * 5. 要窗口 → `popup/gesture`。
 * 6. 其余（无 features 且有手势）→ `tab`。
 */
export function decideWindowOpen(input: WindowOpenInput): WindowOpenDecision {
  if (!isHttpUrl(input.url)) return { action: 'block', reason: 'scheme' }
  if (input.siteSetting === 'allow') return { action: 'popup', reason: 'site-allow' }
  if (input.siteSetting === 'block') return { action: 'block', reason: 'site-block' }
  if (!input.userGesture) return { action: 'block', reason: 'no-gesture' }
  if (wantsWindow(input.features, input.hasPostBody)) return { action: 'popup', reason: 'gesture' }
  return { action: 'tab' }
}

/** http(s) 且不带内联凭据——与 `main/address.ts` 的 `isWebAddress` 同一口径（那边 import electron 侧模块，这里不 import）。 */
export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/**
 * 手势时间窗（兜底路径用，内核补丁 0014 到位后由 `details.userGesture` 取代）。
 *
 * - 5000 ms：对齐 Chromium 的 transient user activation 寿命；
 * - **取用即清空**：一次手势只放行一个窗口请求，对齐
 *   `render_frame_impl.cc:7314` 的 `ConsumeTransientUserActivation`。
 */
export const USER_GESTURE_TTL_MS = 5000

/** 哪些 `input-event.type` 算「用户手势」。实测 `mouseMove`/`mouseUp`/`char`/`keyUp` 也都会到。 */
export function isGestureInputType(type: string): boolean {
  return type === 'mouseDown' || type === 'rawKeyDown'
}

export class GestureClock {
  private lastInputAt = 0
  private consumed = true

  /** 记一次真实输入。`now` 只为测试可控，默认取当前时间。 */
  note(type: string, now: number = Date.now()): void {
    if (!isGestureInputType(type)) return
    this.lastInputAt = now
    this.consumed = false
  }

  /** 窗口期内且没被用过 → true（**不消费**，供日志/诊断用）。 */
  peek(now: number = Date.now()): boolean {
    return !this.consumed && now - this.lastInputAt <= USER_GESTURE_TTL_MS
  }

  /** 取一次：窗口期内且没被用过则返回 true，并标记为已消费（一次手势只放行一个窗口请求）。 */
  consume(now: number = Date.now()): boolean {
    if (!this.peek(now)) return false
    this.consumed = true
    return true
  }

  /** 导航/窗口销毁时清空，避免上一页残留的手势放行下一页的弹窗。 */
  reset(): void {
    this.lastInputAt = 0
    this.consumed = true
  }
}

/** 站点例外键：顶层 origin（Chromium 的 `TOP_ORIGIN_ONLY_SCOPE`，见 `content_settings_registry.cc:138`）。 */
export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}
