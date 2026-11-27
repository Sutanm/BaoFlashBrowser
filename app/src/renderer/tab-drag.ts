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
 * 历史坑（别再改回去）：早先按"指针越过邻居中线"判，需要被拖标签整块盖住邻居才换位，
 * 比 Chromium 晚半个标签宽（抓点在标签左侧时接近一整个）；而且插槽数的是"含被拖项"的
 * 序号，向右拖时还要减一才等于最终索引，落点偏一位的回归就是这么来的。
 */

/** 一个标签的**布局**位置（不含 transform）与宽度。 */
export interface TabMetrics {
  id: number
  left: number
  width: number
}

/**
 * 被拖标签的矩形落在哪个插入位。
 *
 * `draggedLeft` 必须是**被拖标签的左缘**（指针减按下时的抓点偏移），不是指针坐标 ——
 * 抓在标签右侧时两者差接近一个标签宽。`draggingId` 不在 `metrics` 里时按"插到最前"处理。
 */
export function insertionIndex(
  metrics: readonly TabMetrics[], draggingId: number, draggedLeft: number): number {
  const others = metrics.filter((metric) => metric.id !== draggingId)
  if (others.length === 0) return 0
  // 摘掉被拖项之后，其余标签从原来第一个标签的位置开始连续排；逐个候选位比较左缘距离，
  // 取最近的那个（平手取靠前的，与 Chromium 的严格小于一致）。
  let cursor = metrics[0]?.left ?? 0
  let best = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let position = 0; position <= others.length; position += 1) {
    const distance = Math.abs(draggedLeft - cursor)
    if (distance < bestDistance) {
      bestDistance = distance
      best = position
    }
    cursor += others[position]?.width ?? 0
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
  // 两种顺序各算一遍前缀和：差值就是"视觉上要挪多少"，宽度不必相等
  // （`--tab-width` 是 `flex: 0 1`，标签多了会缩，写死 256 会错位）。
  const before = new Map<number, number>()
  let cursor = 0
  for (const metric of metrics) {
    before.set(metric.id, cursor)
    cursor += metric.width
  }
  let moved = 0
  for (const metric of target) {
    if (metric.id !== draggingId) shift.set(metric.id, moved - (before.get(metric.id) ?? 0))
    moved += metric.width
  }
  return shift
}
