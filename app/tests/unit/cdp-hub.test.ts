import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCdpSession } from '../../src/main/cdp-hub'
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
    await session.send('DOM.getNodeForLocation', { x: 12, y: 34 })
    expect(transport.sendCommand).toHaveBeenCalledWith('DOM.getNodeForLocation', { x: 12, y: 34 }, undefined)
  })

  it('send 省略 params 时传空对象（不传 undefined）', async () => {
    const { transport, open } = fixture()
    const session = await open()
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
    await session.send('DOM.getContentQuads', { backendNodeId: 7 }, 'child')
    expect(transport.sendCommand).toHaveBeenCalledWith('DOM.getContentQuads', { backendNodeId: 7 }, 'child')
    // 已分离的子 target 必须被拒（沿用既有 target-detached）
    transport.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'child' }, '')
    await expect(session.send('DOM.getContentQuads', { backendNodeId: 7 }, 'child'))
      .rejects.toMatchObject({ code: 'target-detached' })
  })
})
