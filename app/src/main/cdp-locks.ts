/**
 * 按宿主对象 + 资源名的互斥（契约 H12 / H18）。
 *
 * 为什么需要它：`Overlay.highlight*` 的高亮画在页面合成层上，**会进入 `capturePage` 的结果**
 * （实测），而且高亮是**持续显示**的——一次抛错没清理，就会污染此后每一张截图。
 * 所以 `highlight → capture → hide` 必须同处一个临界区。
 *
 * 三个刻意的设计：
 * 1. **排队，不拒绝**。与 hub 里 `imeInFlight` 的 `busy` 不同：那个拒绝，
 *    这个让人等——放弃一次截图会被下游当成"目标不存在"，比稍等更糟。
 * 2. **锁挂在宿主对象上**（本项目是 `WebContents`），**不是挂在 CDP 连接上**。
 *    连接会 `stop()` 后重建，锁若随连接消失，重连后的临界区与断开期间的截图互不知情。
 * 3. **回调拿到凭证（token）**。只查"队列是否非空"会把**别人的锁**当成自己的——
 *    必须能证明"这条命令是由当前持锁者发出的"（H18）。
 */

/** 持锁凭证。只有 `withExclusive` 的回调参数是有效的。 */
export interface LockToken {
  readonly resource: string
  readonly token: symbol
}

/** 每个宿主每个资源的队尾。 */
const queues = new WeakMap<object, Map<string, Promise<unknown>>>()
/** 每个宿主每个资源**当前**持锁者的 token。 */
const holders = new WeakMap<object, Map<string, symbol>>()

function queueOf(host: object): Map<string, Promise<unknown>> {
  let bucket = queues.get(host)
  if (!bucket) {
    bucket = new Map()
    queues.set(host, bucket)
  }
  return bucket
}

function holderOf(host: object): Map<string, symbol> {
  let bucket = holders.get(host)
  if (!bucket) {
    bucket = new Map()
    holders.set(host, bucket)
  }
  return bucket
}

/**
 * 在 `host` 的 `resource` 上独占执行。
 *
 * @param host     锁的宿主（通常是 `WebContents`）。不同宿主互不影响。
 * @param resource 资源名，例如 `'visual'`。不同资源互不影响。
 * @param run      临界区。参数是本轮的凭证，转交给需要它的命令（`send` 的 `lock`）。
 */
export function withExclusive<T>(
  host: object,
  resource: string,
  run: (lock: LockToken) => Promise<T>
): Promise<T> {
  const queue = queueOf(host)

  const enter = async (): Promise<T> => {
    const token = Symbol(resource)
    holderOf(host).set(resource, token)
    try {
      return await run({ resource, token })
    } finally {
      // 只清自己那一份：若已被后来者覆盖，说明本轮早已结束，不该再动
      const current = holderOf(host)
      if (current.get(resource) === token) current.delete(resource)
    }
  }

  const previous = queue.get(resource) ?? Promise.resolve()
  // 前一个无论成败都要让出：一次失败不应阻塞后续
  const result = previous.then(enter, enter)
  const settled: Promise<unknown> = result.then(
    () => undefined,
    () => undefined
  )
  queue.set(resource, settled)
  void settled.then(() => {
    // 只有自己仍是队尾时才清理，避免把后来者的锁删掉
    if (queue.get(resource) === settled) queue.delete(resource)
  })
  return result
}

/**
 * 给定凭证是否是**当前**持锁者。
 *
 * `send` 用它来拒绝"拿别人的锁"或"拿已经结束的锁"（H18 → `lock-not-held`）。
 */
export function isCurrentHolder(host: object, lock: LockToken): boolean {
  return holders.get(host)?.get(lock.resource) === lock.token
}

/** 观测用：某宿主某资源当前是否有人排队或持有（测试与诊断）。 */
export function isLocked(host: object, resource: string): boolean {
  return queues.get(host)?.has(resource) ?? false
}
