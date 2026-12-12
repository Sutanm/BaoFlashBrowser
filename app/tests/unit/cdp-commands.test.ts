import { describe, expect, it } from 'vitest'
import { allowedMethods, checkParams, classifyMethod, requiresChildSession } from '../../src/main/cdp-commands'

/**
 * 方法分类表（契约 H11 / §3.1）。
 * 纯函数，不起 Electron。这张表是 A3 能发什么命令的**唯一**依据。
 */
describe('CDP 方法分类', () => {
  it('只读观察类落在允许集，并带上需要 acquire 的域', () => {
    expect(classifyMethod('DOM.getNodeForLocation')).toEqual({
      kind: 'allowed', methodClass: 'observe', domain: 'DOM'
    })
    expect(classifyMethod('Accessibility.getAXNodeAndAncestors')).toEqual({
      kind: 'allowed', methodClass: 'observe', domain: 'Accessibility'
    })
    expect(classifyMethod('Page.getLayoutMetrics')).toEqual({
      kind: 'allowed', methodClass: 'observe', domain: 'Page'
    })
  })

  it('DOMSnapshot 允许但不需要 enable（故无 domain）', () => {
    const result = classifyMethod('DOMSnapshot.captureSnapshot')
    expect(result).toEqual({ kind: 'allowed', methodClass: 'observe' })
  })

  it('视觉类必须标出临界区资源名', () => {
    expect(classifyMethod('Overlay.highlightQuad')).toEqual({
      kind: 'allowed', methodClass: 'visual', domain: 'Overlay', exclusive: 'visual'
    })
    expect(classifyMethod('Overlay.hideHighlight')).toMatchObject({ exclusive: 'visual' })
  })

  it('完整无障碍树被禁：改用逐候选 partial（H9）', () => {
    const result = classifyMethod('Accessibility.getFullAXTree')
    expect(result.kind).toBe('forbidden')
    if (result.kind === 'forbidden') expect(result.reason).toContain('H9')
  })

  it('第四条执行通道仍被禁：Runtime / Emulation / Target', () => {
    for (const method of ['Runtime.evaluate', 'Emulation.setPageScaleFactor', 'Target.attachToTarget']) {
      expect(classifyMethod(method).kind, method).toBe('forbidden')
    }
  })

  it('Input 只对 OOPIF 开三个方法的例外，且必须带子会话', () => {
    for (const method of ['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent']) {
      expect(classifyMethod(method).kind, method).toBe('allowed')
      expect(requiresChildSession(method), method).toBe(true)
    }
    // 其它 Input 方法一概不放行——例外必须最小
    expect(classifyMethod('Input.synthesizeScrollGesture').kind).toBe('forbidden')
  })

  it('Page 的写与截图被禁，但观察类放行', () => {
    expect(classifyMethod('Page.navigate').kind).toBe('forbidden')
    expect(classifyMethod('Page.reload').kind).toBe('forbidden')
    expect(classifyMethod('Page.captureScreenshot').kind).toBe('forbidden')
    expect(classifyMethod('Page.getFrameTree').kind).toBe('allowed')
  })

  it('DOM 写操作被禁，读操作放行', () => {
    for (const method of ['DOM.setAttributeValue', 'DOM.removeNode', 'DOM.moveTo', 'DOM.setOuterHTML']) {
      expect(classifyMethod(method).kind, method).toBe('forbidden')
    }
    for (const method of ['DOM.describeNode', 'DOM.getBoxModel', 'DOM.resolveNode']) {
      expect(classifyMethod(method).kind, method).toBe('allowed')
    }
  })

  it('未分类方法一律 unknown——不放行', () => {
    expect(classifyMethod('Foo.bar')).toEqual({ kind: 'unknown' })
    expect(classifyMethod('DOM.somethingNew')).toEqual({ kind: 'unknown' })
    expect(classifyMethod('')).toEqual({ kind: 'unknown' })
  })

  it('允许集是显式清单，可审计（防止"悄悄放开"）', () => {
    const methods = allowedMethods()
    expect(methods).toContain('DOM.getContentQuads')
    expect(methods).not.toContain('Runtime.evaluate')
    expect(methods).not.toContain('Accessibility.getFullAXTree')
    // 视觉类只在允许集里出现三个 Overlay 方法
    expect(methods.filter((m) => m.startsWith('Overlay.'))).toHaveLength(3)
  })

  it('getFrameOwner 归 DOM 域（Page.getFrameOwner 在协议里不存在）', () => {
    expect(classifyMethod('DOM.getFrameOwner')).toEqual({
      kind: 'allowed', methodClass: 'observe', domain: 'DOM'
    })
    expect(classifyMethod('Page.getFrameOwner').kind).toBe('unknown')
  })

  it('DOM.requestNode 不放行：H24 之后它没有合法生产者（H31）', () => {
    // 观察链路走命中测试 + AX 祖先链，不再需要 objectId。
    // 留着它只会成为重新打开 Runtime.* 那条路的入口。
    expect(classifyMethod('DOM.requestNode').kind).toBe('unknown')
    expect(allowedMethods()).not.toContain('DOM.requestNode')
  })
})

describe('方法参数约束（H19 / H25）', () => {
  it('getPartialAXTree 已退出允许集（改用 getAXNodeAndAncestors，实测快 6 倍）', () => {
    expect(classifyMethod('Accessibility.getPartialAXTree').kind).toBe('forbidden')
    // 它以前要求显式 fetchRelatives:true；那条约束随调用方一起去掉了
    expect(checkParams('Accessibility.getAXNodeAndAncestors', { backendNodeId: 1 })).toBeUndefined()
  })

  it('describeNode / getDocument 的 depth 有上限', () => {
    expect(checkParams('DOM.describeNode', { depth: 2 })).toContain('depth')
    expect(checkParams('DOM.describeNode', { depth: 0 })).toBeUndefined()
    expect(checkParams('DOM.getDocument', { depth: -1 })).toBeUndefined() // -1 是"全树"，由 H15 在更上层禁
    expect(checkParams('DOM.getDocument', { depth: 3 })).toContain('depth')
  })

  it('批量接口限量', () => {
    const many = Array.from({ length: 65 }, (_, i) => i + 1)
    expect(checkParams('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: many })).toContain('64')
    expect(checkParams('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [1, 2] })).toBeUndefined()
  })

  it('未约束的方法一律放行参数检查', () => {
    expect(checkParams('Page.getLayoutMetrics', { anything: 1 })).toBeUndefined()
  })
})



