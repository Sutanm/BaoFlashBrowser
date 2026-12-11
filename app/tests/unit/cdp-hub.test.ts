import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCdpSession } from '../../src/main/cdp-hub'
import type { CdpSession } from '../../src/main/cdp-hub'
import { controllers, readTabFrameTree } from '../../src/main/browser-window/controllers'
import type { WindowController } from '../../src/main/browser-window/types'
import { tabRegistry } from '../../src/main/tab-registry'

function fixture() {
  const binding = tabRegistry.create({ tabId: 1, windowId: 1 })
  let attached = false
  const transport = Object.assign(new EventEmitter(), {
    attach: vi.fn(() => { attached = true }),
    detach: vi.fn(() => {
      attached = false
      transport.emit('detach', {}, 'target closed')
    }),
    isAttached: () => attached,
    sendCommand: vi.fn<(method: string, params: object, target?: string) => Promise<unknown>>()
      .mockResolvedValue({})
  })
  const contents = Object.assign(new EventEmitter(), {
    debugger: transport,
    isDestroyed: () => false,
    isCrashed: () => false
  })
  return { transport, contents, open: () => openCdpSession(contents as unknown as WebContents, binding) }
}

afterEach(() => {
  tabRegistry.close(1)
  controllers.clear()
})

describe('CDP Hub', () => {
  /** 取子 target 的句柄（H10 之后新接口只收句柄）。 */
  const childHandle = (session: CdpSession, sessionId = 'child') => {
    const found = session.children().find((child) => child.sessionId === sessionId)
    if (!found) throw new Error('missing child ' + sessionId)
    return found
  }

  it('shares a connection and Page.enable, then disables Page for the last subscriber', async () => {
    const { transport, open } = fixture()
    const [first, second, reader] = await Promise.all([open(), open(), open()])
    const event = vi.fn()
    await Promise.all([first.watchPage(event), second.watchPage(() => { throw new Error('listener') })])
    expect(transport.attach).toHaveBeenCalledTimes(1)
    expect(transport.sendCommand.mock.calls.map(([method]) => method))
      .toEqual(['Target.setAutoAttach', 'Page.enable'])
    transport.emit('message', {}, 'Page.frameNavigated', { frame: 1 }, '')
    expect(event).toHaveBeenCalledWith('Page.frameNavigated', { frame: 1 })
    await first.close()
    expect(transport.sendCommand).toHaveBeenCalledTimes(2)
    await second.close()
    expect(transport.sendCommand).toHaveBeenLastCalledWith('Page.disable', {}, undefined)
    expect(transport.isAttached()).toBe(true)
    await reader.close()
    expect(transport.detach).toHaveBeenCalledTimes(1)
    expect(transport.listenerCount('message')).toBe(0)
  })

  it('isolates child events and rejects child requests on detach while the root stays usable', async () => {
    const { transport, open } = fixture()
    const session = await open()
    transport.emit('message', {}, 'Target.attachedToTarget',
      { sessionId: 'child', targetInfo: { type: 'iframe' } }, '')
    const root = vi.fn()
    const child = vi.fn()
    await session.watchPage(root)
    await session.watchPage(child, 'child')
    transport.emit('message', {}, 'Page.frameNavigated', {}, 'child')
    expect(root).not.toHaveBeenCalled()
    expect(child).toHaveBeenCalledTimes(1)
    transport.sendCommand.mockImplementationOnce(() => new Promise(() => {}))
    const pending = session.getFrameTree('child')
    transport.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, '')
    await expect(pending).rejects.toMatchObject({ code: 'target-detached' })
    expect(session.children()).toEqual([])
    await expect(session.getFrameTree()).resolves.toEqual({})
  })

  it.each(['engine-committed', 'tab-discarded', 'tab-rebuilt'] as const)(
    'rejects pending commands when the binding changes via %s',
    async (kind) => {
      const { transport, open } = fixture()
      const session = await open()
      transport.sendCommand.mockImplementationOnce(() => new Promise(() => {}))
      const pending = session.getFrameTree()
      tabRegistry.bumpBinding(1, kind)
      await expect(pending).rejects.toMatchObject({ code: 'binding-stale' })
      await expect(open()).rejects.toMatchObject({ code: 'binding-stale' })
      expect(transport.isAttached()).toBe(false)
    }
  )

  it('rejects a connection still starting when the tab closes', async () => {
    const { transport, open } = fixture()
    transport.sendCommand.mockImplementationOnce(() => new Promise(() => {}))
    const opening = open()
    tabRegistry.close(1)
    await expect(opening).rejects.toMatchObject({ code: 'binding-stale' })
    expect(transport.isAttached()).toBe(false)
  })

  it('pairs out-of-order responses with the correct logical consumer', async () => {
    const { transport, open } = fixture()
    const [first, second] = await Promise.all([open(), open()])
    const replies: Array<(value: unknown) => void> = []
    transport.sendCommand.mockImplementation(() => new Promise((resolve) => replies.push(resolve)))
    const pendingFirst = first.getFrameTree()
    const pendingSecond = second.getFrameTree()
    replies[1]('second')
    replies[0]('first')
    await expect(Promise.all([pendingFirst, pendingSecond])).resolves.toEqual(['first', 'second'])
  })

  it('rejects a frame tree if the document changes before its response', async () => {
    const { contents, transport } = fixture()
    const controller = { window: { id: 1 }, resolveCdpPage: () => contents }
    controllers.set(42, controller as unknown as WindowController)
    transport.sendCommand.mockImplementation(async (method) => {
      if (method === 'Page.getFrameTree') tabRegistry.bumpNavigation(1)
      return { frameTree: {} }
    })
    await expect(readTabFrameTree(1)).rejects.toMatchObject({ code: 'navigation-stale' })
    expect(transport.isAttached()).toBe(false)
  })

  it('keeps IME exclusive through a cancelled composition and clears it before transferring ownership', async () => {
    const { transport, open } = fixture()
    const [owner, contender] = await Promise.all([open(), open()])
    let finish!: (value: unknown) => void
    let cleaned!: () => void
    const cleanup = new Promise<void>((resolve) => { cleaned = resolve })
    transport.sendCommand
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockImplementationOnce(async () => { cleaned(); return {} })

    const pending = owner.commitIme('first', '一')
    await expect(contender.commitIme('second', '二')).rejects.toMatchObject({ code: 'busy' })
    await owner.close()
    await expect(pending).rejects.toMatchObject({ code: 'closed' })
    await expect(contender.commitIme('second', '二')).rejects.toMatchObject({ code: 'busy' })
    finish({})
    await cleanup
    expect(transport.sendCommand).toHaveBeenLastCalledWith(
      'Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }, undefined
    )
    await vi.waitFor(() => expect(contender.commitIme('second', '二')).resolves.toBeUndefined())
    expect(transport.sendCommand).toHaveBeenLastCalledWith('Input.insertText', { text: '二' }, undefined)
  })

  it('does not send the IME commit to a replacement document', async () => {
    const { transport, open } = fixture()
    const session = await open()
    transport.sendCommand.mockImplementationOnce(async () => {
      tabRegistry.bumpNavigation(1)
      return {}
    })
    await expect(session.commitIme('first', '一')).rejects.toMatchObject({ code: 'navigation-stale' })
    expect(transport.sendCommand.mock.calls.map(([method]) => method))
      .toEqual(['Target.setAutoAttach', 'Input.imeSetComposition'])
  })

  it('clears an in-flight composition before detaching the last closed session', async () => {
    const { transport, open } = fixture()
    const session = await open()
    let finish!: (value: unknown) => void
    transport.sendCommand.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = session.commitIme('first', '一')
    await session.close()
    await expect(pending).rejects.toMatchObject({ code: 'closed' })
    expect(transport.isAttached()).toBe(true)
    finish({})
    await vi.waitFor(() => expect(transport.isAttached()).toBe(false))
    expect(transport.sendCommand).toHaveBeenLastCalledWith(
      'Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }, undefined
    )
  })

  it('leaves an existing debugger attachment alone and can reopen after outside detach', async () => {
    const { transport, open } = fixture()
    transport.attach()
    await expect(open()).rejects.toMatchObject({ code: 'busy' })
    expect(transport.detach).not.toHaveBeenCalled()
    transport.detach()
    const session = await open()
    transport.detach()
    await expect(session.getFrameTree()).rejects.toMatchObject({ code: 'detached' })
    await expect(open()).resolves.toHaveProperty('getFrameTree')
  })

  /**
   * 契约 H1：`request()` 过去是 `this.send(method, {}, target)`，**params 被丢掉**。
   * 于是任何需要参数的 CDP 命令（A3 的 `getNodeForLocation` 要传坐标）都发不出去。
   * 这条断言直接盯 `sendCommand` 的实参——摘掉 params 透传必红。
   */
  it('send 透传 params，不吞参数', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('DOM')
    await session.send('DOM.getNodeForLocation', { x: 12, y: 34 })
    expect(transport.sendCommand).toHaveBeenCalledWith('DOM.getNodeForLocation', { x: 12, y: 34 }, undefined)
  })

  it('send 省略 params 时传空对象（不传 undefined）', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('Page')
    await session.send('Page.getLayoutMetrics')
    expect(transport.sendCommand).toHaveBeenCalledWith('Page.getLayoutMetrics', {}, undefined)
  })

  it('send 拒绝 §3.1 的禁止类，且不触碰 transport', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await expect(session.send('Runtime.evaluate', { expression: '1' })).rejects.toMatchObject({ code: 'domain-forbidden' })
    await expect(session.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 }))
      .rejects.toMatchObject({ code: 'domain-forbidden' })
    await expect(session.send('Accessibility.getFullAXTree')).rejects.toMatchObject({ code: 'domain-forbidden' })
    const forbiddenCalls = transport.sendCommand.mock.calls.filter((call) =>
      String(call[0]).startsWith('Runtime.') ||
      String(call[0]).startsWith('Emulation.') ||
      call[0] === 'Accessibility.getFullAXTree'
    )
    expect(forbiddenCalls).toHaveLength(0)
  })

  it('send 拒绝未分类方法（默认拒绝，不放行）', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await expect(session.send('Foo.bar')).rejects.toMatchObject({ code: 'unknown-method' })
    expect(transport.sendCommand.mock.calls.filter((call) => call[0] === 'Foo.bar')).toHaveLength(0)
  })

  it('send 在会话关闭后被拒', async () => {
    const { open } = fixture()
    const session = await open()
    await session.close()
    await expect(session.send('Page.getLayoutMetrics')).rejects.toMatchObject({ code: 'closed' })
  })

  it('send 带子 target 时按该 session 发送', async () => {
    const { transport, open } = fixture()
    const session = await open()
    transport.emit('message', {}, 'Target.attachedToTarget',
      { sessionId: 'child', targetInfo: { type: 'iframe' } }, '')
    const handle = childHandle(session)
    await session.acquireDomain('DOM', handle)
    await session.send('DOM.getContentQuads', { backendNodeId: 7 }, { target: handle })
    expect(transport.sendCommand).toHaveBeenCalledWith('DOM.getContentQuads', { backendNodeId: 7 }, 'child')
    // 已分离的子 target 必须被拒（沿用既有 target-detached）
    transport.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, '')
    await expect(session.send('DOM.getContentQuads', { backendNodeId: 7 }, { target: handle }))
      .rejects.toMatchObject({ code: 'target-detached' })
  })

  // ---------- 域生命周期（H2 / H13 / H14 / H16 / H23） ----------

  const methods = (transport: ReturnType<typeof fixture>['transport']) =>
    transport.sendCommand.mock.calls.map(([method]) => method)

  it('H2：两个消费者共享一个域，只 enable 一次；先关一个不 disable，关最后一个才 disable', async () => {
    const { transport, open } = fixture()
    const [first, second] = await Promise.all([open(), open()])
    await first.acquireDomain('DOM')
    await second.acquireDomain('DOM')
    expect(methods(transport).filter((m) => m === 'DOM.enable')).toHaveLength(1)

    await first.close()
    expect(methods(transport)).not.toContain('DOM.disable')

    await second.close()
    expect(methods(transport).filter((m) => m === 'DOM.disable')).toHaveLength(1)
  })

  it('acquireDomain 对同一消费者幂等：重复取得只 enable 一次、close 只 disable 一次', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('Accessibility')
    await session.acquireDomain('Accessibility')
    expect(methods(transport).filter((m) => m === 'Accessibility.enable')).toHaveLength(1)
    await session.close()
    expect(methods(transport).filter((m) => m === 'Accessibility.disable')).toHaveLength(1)
  })

  it('H14：close 释放该消费者持有的全部域（不止 Page）', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.watchPage(() => undefined)
    await session.acquireDomain('DOM')
    await session.acquireDomain('Accessibility')
    await session.close()
    expect(methods(transport)).toContain('Page.disable')
    expect(methods(transport)).toContain('DOM.disable')
    expect(methods(transport)).toContain('Accessibility.disable')
  })

  it('H23：最后一个消费者关闭时先 disable 再 detach（旧实现直接 stop，连 disable 都不发）', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('DOM')
    transport.sendCommand.mockClear()
    await session.close()

    const disableOrder = transport.sendCommand.mock.invocationCallOrder[0]
    const detachOrder = transport.detach.mock.invocationCallOrder[0]
    expect(transport.sendCommand).toHaveBeenCalledWith('DOM.disable', {}, undefined)
    expect(transport.detach).toHaveBeenCalledTimes(1)
    expect(disableOrder).toBeLessThan(detachOrder)
  })

  it('H16：withDomain 在异常路径也会释放', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await expect(session.withDomain('Accessibility', async () => { throw new Error('boom') }))
      .rejects.toThrow('boom')
    expect(methods(transport)).toContain('Accessibility.disable')
  })

  it('H16：withDomain 重叠读取互不影响——先结束的只减计数，不 disable', async () => {
    const { transport, open } = fixture()
    const session = await open()
    let releaseSlow: () => void = () => undefined
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })

    const slow = session.withDomain('Accessibility', async () => { await slowGate })
    await Promise.resolve()
    const fast = session.withDomain('Accessibility', async () => 'ok')
    await expect(fast).resolves.toBe('ok')
    // 快的那次结束后，慢的还持有 ⇒ 不该 disable
    expect(methods(transport)).not.toContain('Accessibility.disable')
    releaseSlow()
    await slow
    expect(methods(transport).filter((m) => m === 'Accessibility.disable')).toHaveLength(1)
  })

  it('H13：子 target 分离后消费者侧记账被清理，同 ID 重建会重新 enable', async () => {
    const { transport, open } = fixture()
    const session = await open()
    transport.emit('message', {}, 'Target.attachedToTarget',
      { sessionId: 'child', targetInfo: { type: 'iframe' } }, '')
    await session.acquireDomain('DOM', childHandle(session))
    expect(methods(transport).filter((m) => m === 'DOM.enable')).toHaveLength(1)

    transport.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, '')
    transport.emit('message', {}, 'Target.attachedToTarget',
      { sessionId: 'child', targetInfo: { type: 'iframe' } }, '')
    await session.acquireDomain('DOM', childHandle(session))
    // 若记账没清，这里会因计数残留而跳过 enable —— 新帧就静默拿不到 DOM 域
    expect(methods(transport).filter((m) => m === 'DOM.enable')).toHaveLength(2)
  })

  it('acquireDomain 的 enable 失败时回滚记账，不留下悬空计数', async () => {
    const { transport, open } = fixture()
    const session = await open()
    transport.sendCommand.mockRejectedValueOnce(new Error('nope'))
    await expect(session.acquireDomain('DOM')).rejects.toMatchObject({ code: 'command-failed' })

    // 回滚后再取应当**重新** enable（若计数悬空，这里会被跳过）
    const before = methods(transport).filter((m) => m === 'DOM.enable').length
    await session.acquireDomain('DOM')
    expect(methods(transport).filter((m) => m === 'DOM.enable').length).toBe(before + 1)
  })

  it('releaseDomain 手动释放后，close 不会重复 disable', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('DOM')
    await session.releaseDomain('DOM')
    expect(methods(transport).filter((m) => m === 'DOM.disable')).toHaveLength(1)
    await session.close()
    expect(methods(transport).filter((m) => m === 'DOM.disable')).toHaveLength(1)
  })

  it('releaseDomain 对未持有的域是空操作', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.releaseDomain('DOM')
    expect(methods(transport)).not.toContain('DOM.disable')
  })

  // ---------- 视觉临界区（H12 / H18） ----------

  const QUAD = { quad: [0, 0, 10, 0, 10, 10, 0, 10] }

  it('H18：视觉命令不带凭证被拒，且不触碰 transport', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('Overlay')
    await expect(session.send('Overlay.highlightQuad', QUAD)).rejects.toMatchObject({ code: 'lock-not-held' })
    expect(methods(transport)).not.toContain('Overlay.highlightQuad')
  })

  it('H18：持锁时视觉命令可以发出', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('Overlay')
    await session.withExclusive('visual', async (lock) => {
      await session.send('Overlay.highlightQuad', QUAD, { lock })
      await session.send('Overlay.hideHighlight', {}, { lock })
    })
    expect(methods(transport)).toContain('Overlay.highlightQuad')
    expect(methods(transport)).toContain('Overlay.hideHighlight')
  })

  it('H18：临界区结束后凭证失效（拿旧锁发命令被拒）', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('Overlay')
    let stale: { resource: string; token: symbol } | undefined
    await session.withExclusive('visual', async (lock) => { stale = lock })
    expect(stale).toBeDefined()
    await expect(session.send('Overlay.highlightQuad', QUAD, { lock: stale! }))
      .rejects.toMatchObject({ code: 'lock-not-held' })
    expect(methods(transport)).not.toContain('Overlay.highlightQuad')
  })

  it('H18：拿别人的锁被拒（并发临界区里，非持锁者不能用持锁者的凭证）', async () => {
    const { open } = fixture()
    const session = await open()
    let secondLock: { resource: string; token: symbol } | undefined
    let releaseFirst: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = session.withExclusive('visual', async () => { await gate })
    await Promise.resolve()
    const second = session.withExclusive('visual', async (lock) => { secondLock = lock })
    await Promise.resolve()
    // 第二个还在排队，尚未持锁
    expect(secondLock).toBeUndefined()
    releaseFirst()
    await Promise.all([first, second])
    expect(secondLock).toBeDefined()
  })

  it('排队而非拒绝：临界区串行，第二个在第一个之后进入', async () => {
    const { open } = fixture()
    const session = await open()
    const order: string[] = []
    const first = session.withExclusive('visual', async () => {
      order.push('a:start')
      await new Promise((r) => setTimeout(r, 15))
      order.push('a:end')
    })
    const second = session.withExclusive('visual', async () => {
      order.push('b:start')
      order.push('b:end')
    })
    await Promise.all([first, second])
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('临界区内抛错不阻塞后续，且凭证不残留', async () => {
    const { open } = fixture()
    const session = await open()
    await session.acquireDomain('Overlay')
    await expect(session.withExclusive('visual', async () => { throw new Error('boom') }))
      .rejects.toThrow('boom')
    // 后续临界区照常可用
    await expect(session.withExclusive('visual', async (lock) => {
      await session.send('Overlay.hideHighlight', {}, { lock })
      return 'ok'
    })).resolves.toBe('ok')
  })

  it('非视觉命令不需要凭证', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('DOM')
    await session.send('DOM.describeNode', { backendNodeId: 1 })
    expect(methods(transport)).toContain('DOM.describeNode')
  })

  it('H19：路由强制参数约束仍在生效（describeNode.depth）；getPartialAXTree 已改为禁止', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('Accessibility')
    // §31 之后 `getPartialAXTree` 退出允许集：它会把兄弟/子节点一起带回，比
    // `getAXNodeAndAncestors` 慢 6 倍。调用方一律拒绝，参数约束也随之废止。
    await expect(session.send('Accessibility.getPartialAXTree', { backendNodeId: 7 }))
      .rejects.toMatchObject({ code: 'domain-forbidden' })
    expect(methods(transport)).not.toContain('Accessibility.getPartialAXTree')

    // 新方法放行，且不需要 fetchRelatives
    await expect(session.send('Accessibility.getAXNodeAndAncestors', { backendNodeId: 7 }))
      .resolves.toBeDefined()
    expect(methods(transport)).toContain('Accessibility.getAXNodeAndAncestors')
  })

  it('H19：describeNode 的 depth 上限在路由层生效', async () => {
    const { transport, open } = fixture()
    const session = await open()
    await session.acquireDomain('DOM')
    await expect(session.send('DOM.describeNode', { backendNodeId: 1, depth: 5 }))
      .rejects.toMatchObject({ code: 'invalid-params' })
    expect(methods(transport)).not.toContain('DOM.describeNode')
  })

  // ---------- 句柄与身份（H10 / H17） ----------

  const attach = (transport: ReturnType<typeof fixture>['transport'], sessionId: string, targetId?: string) =>
    transport.emit('message', {}, 'Target.attachedToTarget',
      { sessionId, targetInfo: targetId === undefined ? { type: 'iframe' } : { type: 'iframe', targetId } }, '')
  const detach = (transport: ReturnType<typeof fixture>['transport'], sessionId: string) =>
    transport.emit('message', {}, 'Target.detachedFromTarget', { sessionId }, '')

  it('H10：children() 返回句柄，带 targetId / generation / attachmentId', async () => {
    const { transport, open } = fixture()
    const session = await open()
    attach(transport, 'child', 'T-abc')
    const [handle] = session.children()
    expect(handle).toMatchObject({ sessionId: 'child', targetId: 'T-abc', generation: 1 })
    expect(handle.attachmentId).toBe('T-abc#1')
  })

  it('H10：generation 每次 attach 递增（同 targetId 重新 attach 也变）', async () => {
    const { transport, open } = fixture()
    const session = await open()
    attach(transport, 'child', 'T-abc')
    const first = session.children()[0]
    detach(transport, 'child')
    attach(transport, 'child', 'T-abc')
    const second = session.children()[0]
    expect(second.generation).toBeGreaterThan(first.generation)
    expect(second.attachmentId).not.toBe(first.attachmentId)
  })

  it('H10：同 sessionId 被新帧复用后，旧句柄被拒为 target-detached', async () => {
    const { transport, open } = fixture()
    const session = await open()
    attach(transport, 'child', 'T-old')
    const stale = session.children()[0]
    detach(transport, 'child')
    attach(transport, 'child', 'T-new')

    // 裸 sessionId 相同，但身份不同 ⇒ 必须拒绝，不能打到新帧上
    await expect(session.send('DOM.describeNode', { backendNodeId: 1 }, { target: stale }))
      .rejects.toMatchObject({ code: 'target-detached' })
    expect(transport.sendCommand.mock.calls.filter((call) => call[0] === 'DOM.describeNode')).toHaveLength(0)
  })

  it('H17：旧帧分离后同 ID 复用，close 不得把 disable 打到新帧上', async () => {
    const { transport, open } = fixture()
    const session = await open()
    attach(transport, 'child', 'T-old')
    await session.acquireDomain('DOM', childHandle(session))
    expect(methods(transport).filter((m) => m === 'DOM.enable')).toHaveLength(1)

    // 旧帧消失、同 ID 被新帧接管：旧帧的记账必须随之清掉
    detach(transport, 'child')
    attach(transport, 'child', 'T-new')
    transport.sendCommand.mockClear()
    await session.close()

    // 若记账残留，close 会向新帧发 DOM.disable —— 那是**错误的作用对象**
    expect(transport.sendCommand.mock.calls.filter((call) => call[0] === 'DOM.disable')).toHaveLength(0)
  })

  it('H17：子帧 pending 按身份匹配——旧帧的挂起请求被拒，新帧不受影响', async () => {
    const { transport, open } = fixture()
    const session = await open()
    attach(transport, 'child', 'T-old')
    const oldHandle = session.children()[0]
    await session.acquireDomain('DOM', oldHandle)

    // 让旧帧的命令一直挂着
    let releaseOld: (value: unknown) => void = () => undefined
    transport.sendCommand.mockImplementationOnce(
      () => new Promise((resolve) => { releaseOld = resolve })
    )
    const pending = session.send('DOM.describeNode', { backendNodeId: 1 }, { target: oldHandle })

    detach(transport, 'child')
    attach(transport, 'child', 'T-new')
    const newHandle = session.children()[0]
    await session.acquireDomain('DOM', newHandle)

    // 旧帧的挂起请求被拒
    await expect(pending).rejects.toMatchObject({ code: 'target-detached' })
    // 新帧照常可用
    await expect(session.send('DOM.describeNode', { backendNodeId: 2 }, { target: newHandle }))
      .resolves.toBeDefined()
    releaseOld({})
  })

  it('既有方法仍收裸 sessionId（兼容 A2 调用方）', async () => {
    const { open } = fixture()
    const session = await open()
    // 主帧
    await expect(session.getFrameTree()).resolves.toBeDefined()
    await expect(session.watchPage(() => undefined)).resolves.toBeUndefined()
    // 不存在的子帧仍按既有语义拒绝
    await expect(session.getFrameTree('nope')).rejects.toMatchObject({ code: 'target-detached' })
  })

  /**
   * H17 的**可达路径**。
   *
   * 有 `detachedFromTarget` 时，`dropChild` 会清掉记账，`disable` 根本不会被调用。
   * 所以真正能打到"被复用的 sessionId"上的，只有**没收到 detach 事件、同一 ID 直接再次 attach**
   * 这一种情形：`children` 被覆盖，旧记账残留，close 时就会朝新帧发 disable。
   *
   * 此时若 disable 失败，旧判据 `this.children.has(sessionId)` 为真 ⇒ **误停新帧所在连接**。
   */
  it('H17：未收到 detach 的同 ID 重挂，disable 失败不得误停连接', async () => {
    const { transport, open } = fixture()
    // 留一个消费者，这样 close 不会因为"最后一名"而正常 detach——
    // 连接若死，只可能死于误判的 command-failed
    const [closer, survivor] = await Promise.all([open(), open()])
    attach(transport, 'child', 'T-old')
    await closer.acquireDomain('DOM', childHandle(closer))

    // 注意：这里**不发 detach**，直接用同一个 sessionId 再挂一次 ⇒ children 被覆盖
    attach(transport, 'child', 'T-new')

    // 让 disable 失败
    transport.sendCommand.mockImplementation((method: string) =>
      method.endsWith('.disable') ? Promise.reject(new Error('nope')) : Promise.resolve({})
    )
    await closer.close()

    // 旧判据 `children.has(sessionId)` 为真 ⇒ stop('command-failed') ⇒ 幸存者被波及
    expect(transport.detach).not.toHaveBeenCalled()
    await survivor.acquireDomain('DOM')
    await expect(survivor.send('DOM.describeNode', { backendNodeId: 1 })).resolves.toBeDefined()
  })
})







