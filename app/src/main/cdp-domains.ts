/**
 * CDP 域的引用计数。
 *
 * 抽出来的动机：hub 原来有一份只服务 `Page` 的 `pageUsers`，而 A3 会再加
 * `DOM` / `Accessibility` / `Overlay`。计数逻辑与连接生命周期无关，属于纯逻辑，
 * 放在这里就能用 vitest 直接测，不必起 Electron。
 *
 * 语义（与既有 `pageUsers` 逐条对齐）：
 * - **第一个人持有才 enable，最后一个人释放才 disable**；
 * - enable / disable 由调用方在 `serialize()` 里执行，保证不并发；
 * - `dropTarget()` 用于子 target 分离时**一次性忘掉它的全部计数**
 *   （对应既有 `dropChild` 里的 `pageUsers.delete(target)`）。
 */

/** A3 允许触达的域。**不含 `Emulation`**（见契约 H8）。 */
export type CdpDomain = 'Page' | 'DOM' | 'Accessibility' | 'Overlay' | 'Animation'

const key = (domain: string, target?: string): string => `${domain}:${target ?? ''}`

export class DomainRegistry {
  private readonly users = new Map<string, number>()
  private queue: Promise<unknown> = Promise.resolve()

  /** 当前持有者数量。 */
  count(domain: string, target?: string): number {
    return this.users.get(key(domain, target)) ?? 0
  }

  /**
   * 取得一次持有。
   * @returns `true` 表示这是**第一个**持有者，调用方需要执行 `X.enable`。
   */
  acquire(domain: string, target?: string): boolean {
    const name = key(domain, target)
    const users = this.users.get(name) ?? 0
    this.users.set(name, users + 1)
    return users === 0
  }

  /**
   * 释放一次持有。
   * @returns `true` 表示这是**最后一个**持有者，调用方需要执行 `X.disable`。
   * 未曾持有过返回 `false`（调用方应视为无需动作）。
   */
  release(domain: string, target?: string): boolean {
    const name = key(domain, target)
    const users = this.users.get(name)
    if (users === undefined) return false
    if (users > 1) {
      this.users.set(name, users - 1)
      return false
    }
    this.users.delete(name)
    return true
  }

  /**
   * 子 target 分离：一次性忘掉它的全部域计数。
   *
   * 不能用 `release` 循环——分离时不知道有几个持有者，
   * 而残留计数会让**同一 sessionId 被复用时**跳过 `enable`，表现为静默失败。
   */
  dropTarget(target: string): void {
    const suffix = ':' + target
    for (const name of [...this.users.keys()]) {
      if (name.endsWith(suffix)) this.users.delete(name)
    }
  }

  /** 连接停止时整体清空。 */
  clear(): void {
    this.users.clear()
  }

  /**
   * 串行化 enable / disable。
   *
   * 与 hub 既有的 `serializePage` 同语义（**全局**串行，不是按 target 分桶）——
   * 这是刻意的：0a 这一步要求零行为变化，分桶优化留到以后单独做。
   */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => undefined)
    return result
  }
}

