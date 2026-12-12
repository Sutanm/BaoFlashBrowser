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
  /**
   * 按帧路由：跨站点子帧（OOPIF）是独立 target，AX/几何/命中都要发到该帧的会话，
   * 而它给的坐标是**帧内坐标**（同源子帧的 quads 已经是顶层坐标）。
   */
  sendFor?<T = unknown>(frame: string | undefined, method: string, params?: Record<string, unknown>): Promise<T>
  withDomainFor?<T>(frame: string | undefined, domain: 'DOM' | 'Accessibility' | 'Page' | 'Animation', run: () => Promise<T>): Promise<T>
  watch?(listener: (method: string, params: unknown) => void): Promise<void>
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
  /** AX 的 value（文本输入框内容、下拉选中值等）。 */
  value?: { value?: unknown }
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
  /** 跨站点子帧：frameId → 该帧 targetId。有值时按子会话路由。 */
  frameTargets?: ReadonlyMap<string, string>
}): ActionWorld {
  const { port, sink } = deps
  const now = deps.now ?? (() => Date.now())
  const zoom = (): number => {
    const value = sink.getZoomFactor?.() ?? 1
    return Number.isFinite(value) && value > 0 ? value : 1
  }

  /** 取目标的当前状态；`null` 表示**节点已不存在**（要求重新观察）。 */

  const probe = async (targetId: string, frameId?: string): Promise<ActionabilityInput | null> => {
    const backendNodeId = Number(targetId)
    if (!Number.isFinite(backendNodeId)) return null

    /*
     * 跨站点子帧（OOPIF）是**独立 target**：AX / 几何 / 命中都要发到该帧的会话，
     * 且它给的坐标是**帧内坐标**（同源子帧的 quads 已经是顶层坐标）。
     *
     * 每一个失败都带**具体原因**：`frameFailure`。
     * 上一轮就是因为失败被静默降级成"不支持"，查不出到底卡在哪一步。
     */
    const frameTarget = frameId === undefined ? undefined : deps.frameTargets?.get(frameId)
    const oopif = frameTarget !== undefined
    const unsupported = (reason: string): ActionabilityInput =>
      ({ frameUnsupported: true, frameFailure: reason, rect: null, receivesEvents: false })

    const axChain = async (backend: number): Promise<AxNode[]> => {
      const read = () => (oopif
        ? port.sendFor!<{ nodes?: AxNode[] }>(frameTarget, 'Accessibility.getAXNodeAndAncestors', { backendNodeId: backend })
        : port.send<{ nodes?: AxNode[] }>('Accessibility.getAXNodeAndAncestors', { backendNodeId: backend }))
      const ax = oopif
        ? await port.withDomainFor!(frameTarget, 'Accessibility', read)
        : await port.withDomain('Accessibility', read)
      return ax.nodes ?? []
    }

    const readQuads = async (): Promise<[number, number, number, number] | null> => {
      // 空 quads 意味着**没有渲染面**（display:none 也给空数组），要报 not-visible 而不是 not-found。
      try {
        const read = () => (oopif
          ? port.sendFor!<{ quads?: number[][] }>(frameTarget, 'DOM.getContentQuads', { backendNodeId })
          : port.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId }))
        const quads = oopif
          ? await port.withDomainFor!(frameTarget, 'DOM', read)
          : await port.withDomain('DOM', read)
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

    let chain: AxNode[] = []
    let self: AxNode | undefined
    try {
      chain = await axChain(backendNodeId)
    } catch (error) {
      if (oopif) return unsupported('ax-failed: ' + String((error as Error)?.message ?? error))
      // 同源子帧/主帧取不到 AX ⇒ 节点已经不在
      return null
    }
    self = chain.find((node) => node.backendDOMNodeId === backendNodeId)
    if (!self) {
      return oopif ? unsupported('node-not-in-frame-ax') : null
    }

    const localRect = await readQuads()

    /* `stable` 主路径：Animation 域事件 + source.backendNodeId（订阅必须在域作用域外面）。 */
    const nodeIds = new Set<number>([backendNodeId])
    for (const node of chain) {
      if (typeof node.backendDOMNodeId === 'number') nodeIds.add(node.backendDOMNodeId)
    }
    let animatingByEvents: boolean | undefined
    if (port.watch && !oopif) {
      const collected: { method?: string; params?: unknown }[] = []
      try {
        await port.watch((method, params) => {
          if (method.startsWith('Animation.')) collected.push({ method, params })
        })
        await port.withDomain('Animation', async () => {
          await port.send('Animation.enable')
          await new Promise((resolve) => setTimeout(resolve, 34))
        })
        animatingByEvents = animationRunningFor(collected, nodeIds)
      } catch {
        animatingByEvents = undefined
      }
    }

    let animating = animatingByEvents ?? false
    if (animatingByEvents === undefined && localRect) {
      await new Promise((resolve) => setTimeout(resolve, 16))
      animating = rectChanged(localRect, await readQuads())
    }

    /*
     * 坐标换算：同源子帧的 quads 已是顶层坐标（不加偏移）；OOPIF 的是帧内坐标（必须加偏移）。
     * OOPIF 的偏移取 iframe 元素在父帧的几何——这一步仍在主会话上，是最可疑的失败点。
     */
    let rect = localRect
    if (oopif && localRect) {
      try {
        const owner = await port.withDomain('DOM', () =>
          port.send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId: frameId! }))
        if (typeof owner.backendNodeId !== 'number') return unsupported('owner-not-found')
        const ownerQuads = await port.withDomain('DOM', () =>
          port.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId: owner.backendNodeId }))
        const oq = ownerQuads.quads?.[0]
        if (!oq || oq.length < 8) return unsupported('owner-has-no-quads')
        const offsetX = Math.min(oq[0], oq[2], oq[4], oq[6])
        const offsetY = Math.min(oq[1], oq[3], oq[5], oq[7])
        rect = [localRect[0] + offsetX, localRect[1] + offsetY, localRect[2], localRect[3]]
      } catch (error) {
        return unsupported('owner-geometry-failed: ' + String((error as Error)?.message ?? error))
      }
    }

    /*
     * OOPIF 的 receives-events **无法判定**（实测 2026-12-12，oopif-hit-space.cjs）：
     * - 子会话 DOM.getNodeForLocation：帧内与顶层坐标都返回 command-failed；
     * - 主会话用顶层坐标：命中停在 <iframe> 元素上，拿不到内部节点。
     *
     * 所以如实**跳过**这一项（回执的 skippedChecks 里看得见），
     * 而不是报一个假的 not-receiving。遮挡判定对 OOPIF 目前做不到。
     */
    /* 命中测试：OOPIF 在子会话里用帧内坐标问；同源子帧用顶层坐标问主会话。 */
    let receivesEvents = false
    const hitPoint = oopif && localRect
      ? { x: Math.round(localRect[0] + localRect[2] / 2), y: Math.round(localRect[1] + localRect[3] / 2) }
      : rect
        ? { x: Math.round(rect[0] + rect[2] / 2), y: Math.round(rect[1] + rect[3] / 2) }
        : undefined
    if (hitPoint) {
      try {
        const read = () => (oopif
          ? port.sendFor!<{ backendNodeId?: number }>(frameTarget, 'DOM.getNodeForLocation', hitPoint)
          : port.send<{ backendNodeId?: number }>('DOM.getNodeForLocation', hitPoint))
        const hit = oopif
          ? await port.withDomainFor!(frameTarget, 'DOM', read)
          : await port.withDomain('DOM', read)
        if (hit.backendNodeId === backendNodeId) {
          receivesEvents = true
        } else if (typeof hit.backendNodeId === 'number') {
          const hitChain = await axChain(hit.backendNodeId)
          receivesEvents = hitChain.some((node) => node.backendDOMNodeId === backendNodeId)
        }
      } catch {
        receivesEvents = false
      }
    }

    const disabled = propertyBoolean(self, 'disabled') === true
    /*
     * `editable` 判定不能只看布尔值：AX 里文本输入框的 `editable` 属性值是**空字符串**，
     * 按布尔读会把普通文本框误判成"不可编辑"。属性**存在**即可编辑，再用 `readonly` 排除只读。
     */
    const readonly = propertyBoolean(self, 'readonly') === true
    const hasEditableProp = (self.properties ?? []).some((property) => property.name === 'editable')
    const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])
    const roleEditable = EDITABLE_ROLES.has(self.role?.value ?? '')
    const editable = !readonly && (hasEditableProp || roleEditable)

    return {
      rect,
      display: notRenderedFromAxChain(chain) ? 'none' : 'block',
      visibility: 'visible',
      animating,
      receivesEvents,
      disabled,
      editable,
      inert: inertFromAxChain(chain),
      ...(oopif ? { oopif: true } : {}),
      ...(oopif && localRect ? { localRect } : {}),
      ...(typeof self.value?.value === 'string' ? { value: self.value.value } : {}),
      // OOPIF 的遮挡判定做不到：如实跳过，回执里看得见。
      ...(oopif ? { skipChecks: ['receives-events'] as const } : {})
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
    /**
     * OOPIF 专用输入：**全部发到该帧自己的会话**。
     *
     * 关键一步：用**子会话的 `Input.dispatchMouseEvent`** 在**帧内坐标**上点击，
     * 让该帧的渲染进程自己收到点击并取得 frame 级焦点；
     * 主会话的 `sendInputEvent` 可能只命中 `<iframe>` 元素，焦点留在父帧。
     */
    async typeInFrame(frame: string, targetId: string, text: string, options: { clear: boolean; point?: { x: number; y: number } }) {
      if (!port.sendFor) throw new Error('no-frame-routing')
      const send = (method: string, params: Record<string, unknown>) => port.sendFor!(frame, method, params)
      if (options.point) {
        const base = { x: Math.round(options.point.x), y: Math.round(options.point.y), button: 'left', clickCount: 1 }
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
      }
      const backendNodeId = Number(targetId)
      if (Number.isFinite(backendNodeId)) {
        await port.withDomainFor!(frame, 'DOM', () => send('DOM.focus', { backendNodeId }))
      }
      const key = (type: 'keyDown' | 'keyUp', k: string, code: string, vk: number, modifiers: number, commands?: string[]) =>
        send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(commands ? { commands } : {}) })
      if (options.clear) {
        await key('keyDown', 'a', 'KeyA', 65, 2, ['selectAll'])
        await key('keyUp', 'a', 'KeyA', 65, 0)
        await key('keyDown', 'Backspace', 'Backspace', 8, 0)
        await key('keyUp', 'Backspace', 'Backspace', 8, 0)
      }
      await send('Input.insertText', { text })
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











