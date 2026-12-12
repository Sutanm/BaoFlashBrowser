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
  withDomain<T>(domain: 'DOM' | 'Accessibility' | 'Page' | 'Animation', run: () => Promise<T>): Promise<T>
  /** 订阅该会话的事件（用于 Animation.*）。不支持时降级为几何取样。 */
  watch?(listener: (method: string, params: unknown) => void): Promise<void>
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
  /**
   * 编辑命令：**优先于模拟键击**。
   *
   * 为什么：Ctrl+A / Backspace 走的是**键盘路径**，会经过输入法；用户正在组合拼音时，
   * 那一串键会打断甚至吞掉未提交的音节（外部实例见 orca #44331）。
   * `selectAll` / `delete` / `insertText` 是编辑命令，作用于 DOM 选区，不经键路。
   */
  /** `insertText` 需要文档持有焦点；否则会静默 no-op（外部实例：orca #44331 同源问题）。 */
  focus?(): void
  insertText?(text: string): void | Promise<void>
  selectAll?(): void
  delete?(): void
  sendInputEvent(event: ActionInputEvent): void
  /** 页面缩放；缺省 1。 */
  getZoomFactor?(): number
}

interface AxProperty {
  name?: string
  value?: { value?: unknown }
}

interface AxNode {
  role?: { value?: string }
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

/**
 * 从 `Animation.*` 事件判定"目标（或其祖先）是否正在动画"。
 *
 * 为什么要按祖先也算：祖先上的动画（位移、缩放）同样会让目标在动，
 * 而 Playwright 的 stable 判据本质就是"这两帧里它的框没变过"。
 *
 * 只认 `playState === 'running'`：暂停/结束的动画不影响点击。
 */
export function animationRunningFor(
  events: readonly { method?: string; params?: unknown }[],
  nodeIds: ReadonlySet<number>
): boolean {
  for (const event of events) {
    if (event.method !== 'Animation.animationStarted') continue
    const animation = (event.params as { animation?: { playState?: string; source?: { backendNodeId?: number } } })?.animation
    if (!animation) continue
    if (animation.playState !== 'running') continue
    const node = animation.source?.backendNodeId
    if (typeof node === 'number' && nodeIds.has(node)) return true
  }
  return false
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
    /*
     * `stable` 的**主路径**：`Animation` 域事件 + `source.backendNodeId`。
     * 它能看到合成器上的 transform 动画——几何取样看不到（实测：间隔一帧时 quads 不变）。
     * 事件不可用时才退回几何两次取样。
     */
    const nodeIds = new Set<number>([backendNodeId])
    for (const node of chain) {
      if (typeof node.backendDOMNodeId === 'number') nodeIds.add(node.backendDOMNodeId)
    }
    let animatingByEvents: boolean | undefined
    if (port.watch) {
      const collected: { method?: string; params?: unknown }[] = []
      try {
        /*
         * **订阅必须在域作用域外面。**
         *
         * `watchPage` 内部会持 `Page` 域并发 `Page.enable`；把它放进
         * `withDomain('Animation')` 里，两个域作用域会互相干扰，
         * 订阅静默失败 → 判定恒 false → 回退几何取样（实测踩过）。
         */
        await port.watch((method, params) => {
          if (method.startsWith('Animation.')) collected.push({ method, params })
        })
        await port.withDomain('Animation', async () => {
          await port.send('Animation.enable')
          // 等两帧：`animationStarted` 对已存在的动画会在 enable 后立即报一次。
          await new Promise((resolve) => setTimeout(resolve, 34))
        })
        animatingByEvents = animationRunningFor(collected, nodeIds)
      } catch {
        animatingByEvents = undefined
      }
    }

    // 退回路径：几何两次取样（只能看到改布局的动画，看不到纯合成器动画）。
    let animating = animatingByEvents ?? false
    if (animatingByEvents === undefined && localRect) {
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
    /*
     * `editable` 判定不能只看布尔值：AX 里文本输入框的 `editable` 属性值是**空字符串**，
     * `propertyBoolean` 会读成 undefined，于是普通文本框被误判成"不可编辑"
     * ——实测踩过：`page.type` 直接报 not-editable，而元素完全正常。
     * 正确判据：属性**存在**即视为可编辑，再用 `readonly` 排除只读。
     */
    const readonly = propertyBoolean(self, 'readonly') === true
    const hasEditableProp = (self.properties ?? []).some((property) => property.name === 'editable')
    const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])
    const roleEditable = EDITABLE_ROLES.has(self.role?.value ?? '')
    const editable = !readonly && (hasEditableProp || roleEditable)

    return {
      rect,
      // AX 不直接给 display/visibility；没有渲染面已由 rect 为 null 表达，
      // 所以这里只在 ignored 时报不可见。
      // 只有 AX 明确说「没渲染」才判不可见；ariaHidden 之类仍算可见（它确实渲染了）。
      display: notRenderedFromAxChain(chain) ? 'none' : 'block',
      visibility: 'visible',
      animating,
      receivesEvents,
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
    /**
     * 用 `DOM.focus` 显式聚焦目标节点。
     *
     * 为什么不能依赖"先点一下"：点击可能落在 padding/border 上，或页面自己的
     * focus 逻辑把焦点夺走，于是 `insertText` 静默写进了 body。实测过这个坑。
     */
    async focus(targetId) {
      const backendNodeId = Number(targetId)
      if (!Number.isFinite(backendNodeId)) return false
      try {
        await port.withDomain('DOM', () => port.send('DOM.focus', { backendNodeId }))
        return true
      } catch {
        sink.focus?.()
        return false
      }
    },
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
      /*
       * 清空与输入都优先走**编辑命令**：
       * - `selectAll` + `delete` 作用于 DOM 选区，不经输入法键路；
       * - `insertText` 能一次写入任意文本（含中文），不必逐字发 `char`。
       * 两者都不可用时才退回模拟键击，并在注释里说明这是降级路径。
       */
      // 先拿 frame 焦点再动编辑命令：没有 document.hasFocus() 时 selectAll/insertText 会静默无效。
      sink.focus?.()
      if (options.clear) {
        if (sink.selectAll && sink.delete) {
          sink.selectAll()
          sink.delete()
        } else {
          // 降级：模拟 Ctrl+A + Backspace（会经过输入法，仅在无编辑命令时使用）
          sink.sendInputEvent({ type: 'keyDown', keyCode: 'a', modifiers: ['control'] })
          sink.sendInputEvent({ type: 'keyUp', keyCode: 'a', modifiers: ['control'] })
          sink.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
          sink.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
        }
      }
      // 先确保文档有焦点，否则 insertText 会静默无效。
      if (sink.insertText) {
        await sink.insertText(text)
        return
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
      /*
       * 可打印字符要补一个 `char` 事件：keyDown 只表示"按下了这个键"，
       * 真正插入字符靠 char（浏览器里 keypress 的等价物）。
       * 组合键（有修饰键）不发 char —— Ctrl+A 之类不该产生字符。
       */
      if (modifiers.length === 0 && keyCode.length === 1) {
        sink.sendInputEvent({ type: 'char', keyCode })
      }
      sink.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    },
    async scroll(point, deltaX, deltaY) {
      /*
       * 滚轮事件的坐标决定"滚谁"：给 (0,0) 只会滚到页面左上角所在的容器，
       * 滚动容器或子帧里的目标就滚不动。所以优先用目标中心，CDP 不可用时退回视口中心。
       */
      let center = point
      if (!center) {
        try {
          const metrics = await port.withDomain('Page', () =>
            port.send<{ layoutViewport?: { clientWidth?: number; clientHeight?: number } }>('Page.getLayoutMetrics'))
          const width = metrics.layoutViewport?.clientWidth ?? 0
          const height = metrics.layoutViewport?.clientHeight ?? 0
          if (width > 0 && height > 0) center = { x: Math.round(width / 2), y: Math.round(height / 2) }
        } catch {
          center = undefined
        }
      }
      const dip = center ? toDip(center) : { x: 0, y: 0 }
      sink.sendInputEvent({
        type: 'mouseWheel',
        x: dip.x,
        y: dip.y,
        deltaX: Math.round(deltaX),
        deltaY: Math.round(deltaY),
        canScroll: true
      })
    }
  }
}







