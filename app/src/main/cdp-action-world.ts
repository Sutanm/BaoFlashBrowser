/**
 * `ActionWorld` 的真实实现：把页面动作落到 Electron 的 `sendInputEvent` 上。
 *
 * ## 为什么不用 CDP 的 `Input.*`
 *
 * A2 已裁决：`Input.*` 与既有的 `sendInputEvent` 选路重复，**明确禁止**（`cdp-commands.ts`）。
 * 所以动作只走 `sendInputEvent`，CDP 只用来**取状态**（几何、AX 属性、命中）。
 *
 * ## 坐标
 *
 * `DOM.getContentQuads` 返回的是 **CSS 像素的视口坐标**；`sendInputEvent` 吃的是
 * **DIP（设备无关像素）**。页面缩放时两者差一个 `zoomFactor`，这里显式换算，
 * 不假设 zoom 恒为 1（A3 §4.1 的七个空间之一）。
 */

import type { ActionabilityInput } from './capability-action-checks'
import type { ActionWorld } from './capability-actions'
import { computeFrameOffsets } from './cdp-frame-offsets'

/** 执行动作需要的最小 CDP 面（便于测试伪造）。 */
export interface ActionCdpPort {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  withDomain<T>(domain: 'DOM' | 'Accessibility' | 'Page', run: () => Promise<T>): Promise<T>
}

/**
 * 输入事件的最小形状。
 *
 * 刻意用**结构化定义**而不是 `Record<string, unknown>`：后者会丢掉字段约束，
 * 也会让 `WebContents.sendInputEvent` 的类型检查失效（拿到的是三个具体事件类型的联合）。
 */
type MouseActionEvent = {
  type: 'mouseDown' | 'mouseUp'
  x: number
  y: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
}
type WheelActionEvent = {
  type: 'mouseWheel'
  x: number
  y: number
  deltaX: number
  deltaY: number
  canScroll?: boolean
}
/** Electron 只接受这几种修饰键名；用字面量联合而不是 string[]，否则类型对不上。 */
type KeyModifier = 'command' | 'shift' | 'meta' | 'left' | 'right' | 'control' | 'ctrl' | 'alt' | 'cmd'

type KeyActionEvent = {
  type: 'keyDown' | 'keyUp'
  keyCode: string
  modifiers?: KeyModifier[]
}
type CharActionEvent = { type: 'char'; keyCode: string }

export type ActionInputEvent = MouseActionEvent | WheelActionEvent | KeyActionEvent | CharActionEvent

/** 发输入事件的最小面（`WebContents` 的子集）。 */
export interface ActionInputSink {
  sendInputEvent(event: ActionInputEvent): void
  /** 页面缩放；缺省 1。 */
  getZoomFactor?(): number
}

interface AxProperty {
  name?: string
  value?: { value?: unknown }
}

interface AxNode {
  backendDOMNodeId?: number
  ignored?: boolean
  properties?: AxProperty[]
  /** 节点为什么被隐藏。`inert` 就藏在这里（`inertElement` / `inertSubtree`）。 */
  ignoredReasons?: AxProperty[]
}

function propertyBoolean(node: AxNode | undefined, name: string): boolean | undefined {
  const found = node?.properties?.find((property) => property.name === name)
  const value = found?.value?.value
  return typeof value === 'boolean' ? value : undefined
}

const INERT_REASONS = new Set(['inertElement', 'inertSubtree'])
/**
 * "没有渲染面"的原因。
 *
 * **只认这两条**：`ariaHiddenElement` 之类的节点其实是渲染了的（只是不进无障碍树），
 * 把它判成不可见会让动作无端失败。
 */
const NOT_RENDERED_REASONS = new Set(['notRendered', 'notVisible'])

function hasReason(nodes: readonly AxNode[] | undefined, reasons: Set<string>): boolean {
  for (const node of nodes ?? []) {
    for (const reason of node.ignoredReasons ?? []) {
      if (typeof reason.name === 'string' && reasons.has(reason.name)) return true
    }
  }
  return false
}

/**
 * 从 AX 链判断是否处在 inert 子树里。
 *
 * 为什么能这么判：inert 的内容会被排除在无障碍树之外，
 * 协议在 `AXNode.ignoredReasons` 里给出了具体原因（`inertElement` / `inertSubtree`）。
 * 所以不需要页面侧查属性，也不需要 `Runtime.callFunctionOn`。
 */
export function inertFromAxChain(nodes: readonly AxNode[] | undefined): boolean {
  return hasReason(nodes, INERT_REASONS)
}

/** AX 明确说了"没渲染"——用来配合空 quads 区分 `not-visible` 与"还在但看不见"。 */
export function notRenderedFromAxChain(nodes: readonly AxNode[] | undefined): boolean {
  return hasReason(nodes, NOT_RENDERED_REASONS)
}

/** 两次取样之间几何变了吗？变了就是还在动（动画/过渡/布局抖动）。 */
export function rectChanged(
  previous: readonly [number, number, number, number] | null,
  current: readonly [number, number, number, number] | null,
  tolerance = 1
): boolean {
  if (previous === null || current === null) return previous !== current
  for (let i = 0; i < 4; i++) {
    if (Math.abs(previous[i] - current[i]) > tolerance) return true
  }
  return false
}

export function createActionWorld(deps: {
  port: ActionCdpPort
  sink: ActionInputSink
  now?: () => number
  /**
   * 已知**无法动作**的帧（跨站点子帧的 targetId）。
   *
   * 由调用方用 session.children() 算出来：OOPIF 是独立 target，
   * 主 session 既取不到它的 AX，也不该假装取到了。
   */
  unsupportedFrames?: ReadonlySet<string>
}): ActionWorld {
  const { port, sink } = deps
  const now = deps.now ?? (() => Date.now())
  const zoom = (): number => {
    const value = sink.getZoomFactor?.() ?? 1
    return Number.isFinite(value) && value > 0 ? value : 1
  }

  /** 取目标的当前状态；`null` 表示**节点已不存在**（要求重新观察）。 */

  const probe = async (targetId: string, frameId?: string): Promise<ActionabilityInput | null> => {
    // 跨站点子帧是独立 target：主 session 取不到它的节点，明确报"不支持"。
    if (frameId !== undefined && deps.unsupportedFrames?.has(frameId) === true) {
      return { frameUnsupported: true, rect: null, receivesEvents: false }
    }
    const backendNodeId = Number(targetId)
    if (!Number.isFinite(backendNodeId)) return null

    let self: AxNode | undefined
    let chain: AxNode[] = []
    try {
      const ax = await port.withDomain('Accessibility', () =>
        port.send<{ nodes?: AxNode[] }>('Accessibility.getAXNodeAndAncestors', { backendNodeId }))
      chain = ax.nodes ?? []
      self = chain.find((node) => node.backendDOMNodeId === backendNodeId)
    } catch {
      // 取不到 AX ⇒ 节点已经不在文档里。
      return null
    }
    if (!self) return null

    const readQuads = async (): Promise<[number, number, number, number] | null> => {
      // 几何：空 quads 意味着**没有渲染面**（`display:none` 也给空数组），
      // 这时要报 `not-visible` 而不是 `not-found`——目标还在，只是看不见。
      try {
        const quads = await port.withDomain('DOM', () =>
          port.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId }))
        const quad = quads.quads?.[0]
        if (!quad || quad.length < 8) return null
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        const left = Math.min(...xs)
        const top = Math.min(...ys)
        return [left, top, Math.max(...xs) - left, Math.max(...ys) - top]
      } catch {
        return null
      }
    }

    const localRect = await readQuads()

    /*
     * `stable`：**取样两次比几何**。
     *
     * 这是最便宜的真实做法——不必知道页面用 CSS 动画还是 JS 改布局，
     * 只要相隔一帧几何就变了，就该判"还在动"。
     * 代价是每个动作多一次 `getContentQuads` + 约一帧的等待（16 ms）。
     *
     * **必须在同一个坐标空间里比**：这里两次都取自 `getContentQuads`（同一来源）。
     * 拿换算后的顶层 rect 去比新的帧内 rect，会永远判"在动"。
     */
    let animating = false
    if (localRect) {
      await new Promise((resolve) => setTimeout(resolve, 16))
      animating = rectChanged(localRect, await readQuads())
    }

    /*
     * 子帧：**不需要自己加偏移**。
     *
     * 实测（app/.tmp/a3-real/subframe-action-truth.cjs）：
     * `DOM.getContentQuads` 对同源子帧内的节点返回的**已经是顶层视口坐标**
     * （真值 [64,180]，quads 也是 [64,180]）；而 `DOMSnapshot.layout.bounds`
     * 给的是帧内坐标（[40,60]）。两者来源不同、坐标空间不同。
     *
     * 之前在这里又加了一次 iframe 偏移，结果整整差了 (24,120)＝iframe 自己的位置，
     * 点击落在几百像素之外。**同一种坐标系混淆的第三次**。
     */
    const rect = localRect

    // 命中测试：这个点上最顶层是不是自己或自己的子孙。
    let receivesEvents = false
    if (rect) {
      const centerX = Math.round(rect[0] + rect[2] / 2)
      const centerY = Math.round(rect[1] + rect[3] / 2)
      try {
        const hit = await port.withDomain('DOM', () =>
          port.send<{ backendNodeId?: number }>('DOM.getNodeForLocation', { x: centerX, y: centerY }))
        if (hit.backendNodeId === backendNodeId) {
          receivesEvents = true
        } else if (typeof hit.backendNodeId === 'number') {
          // 命中了子孙也算"收到了事件"——链上能找到自己即可。
          const chain = await port.withDomain('Accessibility', () =>
            port.send<{ nodes?: AxNode[] }>('Accessibility.getAXNodeAndAncestors', { backendNodeId: hit.backendNodeId }))
          receivesEvents = (chain.nodes ?? []).some((node) => node.backendDOMNodeId === backendNodeId)
        }
      } catch {
        receivesEvents = false
      }
    }

    const disabled = propertyBoolean(self, 'disabled') === true
    // `readonly` 也算不可编辑：能聚焦但改了没用。
    const editable = propertyBoolean(self, 'editable') === true && propertyBoolean(self, 'readonly') !== true

    return {
      rect,
      // AX 不直接给 display/visibility；没有渲染面已由 rect 为 null 表达，
      // 所以这里只在 ignored 时报不可见。
      // 只有 AX 明确说「没渲染」才判不可见；ariaHidden 之类仍算可见（它确实渲染了）。
      display: notRenderedFromAxChain(chain) ? 'none' : 'block',
      visibility: 'visible',
      animating,
      receivesEvents,
      /*
       * 子帧目标无法判 receives-events：`DOM.getNodeForLocation` **只在根文档里解析**，
       * 同一个 session 也看不到 iframe 内部（命中会停在 `<iframe>` 元素上）。
       * 与其报一个假的 not-receiving，不如如实标成跳过 —— 回执里看得见。
       */
      ...(frameId === undefined ? {} : { skipChecks: ['receives-events'] as const }),
      disabled,
      editable,
      inert: inertFromAxChain(chain)
    }
  }

  const toDip = (point: { x: number; y: number }) => ({
    x: Math.round(point.x * zoom()),
    y: Math.round(point.y * zoom())
  })

  return {
    probe,
    now,
    async click(point, options) {
      const { x, y } = toDip(point)
      const button = options.button === 'middle' ? 'middle' : options.button
      for (let i = 0; i < options.clickCount; i++) {
        sink.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: i + 1 })
        sink.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: i + 1 })
      }
    },
    async type(text, options) {
      // 清空走一次全选 + 删除，避免依赖 DOM 操作（动作层不碰页面 DOM）。
      if (options.clear) {
        sink.sendInputEvent({ type: 'keyDown', keyCode: 'a', modifiers: ['control'] })
        sink.sendInputEvent({ type: 'keyUp', keyCode: 'a', modifiers: ['control'] })
        sink.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
        sink.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
      }
      for (const char of text) {
        sink.sendInputEvent({ type: 'char', keyCode: char })
      }
    },
    async key(keys) {
      const parts = keys.split('+')
      const keyCode = parts[parts.length - 1] ?? keys
      const allowed: readonly KeyModifier[] = ['command', 'shift', 'meta', 'left', 'right', 'control', 'ctrl', 'alt', 'cmd']
      // 未知修饰键直接丢：宁可少按一个键，也不要发一个 Electron 不认的事件。
      const modifiers = parts.slice(0, -1)
        .map((part) => part.toLowerCase())
        .filter((part): part is KeyModifier => (allowed as readonly string[]).includes(part))
      sink.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      sink.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    },
    async scroll(deltaX, deltaY) {
      sink.sendInputEvent({
        type: 'mouseWheel',
        x: 0,
        y: 0,
        deltaX: Math.round(deltaX),
        deltaY: Math.round(deltaY),
        canScroll: true
      })
    }
  }
}






