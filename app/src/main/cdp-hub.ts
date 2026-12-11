import type { WebContents } from 'electron'
import { classifyMethod } from './cdp-commands'
import { DomainRegistry } from './cdp-domains'
import { tabRegistry } from './tab-registry'
import type { TabIdentitySnapshot } from './tab-registry'

type Binding = Pick<TabIdentitySnapshot, 'tabId' | 'bindingId'>
type Failure = 'binding-stale' | 'navigation-stale' | 'unavailable' | 'busy' | 'detached' | 'closed' |
  'target-detached' | 'command-failed' |
  // A3 契约 §5：受控命令面新增的四个拒绝码
  'domain-not-acquired' | 'domain-forbidden' | 'unknown-method' | 'lock-not-held'
type PageListener = (method: string, params: unknown) => void

export class CdpHubError extends Error {
  constructor(readonly code: Failure) {
    super(code)
    this.name = 'CdpHubError'
  }
}

export interface CdpChildTarget {
  sessionId: string
  parentSessionId?: string
  type: string
}

export interface CdpSession {
  children(): CdpChildTarget[]
  getFrameTree(target?: string): Promise<unknown>
  watchPage(listener: PageListener, target?: string): Promise<void>
  commitIme(composition: string, text: string): Promise<void>
  /**
   * 受控通用命令（契约 H11）。
   *
   * 只接受 §3.1 允许集里的方法；禁止类抛 `domain-forbidden`，
   * 未分类抛 `unknown-method`。**params 透传**（H1）。
   *
   * 过渡期说明：`target` 暂时仍收裸 `sessionId`，与既有四个方法保持一致；
   * 契约 H10 落地后改为 `CdpChildTarget` 句柄。
   */
  send<T = unknown>(method: string, params?: Record<string, unknown>, target?: string): Promise<T>
  close(): Promise<void>
}

interface Pending {
  target?: string
  reject(error: CdpHubError): void
}

interface Consumer {
  closed?: CdpHubError
  pages: Map<string | undefined, PageListener>
  pending: Set<Pending>
}

const autoAttach = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }
const connections = new WeakMap<WebContents, Connection>()

/** Main-process only. The caller supplies the active tab view and its binding. */
export async function openCdpSession(contents: WebContents, binding: Binding): Promise<CdpSession> {
  if (!tabRegistry.resolve(binding.tabId, binding).ok) throw new CdpHubError('binding-stale')
  if (contents.isDestroyed() || contents.isCrashed()) throw new CdpHubError('unavailable')

  let connection = connections.get(contents)
  if (connection) {
    if (!connection.matches(binding)) throw new CdpHubError('binding-stale')
  } else {
    if (contents.debugger.isAttached()) throw new CdpHubError('busy')
    connection = new Connection(contents, { ...binding })
    connections.set(contents, connection)
    connection.start()
  }
  return connection.open()
}

class Connection {
  private readonly transport: WebContents['debugger']
  private readonly consumers = new Set<Consumer>()
  private readonly children = new Map<string, CdpChildTarget>()
  /** 域引用计数。0a 这一步只服务 `Page`，语义与旧的 `pageUsers` 逐条一致。 */
  private readonly domains = new DomainRegistry()
  private stopped?: CdpHubError
  private unsubscribe?: () => void
  private finishStarting!: () => void
  private readonly ready = new Promise<void>((resolve) => { this.finishStarting = resolve })
  private imeInFlight = false

  constructor(private readonly contents: WebContents, private readonly binding: Binding) {
    this.transport = contents.debugger
  }

  matches(binding: Binding): boolean {
    return this.binding.tabId === binding.tabId && this.binding.bindingId === binding.bindingId
  }

  start(): void {
    const { contents } = this
    try {
      this.transport.attach('1.3')
    } catch {
      this.stop('busy', false)
      return
    }
    this.transport.on('detach', this.onDetach)
    this.transport.on('message', this.onMessage)
    contents.once('destroyed', this.onDestroyed)
    contents.once('render-process-gone', this.onGone)
    this.unsubscribe = tabRegistry.subscribe(({ tabId, from, to }) => {
      if (tabId === this.binding.tabId && from?.bindingId === this.binding.bindingId &&
        to?.bindingId !== from.bindingId) this.stop('binding-stale')
    })
    void this.send('Target.setAutoAttach', autoAttach).then(
      this.finishStarting,
      () => this.stop('command-failed')
    )
  }

  async open(): Promise<CdpSession> {
    const consumer: Consumer = { pages: new Map(), pending: new Set() }
    this.assertLive(consumer)
    this.consumers.add(consumer)
    await this.ready
    this.assertLive(consumer)
    return {
      children: () => {
        this.assertLive(consumer)
        return [...this.children.values()].map((child) => ({ ...child }))
      },
      getFrameTree: (target) => this.request(consumer, 'Page.getFrameTree', { target }),
      watchPage: (listener, target) => this.watchPage(consumer, listener, target),
      commitIme: (composition, text) => this.commitIme(consumer, composition, text),
      send: <T = unknown>(method: string, params?: Record<string, unknown>, target?: string) =>
        this.command(consumer, method, params, target) as Promise<T>,
      close: () => this.close(consumer)
    }
  }

  private assertLive(consumer: Consumer, target?: string): void {
    if (consumer.closed) throw consumer.closed
    if (this.stopped) throw this.stopped
    if (target !== undefined && !this.children.has(target)) throw new CdpHubError('target-detached')
  }

  private async send(method: string, params = {}, target?: string): Promise<unknown> {
    try {
      return await this.transport.sendCommand(method, params, target)
    } catch {
      throw new CdpHubError('command-failed')
    }
  }

  /**
   * 内部请求入口。
   *
   * **H1：params 必须透传**——旧实现是 `this.send(method, {}, target)`，params 被丢掉，
   * 于是任何需要参数的 CDP 命令都发不出去。这里改成显式传参。
   *
   * 用 options 对象而不是位置参数：`(method, params, target)` 三个参数里
   * `params` 与 `target` 都是可选，位置调用极容易串位（把 target 当 params 传）。
   */
  private async request(
    consumer: Consumer,
    method: string,
    options: { params?: Record<string, unknown>; target?: string } = {}
  ): Promise<unknown> {
    const { params = {}, target } = options
    this.assertLive(consumer, target)
    return this.track(consumer, () => this.send(method, params, target), target)
  }

  /**
   * 受控命令入口：先分类，再转发（契约 H11）。
   *
   * 分类是**架构边界**而不是安全边界——放开任意方法会让 A3 多出第四条执行通道
   * （`Runtime.evaluate` 绕过 A1 能力层、`Input.*` 与既有选路重复等）。
   * 未分类方法一律拒绝：显式合同优于"随 CDP 演进腐化"。
   */
  private async command(
    consumer: Consumer,
    method: string,
    params?: Record<string, unknown>,
    target?: string
  ): Promise<unknown> {
    this.assertLive(consumer, target)
    const classification = classifyMethod(method)
    if (classification.kind === 'forbidden') throw new CdpHubError('domain-forbidden')
    if (classification.kind === 'unknown') throw new CdpHubError('unknown-method')
    return this.request(consumer, method, {
      ...(params === undefined ? {} : { params }),
      ...(target === undefined ? {} : { target })
    })
  }

  private track<T>(consumer: Consumer, run: () => Promise<T>, target?: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const pending: Pending = { target, reject }
      consumer.pending.add(pending)
      void run().then(
        (value) => { if (consumer.pending.delete(pending)) resolve(value) },
        (error: unknown) => { if (consumer.pending.delete(pending)) reject(error) }
      )
    })
  }

  private async commitIme(consumer: Consumer, composition: string, text: string): Promise<void> {
    this.assertLive(consumer)
    if (this.imeInFlight) throw new CdpHubError('busy')
    const document = tabRegistry.resolve(this.binding.tabId, this.binding)
    if (!document.ok) throw new CdpHubError('binding-stale')
    const sameDocument = () => tabRegistry.resolve(this.binding.tabId, document.snapshot).ok
    const checkDocument = () => {
      this.assertLive(consumer)
      if (!sameDocument()) throw new CdpHubError('navigation-stale')
    }

    this.imeInFlight = true
    // Keep the lock until the native command settles even if the caller has closed its session.
    return this.track(consumer, async () => {
      let composing = false
      try {
        await this.send('Input.imeSetComposition', {
          text: composition, selectionStart: composition.length, selectionEnd: composition.length
        })
        composing = true
        checkDocument()
        await this.send('Input.insertText', { text })
        composing = false
        checkDocument()
      } finally {
        if (composing && !this.stopped && sameDocument()) {
          try {
            await this.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
          } catch {
            this.stop('command-failed')
          }
        }
        this.imeInFlight = false
        // The last consumer may have closed while the native composition was still pending.
        if (this.consumers.size === 0) this.stop('closed')
      }
    })
  }

  private serializePage(operation: () => Promise<void>): Promise<void> {
    return this.domains.serialize(operation)
  }

  private watchPage(consumer: Consumer, listener: PageListener, target?: string): Promise<void> {
    return this.serializePage(async () => {
      this.assertLive(consumer, target)
      if (consumer.pages.has(target)) {
        consumer.pages.set(target, listener)
        return
      }
      // Subscribe before enabling: CDP may emit events before replying to Page.enable.
      consumer.pages.set(target, listener)
      const first = this.domains.acquire('Page', target)
      if (!first) return
      try {
        await this.request(consumer, 'Page.enable', { target })
      } catch (error) {
        if (!consumer.closed && !this.stopped) {
          consumer.pages.delete(target)
          this.domains.release('Page', target)
        }
        throw error
      }
    })
  }

  private close(consumer: Consumer): Promise<void> {
    if (consumer.closed) return Promise.resolve()
    const targets = [...consumer.pages.keys()]
    this.reject(consumer, new CdpHubError('closed'))
    this.consumers.delete(consumer)
    if (this.consumers.size === 0 && !this.imeInFlight) {
      this.stop('closed')
      return Promise.resolve()
    }
    return this.serializePage(async () => {
      for (const target of targets) {
        // release() 只在「最后一个持有者释放」时返回 true；未曾持有则返回 false。
        if (!this.domains.release('Page', target)) continue
        // An uncertain domain state cannot be handed to another consumer.
        try {
          await this.send('Page.disable', {}, target)
        } catch {
          if (target === undefined || this.children.has(target)) this.stop('command-failed')
        }
      }
    })
  }

  private reject(consumer: Consumer, error: CdpHubError): void {
    consumer.closed = error
    consumer.pages.clear()
    for (const pending of consumer.pending) pending.reject(error)
    consumer.pending.clear()
  }

  private dropChild(target: string): void {
    if (!this.children.delete(target)) return
    for (const child of this.children.values()) {
      if (child.parentSessionId === target) this.dropChild(child.sessionId)
    }
    this.domains.dropTarget(target)
    const error = new CdpHubError('target-detached')
    for (const consumer of this.consumers) {
      consumer.pages.delete(target)
      for (const pending of consumer.pending) {
        if (pending.target === target) {
          consumer.pending.delete(pending)
          pending.reject(error)
        }
      }
    }
  }

  private readonly onMessage = (_event: unknown, method: string, params: unknown, parent: string): void => {
    if (this.stopped) return
    const target = parent || undefined
    if (target !== undefined && !this.children.has(target)) return
    if (method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = params as { sessionId: string; targetInfo: { type: string } }
      this.children.set(sessionId, { sessionId, parentSessionId: target, type: targetInfo.type })
      if (targetInfo.type === 'iframe') {
        void this.send('Target.setAutoAttach', autoAttach, sessionId).catch(() => {
          if (this.children.has(sessionId)) this.stop('command-failed')
        })
      }
    } else if (method === 'Target.detachedFromTarget') {
      this.dropChild((params as { sessionId: string }).sessionId)
    } else if (method.startsWith('Page.')) {
      for (const consumer of [...this.consumers]) {
        try {
          consumer.pages.get(target)?.(method, params)
        } catch {
          // A consumer failure must not interrupt delivery to the next consumer.
        }
      }
    }
  }

  private readonly onDetach = () => this.stop('detached', false)
  private readonly onDestroyed = () => this.stop('unavailable', false)
  private readonly onGone = () => this.stop('unavailable')

  private stop(code: Failure, detach = true): void {
    if (this.stopped) return
    this.stopped = new CdpHubError(code)
    this.finishStarting()
    for (const consumer of this.consumers) this.reject(consumer, this.stopped)
    this.consumers.clear()
    this.children.clear()
    this.domains.clear()
    this.unsubscribe?.()
    this.contents.removeListener('destroyed', this.onDestroyed)
    this.contents.removeListener('render-process-gone', this.onGone)
    const transport = this.transport
    transport.removeListener('message', this.onMessage)
    transport.removeListener('detach', this.onDetach)
    if (detach && !this.contents.isDestroyed() && transport.isAttached()) {
      try {
        transport.detach()
      } catch {
        // A closing WebContents can invalidate the attachment during teardown.
      }
    }
    connections.delete(this.contents)
  }
}
