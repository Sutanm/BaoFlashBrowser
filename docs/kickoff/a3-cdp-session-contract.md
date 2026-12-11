# A3 ↔ A2 CDP Hub 接口契约（草案）

> **状态：提案，待裁决。** 本文只定义 A3 作为**第二个消费者**接入 A2 hub 的接口增量，
> 不重写 hub、不改变 A2 已验收的行为（[A2 验收结论](m3-specialized-capabilities.md#a2-验收结论)）。
>
> 背景与必要性见 [A3 立项文档 §10 K1](a3-page-map.md#k-架构前提阻塞)；
> 现状判断基于 `app/src/main/cdp-hub.ts` 的实际代码。

## 1. 目标与非目标

**目标**：让 A3 能在**不加第二个物理连接**的前提下执行观察类 CDP 命令
（`Accessibility.getFullAXTree` / `DOM.*` / `Page.getLayoutMetrics` / `DOMSnapshot.*` / `Overlay.*`），
并与 A2 的既有消费者共享同一条 attachment。

**非目标**：不引入新的 target 生命周期模型；不接管 attach/detach；不改变 A2 的
"最后一个消费者关闭才 detach"语义。

## 2. 现状（已具备，A3 直接继承）

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| 单物理连接 + 多消费者 | `connections: WeakMap<WebContents, Connection>` | 一个 `WebContents` 只 attach 一次 |
| 消费者隔离与回收 | `Consumer { pages, pending }` | 关闭时 reject 该消费者的 pending |
| 存活校验 | `assertLive(consumer, target)` | 已关 / 连接停 / 子 target 已分离 |
| 子 target 维护 | `this.children`（auto-attach） | OOPIF 已自动收养 |
| 域引用计数 | `pageUsers: Map<target, count>` | **只有 `Page`**，但模式可复用 |

## 3. 新增接口

保持既有五个方法不变，新增三个。

```ts
/** A3 需要的域。DOMSnapshot 无需 enable，故不在其中。 */
export type CdpDomain = 'Page' | 'DOM' | 'Accessibility' | 'Overlay' | 'Emulation'

export interface CdpSession {
  children(): CdpChildTarget[]
  getFrameTree(target?: string): Promise<unknown>
  watchPage(listener: PageListener, target?: string): Promise<void>
  commitIme(composition: string, text: string): Promise<void>

  /**
   * 取得某个域。幂等；`close()` 时自动释放该消费者持有的全部域。
   * `target` 省略表示主帧。
   */
  acquireDomain(domain: CdpDomain, target?: string): Promise<void>

  /**
   * 受控通用命令。调用前必须已 `acquireDomain` 该命令所属的域，
   * 否则以 `domain-not-acquired` 拒绝。
   */
  send<T = unknown>(method: string, params?: Record<string, unknown>, target?: string): Promise<T>

  /**
   * 视觉互斥：`Overlay.highlight*` 与截图（`Page.captureScreenshot` / `capturePage`）
   * 不能同时进行 —— 实测高亮会进截图（见评估报告 §2.8.4）。
   */
  withVisualLock<T>(run: () => Promise<T>): Promise<T>

  close(): Promise<void>
}
```

## 4. 规则

| # | 规则 | 理由 |
| --- | --- | --- |
| **H1** | `send` 必须带 params（当前 `request()` 内部是 `this.send(method, {}, target)`，**params 被丢弃**） | A3 要传 `x/y`、`backendNodeId`；这是唯一必须改的既有签名 |
| **H2** | 域按 `(domain, target)` 引用计数；**最后一个持有者释放时才 `X.disable`**，且 `enable` 先于任何使用、`disable` 只在无人持有时 | 与 `pageUsers` 现有语义一致，避免 A3 释放把 A2 的 `Page` 断掉 |
| **H3** | `watchPage` **隐含** `acquireDomain('Page')`，`close` 时一并释放 | 不改变 A2 既有调用方；实现上让 `pageUsers` 并入统一的 domain 计数 |
| **H4** | 子 target 的 attach/detach **由 hub 独占**；消费者**不得**调 `Target.attachToTarget` / `Target.setAutoAttach`。需要子帧时从 `children()` 取 `sessionId`，作为 `send` 的 `target` | 保持单连接所有权；hub 已在 auto-attach |
| **H5** | `Overlay.*` 与截图必须经由 `withVisualLock`，二者互斥 | 实测 `Overlay.highlightQuad` 会出现在 `capturePage` 结果里 |
| **H6** | `consume.close()` → 释放该消费者全部域 → 若已是最后一个消费者则 detach（沿用现有语义） | 不新增清理路径 |
| **H7** | `send` 在 `consumer.closed` / 连接停止 / `target` 已分离时，沿用既有 `closed` / `detached` / `target-detached` | A3 不需要新的失效传播 |

## 5. 错误码

沿用 `Failure` 联合，新增一个：

```ts
type Failure = ... | 'domain-not-acquired'
```

| 场景 | 码 |
| --- | --- |
| `send` 前未 acquire 对应域 | `domain-not-acquired` |
| `send` 的 `target` 不在 `children()` 里 | `target-detached`（既有） |
| 消费者已关闭后仍调用 | `closed`（既有） |
| 底层 `sendCommand` 抛错 | `command-failed`（既有） |

## 6. 对 `cdp-hub.ts` 的增量改动（最小集）

1. `request(consumer, method, params, target)` —— 加一个参数，内部改为 `this.send(method, params ?? {}, target)`；
2. `Consumer` 增加 `domains: Set<string>`；`Connection` 增加 `domainUsers: Map<string, number>`（键 `${domain}:${target ?? ''}`）；
3. `pageUsers` 的逻辑抽成 `acquire(consumer, domain, target)` / `release(consumer, domain, target)`，
   `watchPage` 与新 `acquireDomain` 都走它；enable/disable 用 `serializeDomain(key)` 串行化（避免并发 enable）；
4. `send()` 公共实现：`assertLive` → 域检查（`domainOf(method)` 映射表）→ `track(consumer, ...)`；
5. `withVisualLock`：一个 `Promise` 链式互斥量（与 `imeInFlight` 同类的独占语义，但不拒绝而是排队）。

> 估算：**改动集中在 1 个文件、约 80–120 行**，不触碰 A2 的既有调用路径。

## 7. 需要的测试（每条规则一组）

| 用例 | 断言 |
| --- | --- |
| 两个消费者同时 `acquireDomain('DOM')` | 只发出一次 `DOM.enable`；先关一个**不** `disable`；关最后一个才 `disable` |
| `send` 未 acquire | 拒绝为 `domain-not-acquired`，且**不**触碰 transport |
| `send` 带 params | 通过 mock transport 断言 params 原样到达（这条能反向抓住 H1 回归） |
| 消费者关闭后 `send` | `closed` |
| 子 target 分离后 `send(target=sessionId)` | `target-detached` |
| `withVisualLock` 并发两个 | 第二个等待，不并行；任一抛错不阻塞后续 |
| `watchPage` + A3 的 `acquireDomain('Page')` 共存 | `Page.enable` 只一次；任一方释放不影响另一方 |

## 8. 不做的事

- 不引入"每个消费者一个物理连接"；
- 不让消费者自行 `Target.attachToTarget`；
- 不把 domain 的 enable 状态做成全局布尔（必须计数，否则 A2 与 A3 会互相踩）；
- 不为 A3 新增错误传播机制（沿用既有 `Failure`）。

## 9. 待裁决

| # | 问题 | 倾向 |
| --- | --- | --- |
| Q1 | `send` 是否允许任意方法，还是白名单 | 倾向**允许任意方法 + 域计数护栏**：白名单会随 CDP 演进频繁过期，且 A3 的失败应由 `command-failed` 暴露 |
| Q2 | `withVisualLock` 放 hub 还是 A3 自己实现 | 倾向 hub：`capturePage` 是 Electron API（不经 CDP），只有 hub 能同时看到两条通道 |
| Q3 | 子 target 的 `detach` 由谁触发 | 倾向 hub 在 `Target.detachedFromTarget` 时清理并让消费者的 pending 以 `target-detached` 失败；消费者不做任何事 |
