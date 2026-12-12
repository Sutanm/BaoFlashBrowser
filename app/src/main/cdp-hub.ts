import type { WebContents } from 'electron'
import { checkParams, classifyMethod, requiresChildSession } from './cdp-commands'
import { DomainRegistry } from './cdp-domains'
import type { CdpDomain } from './cdp-domains'
import { isCurrentHolder, withExclusive as runExclusive } from './cdp-locks'
import type { LockToken } from './cdp-locks'
import { tabRegistry } from './tab-registry'
import type { TabIdentitySnapshot } from './tab-registry'

export type { CdpDomain } from './cdp-domains'
/** 持锁凭证（契约 H18）。只有 `withExclusive` 的回调参数是有效的。 */
export type VisualLock = LockToken

/** `send` 的可选参数。用对象而非位置参数，避免 `target` 与 `lock` 串位。 */
export interface CdpSendOptions {
  /** 只收 `children()` 返回的句柄（H10）；裸 `sessionId` 不接受。 */
  target?: CdpChildTarget
  lock?: VisualLock
}

/**
 * 会话内某个 target 的作用域。
 *
 * `key` 是**身份**（主帧 `''`，子帧 `attachmentId`），`sessionId` 只是 transport 需要的线缆标识。
 * 域记账、排队项、回包匹配一律按 `key`——裸 `sessionId` 会被"同 ID 新帧"污染（H17）。
 */
interface Scope {
  key: string
  sessionId?: string
}

const ROOT_SCOPE: Scope = { key: '' }

type Binding = Pick<TabIdentitySnapshot, 'tabId' | 'bindingId'>
type Failure = 'binding-stale' | 'navigation-stale' | 'unavailable' | 'busy' | 'detached' | 'closed' |
  'target-detached' | 'command-failed' |
  // A3 契约 §5：受控命令面新增的四个拒绝码
  'domain-not-acquired' | 'domain-forbidden' | 'unknown-method' | 'lock-not-held' | 'invalid-params' |
  'child-session-required'
type PageListener = (method: string, params: unknown) => void

export class CdpHubError extends Error {
  constructor(readonly code: Failure) {
    super(code)
    this.name = 'CdpHubError'
  }
}

/**
 * 子 target 句柄（契约 H10）。
 *
 * **新接口只收句柄，不收裸 `sessionId`**：裸 ID 无法区分"同一个 ID 被新帧复用"，
 * 而 CDP 没有承诺 sessionId 不复用。`attachmentId` 是 `targetId#generation`，
 * 域记账、排队项与回包匹配全部按它建键（H17）。
 */
export interface CdpChildTarget {
  sessionId: string
  /** CDP 的 `targetInfo.targetId`。 */
  targetId: string
  /** 本连接内每次 attach 单调递增。 */
  generation: number
  /** `${targetId}#${generation}`——身份，不是 ID。 */
  attachmentId: string
  parentSessionId?: string
  type: string
}

export interface CdpSession {
  children(): CdpChildTarget[]
  /** 既有方法：过渡期仍收裸 `sessionId`（保住 A2 既有调用方），不得再扩展。 */
  getFrameTree(target?: string): Promise<unknown>
  watchPage(listener: PageListener, target?: string): Promise<void>
  commitIme(composition: string, text: string): Promise<void>
  /**
   * 受控通用命令（契约 H11）。
   *
   * 只接受 §3.1 允许集里的方法；禁止类抛 `domain-forbidden`，
   * 未分类抛 `unknown-method`。**params 透传**（H1）。
   * 视觉类方法必须带 `lock`，否则 `lock-not-held`（H18）。
   *
   * `options.target` 只收 `children()` 返回的**句柄**（H10）：
   * 裸 `sessionId` 无法区分"同一个 ID 被新帧复用"，过期句柄一律 `target-detached`。
   */
  send<T = unknown>(method: string, params?: Record<string, unknown>, options?: CdpSendOptions): Promise<T>
  /**
   * 取得域。幂等：同一消费者重复取得只记一次，最后 `close()` 统一释放（H14）。
   * 第一个持有者才发 `X.enable`。
   */
  acquireDomain(domain: CdpDomain, target?: CdpChildTarget): Promise<void>
  /** 释放域。最后一个持有者释放时才 `X.disable`。 */
  releaseDomain(domain: CdpDomain, target?: CdpChildTarget): Promise<void>
  /**
   * **推荐形态**：作用域持有，退出（含异常）自动释放。
   * 之所以必须有它：只有 `acquireDomain` + `close` 时，长会话无法在读完之后释放
   * `Accessibility`（H16 要求短持有），而单加 `releaseDomain` 又没定义重叠读取如何互不影响。
   */
  withDomain<T>(domain: CdpDomain, run: () => Promise<T>, target?: CdpChildTarget): Promise<T>
  /**
   * 资源互斥（H12）。**排队不拒绝**；回调拿到凭证，视觉类命令必须把它交给 `send`。
   *
   * ```ts
   * await session.withExclusive('visual', async (lock) => {
   *   await session.send('Overlay.highlightQuad', { quad }, { lock })
   *   const shot = await capturePage(...)   // 注意：走公开入口的普通截图会再取锁 → 自锁
   *   await session.send('Overlay.hideHighlight', {}, { lock })
   * })
   * ```
   */
  withExclusive<T>(resource: string, run: (lock: VisualLock) => Promise<T>): Promise<T>
  close(): Promise<void>
}

interface Pending {
  /**
   * 域记账键（H17）：主帧为 `''`，子帧为 `attachmentId`。
   *
   * 用 `attachmentId` 而不是 `sessionId`：同 ID 被新帧复用时，旧命令的晚到回包
   * 若按裸 ID 匹配，会作用到新帧身上。
   */
  key: string
  reject(error: CdpHubError): void
}

interface Consumer {
  closed?: CdpHubError
  pages: Map<string | undefined, PageListener>
  pending: Set<Pending>
  /**
   * 本消费者持有过哪些域，以及**持有次数**。
   *
   * `count` 不是可有可无的：`acquireDomain` 要求幂等（重复取得只算一次、`close` 只释放一次），
   * 而 `withDomain` 的重叠作用域必须各算各的（先结束的只减计数、不 `disable`）。
   * 用"集合"表达不了后者——那会让先结束的作用域把还活着的那个一起关掉。
   *
   * `close()` 必须按这里**全部释放**（H14）：旧实现在最后一个消费者关闭时
   * 直接 `stop()`，连 `disable` 都不发（H23）。
   */
  domains: Map<string, { domain: CdpDomain; key: string; sessionId?: string; count: number }>
}

/** 域记账键：主帧为 `''`，子帧为 `attachmentId`（H17）。 */
const domainKey = (domain: string, key: string): string => `${domain}:${key}`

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
  /** 键是 `sessionId`（transport 需要它），值里带身份 `attachmentId`。 */
  private readonly children = new Map<string, CdpChildTarget>()
  /** 域引用计数。语义与旧的 `pageUsers` 逐条一致。 */
  private readonly domains = new DomainRegistry()
  private stopped?: CdpHubError
  private unsubscribe?: () => void
  private finishStarting!: () => void
  private readonly ready = new Promise<void>((resolve) => { this.finishStarting = resolve })
  private imeInFlight = false
  /** 本连接内每次 attach 单调递增（H10）。 */
  private generation = 0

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
    const consumer: Consumer = { pages: new Map(), pending: new Set(), domains: new Map() }
    this.assertLive(consumer)
    this.consumers.add(consumer)
    await this.ready
    this.assertLive(consumer)
    return {
      children: () => {
        this.assertLive(consumer)
        return [...this.children.values()].map((child) => ({ ...child }))
      },
      getFrameTree: (target) => this.frameTree(consumer, target),
      watchPage: (listener, target) => this.watchPage(consumer, listener, target),
      commitIme: (composition, text) => this.commitIme(consumer, composition, text),
      send: <T = unknown>(method: string, params?: Record<string, unknown>, options?: CdpSendOptions) =>
        this.command(consumer, method, params, options) as Promise<T>,
      acquireDomain: (domain, target) => this.acquireDomain(consumer, domain, target),
      releaseDomain: (domain, target) => this.releaseDomain(consumer, domain, target),
      withDomain: <T>(domain: CdpDomain, run: () => Promise<T>, target?: CdpChildTarget) =>
        this.withDomain(consumer, domain, run, target),
      withExclusive: <T>(resource: string, run: (lock: VisualLock) => Promise<T>) =>
        this.withExclusive(resource, run),
      close: () => this.close(consumer)
    }
  }

  /**
   * 会话内某个 target 的作用域。
   *
   * `key` 是**身份**（主帧 `''`，子帧 `attachmentId`），`sessionId` 只是 transport 需要的线缆标识。
   * 域记账、排队项、回包匹配一律按 `key`（H17）。
   */
  private scopeOf(handle?: CdpChildTarget): Scope {
    if (handle === undefined) return ROOT_SCOPE
    const current = this.children.get(handle.sessionId)
    // 同 ID 被新帧复用 ⇒ attachmentId 对不上 ⇒ 过期句柄（H10）
    if (!current || current.attachmentId !== handle.attachmentId) throw new CdpHubError('target-detached')
    return { key: current.attachmentId, sessionId: current.sessionId }
  }

  /** 既有方法仍收裸 `sessionId`（兼容 A2 调用方）；按当前 children 解析，解析不到即分离。 */
  private legacyScope(sessionId?: string): Scope {
    if (sessionId === undefined) return ROOT_SCOPE
    const current = this.children.get(sessionId)
    if (!current) throw new CdpHubError('target-detached')
    return { key: current.attachmentId, sessionId }
  }

  private assertLive(consumer: Consumer, scope?: Scope): void {
    if (consumer.closed) throw consumer.closed
    if (this.stopped) throw this.stopped
    if (scope && scope.sessionId !== undefined && !this.children.has(scope.sessionId)) {
      throw new CdpHubError('target-detached')
    }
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
  /** 既有方法：legacyScope 可能同步抛错，包在 async 里才能变成 rejection。 */
  private async frameTree(consumer: Consumer, sessionId?: string): Promise<unknown> {
    return this.request(consumer, 'Page.getFrameTree', { scope: this.legacyScope(sessionId) })
  }

  private async request(
    consumer: Consumer,
    method: string,
    options: { params?: Record<string, unknown>; scope?: Scope } = {}
  ): Promise<unknown> {
    const { params = {}, scope = ROOT_SCOPE } = options
    this.assertLive(consumer, scope)
    return this.track(consumer, () => this.send(method, params, scope.sessionId), scope.key)
  }

  /**
   * 受控命令入口：先分类，再校验临界区，最后转发（契约 H11 / H18）。
   *
   * 分类是**架构边界**而不是安全边界——放开任意方法会让 A3 多出第四条执行通道
   * （`Runtime.evaluate` 绕过 A1 能力层、`Input.*` 与既有选路重复等）。
   * 未分类方法一律拒绝：显式合同优于"随 CDP 演进腐化"。
   */
  private async command(
    consumer: Consumer,
    method: string,
    params?: Record<string, unknown>,
    options: CdpSendOptions = {}
  ): Promise<unknown> {
    const { lock } = options
    const scope = this.scopeOf(options.target)
    this.assertLive(consumer, scope)
    const classification = classifyMethod(method)
    if (classification.kind === 'forbidden') throw new CdpHubError('domain-forbidden')
    if (classification.kind === 'unknown') throw new CdpHubError('unknown-method')
    if (requiresChildSession(method) && options.target === undefined) {
      throw new CdpHubError('child-session-required')
    }
    // H2：域必须先取得。不强制的话调用方会"忘了 enable 也能跑"，
    // 直到某天依赖该域的事件/状态，才在很远的地方炸。
    if (classification.domain !== undefined &&
      !consumer.domains.has(domainKey(classification.domain, scope.key))) {
      throw new CdpHubError('domain-not-acquired')
    }
    // 视觉类必须在临界区内发出，且凭证得是**当前**持锁者——
    // 只查"有没有人持锁"会把别人的锁当成自己的（H18）。
    if (classification.methodClass === 'visual') {
      if (!lock || !isCurrentHolder(this.contents, lock)) throw new CdpHubError('lock-not-held')
    }
    // H19：参数约束由路由强制。`getPartialAXTree` 必须 fetchRelatives:true（H25）、
    // `describeNode.depth ≤ 1`、`getDocument.depth ≤ 2`、批量限量。
    // 这些不是"建议"——放过去就是一次悄悄多抓整棵子树。
    if (checkParams(method, params ?? {}) !== undefined) throw new CdpHubError('invalid-params')
    return this.request(consumer, method, { params: params ?? {}, scope })
  }

  /**
   * 资源互斥。锁挂在 **`WebContents`** 而非 `Connection` 上：
   * 连接会 `stop()` 后重建，锁若随连接消失，重连后的临界区与断开期间的截图互不知情。
   */
  private withExclusive<T>(resource: string, run: (lock: VisualLock) => Promise<T>): Promise<T> {
    return runExclusive(this.contents, resource, run)
  }

  private track<T>(consumer: Consumer, run: () => Promise<T>, key: string = ''): Promise<T> {
    return new Promise((resolve, reject) => {
      const pending: Pending = { key, reject }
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

  /**
   * 记一次持有。返回 `true` 表示**全场第一个**持有者，调用方需要发 `X.enable`。
   *
   * @param stacked `true` 表示可叠加（`withDomain` 的重叠作用域用）；
   *                `false` 表示幂等（`acquireDomain` 重复取得只算一次）。
   */
  private hold(consumer: Consumer, domain: CdpDomain, scope: Scope, stacked: boolean): boolean {
    const key = domainKey(domain, scope.key)
    const existing = consumer.domains.get(key)
    if (existing) {
      if (!stacked) return false
      existing.count++
      return false
    }
    const first = this.domains.acquire(domain, scope.key)
    consumer.domains.set(key, {
      domain,
      key: scope.key,
      ...(scope.sessionId === undefined ? {} : { sessionId: scope.sessionId }),
      count: 1
    })
    return first
  }

  /**
   * 释放一次持有。返回 `true` 表示**最后一个**持有者，调用方应发 `X.disable`。
   *
   * @param all `true` 表示整条记账一次性释放（`releaseDomain` / `close`）；
   *            `false` 表示只减一层（`withDomain` 退出）。
   */
  private unhold(consumer: Consumer, domain: CdpDomain, scope: Scope, all: boolean): boolean {
    const key = domainKey(domain, scope.key)
    const existing = consumer.domains.get(key)
    if (!existing) return false
    if (!all) {
      existing.count--
      if (existing.count > 0) return false
    }
    consumer.domains.delete(key)
    return this.domains.release(domain, scope.key)
  }

  private async acquireDomain(consumer: Consumer, domain: CdpDomain, target?: CdpChildTarget): Promise<void> {
    const scope = this.scopeOf(target)
    this.assertLive(consumer, scope)
    if (consumer.domains.has(domainKey(domain, scope.key))) return Promise.resolve()
    return this.serializePage(async () => {
      this.assertLive(consumer, scope)
      if (!this.hold(consumer, domain, scope, false)) return
      try {
        await this.request(consumer, `${domain}.enable`, { scope })
      } catch (error) {
        // enable 没开成：回滚记账，别把"实际没开的域"留给下一个消费者
        if (!consumer.closed && !this.stopped) this.unhold(consumer, domain, scope, true)
        throw error
      }
    })
  }

  private async releaseDomain(consumer: Consumer, domain: CdpDomain, target?: CdpChildTarget): Promise<void> {
    const scope = this.scopeOf(target)
    if (!consumer.domains.has(domainKey(domain, scope.key))) return Promise.resolve()
    return this.serializePage(async () => {
      if (!this.unhold(consumer, domain, scope, true)) return
      await this.disableDomain(domain, scope)
    })
  }

  private async withDomain<T>(
    consumer: Consumer,
    domain: CdpDomain,
    run: () => Promise<T>,
    target?: CdpChildTarget
  ): Promise<T> {
    const scope = this.scopeOf(target)
    await this.acquireStacked(consumer, domain, scope)
    try {
      return await run()
    } finally {
      // 释放失败不能吞掉业务结果，也不能让记账悬空
      await this.releaseStacked(consumer, domain, scope).catch(() => undefined)
    }
  }

  /** `withDomain` 的取得：与 `acquireDomain` 的唯一差别是**可叠加**。 */
  private acquireStacked(consumer: Consumer, domain: CdpDomain, scope: Scope): Promise<void> {
    this.assertLive(consumer, scope)
    return this.serializePage(async () => {
      this.assertLive(consumer, scope)
      if (!this.hold(consumer, domain, scope, true)) return
      try {
        await this.request(consumer, `${domain}.enable`, { scope })
      } catch (error) {
        if (!consumer.closed && !this.stopped) this.unhold(consumer, domain, scope, false)
        throw error
      }
    })
  }

  private releaseStacked(consumer: Consumer, domain: CdpDomain, scope: Scope): Promise<void> {
    return this.serializePage(async () => {
      if (!this.unhold(consumer, domain, scope, false)) return
      await this.disableDomain(domain, scope)
    })
  }

  /**
   * 发 `X.disable`。失败意味着域状态不确定，不能移交给下一个消费者。
   *
   * **H17**：只有该 attachment **仍是当前帧**时，失败才值得停连接。
   * 旧实现是 `if (target === undefined || this.children.has(target))`——
   * 若旧帧的 disable 在飞行中分离、同 `sessionId` 被新帧复用，`has()` 为真，
   * **会把新帧所在的连接停掉**。
   */
  private async disableDomain(domain: CdpDomain, scope: Scope): Promise<void> {
    try {
      await this.send(`${domain}.disable`, {}, scope.sessionId)
    } catch {
      const current = scope.sessionId === undefined ? undefined : this.children.get(scope.sessionId)
      const stillCurrent = scope.sessionId === undefined || current?.attachmentId === scope.key
      if (stillCurrent) this.stop('command-failed')
    }
  }

  private watchPage(consumer: Consumer, listener: PageListener, sessionId?: string): Promise<void> {
    return this.serializePage(async () => {
      const scope = this.legacyScope(sessionId)
      this.assertLive(consumer, scope)
      if (consumer.pages.has(sessionId)) {
        consumer.pages.set(sessionId, listener)
        return
      }
      // Subscribe before enabling: CDP may emit events before replying to Page.enable.
      consumer.pages.set(sessionId, listener)
      if (!this.hold(consumer, 'Page', scope, false)) return
      try {
        await this.request(consumer, 'Page.enable', { scope })
      } catch (error) {
        if (!consumer.closed && !this.stopped) {
          consumer.pages.delete(sessionId)
          this.unhold(consumer, 'Page', scope, true)
        }
        throw error
      }
    })
  }

  private close(consumer: Consumer): Promise<void> {
    if (consumer.closed) return Promise.resolve()
    // 先快照持有的域：`reject()` 之后消费者状态会被清理
    const held = [...consumer.domains.values()]
    this.reject(consumer, new CdpHubError('closed'))
    this.consumers.delete(consumer)
    return this.serializePage(async () => {
      for (const { domain, key, sessionId } of held) {
        const scope: Scope = sessionId === undefined ? { key } : { key, sessionId }
        if (!this.unhold(consumer, domain, scope, true)) continue
        // An uncertain domain state cannot be handed to another consumer.
        await this.disableDomain(domain, scope)
      }
      // H23：**释放完再决定是否 detach**。旧实现在这里直接 stop('closed')，
      // 连 disable 都不发——若此时 IME 还在飞行、连接要留给下一个消费者，域状态就是不确定的。
      if (this.consumers.size === 0 && !this.imeInFlight) this.stop('closed')
    })
  }

  private reject(consumer: Consumer, error: CdpHubError): void {
    consumer.closed = error
    consumer.pages.clear()
    for (const pending of consumer.pending) pending.reject(error)
    consumer.pending.clear()
  }

  private dropChild(sessionId: string): void {
    const child = this.children.get(sessionId)
    if (!child) return
    this.children.delete(sessionId)
    for (const other of this.children.values()) {
      if (other.parentSessionId === sessionId) this.dropChild(other.sessionId)
    }
    // H13：按**身份**清理，且消费者侧记账一起清。
    // 只清 DomainRegistry 会让记账悬空；同 ID 被复用时新帧计数不为 0 会**跳过 enable**，静默失败。
    const { attachmentId } = child
    this.domains.dropTarget(attachmentId)
    const error = new CdpHubError('target-detached')
    for (const consumer of this.consumers) {
      consumer.pages.delete(sessionId)
      for (const [key, held] of consumer.domains) {
        if (held.key === attachmentId) consumer.domains.delete(key)
      }
      for (const pending of consumer.pending) {
        if (pending.key === attachmentId) {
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
      const { sessionId, targetInfo } = params as {
        sessionId: string
        targetInfo: { type: string; targetId?: string }
      }
      // 身份 = targetId#generation。sessionId 可能被复用，attachmentId 不会（H10/H17）。
      const generation = ++this.generation
      const targetId = targetInfo.targetId ?? sessionId
      this.children.set(sessionId, {
        sessionId,
        targetId,
        generation,
        attachmentId: `${targetId}#${generation}`,
        ...(target === undefined ? {} : { parentSessionId: target }),
        type: targetInfo.type
      })
      if (targetInfo.type === 'iframe') {
        void this.send('Target.setAutoAttach', autoAttach, sessionId).catch(() => {
          if (this.children.has(sessionId)) this.stop('command-failed')
        })
      }
    } else if (method === 'Target.detachedFromTarget') {
      this.dropChild((params as { sessionId: string }).sessionId)
    } else if ((method.startsWith('Page.') || method.startsWith('Animation.'))) {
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




