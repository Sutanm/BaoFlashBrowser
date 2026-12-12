/**
 * 页面动作执行器（A4 第一刀）。
 *
 * 结构：**决策与副作用分离**。
 * - 动作前检查是纯函数（`capability-action-checks.ts`）；
 * - 真正的点击/输入/按键/滚动通过注入的 `ActionWorld` 发生。
 *
 * 这样单测可以完整覆盖"哪一项检查没过、回执长什么样"，不必起 Electron；
 * 真实世界（`webContents.sendInputEvent` + CDP 取几何）只在 `browser-window.ts` 里接一次。
 *
 * ## 责任边界（A4 生死点 1）
 *
 * **本模块不重试。** 重试属于 Runtime：动作层再试一次会和 Runtime 的退避叠成
 * 双重重试，结果是重复点击、重复提交。这里只回答一次"成没成、为什么没成"。
 */

import {
  ACTION_FAILURE_TEXT,
  type ActionFailureCode
} from './capability-descriptors'
import { runActionabilityChecks, type ActionabilityInput } from './capability-action-checks'
import type { PageActionName } from '../shared/capability'

/** 动作执行所需的最小世界。真实实现见 `browser-window.ts`；测试用假实现。 */
export interface ActionWorld {
  /**
   * 取目标的当前状态。返回 `null` 表示目标**已经不存在**（不是"不可见"，是没了）。
   * 这个区分很重要：前者应当要求重新观察，后者只是这次点不到。
   */
  probe(targetId: string, frameId?: string): Promise<ActionabilityInput | null>
  click(point: { x: number; y: number }, options: { button: 'left' | 'right' | 'middle'; clickCount: number }): Promise<void>
  type(text: string, options: { clear: boolean }): Promise<void>
  /** OOPIF 专用：文本送进该帧自己的会话（含子会话鼠标点击取焦点）。 */
  typeInFrame?(frameId: string, targetId: string, text: string, options: { clear: boolean; point?: { x: number; y: number } }): Promise<void>
  key(keys: string): Promise<void>
  scroll(point: { x: number; y: number } | undefined, deltaX: number, deltaY: number): Promise<void>
  /** 聚焦目标节点（page.type 用）。返回是否成功；失败时实现方会自己降级。 */
  focus?(targetId: string): Promise<boolean>
  now(): number
}

export interface ActionReceipt {
  /** 动作是否真的发出去了（不代表页面有反应——那是 `no-effect`）。 */
  effective: boolean
  elapsedMs: number
  /** `force` 跳过的检查，如实报出来。 */
  skippedChecks: string[]
  /** 通过了的检查。 */
  passedChecks: string[]
  /** 目标点（点击类动作才有）。 */
  point?: { x: number; y: number }
  /** 失败信息；成功时缺省。 */
  failure?: { code: ActionFailureCode; text: string; retriable: boolean }
  /** 帧级失败的具体原因（`frame-unsupported` 时才有）。 */
  frameFailure?: string
}

function failed(code: ActionFailureCode, startedAt: number, now: number, skipped: string[], passed: string[]): ActionReceipt {
  const meta = ACTION_FAILURE_TEXT[code]
  return {
    effective: false,
    elapsedMs: Math.max(0, Math.round(now - startedAt)),
    skippedChecks: skipped,
    passedChecks: passed,
    failure: { code, text: meta.text, retriable: meta.retriable }
  }
}

/**
 * 每个动作**真的会被读取**的参数名。
 *
 * 为什么单独列出来：`describeActions()` 里声明的参数一旦与执行器脱节，
 * 描述符就在撒谎——UI 会给用户一个改了没用的输入框。
 * `capability-descriptors.test.ts` 会断言两边**完全一致**，多一个少一个都变红。
 */
export const CONSUMED_PARAMS: Record<PageActionName, readonly string[]> = {
  'page.click': ['button', 'clickCount', 'force'],
  'page.type': ['text', 'clear', 'force'],
  'page.key': ['keys'],
  'page.scroll': ['deltaY', 'deltaX']
}

export interface RunActionOptions {
  /** 目标短引用的 targetId（用于向 world 取状态）。 */
  targetId?: string
  /** 目标所在帧；子帧的坐标要换算到顶层视口，由 world 负责。 */
  frameId?: string
  force?: boolean
}

/**
 * 执行一次页面动作。
 *
 * 顺序固定：**先确认目标还在 → 再跑六项检查 → 才产生副作用**。
 * 任何一步失败都**不产生**输入事件，所以"没生效"与"点了但没反应"能分开。
 */
export async function runPageAction(
  name: PageActionName,
  params: Record<string, unknown>,
  world: ActionWorld,
  options: RunActionOptions = {}
): Promise<ActionReceipt> {
  const startedAt = world.now()
  const force = options.force === true || params.force === true

  // `page.key` / `page.scroll` 不以元素为目标，直接产生副作用。
  if (options.targetId === undefined) {
    return runWithoutTarget(name, params, world, startedAt)
  }

  const state = await world.probe(options.targetId, options.frameId)
  if (state === null) {
    // 目标不存在 ≠ 目标不可见：前者要求重新观察。
    return failed('not-found', startedAt, world.now(), [], [])
  }
  if (state.frameUnsupported === true) {
    // 该帧里的元素暂时无法动作（跨站点子帧需要独立的 target）。
    // **明确报出来**，不要退化成 not-found——那会让人以为是元素没了。
    const unsupportedReceipt = failed('frame-unsupported', startedAt, world.now(), [], [])
    if (state.frameFailure !== undefined) unsupportedReceipt.frameFailure = state.frameFailure
    return unsupportedReceipt
  }

  const checks = runActionabilityChecks(
    { ...state, needsEditable: name === 'page.type' },
    { force }
  )
  if (checks.failed) {
    return failed(checks.failed.failure, startedAt, world.now(), checks.skipped, checks.passed)
  }

  const rect = state.rect
  if (!rect) return failed('not-visible', startedAt, world.now(), checks.skipped, checks.passed)
  const point = { x: Math.round(rect[0] + rect[2] / 2), y: Math.round(rect[1] + rect[3] / 2) }

  switch (name) {
    case 'page.click': {
      const button = (params.button as 'left' | 'right' | 'middle' | undefined) ?? 'left'
      const clickCount = typeof params.clickCount === 'number' ? Math.max(1, Math.min(3, Math.round(params.clickCount))) : 1
      await world.click(point, { button, clickCount })
      break
    }
    case 'page.type': {
      /*
       * **效果验证**：记下输入前的 AX value，输完再读一次。
       *
       * 为什么必须做：OOPIF 那次 `effective: true` 但文本根本没进去（§10.13）。
       * 对文本输入框来说，"值没变"就是"没生效"的硬证据。
       */
      const valueBefore = state.value
      /*
       * **OOPIF 的键盘输入不能走这里。**
       *
       * 实测与外部对照（orca #29000）：
       * - 主会话发出的键**不会路由进 OOPIF**（输入按窗口的 frame tree 焦点路由）；
       * - `webContents.insertText` 在焦点位于跨站点 iframe 时会把**渲染进程打崩**。
       *
       * 所以这里**拒绝**，而不是冒险插入。正路是把 `Input.insertText` 发到
       * **OOPIF 自己的会话**——那需要给 A2 的"禁 Input.*"裁决开一个受限例外。
       */
      if (state.oopif === true) {
        /*
         * OOPIF 键盘：全部走该帧自己的会话。
         * 关键是用**子会话的鼠标事件**在**帧内坐标**上点击——
         * 主会话的 sendInputEvent 可能只命中 <iframe>，焦点留在父帧。
         */
        const oopifText = typeof params.text === 'string' ? params.text : ''
        const oopifClear = params.clear !== false
        const local = state.localRect
        if (options.frameId === undefined || options.targetId === undefined || world.typeInFrame === undefined) {
          const receipt = failed('frame-unsupported', startedAt, world.now(), checks.skipped, checks.passed)
          receipt.frameFailure = 'oopif-keyboard-unsupported'
          return receipt
        }
        try {
          await world.typeInFrame(options.frameId, options.targetId, oopifText, {
            clear: oopifClear,
            ...(local ? { point: { x: local[0] + local[2] / 2, y: local[1] + local[3] / 2 } } : {})
          })
        } catch (error) {
          const receipt = failed('frame-unsupported', startedAt, world.now(), checks.skipped, checks.passed)
          receipt.frameFailure = 'oopif-keyboard-failed: ' + String((error as Error)?.message ?? error)
          return receipt
        }
        return {
          effective: true,
          elapsedMs: Math.max(0, Math.round(world.now() - startedAt)),
          skippedChecks: checks.skipped,
          passedChecks: checks.passed,
          point
        }
      }
      /*
       * 先真点一下目标再输入。
       *
       * 实测：只做 `DOM.focus` 时节点确实成了 `activeElement`，但编辑命令
       * （`selectAll` / `insertText`）仍静默无效——它们要的是**frame 级编辑焦点**，
       * 这只能靠一次真实点击拿到。Playwright 的 `fill` 也这么做。
       */
      await world.click(point, { button: 'left', clickCount: 1 })
      if (options.targetId !== undefined) await world.focus?.(options.targetId)
      const text = typeof params.text === 'string' ? params.text : ''
      const clear = params.clear !== false
      await world.type(text, { clear })
      // 回读：等一小段让页面处理输入，再比一次 value。
      let valueAfter: string | undefined
      if (options.targetId !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, 120))
        const recheck = await world.probe(options.targetId, options.frameId)
        valueAfter = recheck?.value
      }
      /*
       * 只有**两次都读到了值**才敢判 no-effect：
       * 读不到（比如 AX 不提供 value）时不能把"看不见"当成"没生效"。
       */
      if (valueBefore !== undefined && valueAfter !== undefined && text.length > 0 && valueBefore === valueAfter) {
        return failed('no-effect', startedAt, world.now(), checks.skipped, checks.passed)
      }
      break
    }
    case 'page.key': {
      await world.key(String(params.keys ?? ''))
      break
    }
    case 'page.scroll': {
      await world.scroll(point, Number(params.deltaX ?? 0), Number(params.deltaY ?? 0))
      break
    }
  }

  return {
    effective: true,
    elapsedMs: Math.max(0, Math.round(world.now() - startedAt)),
    skippedChecks: checks.skipped,
    passedChecks: checks.passed,
    point
  }
}

/** 没有目标元素的动作（按键、滚动）。 */
async function runWithoutTarget(
  name: PageActionName,
  params: Record<string, unknown>,
  world: ActionWorld,
  startedAt: number
): Promise<ActionReceipt> {
  switch (name) {
    case 'page.key': {
      const keys = String(params.keys ?? '')
      if (keys.length === 0) return failed('no-effect', startedAt, world.now(), [], [])
      await world.key(keys)
      break
    }
    case 'page.scroll': {
      await world.scroll(undefined, Number(params.deltaX ?? 0), Number(params.deltaY ?? 0))
      break
    }
    default:
      // 需要目标却拿不到目标：按"重新观察"处理，不猜。
      return failed('address-stale', startedAt, world.now(), [], [])
  }
  return {
    effective: true,
    elapsedMs: Math.max(0, Math.round(world.now() - startedAt)),
    skippedChecks: [],
    passedChecks: []
  }
}






