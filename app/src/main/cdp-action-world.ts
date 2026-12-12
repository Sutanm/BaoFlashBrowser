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

/** 执行动作需要的最小 CDP 面（便于测试伪造）。 */
export interface ActionCdpPort {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  withDomain<T>(domain: 'DOM' | 'Accessibility', run: () => Promise<T>): Promise<T>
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
}

function propertyBoolean(node: AxNode | undefined, name: string): boolean | undefined {
  const found = node?.properties?.find((property) => property.name === name)
  const value = found?.value?.value
  return typeof value === 'boolean' ? value : undefined
}

export function createActionWorld(deps: {
  port: ActionCdpPort
  sink: ActionInputSink
  now?: () => number
}): ActionWorld {
  const { port, sink } = deps
  const now = deps.now ?? (() => Date.now())
  const zoom = (): number => {
    const value = sink.getZoomFactor?.() ?? 1
    return Number.isFinite(value) && value > 0 ? value : 1
  }

  /** 取目标的当前状态；`null` 表示**节点已不存在**（要求重新观察）。 */
  const probe = async (targetId: string): Promise<ActionabilityInput | null> => {
    const backendNodeId = Number(targetId)
    if (!Number.isFinite(backendNodeId)) return null

    let self: AxNode | undefined
    try {
      const ax = await port.withDomain('Accessibility', () =>
        port.send<{ nodes?: AxNode[] }>('Accessibility.getAXNodeAndAncestors', { backendNodeId }))
      self = ax.nodes?.find((node) => node.backendDOMNodeId === backendNodeId)
    } catch {
      // 取不到 AX ⇒ 节点已经不在文档里。
      return null
    }
    if (!self) return null

    // 几何：空 quads 意味着**没有渲染面**（`display:none` 也给空数组），
    // 这时要报 `not-visible` 而不是 `not-found`——目标还在，只是看不见。
    let rect: [number, number, number, number] | null = null
    try {
      const quads = await port.withDomain('DOM', () =>
        port.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId }))
      const quad = quads.quads?.[0]
      if (quad && quad.length >= 8) {
        const xs = [quad[0], quad[2], quad[4], quad[6]]
        const ys = [quad[1], quad[3], quad[5], quad[7]]
        const left = Math.min(...xs)
        const top = Math.min(...ys)
        rect = [left, top, Math.max(...xs) - left, Math.max(...ys) - top]
      }
    } catch {
      rect = null
    }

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
      display: self.ignored === true ? 'none' : 'block',
      visibility: 'visible',
      // 第一刀用"没有几何"来表达动画中的不可用；真正的动画检测是已知局限（见文档）。
      animating: false,
      receivesEvents,
      disabled,
      editable,
      // AX 没有 inert 属性；第一刀恒为 false，属已知局限。
      inert: false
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

