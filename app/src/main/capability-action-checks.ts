/**
 * 动作前检查（A4 §3 第一刀 / §6.6）。
 *
 * 清单照 Playwright 的 actionability 六项，**不自创**：
 * `visible` / `stable` / `receives-events` / `enabled` / `editable` / `not-inert`。
 *
 * 后果是失败码不需要另立一套——**哪一项没过就报哪个**，正好满足
 * "失败必须可分辨"（`没找到` / `找不到但点不到` / `点了没反应` 是不同的事）。
 *
 * ## 两个判据不能混用（§6.6）
 *
 * - `visible`：非空包围盒 + 非 `visibility:hidden` + 非 `display:none`。
 *   **与 opacity 无关**——`opacity:0` 的元素仍然接收点击，Playwright 也算它 visible。
 * - `opaque`：背景非全透明且 `opacity ≥ 0.8`——那是**遮挡判定**用的（`cdp-occlusion.ts`），
 *   和这里的 visible 是两件事。混用会漏掉 `opacity:0` 的可点元素。
 */

import type { ActionFailureCode } from './capability-descriptors'

export type ActionabilityCheck =
  | 'visible'
  | 'stable'
  | 'receives-events'
  | 'enabled'
  | 'editable'
  | 'not-inert'

/** 检查项 → 失败码。刻意一一对应，避免"一个失败码罩住多种原因"。 */
export const CHECK_FAILURE: Record<ActionabilityCheck, ActionFailureCode> = {
  'visible': 'not-visible',
  'stable': 'not-stable',
  'receives-events': 'not-receiving',
  'enabled': 'not-enabled',
  'editable': 'not-editable',
  'not-inert': 'not-inert'
}

export interface ActionabilityInput {
  /** 包围盒；`null`/零面积都算没有渲染面。 */
  rect?: readonly [number, number, number, number] | null
  /** 计算样式；缺省视为正常。 */
  display?: string
  visibility?: string
  /** 是否仍在动画中（由调用方判定：CSS animation / transition / rAF 抖动）。 */
  animating?: boolean
  /** 命中测试是否命中自己或自己的子孙。 */
  receivesEvents?: boolean
  disabled?: boolean
  /** 该元素是否为可编辑控件；输入类动作需要它。 */
  editable?: boolean
  inert?: boolean
  /** 本次动作是否要求可编辑（`page.type` 要，`page.click` 不要）。 */
  needsEditable?: boolean
  /**
   * 该目标所在的帧暂时无法动作（例如跨站点子帧需要独立的 CDP target）。
   * 单独一个字段而不是塞进 `display: 'none'`：这是"做不了"，不是"看不见"。
   */
  frameUnsupported?: boolean
  /**
   * 帧级失败的具体原因（`ax-failed` / `node-not-in-frame-ax` / `owner-geometry-failed` 等）。
   *
   * 上一轮就是因为失败被静默降级成"不支持"，才查不出到底卡在哪一步。
   */
  frameFailure?: string
  /**
   * 目标是否在跨站点子帧（OOPIF）里。
   *
   * 需要它是因为**键盘输入对 OOPIF 是另一套通道**：主会话的键不路由进 OOPIF，
   * 而 `webContents.insertText` 在焦点位于跨站点 iframe 时实测会**崩溃渲染进程**
   * （orca #29000 的对照表）。所以 `page.type` 必须在动手前知道这件事。
   */
  oopif?: boolean
  /** AX 的 value（文本输入框的内容）。page.type 用它做**效果验证**：
   *  输完再读一次，值没变就是没生效——这正是 OOPIF 那次没能发现的失败。 */
  value?: string
  /** OOPIF 的**帧内**矩形：子会话的鼠标事件要用帧内坐标，不能用顶层坐标。 */
  localRect?: readonly [number, number, number, number]
  /**
   * 明确跳过的检查（不是"通过"，是"做不到"）。
   *
   * 例如子帧目标：`DOM.getNodeForLocation` 只在根文档解析，看不到 iframe 内部，
   * 所以 receives-events 在子帧里无法判定。跳过的项会出现在回执的 skippedChecks 里。
   */
  skipChecks?: readonly ActionabilityCheck[]
}

export interface CheckOutcome {
  passed: ActionabilityCheck[]
  /** 第一个没过的检查（按清单顺序，先报最根本的）。 */
  failed?: { check: ActionabilityCheck; failure: ActionFailureCode }
  /** `force` 跳过的检查。回执里要如实报出来。 */
  skipped: ActionabilityCheck[]
}

/**
 * 跑一遍检查。
 *
 * `force` 只跳过**非必要**项（`stable` / `receives-events`），
 * 与 Playwright 的语义一致：`visible` / `enabled` 这类"目标根本不能用"的检查不跳过，
 * 否则点一个不存在的东西也叫成功。
 */
export function runActionabilityChecks(
  input: ActionabilityInput,
  options: { force?: boolean } = {}
): CheckOutcome {
  const force = options.force === true
  const passed: ActionabilityCheck[] = []
  const skipped: ActionabilityCheck[] = []

  const order: ActionabilityCheck[] = [
    'visible',
    'not-inert',
    'enabled',
    ...(input.needsEditable === true ? (['editable'] as const) : []),
    'stable',
    'receives-events'
  ]

  for (const check of order) {
    // force 只能跳这两项：它们描述"此刻不方便"，不描述"根本不能用"。
    if (input.skipChecks?.includes(check) === true) {
      skipped.push(check)
      continue
    }
    const skippable = check === 'stable' || check === 'receives-events'
    if (force && skippable) {
      skipped.push(check)
      continue
    }
    if (passes(check, input)) {
      passed.push(check)
      continue
    }
    return { passed, failed: { check, failure: CHECK_FAILURE[check] }, skipped }
  }
  return { passed, skipped }
}

function passes(check: ActionabilityCheck, input: ActionabilityInput): boolean {
  switch (check) {
    case 'visible': {
      if (input.display === 'none') return false
      if (input.visibility === 'hidden' || input.visibility === 'collapse') return false
      const rect = input.rect
      if (!rect) return false
      return rect[2] > 0 && rect[3] > 0
    }
    case 'not-inert':
      return input.inert !== true
    case 'enabled':
      return input.disabled !== true
    case 'editable':
      // 没给这个字段时按"不可编辑"处理：宁可报 not-editable，也不猜它能输入。
      return input.editable === true
    case 'stable':
      return input.animating !== true
    case 'receives-events':
      return input.receivesEvents === true
  }
}



