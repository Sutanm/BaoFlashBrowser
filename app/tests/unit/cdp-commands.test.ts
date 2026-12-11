import { describe, expect, it } from 'vitest'
import { allowedMethods, classifyMethod } from '../../src/main/cdp-commands'

/**
 * 方法分类表（契约 H11 / §3.1）。
 * 纯函数，不起 Electron。这张表是 A3 能发什么命令的**唯一**依据。
 */
describe('CDP 方法分类', () => {
  it('只读观察类落在允许集，并带上需要 acquire 的域', () => {
    expect(classifyMethod('DOM.getNodeForLocation')).toEqual({
      kind: 'allowed', methodClass: 'observe', domain: 'DOM'
    })
    expect(classifyMethod('Accessibility.getPartialAXTree')).toEqual({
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

  it('四类"第四条执行通道"都被禁：Runtime / Input / Emulation / Target', () => {
    for (const method of ['Runtime.evaluate', 'Input.dispatchMouseEvent',
      'Emulation.setPageScaleFactor', 'Target.attachToTarget']) {
      expect(classifyMethod(method).kind, method).toBe('forbidden')
    }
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
})
