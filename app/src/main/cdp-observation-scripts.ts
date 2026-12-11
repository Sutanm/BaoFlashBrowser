/**
 * 页面内观察脚本（契约第十节 E1 / E3 / H9b / H21 / H26 / H30）。
 *
 * ## 三条结构性约束（不是注释里的承诺）
 *
 * 1. **只有一份模板**。所有观察共用同一个函数体，差异全部由**单一 JSON 实参**表达。
 *    这样"加一种查询"必须改类型 + 解析器 + fixture，注入面永远是 1 份源码。
 * 2. **返回体只许 JSON 原语**。出现 `objectId` / `nodeId` / 函数 / 类实例一律
 *    `script-contract-violation`——这是 H24 结论（"脚本只产几何提示，不产身份"）的
 *    机器可执行形式。
 * 3. **本模块不 import electron**。纯数据 + 纯函数，可脱离运行时单测。
 *
 * ## 为什么脚本只产几何
 *
 * 实测：点 `<button><span><b>` 的中心，`getNodeForLocation` 返回的是 `<b>`（role=none）。
 * 所以**身份不能来自脚本**，只能来自命中测试 + AX 祖先链；脚本给的是"哪里可能有东西"。
 */

/** 观察脚本运行在哪个 isolated world。固定值，便于审计与排查。 */
export const OBSERVATION_WORLD_ID = 1000

/** 候选上限（H30，与 D5 的 300 对齐）。 */
export const CANDIDATE_LIMIT = 300

/** 分片让出预算。实测 8 ms 预算下单次阻塞 8.7 ms。 */
export const CHUNK_BUDGET_MS = 8

/**
 * 超过这个元素数才分片。
 *
 * **实测依据**（2000 行页面，8004 个元素，`tests/smoke/a3-observation.test.cjs`）：
 *
 * | 方式 | 总耗时 | 最大 rAF 间隔 |
 * | --- | --- | --- |
 * | 一次扫完 | **42 ms** | **33.5 ms** |
 * | 分片 4 ms | 532 ms | 5.6 ms |
 * | 分片 8 ms | 522 ms | 8.7 ms |
 * | 分片 50 ms | 495 ms | 45.5 ms |
 *
 * 分片把**总耗时拉长到 12 倍**，而单次阻塞只从 33 ms 降到 9 ms——
 * 33 ms 本来就没超 50 ms 长任务线。**几何扫描比 AX 便宜得多**
 * （8004 元素 42 ms vs `getFullAXTree` 758 ms），所以不该无脑分片。
 *
 * 取 12000：按上面的比例约 63 ms，仍接近而非明显超过长任务线。
 */
export const CHUNK_ELEMENT_THRESHOLD = 12000

/** 观察请求。判别联合，新增查询必须同时改这里、模板与解析器。 */
export type ObservationQuery =
  | { kind: 'viewport' }
  | { kind: 'scroll'; selector?: string }
  | { kind: 'rects'; selector?: string; limit?: number }
  | { kind: 'text'; selector: string }

/** 脚本返回值里允许出现的候选。**只有几何与无名标签**，没有身份。 */
export interface CandidateRect {
  /** 在本次扫描里的序号，仅用于把结果与请求对上，不作身份。 */
  index: number
  tag: string
  /** `[left, top, width, height]`，布局视口坐标（即 `getBoundingClientRect` 语义）。 */
  rect: [number, number, number, number]
}

export interface ViewportInfo {
  width: number
  height: number
  scrollX: number
  scrollY: number
  /** `visualViewport` 相对布局视口的偏移，探测点校正要用（H26）。 */
  visualOffsetLeft: number
  visualOffsetTop: number
  scale: number
  devicePixelRatio: number
}

export interface ScrollInfo {
  scrollX: number
  scrollY: number
  maxScrollX: number
  maxScrollY: number
}

export type ObservationResult =
  | { kind: 'viewport'; viewport: ViewportInfo }
  | { kind: 'scroll'; scroll: ScrollInfo }
  | {
      kind: 'rects'
      candidates: CandidateRect[]
      scanned: number
      truncated: boolean
      /** 是否走了分片路径（小页面一次扫完）。便于测试与诊断，不参与业务判断。 */
      chunked: boolean
    }
  | { kind: 'text'; texts: string[] }

export class ObservationScriptError extends Error {
  constructor(readonly code: 'script-contract-violation' | 'script-failed', detail: string) {
    super(code + ': ' + detail)
    this.name = 'ObservationScriptError'
  }
}

/** 页面上实际执行的函数体。**冻结常量**，任何请求都只经 `request` 传入。 */
function observationMain(request: unknown): Promise<unknown> {
  const request_ = request as Record<string, unknown>
  const kind = String(request_.kind ?? '')
  const selector = typeof request_.selector === 'string' ? request_.selector : undefined
  const limit = typeof request_.limit === 'number' ? request_.limit : 300
  // 分片参数由调用方经 JSON 传入：模板被 stringify 后不能引用模块常量
  const budget = typeof request_.budget === 'number' ? request_.budget : 8
  const chunkOver = typeof request_.chunkOver === 'number' ? request_.chunkOver : 12000

  const viewportOf = () => {
    const vv = window.visualViewport
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      visualOffsetLeft: vv ? vv.offsetLeft : 0,
      visualOffsetTop: vv ? vv.offsetTop : 0,
      scale: vv ? vv.scale : 1,
      devicePixelRatio: window.devicePixelRatio
    }
  }

  const scrollOf = (el: Element | null) => {
    const target = el ?? document.scrollingElement ?? document.documentElement
    if (!target) return { scrollX: 0, scrollY: 0, maxScrollX: 0, maxScrollY: 0 }
    return {
      scrollX: target.scrollLeft,
      scrollY: target.scrollTop,
      maxScrollX: Math.max(0, target.scrollWidth - target.clientWidth),
      maxScrollY: Math.max(0, target.scrollHeight - target.clientHeight)
    }
  }

  if (kind === 'viewport') return Promise.resolve({ kind, viewport: viewportOf() })

  if (kind === 'scroll') {
    const root = selector ? document.querySelector(selector) : null
    return Promise.resolve({ kind, scroll: scrollOf(root) })
  }

  if (kind === 'text') {
    if (!selector) return Promise.resolve({ kind, texts: [] })
    const nodes = Array.from(document.querySelectorAll(selector)).slice(0, limit)
    return Promise.resolve({
      kind,
      texts: nodes.map((node) => (node.textContent ?? '').trim().slice(0, 200))
    })
  }

  if (kind !== 'rects') return Promise.resolve({ kind: 'unsupported' })

  const collect = (nodes: ArrayLike<Element>, from: number, into: unknown[], scannedBase: number) => {
    let scanned = scannedBase
    let index = from
    // 视口预过滤：实测 163/MDN 的候选里有 **127/143 个根本不在视口内**，
    // 若让它们占用候选上限，真正能探测的只剩一半。这里在脚本里先按布局视口裁一遍
    // （可见区偏移校正与三分分类仍由 planProbes 负责）。
    const viewW = window.innerWidth
    const viewH = window.innerHeight
    for (; index < nodes.length; index++) {
      const el = nodes[index]
      scanned++
      // 只用几何：不读 id / class / 文本，避免脚本成为身份来源
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0 &&
        r.left + r.width > 0 && r.top + r.height > 0 && r.left < viewW && r.top < viewH) {
        if (into.length >= limit) return { done: true, scanned, next: index }
        into.push({ index: into.length, tag: el.tagName, rect: [r.left, r.top, r.width, r.height] })
      }
    }
    return { done: false, scanned, next: index }
  }

  const nodes = document.querySelectorAll(selector ?? '*')

  // 小页面一次扫完：实测 8004 元素 42 ms / 阻塞 33.5 ms，
  // 而分片会把总耗时拉长到 12 倍（见 CHUNK_ELEMENT_THRESHOLD 的注释）。
  if (nodes.length <= chunkOver) {
    const candidates: unknown[] = []
    const result = collect(nodes, 0, candidates, 0)
    return Promise.resolve({
      kind,
      candidates,
      scanned: result.scanned,
      // 只有**因候选上限停下**才算截断；扫完剩下的只是视口外元素，不算
      truncated: result.done,
      chunked: false
    })
  }

  // 大页面才分片：每 budget 毫秒让出一次，避免冻结渲染进程主线程。
  const scanChunked = async () => {
    const candidates: unknown[] = []
    let scanned = 0
    let cursor = 0
    let deadline = performance.now() + budget
    while (cursor < nodes.length) {
      const result = collect(nodes, cursor, candidates, scanned)
      scanned = result.scanned
      cursor = result.next
      if (result.done) {
        return { kind, candidates, scanned, truncated: true, chunked: true }
      }
      if (performance.now() >= deadline) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        deadline = performance.now() + budget
      }
    }
    return { kind, candidates, scanned, truncated: false, chunked: true }
  }
  return scanChunked()
}

/**
 * 构造注入源码。
 *
 * 请求对象**整体 JSON 化**后作为单一实参传入——不做任何字符串插值，
 * 因此 selector 里的引号、反斜杠都只是数据（E1 第 2 条约束）。
 */
export function buildObservationScript(query: ObservationQuery): string {
  // 分片参数随请求一起 JSON 化：模板经 `toString()` 后拿不到模块常量
  const request = query.kind === 'rects'
    ? { ...query, budget: CHUNK_BUDGET_MS, chunkOver: CHUNK_ELEMENT_THRESHOLD }
    : query
  return '(' + observationMain.toString() + ')(' + JSON.stringify(request) + ')'
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * 校验脚本返回值。
 *
 * **只许 JSON 原语**：出现 `objectId` / `nodeId` / 函数 / 类实例一律拒绝。
 * 这条是 H24 的机器可执行形式——脚本永远不能成为身份来源。
 */
export function parseObservationResult(value: unknown): ObservationResult {
  if (typeof value !== 'object' || value === null) {
    throw new ObservationScriptError('script-contract-violation', '返回体不是对象')
  }
  const record = value as Record<string, unknown>
  const kind = record.kind
  if (kind === 'viewport') {
    const v = record.viewport as Record<string, unknown> | undefined
    if (!v) throw new ObservationScriptError('script-contract-violation', '缺 viewport')
    const numbers: (keyof ViewportInfo)[] = [
      'width', 'height', 'scrollX', 'scrollY',
      'visualOffsetLeft', 'visualOffsetTop', 'scale', 'devicePixelRatio'
    ]
    for (const name of numbers) {
      if (!isFiniteNumber(v[name])) {
        throw new ObservationScriptError('script-contract-violation', `viewport.${String(name)} 非有限数`)
      }
    }
    return { kind: 'viewport', viewport: v as unknown as ViewportInfo }
  }
  if (kind === 'scroll') {
    const s = record.scroll as Record<string, unknown> | undefined
    if (!s) throw new ObservationScriptError('script-contract-violation', '缺 scroll')
    for (const name of ['scrollX', 'scrollY', 'maxScrollX', 'maxScrollY']) {
      if (!isFiniteNumber(s[name])) {
        throw new ObservationScriptError('script-contract-violation', `scroll.${name} 非有限数`)
      }
    }
    return { kind: 'scroll', scroll: s as unknown as ScrollInfo }
  }
  if (kind === 'rects') {
    if (!Array.isArray(record.candidates)) {
      throw new ObservationScriptError('script-contract-violation', '缺 candidates')
    }
    const candidates: CandidateRect[] = record.candidates.map((raw, at) => {
      if (typeof raw !== 'object' || raw === null) {
        throw new ObservationScriptError('script-contract-violation', `候选 ${at} 不是对象`)
      }
      const c = raw as Record<string, unknown>
      if (!Array.isArray(c.rect) || c.rect.length !== 4 || !c.rect.every(isFiniteNumber)) {
        throw new ObservationScriptError('script-contract-violation', `候选 ${at} 的 rect 非法`)
      }
      if (typeof c.tag !== 'string') {
        throw new ObservationScriptError('script-contract-violation', `候选 ${at} 的 tag 非法`)
      }
      if (!isFiniteNumber(c.index)) {
        throw new ObservationScriptError('script-contract-violation', `候选 ${at} 的 index 非法`)
      }
      return { index: c.index, tag: c.tag, rect: c.rect as [number, number, number, number] }
    })
    return {
      kind: 'rects',
      candidates,
      scanned: isFiniteNumber(record.scanned) ? record.scanned : candidates.length,
      truncated: record.truncated === true,
      chunked: record.chunked === true
    }
  }
  if (kind === 'text') {
    if (!Array.isArray(record.texts) || !record.texts.every((t) => typeof t === 'string')) {
      throw new ObservationScriptError('script-contract-violation', 'texts 非法')
    }
    return { kind: 'text', texts: record.texts as string[] }
  }
  throw new ObservationScriptError('script-contract-violation', `未知 kind: ${String(kind)}`)
}



