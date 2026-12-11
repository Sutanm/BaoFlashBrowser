/**
 * 按宿主对象 + 资源名的互斥（契约 H12）。
 *
 * 为什么需要它：`Overlay.highlight*` 的高亮画在页面合成层上，**会进入 `capturePage` 的结果**
 * （实测），而且高亮是**持续显示**的——一次抛错没清理，就会污染此后每一张截图。
 * 所以 `highlight → capture → hide` 必须同处一个临界区。
 *
 * 两个刻意的设计：
 * 1. **排队，不拒绝**。与 hub 里 `imeInFlight` 的 `busy` 不同：那个拒绝，
 *    这个让人等——放弃一次截图会被下游当成"目标不存在"，比稍等更糟。
 * 2. **锁挂在宿主对象上**（本项目是 `WebContents`），**不是挂在 CDP 连接上**。
 *    连接会 `stop()` 后重建，锁若随连接消失，重连后的临界区与断开期间的截图互不知情。
 */

const locks = new WeakMap<object, Map<string, Promise<unknown>>>()

function bucketOf(host: object): Map<string, Promise<unknown>> {
  let bucket = locks.get(host)
  if (!bucket) {
    bucket = new Map()
    locks.set(host, bucket)
  }
  return bucket
}

/**
 * 在 `host` 的 `resource` 上独占执行。
 *
 * @param host   锁的宿主（通常是 `WebContents`）。不同宿主互不影响。
 * @param resource 资源名，例如 `'visual'`。不同资源互不影响。
 */
export function withExclusive<T>(host: object, resource: string, run: () => Promise<T>): Promise<T> {
  const bucket = bucketOf(host)
  const previous = bucket.get(resource) ?? Promise.resolve()
  // 前一个无论成败都要让出：一次失败不应阻塞后续。
  const result = previous.then(run, run)
  const settled: Promise<unknown> = result.then(
    () => undefined,
    () => undefined
  )
  bucket.set(resource, settled)
  void settled.then(() => {
    // 只有自己仍是队尾时才清理，避免把后来者的锁删掉。
    if (bucket.get(resource) === settled) bucket.delete(resource)
  })
  return result
}

/** 观测用：某宿主某资源当前是否有人排队（测试与诊断）。 */
export function isLocked(host: object, resource: string): boolean {
  return locks.get(host)?.has(resource) ?? false
}
