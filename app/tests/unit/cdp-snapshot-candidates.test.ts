import { describe, expect, it } from 'vitest'
import { extractCandidates, extractNodeBounds } from '../../src/main/cdp-snapshot-candidates'
import type { SnapshotViewport } from '../../src/main/cdp-snapshot-candidates'

/**
 * 候选提取（A1）。纯逻辑，用合成快照单测，不起 Electron。
 *
 * 三个换算都在这里被钉住：bounds 除 dpr、styles 按参数顺序、bounds 是文档坐标。
 */

const viewport = (over: Partial<SnapshotViewport> = {}): SnapshotViewport => ({
  width: 1100, height: 682, scrollX: 0, scrollY: 0, devicePixelRatio: 1, ...over
})

/**
 * 造一个合成快照。
 * @param nodes 每项：tag、rect（CSS 文档坐标）、clickable
 */
function snapshot(nodes: { tag: string; rect: [number, number, number, number]; clickable?: boolean }[], dpr = 1) {
  const strings: string[] = []
  const strIndex = (s: string) => {
    const at = strings.indexOf(s)
    if (at >= 0) return at
    strings.push(s)
    return strings.length - 1
  }
  const nodeName: number[] = []
  const backendNodeId: number[] = []
  const parentIndex: number[] = []
  const clickableIdx: number[] = []
  const nodeIndex: number[] = []
  const bounds: number[][] = []
  const paintOrders: number[] = []

  nodes.forEach((n, i) => {
    nodeName.push(strIndex(n.tag))
    backendNodeId.push(100 + i)
    parentIndex.push(-1)
    nodeIndex.push(i)
    // 设备像素：CSS × dpr
    bounds.push([n.rect[0] * dpr, n.rect[1] * dpr, n.rect[2] * dpr, n.rect[3] * dpr])
    paintOrders.push(i)
    if (n.clickable !== false) clickableIdx.push(i)
  })

  return {
    strings,
    documents: [{
      nodes: { nodeName, backendNodeId, parentIndex, isClickable: { index: clickableIdx } },
      layout: { nodeIndex, bounds, paintOrders }
    }]
  }
}

describe('候选提取（A1）', () => {
  it('只取 isClickable 的元素', () => {
    const snap = snapshot([
      { tag: 'BUTTON', rect: [10, 10, 100, 40] },
      { tag: 'DIV', rect: [10, 60, 100, 40], clickable: false },
      { tag: 'A', rect: [10, 110, 100, 20] }
    ])
    const result = extractCandidates(snap, { viewport: viewport() })
    expect(result.candidates.map((c) => c.tag)).toEqual(['BUTTON', 'A'])
    expect(result.clickableTotal).toBe(2)
  })

  it('bounds 是设备像素，必须除以 dpr', () => {
    // dpr=1.5 时 bounds 里的 150 其实是 CSS 100
    const snap = snapshot([{ tag: 'BUTTON', rect: [100, 200, 160, 40] }], 1.5)
    const result = extractCandidates(snap, { viewport: viewport({ devicePixelRatio: 1.5 }) })
    expect(result.candidates[0].rect).toEqual([100, 200, 160, 40])
  })

  it('bounds 是文档坐标：滚动后按 scrollX/scrollY 过滤视口', () => {
    const snap = snapshot([
      { tag: 'A', rect: [10, 10, 100, 40] },     // 滚走之后已在视口上方
      { tag: 'B', rect: [10, 900, 100, 40] }     // 滚走之后进入视口
    ])
    // 不滚动：两个都在视口内（900..940 < 682? 不在，682 是高度）
    const noScroll = extractCandidates(snap, { viewport: viewport() })
    expect(noScroll.candidates.map((c) => c.tag)).toEqual(['A'])

    // 滚动 800 后：A 跑到视口上方（10-800 = -790，其底部 -750 < 0），B 进入（900-800=100）
    const scrolled = extractCandidates(snap, { viewport: viewport({ scrollY: 800 }) })
    expect(scrolled.candidates.map((c) => c.tag)).toEqual(['B'])
    expect(scrolled.dropped.outOfViewport).toBe(1)
  })

  it('零面积计数，不静默丢', () => {
    const snap = snapshot([{ tag: 'A', rect: [10, 10, 0, 40] }, { tag: 'B', rect: [10, 60, 40, 40] }])
    const result = extractCandidates(snap, { viewport: viewport() })
    expect(result.candidates.map((c) => c.tag)).toEqual(['B'])
    expect(result.dropped.zeroSize).toBe(1)
  })

  it('铺满视口的容器被排除（根节点/全屏遮罩对"能点什么"没信息量）', () => {
    const snap = snapshot([
      { tag: 'DIV', rect: [0, 0, 1100, 682] },   // 100% 视口
      { tag: 'BUTTON', rect: [10, 10, 100, 40] }
    ])
    const result = extractCandidates(snap, { viewport: viewport() })
    expect(result.candidates.map((c) => c.tag)).toEqual(['BUTTON'])
    expect(result.dropped.oversize).toBe(1)
  })

  it('排序确定化：先上后下、再左后右、最后按身份', () => {
    const snap = snapshot([
      { tag: 'C', rect: [500, 100, 10, 10] },
      { tag: 'A', rect: [100, 100, 10, 10] },
      { tag: 'B', rect: [100, 50, 10, 10] }
    ])
    const result = extractCandidates(snap, { viewport: viewport() })
    expect(result.candidates.map((c) => c.tag)).toEqual(['B', 'A', 'C'])
    // 同样输入必须同样输出
    expect(extractCandidates(snap, { viewport: viewport() }).candidates.map((c) => c.index))
      .toEqual(result.candidates.map((c) => c.index))
  })

  it('超上限截断并标记，且 index 重新连续编号', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ tag: 'A', rect: [10, i * 40, 100, 30] as [number, number, number, number] }))
    const snap = snapshot(many)
    const result = extractCandidates(snap, { viewport: viewport(), limit: 4 })
    expect(result.candidates).toHaveLength(4)
    expect(result.truncated).toBe(true)
    expect(result.inViewportTotal).toBe(10)
    expect(result.candidates.map((c) => c.index)).toEqual([0, 1, 2, 3])
  })

  it('带出 backendNodeId —— 后续可以省掉命中测试', () => {
    const snap = snapshot([{ tag: 'BUTTON', rect: [10, 10, 100, 40] }])
    const result = extractCandidates(snap, { viewport: viewport() })
    expect(typeof result.candidates[0].backendNodeId).toBe('number')
  })

  it('空快照 / 缺字段时不崩，返回空结果', () => {
    expect(extractCandidates(null, { viewport: viewport() }).candidates).toEqual([])
    expect(extractCandidates({}, { viewport: viewport() }).candidates).toEqual([])
    expect(extractCandidates({ documents: [{}] }, { viewport: viewport() }).candidates).toEqual([])
  })
})

describe('多文档（iframe）', () => {
  /** 造一个带子帧文档的快照：documents[0] 主帧、documents[1] iframe。 */
  function multiDoc() {
    const base = snapshot([
      { tag: 'BUTTON', rect: [10, 20, 100, 30] },
      { tag: 'A', rect: [10, 60, 100, 20] }
    ])
    const inner = snapshot([{ tag: 'BUTTON', rect: [500, 400, 80, 30] }])
    // backendNodeId 要全局唯一：把子帧那份整体挪开，避免与主帧撞号
    inner.documents[0].nodes.backendNodeId = inner.documents[0].nodes.backendNodeId.map((b) => b + 1000)
    // frameId 是 StringIndex（指向 strings 的索引），不是帧 ID 字符串
    const strings = [...base.strings, ...inner.strings, 'MAIN', 'IFRAME']
    return {
      strings,
      documents: [
        { frameId: strings.length - 2, ...base.documents[0] },
        { frameId: strings.length - 1, ...inner.documents[0] }
      ]
    }
  }

  it('带 iframe 的页面快照有多份 document（实测 2 份）', () => {
    const result = extractCandidates(multiDoc(), { viewport: viewport() })
    // 主帧两份候选
    expect(result.candidates.map((c) => c.tag)).toEqual(['BUTTON', 'A'])
    // iframe 里的那份**计数但不静默丢**
    expect(result.otherDocumentTotal).toBe(1)
    expect(result.dropped.otherDocument).toBe(1)
    // clickableTotal 是全部文档之和
    expect(result.clickableTotal).toBe(3)
  })

  it('候选带 documentIndex 与 frameId（供 H29 路由）', () => {
    const result = extractCandidates(multiDoc(), { viewport: viewport() })
    expect(result.candidates.every((c) => c.documentIndex === 0 && c.frameId === 'MAIN')).toBe(true)
  })

  it('指定 onlyDocumentIndex=1 时可以只收子帧', () => {
    const result = extractCandidates(multiDoc(), { viewport: viewport(), onlyDocumentIndex: 1 })
    expect(result.candidates.map((c) => c.tag)).toEqual(['BUTTON'])
    expect(result.candidates[0].frameId).toBe('IFRAME')
    expect(result.otherDocumentTotal).toBe(2)
  })

  it('extractNodeBounds 合并所有文档的几何（backendNodeId 全局唯一）', () => {
    const bounds = extractNodeBounds(multiDoc(), 1)
    // 主帧 2 个 + 子帧 1 个
    expect(bounds.size).toBe(3)
  })
})




