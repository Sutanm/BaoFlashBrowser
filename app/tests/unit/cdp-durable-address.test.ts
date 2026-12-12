import { expect, it } from 'vitest'
import { parseDurableTargetSpec } from '../../src/main/cdp-durable-address'
import { extractSnapshotCoverage, findSnapshotElementIds } from '../../src/main/cdp-snapshot-candidates'

const recipe = { version: 1, kind: 'dom', origin: 'https://example.test', locator: { by: 'id', value: 'item' } }

it('配方经 JSON 往返仍然可用，未支持的 frame scope 显式拒绝', () => {
  expect(parseDurableTargetSpec(JSON.parse(JSON.stringify(recipe)))).toEqual(recipe)
  expect(parseDurableTargetSpec({ ...recipe, frameHops: [{ name: 'child' }] })).toBeUndefined()
  expect(parseDurableTargetSpec({ ...recipe, origin: 'https://example.test/path' })).toBeUndefined()
  expect(parseDurableTargetSpec({ ...recipe, version: 2 })).toBeUndefined()
})

it('精确 ID 匹配覆盖整个顶层文档，不把子帧同名 ID 混入结果', () => {
  const snapshot = {
    strings: ['id', 'item', 'another'],
    documents: [
      { nodes: { backendNodeId: [4, 5, 6], attributes: [[0, 1], [0, 2], [0, 1]] } },
      { nodes: { backendNodeId: [7], attributes: [[0, 1]] } }
    ]
  }
  expect(findSnapshotElementIds(snapshot, 'item')).toEqual([4, 6])
  expect(findSnapshotElementIds(snapshot, 'absent')).toEqual([])
})

it('覆盖信息区分 closed root、Canvas 和 Flash，不误标非 Flash 对象', () => {
  const snapshot = {
    strings: ['CANVAS', 'EMBED', 'OBJECT', 'type', 'application/x-shockwave-flash', 'application/pdf', 'closed', 'open'],
    documents: [{
      nodes: {
        backendNodeId: [4, 5, 6], nodeName: [0, 1, 2], attributes: [[], [3, 4], [3, 5]],
        shadowRootType: { index: [0, 1], value: [6, 7] }
      },
      layout: { nodeIndex: [0, 1, 2] }
    }]
  }
  expect(extractSnapshotCoverage(snapshot, 'child')).toEqual({
    closedShadowNodes: 1,
    surfaces: [
      { kind: 'canvas', target: 4, frameId: 'child', reason: 'not-structurable' },
      { kind: 'flash', target: 5, frameId: 'child', reason: 'not-structurable' }
    ]
  })
})
