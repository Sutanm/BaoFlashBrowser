# A3 ↔ A2 CDP Hub 接口契约

> **状态：已裁决（2026-12-11），待实现。** 本文只定义 A3 作为**第二个消费者**接入 A2 hub 的接口增量，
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
/**
 * A3 允许触达的域。**不含 `Emulation`**——它会同时改变 quads 与 capturePage 的视口，
 * 且打破 `DIP = CSS × zoom` / `物理 = CSS × DPR` 这条恒等式而不报错（H8）。
 * `DOMSnapshot` 无需 enable，故不在其中。
 */
export type CdpDomain = 'Page' | 'DOM' | 'Accessibility' | 'Overlay'

/** 子 target 句柄。裸 sessionId 不接受（H10）。 */
export interface CdpChildTarget {
  sessionId: string
  /** 新增：CDP 的 targetId，用于把 Page Map 的 frameId 关联到 session */
  targetId: string
  /** 新增：每次 attach 单调递增，防止 sessionId 复用导致串帧 */
  generation: number
  parentSessionId?: string
  type: string
}

export interface CdpSession {
  children(): CdpChildTarget[]
  getFrameTree(target?: CdpChildTarget | string): Promise<unknown>
  watchPage(listener: PageListener, target?: CdpChildTarget | string): Promise<void>
  commitIme(composition: string, text: string): Promise<void>

  /** 取得域。幂等；`close()` 时自动释放该消费者持有的全部域。 */
  acquireDomain(domain: CdpDomain, target?: CdpChildTarget | string): Promise<void>

  /**
   * 受控通用命令。方法必须落在 §3.1 的允许集里；未分类方法一律拒绝。
   * `target` 只接受 `children()` 返回的句柄，不接受裸 sessionId。
   */
  send<T = unknown>(method: string, params?: Record<string, unknown>, target?: CdpChildTarget): Promise<T>

  /**
   * 通用独占原语。hub **不认识**具体资源语义（不知道 'visual' 就是截图）。
   * 排队执行、不拒绝；必须 try/finally 释放。
   */
  withExclusive<T>(resource: string, run: () => Promise<T>): Promise<T>

  close(): Promise<void>
}
```

### 3.1 方法分类（H11）

| 类 | 方法 | 条件 |
| --- | --- | --- |
| **只读观察** | `DOM.getNodeForLocation` / `getContentQuads` / `describeNode` / `getDocument` / `resolveNode` / `getBoxModel` / `pushNodesByBackendIdsToFrontend`、`DOMSnapshot.captureSnapshot`、**`Accessibility.getPartialAXTree`**、`Page.getLayoutMetrics` / `getFrameTree` / `getFrameOwner` | 需 `acquireDomain`；几何遍历必须分片让出（H9） |
| **视觉瞬态** | `Overlay.highlightQuad` / `highlightNode` / `hideHighlight` | 需 `withExclusive('visual')` 临界区（H12） |
| **禁止** | **`Accessibility.getFullAXTree`**、`Runtime.*`、`Input.*`、`Emulation.*`、`Target.*`、`Page.navigate` / `reload` / `captureScreenshot`、`DOM.set*` / `removeNode` / `moveTo` / `setOuterHTML`、`Network.*` | `domain-forbidden` |
| **未分类** | 其余全部 | `unknown-method`，**默认拒绝** |

禁止的理由不是"安全"，是**架构边界**：`Runtime.evaluate` 会绕过 A1 能力层与
`CapabilityCallLog`，成为第四条执行通道（违反架构 §5 规则 6「三者最终调用同一业务服务」）；
`Input.*` 与 A2 已确立的 `sendInputEvent` 选路重复；`Page.captureScreenshot` 与 `capturePage` 两套截图为敌。

> 禁 `Runtime.evaluate` **不影响** R8a：语义类原子脚本走 `webFrameMain.executeJavaScript`
> （A2 接口选路已确立的路径），不经 CDP。

## 4. 规则

| # | 规则 | 理由 |
| --- | --- | --- |
| **H1** | `send` 必须带 params（当前 `request()` 内部是 `this.send(method, {}, target)`，**params 被丢弃**） | A3 要传 `x/y`、`backendNodeId`；这是唯一必须改的既有签名 |
| **H2** | 域按 `(domain, target)` 引用计数；**最后一个持有者释放时才 `X.disable`**，且 `enable` 先于任何使用、`disable` 只在无人持有时 | 与 `pageUsers` 现有语义一致，避免 A3 释放把 A2 的 `Page` 断掉 |
| **H3** | `watchPage` **隐含** `acquireDomain('Page')`，`close` 时一并释放 | 不改变 A2 既有调用方；实现上让 `pageUsers` 并入统一的 domain 计数 |
| **H4** | 子 target 的 attach/detach **由 hub 独占**；消费者**不得**调 `Target.attachToTarget` / `Target.setAutoAttach`。需要子帧时从 `children()` 取 `sessionId`，作为 `send` 的 `target` | 保持单连接所有权；hub 已在 auto-attach |
| **H5** | `Overlay.*` 与截图必须经由 `withExclusive('visual')` 临界区，二者互斥 | 实测 `Overlay.highlightQuad` 会出现在 `capturePage` 结果里 |
| **H6** | `consume.close()` → 释放该消费者全部域 → 若已是最后一个消费者则 detach（沿用现有语义） | 不新增清理路径 |
| **H7** | `send` 在 `consumer.closed` / 连接停止 / `target` 已分离时，沿用既有 `closed` / `detached` / `target-detached` | A3 不需要新的失效传播 |
| **H8** | **`Emulation.*` 消费者不可用**，`CdpDomain` 不含 `Emulation` | 它会同时改变 quads 与 `capturePage` 的视口，打破 `DIP = CSS × zoom` / `物理 = CSS × DPR` 而不报错。宿主若确需使用，必须同时广播 `transform-stale` 使全部 A3 引用失效 |
| **H9** | **禁止 `Accessibility.getFullAXTree`**。几何扫描必须**分片让出**（每 8 ms 或更短），AX 只按候选逐个取 `getPartialAXTree({backendNodeId, fetchRelatives:false})` | **已实测**：`getFullAXTree` 758 ms 且冻结 rAF **470 ms**；而分片扫描 8000 元素只用 20 ms、单次阻塞 8.3 ms，逐节点 `getPartialAXTree` ≈0.15 ms/次。阻塞发生在**渲染进程主线程**，hub 排队无法缓解 |
| **H9b** | 任何**在页面内遍历几何**的命令，都必须由 A3 侧实现**时间预算让出**（`scheduler.yield()` 或等价物），单次阻塞目标 ≤ 10 ms | 实测 8 ms 预算下 8003 元素扫描最大阻塞 8.3 ms；4 ms 预算下 4.4 ms。这是把"冻结"变成"分片"的唯一手段 |
| **H10** | `CdpChildTarget` 增 `targetId`（必填）与 `generation`（每次 attach 递增）；`send` 的 `target` 只接受句柄，不接受裸 `sessionId`；过期 `generation` → `target-detached` | 没有 `targetId` 就无法把 Page Map 的 `frameId` 关联到 CDP session；没有 `generation` 无法防 sessionId 复用串帧 |
| **H11** | 方法分类见 §3.1；未分类方法 → `unknown-method`，**不得放行**；新增方法须同时补分类与测试 | 显式合同优于"随 CDP 演进腐化"：表只需覆盖 A3 实际调用的方法 |
| **H12** | `withExclusive('visual')` 必须是**临界区**：`highlight → capture → hide` 同段，`finally` 强制 `Overlay.hideHighlight` | 高亮是**持续显示**的；一次抛错会让它残留在用户屏幕上，并污染此后每一张截图 |
| **H13** | `Target.detachedFromTarget` 时，除 `children` / `pageUsers` / `pages` / `pending` 外，**必须清理该 target 的域计数** | 当前 `dropChild()` 不清理域计数；sessionId 若被复用，新帧 `users > 0` 会跳过 `enable` → **静默失败** |
| **H14** | `close()` 必须释放该消费者持有的**全部**域（当前只释放 `Page`） | A3 的 `DOM` / `Accessibility` 会泄漏给下一个消费者 |
| **H15** | A3 禁用 `DOM.describeNode` / `getDocument` 的 `depth: -1`；单次返回节点数设上限 | 实测 `depth` 对扁平宽树无效（2000 行 `depth:2` 仍 8003 节点），`-1` 必然撞上 H9 的冻结 |
| **H16** | **`Accessibility` 域不得长持有**：`acquire → 读取 → disable`，不在会话期间常驻 | **已实测**：DOM 持续变化时，enable AX 比对照组多涨 **5.6 MB / 20 s**（≈0.28 MB/s）。长时间自动化会话会持续膨胀 |

## 5. 错误码

沿用 `Failure` 联合，新增一个：

```ts
type Failure = ... | 'domain-not-acquired'
```

| 场景 | 码 |
| --- | --- |
| `send` 前未 acquire 对应域 | `domain-not-acquired` |
| 方法命中 §3.1 禁止类 | `domain-forbidden` |
| 方法未在 §3.1 分类表里 | `unknown-method` |
| `send` 的 `target` 过期或已分离 | `target-detached`（既有） |
| 消费者已关闭后仍调用 | `closed`（既有） |
| 底层 `sendCommand` 抛错 | `command-failed`（既有） |

## 6. 对 `cdp-hub.ts` 的增量改动（最小集）

1. `request(consumer, method, params, target)` —— 加一个参数，内部改为 `this.send(method, params ?? {}, target)`；
2. `Consumer` 增加 `domains: Set<string>`；`Connection` 增加 `domainUsers: Map<string, number>`（键 `${domain}:${target ?? ''}`）；
3. `pageUsers` 的逻辑抽成 `acquire(consumer, domain, target)` / `release(consumer, domain, target)`，
   `watchPage` 与新 `acquireDomain` 都走它；enable/disable 用 `serializeDomain(key)` 串行化（避免并发 enable）；
4. `send()` 公共实现：`assertLive` → 域检查（`domainOf(method)` 映射表）→ `track(consumer, ...)`；
5. `withExclusive(resource, run)`：按 `resource` 分桶的 `Promise` 链式互斥（排队、不拒绝）；锁注册表挂在**模块级 `WeakMap<WebContents, Map<resource, Mutex>>`**，不随 `Connection` 重建而丢失。

> 估算：**改动集中在 1 个文件、约 80–120 行**，不触碰 A2 的既有调用路径。

## 7. 需要的测试（每条规则一组）

| 用例 | 断言 |
| --- | --- |
| 两个消费者同时 `acquireDomain('DOM')` | 只发出一次 `DOM.enable`；先关一个**不** `disable`；关最后一个才 `disable` |
| `send` 未 acquire | 拒绝为 `domain-not-acquired`，且**不**触碰 transport |
| `send` 带 params | 通过 mock transport 断言 params 原样到达（这条能反向抓住 H1 回归） |
| `send('Runtime.evaluate')` / `send('Emulation.setPageScaleFactor')` | 分别 `domain-forbidden` / `domain-forbidden` |
| `send('Foo.bar')` 未分类方法 | `unknown-method` |
| 消费者关闭后 `send` | `closed` |
| 子 target 分离后 `send(target=旧句柄)` | `target-detached` |
| 子 target 重建后 `send(target=旧句柄)` | `target-detached`（`generation` 不匹配），**不得**命中新帧 |
| `withExclusive('visual')` 并发两个 | 第二个等待，不并行；任一抛错不阻塞后续 |
| `withExclusive` 内抛错 | `finally` 仍执行 `Overlay.hideHighlight` |
| `watchPage` + A3 的 `acquireDomain('Page')` 共存 | `Page.enable` 只一次；任一方释放不影响另一方 |
| 消费者 A 持 `DOM` 关闭 | 该域被 `disable`；消费者 B 再 acquire 时重新 `enable` |

## 8. 不做的事

- 不引入"每个消费者一个物理连接"；
- 不让消费者自行 `Target.attachToTarget`；
- 不把 domain 的 enable 状态做成全局布尔（必须计数，否则 A2 与 A3 会互相踩）；
- 不为 A3 新增错误传播机制（沿用既有 `Failure`）。

## 9. 裁决记录（2026-12-11）

| # | 问题 | 结论 |
| --- | --- | --- |
| **Q1** | `send` 是否允许任意方法 | **不任意，也不是穷举白名单**：按「只读观察 / 视觉瞬态 / 禁止」三类分类，**未分类一律 `unknown-method` 拒绝**（§3.1）。禁止类会绕开 A1 能力层与 A2 既定选路，形成第四条执行通道 |
| **Q2** | 视觉互斥锁的归属 | **归 hub，但抽象为 `withExclusive(resource, run)`**——hub 不认识 `capturePage` 语义。**锁注册表挂 `WebContents` 而非 `Connection`**：连接会 `stop()` 后重建，而截图的宿主是 WebContents；锁随连接消失会导致重连后互不知情 |
| **Q3** | 子 target detach 的责任 | **清理归 hub**；`target-detached` 是正常结局，A3 映射为 §3.7 的 `frame-gone` 并重新观察。**不引入子 target 级引用计数**——CDP 无法阻止帧销毁，计数只能保证"数对了"，保证不了"帧还在" |

### 9.1 H9 的实测依据

大页面（2000 行）一次 `getFullAXTree`（719–758 ms）期间，页面内 rAF 的表现：

| 窗口 | 帧数 | p50 间隔 | **最大间隔** | >50 ms 的帧 |
| --- | --- | --- | --- | --- |
| 调用前 800 ms | 192 | 4.2 ms | 4.4 ms | 0 |
| **调用期间** | **70** | 4.2 ms | **470.7 ms** | 1 |
| 调用后 800 ms | 192 | 4.2 ms | 6.0 ms | 0 |

⇒ **渲染进程主线程被冻结约 470 ms、掉 122 帧**。hub 的排队只能让 A3 自己排好队，
**救不了页面**。

**但阻塞可以被切碎**（第三次实测，同一页面）：

| 取法 | 耗时 | **最大阻塞** |
| --- | --- | --- |
| 分片扫描几何（8 ms 预算，8003 元素） | **20.3 ms** | **8.3 ms** |
| 分片扫描几何（4 ms 预算） | 15.2 ms | 4.4 ms |
| 逐节点 `getPartialAXTree` × 50 | **7.6 ms**（≈0.15 ms/次） | 4.3 ms |
| 按容器 `getPartialAXTree` | 1 ms | 0 ms —— **只返回 1 个节点，不含子树** |

⇒ 正确的实现形态是 **分片扫描几何 + 逐候选取 AX**（合计 ≈70 ms、阻塞 <10 ms），
所以 H9 从"限制读的规模"升级为"**禁止 `getFullAXTree`，改走这条组合**"。

> 两个测量口径瑕疵（记录备查）：① 首轮"小页面对照"的 URL 未被服务端区分，该对照无效；
> ② 分片实验首版在 `send` 包装里引用了浏览器侧的 `window`，第二版因默认 userData 被占而无法启动。

## 10. 实现顺序建议

1. **H1（params 透传）** —— 最小、且是其他一切的前提；
2. **H2/H3/H14** —— 域计数统一，`watchPage` 并入；
3. **H11（分类表）+ §5 三个新错误码**；
4. **H10（句柄 + generation）** —— 会改 `children()` 的返回类型，先于 A3 使用；
5. **H8/H15（禁止与上限）**；
6. **H12/H13** —— 临界区与清理；
7. **H9 的规模上限**放在最后：先量出 A3 实际需要多大的读，再定阈值。

## 11. 实现计划（2026-12-11 落盘）

### 11.1 改动面

| 文件 | 改动 | 风险 |
| --- | --- | --- |
| `app/src/main/cdp-hub.ts`（326 行） | 主体 | **已验收代码**，须逐条保住既有行为 |
| `app/tests/unit/cdp-hub.test.ts`（186 行） | 新增用例 | 现有 8 条必须继续通过 |
| `app/tests/smoke/cdp-hub.test.cjs`（229 行） | 原则上**不改** | 3 条真内核用例：连接共享、失效重建、DevTools 共存 |
| `app/tests/smoke/input.test.cjs` | **不改** | IME 独占路径不能被域计数改动破坏 |

### 11.2 类型增量（精确签名）

```ts
export type CdpDomain = 'Page' | 'DOM' | 'Accessibility' | 'Overlay'
type Failure = ... | 'domain-not-acquired' | 'domain-forbidden' | 'unknown-method'

export interface CdpChildTarget {
  sessionId: string
  targetId: string       // 来自 Target.attachedToTarget 的 targetInfo.targetId
  generation: number     // 本连接内单调递增，每次 attach +1
  parentSessionId?: string
  type: string
}

export interface CdpSession {
  // 既有，签名不变（仍收裸 sessionId，保住 A2 既有调用方）
  children(): CdpChildTarget[]
  getFrameTree(target?: string): Promise<unknown>
  watchPage(listener: PageListener, target?: string): Promise<void>
  commitIme(composition: string, text: string): Promise<void>

  // 新增：只收句柄
  acquireDomain(domain: CdpDomain, target?: CdpChildTarget): Promise<void>
  send<T = unknown>(method: string, params?: object, target?: CdpChildTarget): Promise<T>
  withExclusive<T>(resource: string, run: () => Promise<T>): Promise<T>

  close(): Promise<void>
}
```

### 11.3 内部状态增量

```ts
interface Consumer {
  closed?: CdpHubError
  pages: Map<string | undefined, PageListener>
  pending: Set<Pending>
  domains: Set<string>          // 新增：'${domain}:${target ?? ""}'，close 时据此释放
}

// Connection 内
private readonly domainUsers = new Map<string, number>()   // 取代 pageUsers
private domainQueue: Promise<unknown> = Promise.resolve()  // 串行化 enable/disable
private generationSeq = 0
```

**锁**（模块级，**不随 Connection 重建**）：

```ts
const exclusiveLocks = new WeakMap<WebContents, Map<string, Promise<unknown>>>()
```

### 11.4 分类表当数据

```ts
type MethodClass = 'observe' | 'visual' | 'forbidden'
const METHOD_CLASS = new Map<string, MethodClass>(...)   // 精确方法名
const DOMAIN_OF = (method: string): CdpDomain | undefined => ...  // 前缀映射
```

`classify(method)` 查不到 → `unknown-method`，**不放行**。

### 11.5 必须保住的行为（回归清单）

| 行为 | 现有用例 |
| --- | --- |
| 多消费者共享一次 `Page.enable`，最后一个才 `Page.disable` | unit L36 |
| 子 target 的事件隔离，detach 后子请求被拒、根仍可用 | unit L56 |
| 连接启动中被关标签能被拒 | unit L90 |
| 乱序响应与正确消费者配对 | unit L99 |
| 响应到达前文档变化 → `navigation-stale` | unit L111 |
| IME 独占、取消时清空组合态、交接前清空 | unit L123 / L147 / L159 |
| 外部已 attach 时不抢占，外部 detach 后可重连 | unit L175 |
| 真内核：共享调试器、子 target、detach、引擎切换 | smoke L5 |
| 真内核：丢弃/崩溃/关闭后失效并重建 | smoke L96 |
| 真内核：与 DevTools 共存 | smoke L170 |

> **风险最高的一处**：把 `pageUsers` 折进统一的 `domainUsers`。
> `close()` 与 `dropChild()` 都按 target 维度操作，折叠后键变成 `${domain}:${target}`，
> 任何一处漏改都会让 `Page.disable` 不发或发两次。**建议单独一个提交，先折叠再扩展。**

### 11.6 测试增量（在现有 fixture 上）

现有 `fixture()` 已经给了 `sendCommand` 的 spy，可直接断言调用参数：

| 用例 | 断言 |
| --- | --- |
| H1 params 透传 | `expect(transport.sendCommand).toHaveBeenCalledWith('DOM.getNodeForLocation', { x: 1, y: 2 }, undefined)` |
| H2 域共享 | 两个消费者 acquire `DOM` → `DOM.enable` 只调一次；关第一个**不** `DOM.disable`；关第二个才调 |
| H14 close 释放全部域 | 消费者持有 `DOM`+`Accessibility` 后 `close()` → 两个 `disable` 都发出 |
| H11 禁止类 | `send('Runtime.evaluate')` → `domain-forbidden`，且 `sendCommand` **未被调用** |
| H11 未知方法 | `send('Foo.bar')` → `unknown-method` |
| 未 acquire | `send('DOM.getDocument')` → `domain-not-acquired` |
| H13 子 target 清理 | 子帧上 acquire `DOM` 后 detach → `domainUsers` 无残留；用同一 sessionId 重建后 acquire 会**重新** `enable` |
| H10 代际 | 旧句柄 `send` → `target-detached`，即使 sessionId 相同 |
| H12 临界区 | `withExclusive('visual')` 并发两个 → 第二个在第一个之后；内层抛错不阻塞后续 |

### 11.7 分步落地（每步独立可测、可回滚）

**前置两步是纯提取**（零行为变化，现有 11 条用例就是判据）：

| 步 | 内容 | 验收 |
| --- | --- | --- |
| **0a** | 抽 `DomainRegistry`：`pageUsers` 迁入，hub 只留调用 | **不加用例**，8 条 unit + 3 条 smoke 全绿；`cdp-hub.ts` 里不再有 `pageUsers` |
| **0b** | 抽 `CommandRouter` + `ExclusiveLocks`（此步还不接进调用链） | 新单元各自单测；hub 行为不变 |
| **1** | H1：`request()` 加 params，`send` 透传 | 新增 1 条单测；现有 8 条全绿 |
| ~~2~~ | ~~`pageUsers` → `domainUsers` 折叠~~ | **已被 0a 吸收，删除** |
| **3** | `acquireDomain` + `close()` 释放全部域（H14） | H2/H14 用例 |
| **4** | 分类表 + 三个新错误码（H11） | H11 两组用例 |
| **5** | `CdpChildTarget` 加 `targetId`/`generation`，`send` 收句柄（H10） | H10 用例 + 现有子 target 用例 |
| **6** | `withExclusive`（H12） | 并发与异常用例 |
| **7** | `dropChild` 清理域计数（H13）、H8/H15 禁止项 | H13 用例 |

> 原第 2 步"折叠 `pageUsers`"的风险（漏改会让 `Page.disable` 漏发或发两次）**被 0a 消掉了**——
> 那时全仓只有一个地方算域。

## 12. 决策记录：提取式重构，不是整体重写（2026-12-11）

**问题**：契约落完给 hub 增加 16 条规则，是继续往 `Connection` 上加，还是重构，还是重写？

**现状**：`cdp-hub.ts` 326 行里叠了四件事——连接生命周期、消费者与请求追踪、
域与子目标、独占与串行。契约落完会变成**六件**（再加方法分类、域计数、资源锁），
且六件事共用 `stop()` 的拆卸顺序。

| 方案 | 首步风险 | 长期 | 返工概率 |
| --- | --- | --- | --- |
| 纯增量（往 `Connection` 上加 16 条） | 低 | 中：单类约 500 行、6 个职责 | 中 |
| 整体重写 | **高**：`commitIme` 的"取消时清空组合态""交接前清空""最后消费者关闭时仍在飞行"全靠 11 条回归用例兜着 | 低 | 低，但首步可能一次踩坏 |
| **提取式重构（采纳）** | **低**：每步零行为变化，11 条用例即判据 | 低 | 低 |

**采纳理由：**

1. 三个新单元都是**纯逻辑**，可以像 `capability-contract.ts` 那样用 vitest 直接测，不必起 Electron——
   这把"必须靠 smoke 才能验"的部分缩小到只剩生命周期那一块；
2. 项目自身规则（[架构 §17](../agent-automation-architecture.md)）写着
   「重构过程中必须保持现有 smoke 测试持续通过，**不为"目录漂亮"一次性重写稳定功能**」；
   hub 是已验收代码，整体重写恰好是这条禁止的。

**提取边界：**

| 单元 | 内容 | 可脱离 Electron 单测 |
| --- | --- | --- |
| `DomainRegistry` | 域引用计数 + enable/disable 串行化（替代 `pageUsers`） | 是 |
| `CommandRouter` | 方法分类、域归属、禁止/未知判定 | 是 |
| `ExclusiveLocks` | 按 `WebContents` 的资源互斥 | 是 |
| `Connection` 本体 | 只留生命周期、`commitIme`、拆卸顺序 | 否（仍需 mock transport） |

**改口条件**：若提取时发现某职责与生命周期**结构上无法分离**（分离就必须改行为），
则只重写那一部分，而不是整体。预估 `commitIme` 是唯一可能触发此条的地方——
它现在把独占、文档代际校验、交接前清空、最后消费者关闭四件事写在同一个 `finally` 里。


