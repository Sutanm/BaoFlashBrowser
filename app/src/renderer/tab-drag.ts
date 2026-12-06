/**
 * 标签拖动的纯计算（渲染层）。
 *
 * 判据全部对齐 Chromium：
 * - 插入位由**被拖标签的矩形**决定（`GetInsertionIndexForDraggedBounds`，`tab_strip.cc:515`），
 *   不是指针坐标；
 * - 候选位置按"被拖项已经被摘掉"之后的**连续布局**算（Chromium 拖动一开始就把标签从
 *   layout 里摘掉，见 `dragging_tabs_session.cc`），等宽时等价于"与目标槽重叠一半就换位"；
 * - 索引是 `move` IPC 的语义：**移除自己之后再插入**的位置，取值 `0..n-1`。
 *
 * 历史坑（别再改回去）：
 * 1. 早先按"指针越过邻居中线"判，需要被拖标签整块盖住邻居才换位，比 Chromium 晚半个
 *    标签宽（抓点在标签左侧时接近一整个）；而且插槽数的是"含被拖项"的序号，向右拖时
 *    还要减一才等于最终索引，落点偏一位的回归就是这么来的。
 * 2. **步进不是宽度**（2026-12-06）。标签之间有压盖（Chromium 的 `GetTabOverlap()` = 18，
 *    我们同步了），所以相邻标签的左缘间隔是 `宽 − 压盖` = 238 而不是 256。早先这里按
 *    `cursor += width` 累加，落点分界因此整体偏右 18/2 = 9 —— 表现为"指针越过第二个标签
 *    左缘 1px 不换位"，`tabs.test.cjs` 的换位用例会挂。
 */

/** 一个标签的**布局**位置（不含 transform）与宽度。 */
export interface TabMetrics {
  id: number
  left: number
  width: number
}

/**
 * 从实测布局里反推**压盖**（每对相邻标签互相压住的像素）。
 *
 * 为什么反推而不是传参：`overlap` 是 CSS（`--tab-overlap`）的职责，而这个模块是纯函数、
 * 不读 DOM。实测的 `left`/`width` 已经包含了布局结果，直接相减即可 —— 而且这样对
 * "没有压盖"的调用方（单测里等距排开的 100px 标签）自然得到 0，不需要额外参数。
 */
export function layoutOverlap(metrics: readonly TabMetrics[]): number {
  const first = metrics[0]
  const second = metrics[1]
  if (!first || !second) return 0
  // 相邻两颗的步进 = second.left − first.left；宽度减步进就是被压住的部分。
  // 夹到 0：标签被廋到小于步进（不可能，但别让负数把候选位算到左边去）。
  return Math.max(0, first.width - (second.left - first.left))
}

/**
 * 被拖标签的矩形落在哪个插入位。
 *
 * `draggedLeft` 必须是**被拖标签的左缘**（指针减按下时的抓点偏移），不是指针坐标 ——
 * 抓在标签右侧时两者差接近一个标签宽。`draggingId` 不在 `metrics` 里时按"插到最前"处理。
 *
 * 候选位是"被拖项**已经从布局里摘掉**之后"的连续布局（Chromium 拖动一开始就把它摘掉，
 * 见 `dragging_tabs_session.cc`；`CalculateIdealX` 里那句
 * `ideal_x -= dragged_bounds.width() - tab_overlap`（`tab_strip.cc:1094`）算的就是这件事）。
 * 所以：
 * 1. 排在被拖项**右边**的标签，其新左缘 = 原左缘 − (被拖宽 − 压盖)；
 * 2. 候选位 `k`（`0..others.length`，`move` IPC 的语义）的左缘 = 第 `k−1` 个剩余标签的
 *    **新右缘** − 压盖；`k === 0` 时是条带原点。
 *
 * 之前踩的坑：忘了这条"整体左移"，直接用原左缘累加，于是右侧候选位整体偏右
 * (`宽 − 压盖`)，落点分界跟着偏。
 */
export function insertionIndex(
  metrics: readonly TabMetrics[], draggingId: number, draggedLeft: number): number {
  const source = metrics.findIndex((metric) => metric.id === draggingId)
  const others = metrics.filter((metric) => metric.id !== draggingId)
  if (others.length === 0) return 0
  const overlap = layoutOverlap(metrics)
  /*
   * 找不到被拖项（快照过期 / 调用方传了不存在的 id）：按原布局出候选位，不做"左移"。
   * 这样仍然给出"离 draggedLeft 最近的槽"，不会把落点强行钉在 0。
   */
  const dragger = source >= 0 ? metrics[source] : undefined
  const removalShift = dragger ? Math.max(0, dragger.width - overlap) : 0
  const start = metrics[0].left

  // 先算一遍"摘掉之后"的布局（左缘 / 右缘），候选位直接引用它。
  const shifted = new Map<number, { left: number; right: number }>()
  for (const metric of metrics) {
    if (metric.id === draggingId) continue
    const wasRightOfSource = dragger !== undefined && metric.left > dragger.left
    const left = wasRightOfSource ? metric.left - removalShift : metric.left
    shifted.set(metric.id, { left, right: left + metric.width })
  }

  let best = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let target = 0; target <= others.length; target += 1) {
    const anchor = target === 0 ? undefined : shifted.get(others[target - 1].id)
    const candidateLeft = anchor ? anchor.right - overlap : start
    const distance = Math.abs(draggedLeft - candidateLeft)
    if (distance < bestDistance) {
      bestDistance = distance
      best = target
    }
  }
  return best
}

/**
 * 拖动中其余标签"让位"的位移（像素），被拖项自己不在表里（它跟指针走）。
 *
 * 目标顺序等于当前顺序时返回空表 —— 松手后模型已经排好，同一套算法自然归零，
 * 不用额外一次"把位移清零"的渲染，也就不会出现回弹。
 */
export function dragShift(
  metrics: readonly TabMetrics[], draggingId: number, insert: number): ReadonlyMap<number, number> {
  const shift = new Map<number, number>()
  const source = metrics.findIndex((metric) => metric.id === draggingId)
  if (source < 0) return shift
  const others = metrics.filter((metric) => metric.id !== draggingId)
  const put = Math.min(Math.max(Math.trunc(insert), 0), others.length)
  const target = [...others.slice(0, put), metrics[source], ...others.slice(put)]
  let changed = false
  for (const [position, metric] of target.entries()) {
    if (metric.id !== metrics[position]?.id) {
      changed = true
      break
    }
  }
  if (!changed) return shift
  // 现状直接用**实测**的左缘；目标顺序按 `宽 − 压盖` 连续排。
  // 两种顺序各算一遍前缀和：差值就是"视觉上要挪多少"，宽度不必相等
  // （`--tab-width` 是 `flex: 0 1`，标签多了会缩，写死 256 会错位）。
  const overlap = layoutOverlap(metrics)
  const before = new Map<number, number>()
  for (const metric of metrics) before.set(metric.id, metric.left)
  let moved = metrics[0]?.left ?? 0
  for (const metric of target) {
    if (metric.id !== draggingId) shift.set(metric.id, moved - (before.get(metric.id) ?? 0))
    moved += Math.max(0, metric.width - overlap)
  }
  return shift
}
