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
export type CdpDomain = 'Page' | 'DOM' | 'Accessibility' | 'Overlay'

/** 子 target 句柄。**新接口只收句柄，不收裸 sessionId**（H10）。 */
export interface CdpChildTarget {
  sessionId: string
  targetId: string
  /** 每次 attach 单调递增 */
  generation: number
  /** 串起域状态、排队项与异步完成回调的身份（H17） */
  attachmentId: string
  parentSessionId?: string
  type: string
}

/** 视觉临界区的持锁凭证（H18）。只有 withExclusive 的回调参数是有效的。 */
export interface VisualLock {
  readonly resource: 'visual'
  readonly token: symbol
}

export interface CdpSession {
  // ---- 既有：签名不变，仍收裸 sessionId（保住 A2 既有调用方） ----
  children(): CdpChildTarget[]
  getFrameTree(target?: string): Promise<unknown>
  watchPage(listener: PageListener, target?: string): Promise<void>
  commitIme(composition: string, text: string): Promise<void>

  // ---- 新增 ----
  /** 取一次持有；必须配对 releaseDomain，或改用 withDomain。 */
  acquireDomain(domain: CdpDomain, target?: CdpChildTarget): Promise<void>
  releaseDomain(domain: CdpDomain, target?: CdpChildTarget): Promise<void>
  /** **推荐形态**：作用域内持有，退出时自动释放（含异常路径）。 */
  withDomain<T>(domain: CdpDomain, run: () => Promise<T>, target?: CdpChildTarget): Promise<T>

  /**
   * 受控通用命令。
   * 视觉类方法必须传 `lock`（H18）；未持锁调用 → `lock-not-held`。
   * 参数会按方法做约束校验（H19）。
   */
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { target?: CdpChildTarget; lock?: VisualLock }
  ): Promise<T>

  /** 资源互斥。排队不拒绝；回调里拿到持锁凭证。 */
  withExclusive<T>(resource: string, run: (lock: VisualLock) => Promise<T>): Promise<T>

  close(): Promise<void>
}
```

**`withDomain` 为什么是推荐形态**：只有 `acquireDomain`/`close` 时，长会话没法在读完之后释放
`Accessibility`（H16 要求短持有）；而单加 `releaseDomain` 又没定义同一消费者的**重叠读取**如何互不影响。
`withDomain` 用引用计数天然解决：两次重叠读取各 acquire 一次，先结束的只减计数、不 disable。

### 3.1 方法分类（H11）

> **修正**：`Page.getFrameOwner` 不存在，实际是 **`DOM.getFrameOwner`**（协议里已核对）；
> 域归属与测试随之改正。

| 类 | 方法 | 强制参数（H19） |
| --- | --- | --- |
| **只读观察** | `DOM.getNodeForLocation`、`getContentQuads`、`describeNode`、`getDocument`、`resolveNode`、`getBoxModel`、`pushNodesByBackendIdsToFrontend`、**`requestNode`**、**`getFrameOwner`**、`Accessibility.getPartialAXTree`、`Page.getLayoutMetrics`、`getFrameTree` | `getPartialAXTree` **必须 `fetchRelatives:true`**（H25：观察链路要靠它带回祖先链）；`describeNode` 的 `depth` ≤ 1；`getDocument` 的 `depth` ≤ 2 |
| **观察脚本** | `evaluateObservationScript`（A3 自有、编译期固定的只读脚本，见 H21） | 脚本 id 白名单；返回 `returnByValue` |
| **视觉瞬态** | `Overlay.highlightQuad` / `highlightNode` / `hideHighlight` | 必须持 `VisualLock`（H18）。**A3 当前不调用**，为 A6（视觉提示）预留；届时用 `controller.highlight(rect)` 之类的封装，不直接暴露 CDP 方法 |
| **离线例外** | `DOMSnapshot.captureSnapshot` | **移出在线观察路径**（H20）：无视口裁剪参数、无法在执行前限量 |
| **禁止** | `Accessibility.getFullAXTree`、`Runtime.*`（`evaluateObservationScript` 之外）、`Input.*`、`Emulation.*`、`Target.*`、`Page.navigate` / `reload` / `captureScreenshot`、`DOM.set*` / `removeNode` / `moveTo` / `setOuterHTML`、`Network.*` | `domain-forbidden` |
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
| **H4** | 子 target 的 attach/detach **由 hub 独占**；消费者**不得**调 `Target.attachToTarget` / `Target.setAutoAttach`。需要子帧时从 `children()` 取**句柄**，交给**新接口**（`send` / `acquireDomain` / `withDomain`） | 既有四个方法仍收裸 `sessionId`（兼容 A2 调用方）；**新接口一律收句柄**。旧方法的兼容路径不得再扩展（H10） |
| **H5** | `Overlay.*` 与截图必须经由 `withExclusive('visual')` 临界区，二者互斥 | 实测 `Overlay.highlightQuad` 会出现在 `capturePage` 结果里 |
| **H6** | `consume.close()` → 释放该消费者全部域 → 若已是最后一个消费者则 detach（沿用现有语义） | 不新增清理路径 |
| **H7** | `send` 在 `consumer.closed` / 连接停止 / `target` 已分离时，沿用既有 `closed` / `detached` / `target-detached` | A3 不需要新的失效传播 |
| **H8** | **`Emulation.*` 消费者不可用**，`CdpDomain` 不含 `Emulation` | 它会同时改变 quads 与 `capturePage` 的视口，打破 `DIP = CSS × zoom` / `物理 = CSS × DPR` 而不报错。宿主若确需使用，必须同时广播 `transform-stale` 使全部 A3 引用失效 |
| **H9** | **禁止 `Accessibility.getFullAXTree`**。几何扫描必须**分片让出**（每 8 ms 或更短），AX 只按候选逐个取 `getPartialAXTree({backendNodeId, fetchRelatives:true})`（H25：需祖先链） | **已实测**：`getFullAXTree` 758 ms 且冻结 rAF **470 ms**；而分片扫描 8000 元素只用 20 ms、单次阻塞 8.3 ms，逐节点 `getPartialAXTree` ≈0.15 ms/次。阻塞发生在**渲染进程主线程**，hub 排队无法缓解 |
| **H9b** | 页面内几何遍历**按元素数自适应**：≤ `CHUNK_ELEMENT_THRESHOLD`（12000）一次扫完；超过才时间预算让出。<br>**不是无条件分片** | **实测修正**：8004 元素一次扫完 14–42 ms、阻塞 8–33 ms（本就没超 50 ms 长任务线）；而无条件分片会把**总耗时拉长 10–19 倍**（264–522 ms）。几何扫描比 AX 便宜得多（`getFullAXTree` 758 ms），不能把 AX 的结论套过来 |
| **H10** | `CdpChildTarget` 增 `targetId`（必填）与 `generation`（每次 attach 递增）；`send` 的 `target` 只接受句柄，不接受裸 `sessionId`；过期 `generation` → `target-detached` | 没有 `targetId` 就无法把 Page Map 的 `frameId` 关联到 CDP session；没有 `generation` 无法防 sessionId 复用串帧 |
| **H11** | 方法分类见 §3.1；未分类方法 → `unknown-method`，**不得放行**；新增方法须同时补分类与测试 | 显式合同优于"随 CDP 演进腐化"：表只需覆盖 A3 实际调用的方法 |
| **H12** | `withExclusive('visual')` 必须是**临界区**：`highlight → capture → hide` 同段，`finally` 强制 `Overlay.hideHighlight` | 高亮是**持续显示**的；一次抛错会让它残留在用户屏幕上，并污染此后每一张截图 |
| **H13** | `Target.detachedFromTarget` 时，除 `children` / `pageUsers` / `pages` / `pending` 外，**必须清理该 target 的域计数** | 当前 `dropChild()` 不清理域计数；sessionId 若被复用，新帧 `users > 0` 会跳过 `enable` → **静默失败** |
| **H14** | `close()` 必须释放该消费者持有的**全部**域（当前只释放 `Page`） | A3 的 `DOM` / `Accessibility` 会泄漏给下一个消费者 |
| **H15** | A3 禁用 `DOM.describeNode` / `getDocument` 的 `depth: -1`；单次返回节点数设上限 | 实测 `depth` 对扁平宽树无效（2000 行 `depth:2` 仍 8003 节点），`-1` 必然撞上 H9 的冻结 |
| **H16** | **`Accessibility` 域不得长持有**：`acquire → 读取 → disable`，不在会话期间常驻 | **已实测**：DOM 持续变化时，enable AX 比对照组多涨 **5.6 MB / 20 s**（≈0.28 MB/s）。长时间自动化会话会持续膨胀。**必须以 `withDomain` 落地**（只有 `acquire`/`close` 无法在会话中途释放） |
| **H17** | 域状态、排队项与异步完成回调一律按 **`attachmentId`（`targetId#generation`）** 建键，**不按裸 `sessionId`**。晚到的回包若指向已丢弃的 attachment，**直接丢弃**，不得作用于同 ID 的新帧 | 当前 `close()` 的失败分支是 `if (target === undefined \|\| this.children.has(target)) this.stop('command-failed')`——若旧帧的 `Page.disable` 在飞行中分离、同 ID 被复用，`has(target)` 为真，**会误停新帧所在连接** |
| **H18** | 视觉类命令必须携带 `withExclusive('visual')` 回调给出的 **`VisualLock` 凭证**；hub 校验凭证是当前持有者，否则 `lock-not-held`。**临界区内的截图不得再次取锁**，走 `assertHeld(lock)` 的非重入路径 | 只查"队列是否非空"会把**别人的锁**当成自己的。另：`capturePage` 是 Electron API（`browser-window/controllers.ts`），普通截图经公开入口排队，高亮截图必须在锁作用域内走非重入路径，否则自锁 |
| **H19** | 方法参数由路由强制：`describeNode.depth ≤ 1`；`getDocument.depth ≤ 2`；批量类（`pushNodesByBackendIdsToFrontend`）限量。`getPartialAXTree` 的参数要求见 **H25** | 少一条参数约束就是一次"顺手多抓整棵子树"，既慢又改变语义 |
| **H20** | `DOMSnapshot.captureSnapshot` **移出在线观察路径**，作为"离线/显式例外"：调用方必须显式声明，并单独压测 | 它没有视口裁剪或节点上限参数；返回值裁剪**拦不住 Chromium 先完成遍历**。实测 4399 上 73 ms / 670 KB，但 2000 行页面未测且不可限量 |
| **H21** | 页面内观察脚本只允许 **A3 自有、编译期固定**的 id（`evaluateObservationScript(scriptId, args)`）；不接受任意表达式。**候选 → CDP 节点不走 `objectId`**，走命中测试 + AX 祖先链（见 H24） | 实测否决了 `objectId` 路线：`requestNode` 要**每个元素一个** `objectId`，而一次 `Runtime.evaluate` 只回数组的 `objectId`，拆元素需第二个 `Runtime.*` 方法。改用**不碰 `Runtime.*`** 的链路 |
| **H22** | 分片扫描期间若发生导航/绑定变更，**丢弃本轮全部候选**，不逐条判失效 | 逐条判会得到"一半旧帧、一半新帧"的混合地图，比整轮丢弃更危险 |
| **H23** | 最后一个消费者关闭时：**先按计数释放全部域（必要时 `X.disable`），再决定是否 detach**；`disable` 失败不直接停连接 | 当前实现是 `consumers.size === 0` 就直接 `stop('closed')`，**根本不发 disable**——若此时还有 IME 在飞行、连接要留给下一个消费者，域状态就是"不确定"的。这正是代码注释所担心的情形 |
| **H24** | 观察链路的**唯一合法形态**（R1 实测结论）：<br>`evaluateObservationScript` → 候选 rect<br>→ `DOM.getNodeForLocation(中心)` → 命中项 `backendNodeId`<br>→ `getPartialAXTree({backendNodeId: 命中项, fetchRelatives:true})` → 祖先链（含 role）<br>→ 取**最近的交互型祖先**为目标<br>→ `DOM.getContentQuads(目标)` → 最终几何 | 1. **命中项通常不是候选本身**：点 `<button><span><b>` 的中心，`getNodeForLocation` 返回的是 `<b>`，role 为 `none`。不取祖先会把文本节点当目标。<br>2. **`describeNode` 不返回 `parentId`**，DOM 祖先链不可用；祖先只能从 AX 拿。<br>3. `fetchRelatives:true` 实测仅 **0.325 ms**（false 为 0.174 ms），**不到两倍**，不必为省钱先取一次再补 |
| **H25** | `getPartialAXTree` 在本链路中**必须 `fetchRelatives:true`** | 早期 H19 曾要求 `false`，那只考虑了单节点取值成本，忽略了它**不返回祖先**这一语义缺口——而 H24 恰恰依赖祖先链。以本条为准 |

## 5. 错误码

沿用 `Failure` 联合，**新增四个**（此前文档写"只新增一个"，与实际不符，已改正）：

```ts
type Failure = ... | 'domain-not-acquired' | 'domain-forbidden' | 'unknown-method' | 'lock-not-held'
```

| 场景 | 码 |
| --- | --- |
| `send` 前未持有对应域 | `domain-not-acquired` |
| 方法命中 §3.1 禁止类 | `domain-forbidden` |
| 方法未在 §3.1 分类表里 | `unknown-method` |
| 视觉类方法未带 `VisualLock`，或凭证不是当前持有者 | `lock-not-held` |
| `send` 的句柄过期 / 已分离 / 跨连接 | `target-detached`（既有） |
| 消费者已关闭后仍调用 | `closed`（既有） |
| 底层 `sendCommand` 抛错 | `command-failed`（既有） |

## 6. 对 `cdp-hub.ts` 的增量改动（最小集）

> **落地状态（2026-12-11）**：第 1 条已完成；第 3 条的 `acquire/release` 已由 `DomainRegistry` 承担（0a）。
> 下面保留原始计划，实际签名以代码为准。

1. ~~`request(consumer, method, params, target)` —— 加一个参数~~ → **实际采用 options 对象**：
   `request(consumer, method, { params?, target? })`。理由是 `params` 与 `target` 都可选，
   位置调用极易串位（把 target 当 params 传）。内部为 `const { params = {}, target } = options`；
2. `Consumer` 增加 `domains: Set<string>`；`Connection` 增加 `domainUsers: Map<string, number>`（键 `${domain}:${target ?? ''}`）；
   —— **实际**：域计数已抽到 `cdp-domains.ts` 的 `DomainRegistry`，`Connection` 持有 `domains` 实例；
3. `pageUsers` 的逻辑抽成 `acquire(consumer, domain, target)` / `release(consumer, domain, target)`，
   `watchPage` 与新 `acquireDomain` 都走它；enable/disable 用 `serializeDomain(key)` 串行化（避免并发 enable）；
   —— **实际**：`DomainRegistry.acquire/release` + `serialize`（全局串行，与旧 `serializePage` 一致）；
4. `send()` 公共实现：`assertLive` → 分类（`classifyMethod`）→ `track(consumer, ...)`；
   —— **实际**：已完成（`command()` 方法）。域检查待第 3 步接入；
5. `withExclusive(resource, run)`：按 `resource` 分桶的 `Promise` 链式互斥（排队、不拒绝）；
   锁注册表挂在**模块级 `WeakMap<WebObject, Map<resource, Mutex>>`**，不随 `Connection` 重建而丢失。
   —— **实际**：已抽到 `cdp-locks.ts`，尚未接入 hub。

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

### 11.2 类型增量

**规范签名只有一份，见 §3。** 本节不再重复代码块——审计指出两处写法已出现分歧
（`acquireDomain` 是否接受裸 ID、`send` 的参数类型），重复即漂移。

只列本节需要强调的三条改动：

| 改动 | 位置 |
| --- | --- |
| `CdpChildTarget` 增 `targetId` / `generation` / **`attachmentId`** | §3 |
| 新增 `withDomain` / `releaseDomain` / `VisualLock` | §3 |
| `send` 的第三个参数从 `target` 变成 `options: { target?, lock? }` | §3 |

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
| **1** | H1：`request()` 加 params，`send` 透传 | ✅ 已完成（`fe0bd61`）；新增 6 条单测，含反向验证 |
| ~~2~~ | ~~`pageUsers` → `domainUsers` 折叠~~ | **已被 0a 吸收，删除** |
| **3** | `acquireDomain` + `close()` 释放全部域（H14）+ **H23** | ✅ 已完成（`fe0bd61` 之后①）；H2/H14/H16/H23/H13 用例 |
| **4** | 分类表 + 新错误码（H11/H19） | ✅ 已完成；含**参数约束在路由层强制执行**（`invalid-params`） |
| **5** | `CdpChildTarget` 加 `targetId`/`generation`/`attachmentId`，`send` 收句柄（H10/H17） | ✅ 已完成；7 条新用例 + 反向验证（见 §16.7） |
| **6** | `withExclusive`（H12/H18） | ✅ 接口与凭证校验完成、17 条自测；**当前无真实调用方**，端到端验证等 A6（§16.6） |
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


## 13. 审计响应（2026-12-11 第二轮）

对 0a/0b 落地后的契约审计，**5 条 P1 与 2 条 P2 全部采纳**，逐条留痕。

### 13.1 P1

| # | 审计发现 | 核对 | 处置 |
| --- | --- | --- | --- |
| **1** | AX 短持有没有释放接口；只有幂等 `acquireDomain` + `close` | ✅ 成立，H16 与接口自相矛盾 | 新增 **`withDomain`（作用域持有）+ `releaseDomain`**；引用计数使重叠读取互不影响。另补 **H23**：最后消费者关闭时**先 disable 再决定是否 detach**（原实现直接 `stop('closed')`，根本不发 disable） |
| **2** | 视觉锁只保证排队，不能证明 Overlay 命令由持锁者发出；截图入口未共用；嵌套会自锁 | ✅ 成立，`isLocked` 会把别人的锁当自己的 | 新增 **`VisualLock` 凭证**：`withExclusive` 回调参数给出，`send` 视觉类必须携带，否则 `lock-not-held`（**H18**）。<br>**截图入口接锁属 A6**（§16.6 定位纠正：A3 不截图、也不高亮） |
| **3** | `generation` 只保护入口，不保护异步收尾；域状态仍按裸 sessionId 建键 | ✅ 成立；且现有 `close()` 的失败分支 `this.children.has(target)` 在同 ID 复用时**会误停新帧所在连接** | 新增 **H17**：域状态/排队项/回包一律按 `attachmentId`（`targetId#generation`）建键；晚到回包指向已丢弃 attachment 时**直接丢弃** |
| **4** | H9/H15 没覆盖仍获准的整页命令；`fetchRelatives` 默认是 `true` | ✅ 成立，已在协议里核对（**注：当时给的"必须 false"已被 H25 取代**）：`Whatever to fetch ancestors, siblings and children. **Defaults to true**` | 新增 **H19**（参数强制：`fetchRelatives:false`、`depth` 上限、批量限 64）与 **H20**（`DOMSnapshot` **移出在线观察路径**，降为离线例外） |
| **5** | Page Map 主路径缺"几何候选 → CDP 节点"这一步 | ✅ **成立且致命**——`describeNode` 要已有 `nodeId`/`backendNodeId`，而页面脚本只有 JS 对象 | 新增 **H21**：页面内只允许 A3 自有脚本（`evaluateObservationScript`），链路补全为 `evaluateObservationScript → objectId → DOM.requestNode → nodeId → describeNode → backendNodeId`；`DOM.requestNode` 已加进允许集。另补 **H22**：分片期间导航则整轮丢弃 |

### 13.2 P2

| # | 审计发现 | 处置 |
| --- | --- | --- |
| **1** | 方法名写错：`Page.getFrameOwner` 不存在 | ✅ 已核协议：实际是 **`DOM.getFrameOwner`**。路由代码与测试同步改正，并加断言 `Page.getFrameOwner` 属于 `unknown` |
| **2** | 两处签名不一致、H4 与 H10 冲突、错误码数目不符 | §11.2 的重复代码块**删除**，规范签名只留 §3；H4 改为"旧方法收裸 ID（兼容）、**新接口只收句柄**"；错误码统一为**新增四个**（含 `lock-not-held`）；§3.1 中 `getFullAXTree` 只出现在禁止类、`DOMSnapshot` 单列为离线例外 |

### 13.3 仍未闭合（需实测或后续裁决）

| # | 事项 | 说明 |
| --- | --- | --- |
| ~~R1~~ | ~~`evaluateObservationScript` 的具体形态~~ | **已由实测闭合**（§15）：链路定为 `script → rect → getNodeForLocation → getPartialAXTree(fetchRelatives:true) → 交互型祖先 → getContentQuads`，**不需要 `Runtime.*`**。剩余只是工程约定（脚本放哪、worldId），见 §15.4 |
| R2 | `DOMSnapshot` 若确需在线使用 | 需先量出 2000 行级别页面的耗时与字节，再决定是否作为"标注例外"放入在线路径（H20） |
| R3 | 旧命令晚回包与跨连接旧句柄的测试 | 属 H17 的验收用例，随第 5 步（句柄 + generation）一起补 |

## 14. 审计响应后：待补的测试

除 §11.6 原有清单外，本轮新增以下用例（随对应步骤落地）：

| 用例 | 对应规则 |
| --- | --- |
| `withDomain` 重叠读取：两次并发，先结束的只减计数、不 disable | H16 |
| 最后消费者关闭且 IME 在飞行：先发 `disable`，再 detach | H23 |
| 视觉命令不带锁 / 带别人的锁 → `lock-not-held` | H18 |
| 锁作用域内截图不自锁 | H18 —— **A6 的用例**（A3 不截图） |
| 旧帧 `Page.disable` 晚回包且同 ID 已被新帧复用 → **不得**停连接 | H17 |
| 跨连接提交旧句柄 → `target-detached` | H17 / H10 |
| `getPartialAXTree` 缺 `fetchRelatives:true` → 拒绝 | H25 |
| 分片扫描期间导航 → 整轮候选丢弃 | H22 |





## 15. R1 闭合：候选 → 节点的实测结论（2026-12-11）

### 15.1 为什么必须实测

H21 原写的链路是 `script → objectId → DOM.requestNode`。核对协议后发现两个硬事实：

1. `DOM.requestNode` 只接受**单个** `objectId`（`Runtime.RemoteObjectId`）；
2. 一次 `Runtime.evaluate` 返回的是**整个返回值**的一个 `objectId`——扫描返回数组时，拿到的是数组的 id。
   要拆成元素级 `objectId`，得再调 `Runtime.getProperties`，**等于放开第二个 `Runtime.*` 方法**。

⇒ 那条链要么多开一个 `Runtime.*`（扩大"第四条执行通道"的面），要么走不通。

### 15.2 实测数据（`app/.tmp/a3-cdp-verify/r1/`）

**七种真实形态**（脚本出 rect → `getNodeForLocation(中心)` → 比对是否命中自身）：

| 候选 | 命中自身 | 命中项 |
| --- | --- | --- |
| 容器 div | ✅ | 容器自身 |
| 普通按钮 | ✅ | 按钮自身 |
| **按钮内含 span/b** | ❌ | **`<b>`（role=`none`）** |
| **被浮层遮挡的按钮** | ❌ | 浮层 `div`（正确） |
| 四层嵌套里的按钮 | ✅ | 按钮自身 |
| 纯文本 `p` | ✅ | `p` 自身 |
| 半出视口 | ❌ | `No node found`（中心已在视口外） |

**祖先解析的两种尝试**：

| 方法 | 结果 |
| --- | --- |
| `DOM.describeNode` 的 `parentId` | **不返回**（walk 在第 0 跳就断）⇒ DOM 祖先链不可用 |
| `getPartialAXTree({fetchRelatives:true})` | **可用**：命中 `<b>` 时结果含 `["none","button","generic","none","RootWebArea"]`，5 节点 / 2.3 KB |

**成本对照**（p50，n=50）：

| 调用 | p50 | p95 |
| --- | --- | --- |
| `getPartialAXTree(false)` | 0.174 ms | 0.254 |
| **`getPartialAXTree(true)`** | **0.325 ms** | 0.420 |
| `getNodeForLocation` | 0.090 ms | 0.159 |
| 命中 + AX(false) | 0.205 ms | 0.297 |

⇒ `fetchRelatives:true` **不到两倍**，不必为省钱先取一次再补。

**`objectId` 路线也验证了可行性**（作为对照）：`Runtime.evaluate` 拿到数组 `objectId`，
`Runtime.getProperties` 拆出 15 个元素各带 `objectId`，`DOM.requestNode` 前 5 个全部成功。
技术上可行——但要多开一个 `Runtime.*`，且每候选一次 IPC。

### 15.3 结论

**链路定为 H24，不需要 `Runtime.*`**：

```
evaluateObservationScript（页面内，出 rect）
  → DOM.getNodeForLocation(中心)           0.09 ms
  → getPartialAXTree({fetchRelatives:true}) 0.325 ms → 祖先链 + role
  → 取最近的交互型祖先作为目标
  → DOM.getContentQuads(目标)               0.10 ms → 最终几何
────────────────────────────────────────────
单候选 ≈ 0.5 ms；300 候选 ≈ 150 ms，单次阻塞 <1 ms
```

**副产品**：脚本产出的只是**几何提示**，不是身份。身份一律来自
「命中测试 + AX 祖先链」——这也意味着**不需要把脚本里的 JS 对象映射回 CDP 节点**，
H21 原先担心的那个缺口自然消失。

> 300 候选 ≈150 ms 比早期估的"≈70 ms"高，因为那时假设 `fetchRelatives:false`。
> 这个数字仍远优于 `getFullAXTree` 的 758 ms / 冻结 470 ms。

### 15.4 剩下的纯工程约定（不阻塞开工）

| # | 事项 | 建议 |
| --- | --- | --- |
| E1 | 脚本存放位置 | 独立模块 `cdp-observation-scripts.ts`（与 `cdp-commands.ts` 同形态，便于单独测） |
| E2 | 运行世界 | 用 `executeJavaScriptInIsolatedWorld(worldId, scripts)`——避免页面改写 DOM API，也避免被页面窥探 |
| E3 | 准入 | `scriptId` 白名单 + 新增脚本须同时补测试（与 H11 同一纪律） |

> **E2 需注意**：isolated world 读得到 DOM 结构与 `getBoundingClientRect`，但读不到页面 JS 设置的
> **自定义属性**（`element.customProp`）。若某条定位配方依赖页面运行时状态，只能退回 main world 并显式标注。

## 16. 工程约定裁决与观察链路红队（2026-12-11）

### 16.1 E1–E3 裁决

| # | 事项 | 结论 |
| --- | --- | --- |
| **E1** | 脚本存放 | **独立模块 `cdp-observation-scripts.ts`**（模块不 import electron），并用三条约束消灭漂移：① `ScriptId` 闭集 + `satisfies Record<ScriptId, ScriptSpec>`（加 id 不写 spec 即**编译错误**）；② 参数只经**单一 JSON 实参**传入，禁止字符串拼接；③ 返回体**只许 JSON 原语**，出现 `objectId`/`nodeId`/函数即 `script-contract-violation` |
| **E2** | 运行世界 | **isolated only，不设运行时逃生口**。H24 已确立"脚本只产几何提示"，身份来自浏览器内部（命中测试 + AX 祖先链），页面对其不可观测、不可篡改。<br>若将来确需 main world，必须新增 `world:'main'` **注册项**，且其产出**不参与定位**（只用于展示/诊断），并由一条测试断言 **main-world 脚本集合为空**——让"加一个 main 脚本"必然变红，逼出一次显式裁决 |
| **E3** | 准入机制 | **白名单不够**（它只约束"有哪些脚本"，不约束"脚本能做什么"）。改为 **1 个模板 + 闭集 `ObservationQuery`**（判别联合 `rects`/`scroll`/`viewport`/`text`）：加一种查询须同时改**类型 + 解析器 + fixture**（穷尽 `switch` 编译期报错），注入面从 N 份源码收敛到 **1 份** |

> E2 的代价（若被推翻）：main world 下页面对探测点**可观测**（可针对反自动化），且
> `getBoundingClientRect` 不可信——每个候选都要额外用 `getContentQuads` 复核，**成本翻倍**。

### 16.2 新增规则 H26–H32

| # | 规则 |
| --- | --- |
| **H26** | 探测点 = `intersection(candidateRect, viewportRect)` 的中心，且须做 `visualViewport` 偏移校正。空交集**三分**：`not-rendered`（rect 零面积）/ `out-of-viewport`（交集空）/ `probe-failed`（交集非空仍无命中），**不得**合并为 `not-found` |
| **H27** | 交互型角色为**版本化闭集**（见 §16.4）；`none` / `generic` 必须跳过；**另加属性信号 `focusable` / `editable`**；链上无命中 ⇒ 回退到**命中项本身**并标 `non-interactive`，**不得丢弃候选** |
| **H28** | 解析结果**按目标 `backendNodeId` 去重**，折叠数记入 `collapsedFrom` 与 `warnings`。明确：**候选（probe point）≠ 目标（target）**，Page Map 输出的是目标 |
| **H29** | 探测必须在**候选所属帧的 session** 上、用**该帧视口坐标**执行（依赖 H10 的 `targetId`/`generation`）。若在候选所属帧仍返回 `<iframe>`，判 `frame-boundary`（不变量违反），**不得**当作命中 |
| **H30** | 观察预算：候选上限复用 D5 的 300；**跨帧并发、同帧串行**；超限截断进 `warnings`。**150 ms 是"一次观察"成本，不是"每动作"成本**——观察是低频操作（导航 / Page Map 刷新时） |
| **H31** | **从允许集移除 `DOM.requestNode`**——H24 之后它没有合法生产者，留着只会成为重开 `Runtime.*` 的口子。已在 `cdp-commands.ts` 与测试中落实 |
| **H32** | AX 链被截断时该候选判 `ax-truncated`（不可判），**不得**按 `non-interactive` 处理。<br>**协议没有 `truncated` 字段**（已核对：`getPartialAXTreeReturnValue` 只有 `nodes`），故截断标志由我们合成，判据是**链是否到达 `RootWebArea`** |

### 16.3 落地状态

| 项 | 状态 |
| --- | --- |
| H31 移除 `DOM.requestNode` | ✅ 已改 `cdp-commands.ts` + 测试 |
| H27 / H32 判定逻辑 | ✅ 已抽出 `cdp-ax-target.ts`（纯逻辑，不 import electron），**13 条单测** |
| H26 / H28 / H29 / H30 | 待观察链路实现时落地 |

### 16.4 三条推断的实测核实（本轮新增数据）

子代理把三条结论标为【推断】，它们都要变成规则，所以逐个验证：

**① 交互型角色的假阴性（H27 的依据）——成立**

| 元素 | AX role | 属性 | 能否被判为交互 |
| --- | --- | --- | --- |
| `<li onclick>` | `listitem` | `level` | ❌ **判不出** |
| `<div onclick>` | `generic` | — | ❌ **判不出** |
| `<span onclick>` | `generic` | — | ❌ **判不出** |
| `<div role=button tabindex=0>` | `button` | `focusable` | ✅ |
| `<td contenteditable>` | `LayoutTableCell` | `focusable, editable` | ✅ **靠属性兜住** |
| 原生 `<button>` | `button` | `invalid, focusable` | ✅ |

⇒ **AX 看不到事件监听器**，纯 `onclick` 的元素确实识别不出。
所以 `isInteractive()` 在角色闭集之外**必须**补 `focusable`/`editable` 属性信号，
且识别不出时按 H27 回退到命中项，而不是丢弃。

**② 折叠（H28 的依据）——比预想严重**

一个按钮内 7 个内联子元素（span/b/i）作为候选，逐个打点：

```
候选 7 个 → 解析出 1 个不同目标（backendNodeId=14），折叠比 0.143
每个候选的命中项各不相同（24/25/26/27/28/29/30），但目标全是 14
```

⇒ 不做去重，Page Map 会输出 **7 条指向同一按钮**的条目。
若一页有 300 个候选落在少数几个容器里，地图会被同构条目灌满。

**③ AX 链是否到根（H32 判据）——可用**

同一页面 `#many` 的链共 **11 节点**，role 序列为
`button / generic ×7 / none ×2 / RootWebArea`，**含 `RootWebArea`**。

⇒ "链不含 `RootWebArea`" 是一个可用的截断判据。
（协议无 `truncated` 字段，所以只能这样合成。）

> 附一处命名陷阱（本轮踩到）：AX 节点的字段叫 **`backendDOMNodeId`**，
> 而 `DOM.*` 返回的叫 **`backendNodeId`**。`cdp-ax-target.ts` 的返回值统一用
> `backendNodeId`，测试里一度写成 `backendDOMNodeId` 导致假失败。



### 16.5 落地时发现的记账语义缺陷（2026-12-11）

实现 H14/H16 时，一个测试先红了，暴露出契约没写清的一处**语义冲突**：

| 接口 | 契约要求 | 冲突点 |
| --- | --- | --- |
| `acquireDomain` | **幂等**：重复取得只算一次，`close()` 只释放一次 | 消费者侧记账如果是"集合"，重叠作用域无法区分 |
| `withDomain` | **可叠加**：两次重叠读取各算一次，先结束的只减计数、不 `disable` | 用集合表达时，先结束的作用域会把还活着的那个一起 `disable` |

测试 `H16：withDomain 重叠读取互不影响` 直接抓到了这个 bug：
第一版实现里，快的作用域结束时就把 `Accessibility` 关了，慢的还在跑。

**修法**：消费者侧记账改为**带计数**：

```ts
domains: Map<string, { domain: CdpDomain; target?: string; count: number }>
```

- `hold(..., stacked=false)` → 幂等（`acquireDomain` 用）
- `hold(..., stacked=true)`  → 计数 +1（`withDomain` 用）
- `unhold(..., all=true)`    → 整条释放（`releaseDomain` / `close` 用）
- `unhold(..., all=false)`   → 只减一层，计数归零才真正 `release`

> 这条值得记下来的原因：**契约里"幂等"和"可叠加"是两个词，落到同一个数据结构上就是矛盾的**。
> 只靠读文档发现不了，是一个断言把它逼出来的。


### 16.6 视觉锁落地，以及一次定位纠正（2026-12-11）

**已落地（H12 / H18）：**

| 能力 | 实现 |
| --- | --- |
| `withExclusive(resource, run)` | 挂在 `WebContents` 上的队列，**排队不拒绝**；回调拿到 `LockToken` |
| 凭证校验 | 视觉类 `send` 必须带 `lock`，且 `isCurrentHolder(contents, lock)` 为真，否则 `lock-not-held` |
| `send` 签名 | 改为 `send(method, params?, { target?, lock? })`——`target` 与 `lock` 都是可选，位置参数必串位 |
| 过期凭证 | 临界区结束即失效：`holders` 里只保留**当前**持锁者，`finally` 只清自己那一份 |

**测试**：17 条（hub 8 + lock 9），覆盖不带凭证 / 带正确凭证 / 过期凭证 / 跨宿主 / 跨资源 /
并发排队 / 异常不阻塞。**反向验证**：删掉 `command()` 里的校验，2 条立即变红。

**定位纠正：截图不是 A3 的缺口，是 A6 的工单。**

先前本节写的是"截图入口未接入锁 = A3 仍未闭合"。复查规划后确认这个定位是错的：

| 事实 | 依据 |
| --- | --- |
| **A3 的观察链全程没有截图** | §6.2 的三查是 `getDocument` / `getContentQuads` / `getNodeForLocation`；Page Map 的分片扫描也是几何，不含 `capturePage` |
| **A3 也不调 `Overlay.highlight*`** | §7 执行与回执里没有高亮 |
| 截图只出现在「视觉引用」这条支线 | §4.2 换算链、§6.4 相似度判据、§7 载荷腿、`surface-rebuilt` |
| 而视觉引用只在两种情况下出现，**两种都不在 A3** | ① 页面 JS 通道降级（R9）——A3 用 CDP；② surface 内部——D2 明确划给 A6 |

⇒ **视觉锁当前没有任何真实调用方**，它是为 A6 预留的基础设施。
`capturePage` 入口（`app/src/main/browser-window/controllers.ts`）接锁属于 **A6 的工单**，
**不阻塞 A3**。

**留给 A6 的接口约定**（届时要处理的两种形态）：

```
普通截图：取锁 → 截图 → 释放（公开入口）
高亮截图：临界区内 → assertHeld(lock) 的非重入路径 → 截图
```

> 直接给公开入口套同一把锁会让**临界区内的截图自锁**（A 等 A）。
> 届时改动涉及已验收的 `browser-window` 模块，应单独一次改动 + 单独一次全量 smoke。

**因此"第 6 步已完成"的准确含义**：接口与凭证校验已完成并有自测；
**端到端验证要等 A6** 真正开始截图。这一点必须写明，否则将来会误以为它已被真实路径使用过。

**A3 里保留什么、交给 A6 什么：**

| 内容 | 归属 |
| --- | --- |
| 视觉引用的**判据**（相似度 0.70、多尺度、`viewportTransform`、假阳性清单） | **A3**（地址模型必须定义"可判断有效性"） |
| `T_point` 与像素换算链（CSS → DIP → 物理） | **A3**（坐标平面的一部分） |
| 视觉引用的**实现**（截图、比对、多尺度搜索、OCR） | **A6** |
| 截图入口接入视觉锁 | **A6** |




### 16.7 句柄与身份落地（H10 / H17，2026-12-11）

**`CdpChildTarget` 现在是身份，不只是 ID：**

```ts
interface CdpChildTarget {
  sessionId: string          // transport 需要的线缆标识，**会复用**
  targetId: string           // CDP 的 targetInfo.targetId
  generation: number         // 本连接内每次 attach 递增
  attachmentId: string       // `${targetId}#${generation}` —— 身份
  parentSessionId?: string
  type: string
}
```

**内部引入 `Scope`**：`{ key, sessionId? }`。
`key` 是身份（主帧 `''`，子帧 `attachmentId`），域记账 / 排队项 / 回包匹配**一律按 `key`**；
`sessionId` 只用于发给 transport。

**公开接口的不对称迁移（按审计 P2 的要求）：**

| 接口 | `target` 参数 |
| --- | --- |
| 既有四个（`getFrameTree` / `watchPage`） | 仍收裸 `sessionId`，**不得再扩展** |
| 新增（`send` / `acquireDomain` / `releaseDomain` / `withDomain`） | **只收句柄**；过期或跨连接句柄 → `target-detached` |

**H17 的修复是结构性的，不是加个 if：**

| 旧 | 新 |
| --- | --- |
| 域记账键 = 裸 `sessionId` | 键 = `attachmentId` |
| `pending.target` = 裸 `sessionId` | `pending.key` = `attachmentId` |
| `disable` 失败判据 `children.has(sessionId)` | 判据 `children.get(sessionId)?.attachmentId === scope.key` |

**一个诚实的发现：第一版 H17 测试是假通过。**

我先按"detach → 同 ID 重挂"写用例，反向验证（把旧判据装回去）时**测试依然全绿**——
说明那条用例根本没走到这个判据。原因：有 `detachedFromTarget` 时 `dropChild` 会清掉记账，
`disable` 根本不会被调用。

真正能打到"被复用的 sessionId"上的只有一条路径：
**没收到 detach 事件、同一 `sessionId` 直接再次 attach**（`children` 被覆盖、旧记账残留）。
按这个场景重写后，反向验证才真的变红。

> 教训：**反向验证不通过，说明测试测的不是你以为的东西**——这和测试通过同样重要。
> 另外第一版还错在断言 `detach` 未被调用：最后一名消费者正常 close 时本来就会 detach，
> 所以改成"留一个幸存消费者，看连接是否被误伤"。

**测试**：新增 7 条（共 42 条 hub 用例）——
`children()` 返回三元组 / generation 递增 / 同 ID 新帧拒旧句柄 / close 不误发 disable 给新帧 /
pending 按身份匹配 / 既有方法仍收裸 ID / H17 可达路径。


## 17. 观察脚本落地：isolated world 的真实边界（2026-12-11）

### 17.1 一个必须先纠正的平台事实

E2 裁定"用 `executeJavaScriptInIsolatedWorld` 在隔离世界跑观察脚本"时，假设它挂在 `WebFrameMain` 上。
**实测不成立**（`tests/smoke/a3-observation.test.cjs`）：

```
electronApplication.evaluate: TypeError: target.mainFrame.executeJavaScriptInIsolatedWorld is not a function
```

查 Electron 类型定义，该方法只出现**两处**：

| 所属 | 位置 | 主进程可用 |
| --- | --- | --- |
| `WebContents` | `electron.d.ts` | ✅ 但**只作用于主帧** |
| `WebFrame`（渲染侧 `webFrame`） | 同上 | ❌ 主进程拿不到 |
| `WebFrameMain` | — | **没有这个方法** |

⇒ **主进程目前只能对主帧做隔离世界执行。** 子帧这条路暂时是空的。

### 17.2 子帧的三个候选（待裁决，不在本版实现）

| 方案 | 做法 | 代价 |
| --- | --- | --- |
| **A** 子帧退回 main world | `webFrameMain.executeJavaScript`（**有**这个方法） | 放弃隔离：页面可观测、可篡改 `getBoundingClientRect` |
| **B** preload 桥 | 项目已开 `nodeIntegrationInSubFrames`，preload 在子帧里能拿到渲染侧 `webFrame`，经 IPC 回主进程 | 要给 preload 增加一条**可执行任意固定脚本**的通道，安全面变大 |
| **C** CDP 隔离世界 | `Page.createIsolatedWorld` + `Runtime.evaluate(contextId)` | **违反 H11**（`Runtime.*` 已禁），等于把第四条执行通道开回去 |

**倾向**：A 用于"只读几何"（危害有限，且身份不来自脚本，H24 已经兜住），
B 只在确实需要抗页面篡改时启用。**C 不做**。

> 这条不阻塞主帧路径，但**必须记录**：`R9` 说"页面 JS 通道降级为视觉引用"，
> 而现在的现实是——**子帧连降级路径都还没定**。

### 17.3 实测数据：分片让出是"用总时间换响应性"

同一页面（2000 行、8004 个元素），全部在**同一个 isolated world** 里跑，
机器人侧同时记录页面 rAF 间隔：

| 方式 | 总耗时 | 最大 rAF 间隔 |
| --- | --- | --- |
| **一次扫完** | **14–42 ms** | **8–33 ms** |
| 分片 4 ms | 263–532 ms | 5–6 ms |
| 分片 8 ms | 264–522 ms | 8–9 ms |
| 分片 20 ms | 274–486 ms | 12–21 ms |
| 分片 50 ms | 252–495 ms | 16–46 ms |

（区间来自多次运行：JIT 预热会显著影响第一次测量，同一份代码的 rAF 间隔能从 8 ms 跳到 33 ms。）

**三条结论：**

1. **几何扫描本来就便宜**：8004 元素 14–42 ms，单次阻塞 8–33 ms——**本就没超 50 ms 长任务线**。
   这与 AX 完全不同（`getFullAXTree` 758 ms / 冻结 470 ms），**不能把 AX 的结论套过来**。
2. **无条件分片是净亏**：总耗时被拉长 **10–19 倍**，换来的只是单次阻塞从 33 ms 降到 9 ms。
3. ⇒ **H9b 改为自适应**：≤12000 元素一次扫完，超过才分片。

### 17.4 顺带确认的两件事

| 事实 | 意义 |
| --- | --- |
| isolated world 能访问 DOM、能 `querySelectorAll` | 观察脚本的**全部输入**（几何、选择器、文本）都拿得到 |
| isolated world **看不到** main world 设的 `window.__pageSecret` | E2 的取舍成立：页面改不了我们的 API，也窥探不到调用 |
| 候选上限生效：300 个后提前返回、`truncated: true` | H30 的预算约束在真内核上成立 |

> 第一次测量时我把「分片（isolated world）」和「一次扫完（main world）」对比，
> 得出"分片更慢"的结论却归因错了。**公平对照必须同 world**——这是本轮第二个
> "测量装置影响结论"的例子（第一次是 AX 的 `fetchRelatives` 默认值）。


## 18. Page Map 组装落地（2026-12-11）

### 18.1 三个新模块，各有分工

| 模块 | 职责 | 能否脱离 Electron 单测 |
| --- | --- | --- |
| `cdp-observation-scripts.ts` | 页面内脚本：单一模板 + 闭集查询 + JSON 原语校验 | ✅（含沙箱内真执行生成的源码） |
| `cdp-page-map.ts` | 纯计算：探测点规划（H26）、去重（H28）、确定性排序、紧凑 DSL | ✅ |
| `cdp-observe.ts` | 编排：脚本 → 探测 → CDP → 回退 AX | ✅（注入假的 `runScript` + 假 `port`） |

三层都不 import electron，所以整条观察链路可以在 0.3–0.5 s 内验完，不必起内核。

### 18.2 分工的关键：候选 ≠ 目标

这是 Page Map 最容易被写错的地方，也是 H28 的来源：

```
脚本产出 7 个候选（按钮内的 span/b/i）
  → 逐个探测点做命中测试 → 命中项各不相同
  → 每个命中项沿 AX 祖先链回到**同一个** button
  → 去重后只有 1 条目标，collapsedFrom = 7
```

实测折叠比 **0.143**（7 → 1）。不去重的话，地图会被"同一个按钮的 7 条记录"灌满。

### 18.3 探测点的三个细节

| 细节 | 为什么 |
| --- | --- |
| 取 `intersection(候选, 可见区)` 的**中心** | 元素部分出视口时，自己的中心可能已在视口外——实测那样 `getNodeForLocation` 返回 `No node found` |
| 按 `visualViewport` 偏移校正 | pinch 缩放/视觉视口偏移时不可省，否则整批探测点整体偏移 |
| 坐标取整 | `getNodeForLocation` 只吃整数（±0.5 px 量化） |

### 18.4 四类丢弃分开计数（不得合并）

| 计数 | 含义 | 消费方该做什么 |
| --- | --- | --- |
| `notRendered` | rect 零面积（`display:none` / 0×0） | 无可操作对象 |
| `outOfViewport` | 交集为空 | 先滚动 |
| `probeFailed` | 交集非空但命中不到 | 重观察 |
| `axTruncated` | AX 链未到根，**不可判** | 重观察（不得当成 non-interactive） |

把它们合并成 `not-found` 会让上层无法决定"该重观察还是该滚动"——这正是 H26 要分三份的理由。

### 18.5 顺带补上的一个漏洞

审计要求的 H19「方法参数由路由强制」之前只写了函数、**没接进路由**。
本次接上：`command()` 在分类之后调用 `checkParams`，不通过抛 **`invalid-params`**
（`Failure` 联合新增该码）。当前强制项：

- `Accessibility.getPartialAXTree` 必须 `fetchRelatives: true`（H25）
- `DOM.describeNode.depth ≤ 1`
- `DOM.getDocument.depth ≤ 2`
- `DOM.pushNodesByBackendIdsToFrontend` 单次 ≤ 64 个

> 这条接上之前，调用方完全可以"忘了传 fetchRelatives"，于是拿到一条没有祖先的链，
> 再把**文本节点当成目标**——不会报错，只会静默取错目标。

### 18.6 测试

| 层 | 条数 |
| --- | --- |
| `cdp-observation-scripts` | 14 |
| `cdp-page-map` | 18 |
| `cdp-observe` | 10 |
| `cdp-ax-target` | 13 |
| 合计（A3 观察链路） | **55**，全部脱离 Electron |

`cdp-observe` 的用例盯的是**接线**而不是算法：`fetchRelatives:true` 有没有传、
子帧的 `target` 有没有透传到每一次 CDP 调用、命中测试抛错会不会把整轮观察带崩。

## 19. 端到端跑通（2026-12-11）

### 19.1 第一次在真内核上跑完整条链路

`tests/smoke/a3-page-map.test.cjs` 走完整路径：

```
地址栏导航 → __baoObservePageMap(tabId)
  → 页面脚本（isolated world 主帧）出 12 个候选
  → 探测点（交集中心 + 视口校正）
  → DOM.getNodeForLocation → backendNodeId
  → Accessibility.getPartialAXTree(fetchRelatives:true) → 祖先链
  → 最近交互型祖先 → 按目标去重 → **4 个目标** → DSL
```

**实测数值**（本机，fixture 页面 7 个元素）：

| 项 | 值 |
| --- | --- |
| 候选 / 探测 / 目标 | 12 / 12 / **4** |
| 脚本耗时 | 5.9 ms |
| 探测耗时 | 18.5 ms（12 次探测 ≈ 1.5 ms/次） |
| 单次 CDP 最大耗时 | **3.25 ms** |
| DSL | 314 字节 / 4 行（≈79 字节/行） |
| 丢弃 | notRendered 0 / outOfViewport 0 / probeFailed 0 / axTruncated 0 |

12 → 4 的折叠正是 H28 在真内核上生效：带内联子元素的按钮内部的 span/b 都归到了同一个按钮。

### 19.2 两个坑（都不是算法问题）

| 坑 | 现象 | 原因 |
| --- | --- | --- |
| **直接 `loadURL` 绕过标签绑定** | `CdpHubError: unavailable` | `resolveCdpPage` 依赖应用自己的标签/视图绑定；直接改视图的 URL 后它拿不到内容。**必须走地址栏导航** |
| **`notRendered` 恒为 0** | 断言失败 | 观察脚本**自带零面积预过滤**，零面积元素根本不会成为候选。`planProbes` 保留该分类是为了覆盖"扫描到探测之间变成零面积"的竞态和将来的非脚本候选源 |

> 第二条已写进 smoke 断言，把这个事实钉住——否则以后会误以为预过滤把东西弄丢了。

### 19.3 D5 预算的第一批真实数据

之前 D5 的"候选 300 / 目标上限"是估的。现在的口径是：

- 一个 7 元素的 fixture 页面：**12 候选 / 4 目标**；
- 探测成本 **≈1.5 ms/候选**（12 个 18.5 ms）；
- 按 300 候选推算：**≈450 ms**，比早期估的 150 ms 高——因为当时没算上 `fetchRelatives:true` 和逐次 IPC。

⇒ **300 的上限可能偏高**。真实站点（4399 的视口∩可交互是 345）会顶到上限。
建议下一步在真实站点上测一次，再定这个数（现在有工具了）。

## 20. 真实站点数据与 D5 预算校准（2026-12-11）

### 20.1 采集方式

`app/.tmp/a3-real/run.cjs`（不参与 CI）：起应用 → 地址栏导航 → `__baoObservePageMap(tabId)`
→ 记录候选/目标/折叠/耗时/DSL 体积/丢弃分布。

> **必须先 `node scripts/build.cjs`**：直接跑脚本不会触发重建，
> 第一次就因此拿到了一份旧构建产物的数据（DSL 还是浮点、RootWebArea 还在）。

### 20.2 实测（本机，1280×800 视口附近）

| 站点 | 候选 | 撞上限 | 目标 | 折叠 | 探测 ms | ms/候选 | DSL 字节 | 字节/目标 | root 丢弃 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 4399 小游戏 | 300 | **是** | 140 | 139 | 832 | 2.77 | 5,270 | 37.6 | 21 |
| 163 新闻 | 183 | 否 | 55 | 80 | 510 | 2.79 | 2,432 | 44.2 | 48 |
| MDN | 157 | 否 | 23 | 115 | 241 | 1.54 | 886 | 38.5 | 18 |
| 百度 | 168 | 否 | 35 | 49 | 386 | 2.29 | 1,701 | 48.6 | 84 |

脚本耗时 7.5–15 ms；单次 CDP 调用最大 **14–85 ms**（复杂页面上的 `getPartialAXTree`）。

### 20.3 三条结论

**① 视口预过滤必须放在脚本里（已改）**

改造前 163/MDN 的候选里有 **127/143 个根本不在视口内**，占了候选上限却零产出。
现在脚本按布局视口先裁一遍，`outOfViewport` 全部归零，上限真正用在了"能探测的东西"上。

**② 300 的上限是合适的，但要接受最坏 ~800 ms**

300 候选 × 2.8 ms ≈ 840 ms。这是**一次观察**的成本，不是每个动作的成本。
若放宽到 600，约 1.6 s——不建议。

**③ 真正的浪费在"命中落到根"**

百度 168 个候选里有 **84 个（50%）** 命中后走到 `RootWebArea`，即点在空白/非元素区域。
163 是 48、4399 是 21、MDN 是 18。

⇒ **下一步的优化方向不是"扫更多"，而是"少扫空"**：脚本可先按"看起来可交互"的标签
（`a` / `button` / `input` / `select` / `textarea` / `[role]` / `[tabindex]` / `[onclick]`）优先出候选，
额度没用完再补普通元素。但要注意 H27 的假阴性——用 `div` ++ 事件监听做的按钮认不出来，
所以**不能只扫这些标签**，只能作为**优先级**。

### 20.4 DSL 体积

**37.6–48.6 字节/目标**，与设计目标（30–40）基本吻合。
坐标取整后单条省下 10–15 字节（`1084.666748046875` → `1085`）。

对比原始 `AXNode` JSON 的 173 KB（4399 的 345 目标），**紧凑 DSL 是它的 3%**。

## 21. 业界调研：别人怎么处理"页面元素太多"（2026-12-11）

起因是 4399 撞上 300 候选上限。实测发现真正的问题不是"上限太小"，而是**采样顺序**
（同样 300 名额，DOM 顺序出 139 个目标，可交互优先出 284 个）。
调研了几家成熟实现的思路，结论对我们有直接影响。

### 21.1 四家做法对照

| 实现 | 候选来源 | 遮挡判定 | 预算口径 |
| --- | --- | --- | --- |
| **browser-use** | **一次 `DOMSnapshot.captureSnapshot({includePaintOrder})`**，配 DOM 树 + AX 树 + JS 探针（iframe 滚动、点击监听器）合并 | **离线几何**：按绘制次序从高到低累积遮挡矩形，被压的标 `ignored_by_paint_order` 且**不分配编号** | `max_clickable_elements_length` = **40000 字符**（不是元素数） |
| **mcp-snapshot-filter** | 在 MCP 输出上做后处理 | 不处理 | 同类兄弟折叠为 `[47 more StaticText]`；`navigation`/`banner`/`menu` 子树折成摘要 `[navigation: 21 items, 9 links]`。实测 29.5→22.8 KB（23%）、38.5→17.3 KB（55%） |
| **camoufox-reverse-mcp** | AX 树 | 不处理 | `max_nodes` 1–5000、深度 ≤16、字符串 ≤2000，**截断必须显式** |
| **openclaw（浏览器角色快照）** | Playwright / Chrome MCP | 不处理 | **UTF-16 字符预算，按整行边界切**；返回的 refs 与统计**只从最终文本推导** |

### 21.2 最重要的一条：browser-use 不做逐候选命中测试

> 引自对其 `serializer.py` / `paint_order.py` 的代码梳理：
> 它"不靠给每个候选元素做一次浏览器端命中测试来解决遮挡——它只发一次
> `DOMSnapshot.captureSnapshot`，然后在 Python 侧用几何算法离线判断"。

对照我们现在的做法：

| | 调用次数 | 实测耗时（4399，300 候选） |
| --- | --- | --- |
| **我们（现状）** | 300 × (`getNodeForLocation` + `getPartialAXTree`) + 140 × `getContentQuads` | **832 ms** |
| **browser-use 形态** | 1 × `DOMSnapshot` + N × AX（N = 交互节点数） | 4399 的 `DOMSnapshot` 实测 **73 ms / 670 KB**；255 个交互节点 × 0.33 ms ≈ 84 ms ⇒ **约 160 ms** |

`DOMSnapshot` 还**直接带 `backendNodeId`**，所以"探测 → 命中测试 → 祖先回溯"这条链
在多数情况下可以整体省掉。遮挡也不必靠命中测试，而用绘制次序离线算。

### 21.3 但 `DOMSnapshot` 有已知硬伤（H20 的由来）

| 场景 | 实测 |
| --- | --- |
| 4399（首屏 300 候选） | 73 ms / 670 KB ✅ |
| 2000 行列表页 | **703.6 ms / 6784 KB**，`depth` 限不住宽树 |

所以它不能无条件放回在线路径。**可能的形态**：按元素数自适应——
与 H9b 的分片阈值同一思路，页面规模小就用快照、规模大就退回逐候选探测。

### 21.4 可以直接吸收的四点

| # | 做法 | 对应到我们 |
| --- | --- | --- |
| **A1** | 候选按"可交互优先"分两段出，而不是纯 DOM 顺序 | 实测 139 → 284 目标（同 300 名额）。这是本轮的原始问题 |
| **A2** | 遮挡用**绘制次序离线判定**，被压的不分配编号 | 我们目前靠命中测试间接得到（点在哪就命中谁），代价高且判不出"被压但没被点到" |
| **A3** | 预算用**字符数**而非元素数 | 我们按 300 个候选算。换成"DSL 不超过 N 字符"更贴近真实约束（喂给模型的是文本） |
| **A4** | 截断必须**显式**，且 refs/统计只从最终输出推导 | openclaw 踩过的坑：在展开 URL 之前截断、却保留了已删条目的 ref，导致模型拿到指向不存在元素的编号 |

### 21.5 我们的相对优势

| 项 | 数值 |
| --- | --- |
| 紧凑 DSL | **37.6–48.6 字节/目标** |
| 业界基准（snapshot 拟合） | 约 **100 字节/交互元素** |

⇒ 我们的 DSL 比典型快照表示**密约一倍**。这部分不用改。

### 21.6 建议的下一步（按性价比排序）

1. **A1（可交互优先）** —— 改动小、收益已被实测证明（目标数翻倍），先做；
2. **A4（截断显式 + refs 一致）** —— 纯正确性问题，成本低；
3. **A3（字符预算）** —— 需要先定"一次 Page Map 允许多少字符"，属产品参数；
4. **A2（绘制次序判遮挡）** —— 收益最大但要接 `DOMSnapshot`，得先解决 21.3 的规模问题，
   建议等前三条落地、并在真实站点复测后再评估。

> **不采纳**：mcp-snapshot-filter 的"同类兄弟折叠"。那是为**阅读**服务的压缩，
> 会丢掉"第 47 个静态文本"这类信息；而 Page Map 是**动作面板**，丢掉一个可点元素就等于
> Agent 看不见它。我们的去重是按目标身份折叠（H28），不丢元素，语义不同。

## 22. 逐项对比：browser-use 更优秀吗（2026-12-11）

结论先说：**它的观察层更优，但它的地址层不存在。** 我们的 A3 恰恰是在补后者。
所以正确做法是**取它的观察方式、保留我们的模型与精确通道**，而不是整体换掉。

### 22.1 browser-use 的完整做法（含它自己写明的代价）

一次性 `DOMSnapshot.captureSnapshot({ computedStyles: [10 项白名单], includePaintOrder, includeDOMRects })`
→ 主进程侧建 `backendNodeId → 快照节点` 查找表 → 简化树 → `PaintOrderRemover`
（按绘制次序从高到低累积矩形并集，整块被覆盖者标 `ignored_by_paint_order`，**不分配编号**）
→ 去多余父节点 → 边界框过滤 → 分配交互编号 → 序列化成扁平文本。

**它明确放弃的东西：**

| 放弃项 | 原文要点 |
| --- | --- |
| 精确性 | "真正准确的做法是对每个候选元素做命中测试……代价很高"。矩形并集是**纯几何近似** |
| 形状 | 圆角、`clip-path`、旋转、非矩形裁剪**都判不了**（只算轴对齐矩形） |
| 层叠上下文 | 只信 `paint_order` 整数，`z-index` / `stacking_contexts` 读了但**没用** |
| 重页面 | `_MAX_RECTS = 5000`，到顶后 `add()` **静默返回 False**，遮挡过滤**悄悄变弱，不报错不打日志** |
| 透明度阈值 | 注释写 0.95、代码是 0.8，作者自注 `this is highly vibes based number`；`includeBlendedBackgroundColors: false` 导致只有元素自己声明的背景色 → **半透明遮罩会被当成实心遮挡物** |
| `pointer-events` | 取了样式但 `calculate_paint_order()` 里**没读** |
| 坐标单位 | `bounds` 除以了 DPR，`clientRects` / `scrollRects` **没除**（同一个函数里的不一致） |

它还提到一处性能史：`isClickable` 是"稀有布尔"索引列表，`index in list` 是 O(n)，
改成 `set` 后 **20k 元素从 5,925 ms 降到 2 ms**。

### 22.2 硬碰硬对比

| 维度 | browser-use | **我们（A3 现状）** | 谁更好 |
| --- | --- | --- | --- |
| 观察耗时 | 35–82 ms + N×AX | 125–832 ms | **它** |
| 覆盖 | 全部 `isClickable`（4399 上 1,618 个） | 300 候选封顶，4399 只出 140 目标 | **它** |
| 遮挡判定 | 几何近似，有静默退化 | **浏览器权威命中测试**（点在哪最顶层是谁） | **我们** |
| 圆角/裁剪/旋转 | 判不了 | 命中测试天然正确 | **我们** |
| 失败可见性 | 静默降级（`_MAX_RECTS`） | 四类丢弃分开计数 + `warnings` | **我们** |
| **地址模型** | **没有**。索引只在当前快照内有效，导航/重渲染即失效，只能重新 `state` | `TargetRef`（一次性句柄）+ `DurableTargetSpec`（可序列化配方）+ 三查 + 六类失效码 + 确定化 | **我们** |
| 坐标平面 | 文档坐标 `bounds`（遮挡判定与滚动无关） | 七空间 + `DIP = CSS × zoom` / `物理 = CSS × DPR` 换算链 | **我们** |
| 有效性判定 | 无 | 空间容差 `T_geom` / 点容差 `T_point` / 视觉相似度 0.70 | **我们** |

### 22.3 判断

**它的观察层确实更优**：一次快照 35–82 ms，覆盖 1,618 个可点元素，我们 281 ms 只出 140 个目标。
这一点该学。

**但它没有 A3 要建的东西。** browser-use 的模型本质是
"每步重新 state，索引即用即弃"——它不需要地址模型，因为它每步都重来。
而 A3 的立项前提是"可查询、可转换、可追踪变化、可判断有效性"，
这正是它缺的那一层。拿它的方案替换 A3，等于把地址模型换成一个快照。

**它的两处做法我们不该学：**

| 不该学 | 理由 |
| --- | --- |
| `_MAX_RECTS` 静默退化 | 我们的规矩是"失效必须带可区分的原因码"（R7）。**宁可报"判定降级"，不可悄悄变松** |
| "vibes based" 的 0.8 / 0.95 阈值 + 半透明遮罩误判 | 我们的阈值都有实测依据（相似度 0.70、MAD ≥ 1、`0.5/zoom` 取整容差） |

### 22.4 建议的形态：取它的候选生成，保留我们的精确通道

```
① 一次 DOMSnapshot（35–82 ms）          ← 学 browser-use
   → isClickable + 视口过滤（离线）
   → paintOrder 判遮挡（离线，**到顶要显式报降级**，不学它的静默）
② 只对存活节点取 AX（≈0.33 ms/个）      ← 保留
③ 命中测试**按需**调用，不再逐候选       ← 保留能力，改变调用时机
   （写操作前、或地址命中校验时用——那时才是"精确性值钱"的时刻）
④ 地址模型、坐标平面、失效码             ← 我们的，不动
```

**为什么这样最合理**：browser-use 放弃命中测试是因为它每步都要全量观察，精确性摊不起。
而 A3 的观察是**低频**的（导航 / Page Map 刷新），命中测试是**高频校验**用的——
两件事的频率不一样，所以可以对前者用便宜的近似、对后者用权威判定。

### 22.5 待验证（不能只靠调研下结论）

| # | 待测 | 为什么 |
| --- | --- | --- |
| V1 | `isClickable` 在我们目标站点上的准确性 | 它可能比我们的 role 闭集更准（Chrome 内部判定），也可能更宽/更窄。**必须在 4399/163/MDN 上人工抽查一批** |
| V2 | 走快照后的端到端耗时与内存 | 2000 行页面 1,178 KB 单次 IPC，解析成本没量过 |
| V3 | `paintOrder` 判遮挡 vs 命中测试判遮挡的一致率 | 我们的命中测试可以当**基准**，量出它几何近似的误差率——这个数据别人没有 |
| V4 | 4399 上 1,618 个 isClickable 里有多少真在视口内 | 决定 AX 调用量（现估 ~300） |

> **V3 值得特别做**：我们有权威的命中测试，可以给 browser-use 的几何近似算误差率。
> 这是把"调研"变成"我们的实测数据"的最短路径。

## 23. V3 结果：`paintOrder` 遮挡判定——未验证，且优先级下调（2026-12-11）

### 23.1 本轮实测确认的六条事实

| # | 事实 | 依据 |
| --- | --- | --- |
| 1 | **`layout.bounds` 是设备像素**，必须除以 `devicePixelRatio` 才是 CSS px | 根节点 `[0,0,1650,1023]`，视口 `1100×682`，`1650/1.5=1100`、`1023/1.5=682` 精确对上（本机 dpr=1.5） |
| 2 | `computedStyles` 是**必填参数**，不给直接 `command-failed` | 变异测试（同一页面换参数） |
| 3 | `layout.styles[i]` 是**按 `computedStyles` 参数顺序排列的字符串索引**，`snap.strings[idx]` 取到的是**值**，不是 `"name:value"` | 打印原始字符串确认：`strings[7]="rgba(0, 0, 0, 0)"`、`strings[8]="1"` |
| 4 | `isClickable` 的数量与在视口内的数量 | 4399: 1619 / **258**；163: 1723 / 74；MDN: 195 / 13 |
| 5 | 快照成本（`computedStyles` + `paintOrder`） | 4399 42–93 ms / 588 KB；163 69 ms / 849 KB；MDN 13–26 ms / 205 KB |
| 6 | **三张真实站点上，视口内可点元素里没有一个真的被遮挡** | 命中测试（权威判定）扫了 247 个样本，0 例遮挡 |

### 23.2 没做到的，以及为什么

**受控 fixture 的混淆矩阵没跑通。** 卡在 `DOMSnapshot` 的 `attributes` 与节点索引对不上：
按节点索引取属性时拿到的 `id` 全是 `undefined`（连本该有 `id="a"` 的行 div 也取不到），
导致六个按钮的 `backendNodeId` 一个都没定位到。

最后打印出的"一致 0 / 不一致 6"**是无效输出，不得作为结论引用**。

要修得先搞清 `attributes` 在快照里的真实索引方式（它可能不是按节点索引对齐的），
本轮没在合理代价内解决。

### 23.3 ~~结论：A2 可以不做~~（**已撤回，见 §24**）

第 6 条事实实际上回答了 V3 的**实用问题**：

> 在真实站点上，几何遮挡近似**买不到任何东西**——因为我们自己的命中测试显示
> 视口内的可点元素根本没有被遮挡的。

| 问题 | 答案 |
| --- | --- |
| browser-use 的快照方式更快吗 | **是**，三张页面全赢（35–93 ms vs 125–832 ms） |
| 覆盖更好吗 | **是**，4399 视口内 258 个可点 vs 我们从 300 候选只出 140 个目标 |
| 它的几何遮挡判得准吗 | **未验证**；且真实站点上没有遮挡案例可供验证 |
| 该做 A2 吗 | ~~不做~~ → **待定**。原文的"不做"建立在"真实站点无遮挡"上，而那个测量是**静态**的，见 §24 |

**为什么 browser-use 要做而我们可以不做**：它**没有命中测试可用**（每步全量观察，
精确性摊不起），只能用几何近似兜。我们的命中测试是现成的、权威的，
且只在写操作前这类低频时刻才需要——不需要提前用近似去猜。

**若将来真的遇到遮挡问题**（出现"点了没反应"的实测案例），正确的顺序是：
先用命中测试定位具体元素，再决定要不要引入绘制次序——而不是先把近似建起来。

### 23.4 净改动

| 项 | 变化 |
| --- | --- |
| **A1 候选生成改用快照** | **采纳**。§22.4 ①：一次 `DOMSnapshot` + `isClickable` + 视口过滤，替代"扫全部元素再截断 300" |
| A2 绘制次序判遮挡 | **不采纳**（本节） |
| A3 字符预算 | 保留待议 |
| A4 截断显式 + refs 一致 | **采纳**（纯正确性问题） |
| H20「`DOMSnapshot` 移出在线观察路径」 | **需撤回**：那条的依据（703 ms / 6784 KB）是**昂贵参数**造成的，正常参数下是 82–93 ms / 0.6–1.2 MB |



## 24. 结论撤回：遮挡是"形变之后"才出现的（2026-12-11）

### 24.1 被指出的方法错误

用户指出：**"没有被遮挡，是不是因为你测试的窗口从未发生形变？这个是用来面对形变的吧？"**

这是对的，而且是个硬伤。上一轮的测量序列是：

```
导航 → sleep 3500ms → 取快照 → 命中测试
```

页面的**静止状态**。而遮挡恰恰来自形变之后：

| 形变来源 | 例子 |
| --- | --- |
| 加载后插入 | cookie 横幅、公告条 |
| 交互触发 | modal、下拉菜单、tooltip |
| 滚动触发 | sticky 头部、吸底工具栏 |
| 异步 | 骨架屏 → 内容替换 |

我一次都没触发。所以"真实站点上没有遮挡案例"只能说**在那三张页面的静止状态下没有**，
不能推广成"遮挡不重要"。§23 的"A2 不做"因此**撤回**。

### 24.2 受控 fixture 重做后的结果

上一轮 fixture 也没跑通（`DOMSnapshot.attributes` 与节点索引对不上，六个按钮一个没定位到）。
这次改用**标签名 + 纵向顺序**定位按钮，绕开 attributes。

**静态六种情形：6/6 与命中测试一致**

| 行 | 情形 | 真值（命中测试） | 预测（paintOrder 几何） | 一致 |
| --- | --- | --- | --- | --- |
| a | 无遮挡 | 可见 | 可见 | ✅ |
| b | 不透明遮罩 | 被遮 | 被遮 | ✅ |
| c | **50% 半透明遮罩** | 被遮 | 被遮 | ✅ |
| d | **圆角遮罩** | 被遮 | 被遮 | ✅ |
| e | `pointer-events:none` 透明层 | 可见 | 可见 | ✅ |
| f | 部分覆盖（中心仍在覆盖内） | 被遮 | 被遮 | ✅ |

> 注意 c 与 d：这两个正是 browser-use 文档里自认可能失手的场景
> （半透明遮罩、"vibes based"的透明度阈值；只算轴对齐矩形、判不了圆角）。
> **在我们的构造下它都判对了。** 原因是：`rgba(0,0,0,0.5)` 的字符串不等于
> `'rgba(0, 0, 0, 0)'`，于是被当成实心遮挡物——这一次"过粗的判定"恰好给出了正确答案；
> 而圆角遮罩覆盖的是按钮**中心**，几何上覆盖成立，实际也确实点不到。

**滚动后的 sticky 场景：预测正确**

把页面滚到 `#g` 位于视口顶部、被 60px 的 sticky 头部压住：

```
#6 @(100,35)  预测=被遮 ✅（命中测试此处报错，真值不可判）
```

### 24.3 顺带发现：命中测试本身会把"被遮"报成错误

sticky 头部压住的那个点，`DOM.getNodeForLocation` 返回的是 **`command-failed`（CDP 报错）**，
而不是"命中到 sticky 元素"。也就是说：

> **命中测试并不总能区分"这个点被别的元素挡住"和"这个点上什么都没有"。**

这对 H26 的三分法有直接影响：`probe-failed` 与"被遮挡"在命中测试这一侧**可能长得一样**。
若要区分，只能靠绘制次序或 `elementsFromPoint` 这类多候选接口——**这反而是 A2 的一个理由**。

### 24.4 修正后的判断

| 项 | 原判断 | 修正后 |
| --- | --- | --- |
| 真实站点是否有遮挡 | "没有" | **只在静止状态下没有**；形变后未测 |
| paintOrder 近似的准确性 | "未验证" | **构造场景 7/7 与命中测试一致**（含它自认会失手的半透明与圆角） |
| A2 该不该做 | 不做 | **待定**。需要按"形变场景"重新测真实站点（触发 cookie 横幅 / 打开 modal / 滚动看 sticky） |
| 命中测试能否替代它 | 能 | **不能完全替代**：被遮挡的点上它可能直接报错，无法与"空点"区分 |

### 24.5 下一步（若要继续）

1. 在 4399 / 163 上**主动触发形变**（等 cookie 横幅、点开登录弹窗、滚动让 sticky 头部压住内容），
   再跑同样的对比；
2. 用 `document.elementsFromPoint()`（页面侧，能返回整摞元素）作为**第二基准**，
   补上命中测试报错那些点的真值；
3. 有了这两个基准，才能回答"paintOrder 几何近似到底够不够用"。

## 25. V3 最终结果：形变确实让几何近似明显变差（2026-12-11）

### 25.1 方法

真实站点 × 两种状态（**静止** / **滚动 700px 后**），
用 `document.elementsFromPoint` 作第二基准确立真值：

```
在采样点取整摞元素 → 在栈里按视口 rect 找到"自己"
→ 若自己在栈里、且它上面的元素**都是自己的子孙** ⇒ 可见
   （点在自己内部更深的孩子上，是正常命中，不是被遮挡）
→ 否则 ⇒ 被遮挡
```

这个真值定义本身也修了两轮错：

| 错误 | 现象 | 修正 |
| --- | --- | --- |
| 只比"最上层是不是我" | 全站 80% 报"漏判" | 最上层通常是自己的**子孙**（`A` 里的 `EM`、`DIV` 里的 `P`）——这正是 H27 记录过的同一个坑 |
| 坐标空间混用 | 滚动阶段 100% 不一致 | `getBoundingClientRect` 是视口坐标，快照 `bounds` 是文档坐标，滚动后必须换算 |

### 25.2 结果

| 站点 / 状态 | 都可见 | 都遮挡 | **误杀** | **漏判** | 不可判 | **不一致率** |
| --- | --- | --- | --- | --- | --- | --- |
| 4399 静止 | 115 | 0 | **0** | 4 | 1 | **3.4%** |
| 4399 **滚动后** | 88 | 0 | **0** | 13 | 1 | **12.9%** |
| 163 静止 | 70 | 2 | **0** | 1 | 0 | **1.4%** |
| 163 **滚动后** | 49 | 4 | **0** | 6 | 2 | **10.2%** |
| MDN 静止 | 10 | 0 | **0** | 0 | 0 | **0%** |
| MDN **滚动后** | 15 | 0 | **0** | 0 | 0 | **0%** |

### 25.3 三条结论

**① 用户的判断成立：形变确实让它变差**

滚动后不一致率从 **1.4–3.4%** 升到 **10.2–12.9%**，涨了 **3–7 倍**。
§23 用静止状态得出"A2 不做"确实是错的。

**② 它从不误杀（误杀 = 0，六组全部）**

几何近似**不会**把实际能点的元素判成被遮挡。这个方向是安全的——
最坏结果是"多给了几个点不到的编号"，而不是"能点的按钮凭空消失"。

**③ ~~真正的缺口可能不是遮挡，而是裁剪~~（**已被 §26 推翻**）**

漏判的样本有个共同特征：元素的 rect 部分在视口之外（例如
`ownRect = {x:798, y:-14, w:55, h:55}`，中心落在 y=13），
而 `elementsFromPoint` 在栈里找不到它。

这更像**被祖先的 `overflow` 裁剪**（或视口裁剪），而不是"被别的元素压住"。
`bounds` 只是元素的几何框，**看不见裁剪**；`paintOrder` 并集也只管谁压着谁。
**两种几何手段都判不了裁剪，只有真正的命中测试/取栈能判。**

> 这一条是**推断**，未逐个确认。要确认得对漏判样本查祖先链上的 `overflow`——
> 但若成立，A2 的价值要重新评估：它解决的是遮挡，而实测的主要误差来源可能是裁剪。

### 25.4 对 A2 的修正判断

| 项 | 结论 |
| --- | --- |
| 几何近似会误杀吗 | **不会**（0/6 组，样本 300+） |
| 会漏判吗 | **会**，滚动后 10–13% |
| 漏判的主因 | **疑似 `overflow` 裁剪**，不是遮挡（待确认） |
| A2 该做吗 | ~~优先级低于处理裁剪~~ → **应该做**（§26 实测：漏判主因就是遮挡，且只出现在形变后）|
| 命中测试能替代它吗 | 能判遮挡与裁剪，但对被遮挡点可能直接报错（§24.3） |

### 25.5 建议的下一步（若要）

1. **确认漏判主因**：对漏判样本查祖先链上的 `overflow` / `clip-path` / 视口裁剪，
   把"裁剪"与"遮挡"分开计数。这一步比实现 A2 便宜得多；
2. 若确认主因是裁剪，则在候选阶段就用命中测试或 `elementsFromPoint` 复核——
   反正只需对**存活候选**做（几十到一两百个），成本可接受；
3. A2（绘制次序判遮挡）只在"确认存在真实遮挡且量级显著"时再做。



## 26. 漏判主因：是遮挡，不是裁剪（2026-12-11）

对 §25 的漏判样本逐个查死因：在页面里按视口 rect 找回那个元素，
看它为什么不在 `elementsFromPoint` 的栈里（或为什么排在别人下面）。

分七类：`visible` / `in-stack-below-descendant`（都在栈里，正常）/
**`covered`（真遮挡：栈里被非子孙压住）** / `clipped`（祖先 `overflow` 裁剪）/
`not-found`（快照与探测之间 rect 变了）/ `invisible` / `unknown`。

### 26.1 结果

| 站点 / 状态 | 诊断数 | 在栈·正常 | 可见 | **covered** | clipped | not-found | unknown |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 4399 静止 | 120 | 22 | 93 | **0** | 3 | 2 | 0 |
| 4399 **滚动** | 102 | 72 | 16 | **8** | 1 | 0 | 5 |
| 163 静止 | 71 | 26 | 44 | **0** | 0 | 0 | 1 |
| 163 **滚动** | 55 | 35 | 13 | **3** | 3 | 0 | 1 |
| MDN 静止 | 10 | 2 | 8 | **0** | 0 | 0 | 0 |
| MDN **滚动** | 15 | 4 | 11 | **0** | 0 | 0 | 0 |

### 26.2 两条决定性事实

**① 遮挡只出现在滚动之后。** 静止状态三个站点全是 **0**；滚动后 4399 出 8 例、163 出 3 例。

这正面证实了"遮挡是**形变之后**才出现的东西"——用静止状态测遮挡，测到的是零。

**② 主因是遮挡，不是裁剪。**

| 站点 / 滚动后 | covered | clipped |
| --- | --- | --- |
| 4399 | **8** | 1 |
| 163 | **3** | 3 |

4399 明显是遮挡主导；163 两者并列。而裁剪在**静止时就已经存在**
（4399 静止 3 例），说明它是恒定的背景噪声，**不是形变带来的增量**。

⇒ **§25.3 ③ 的推断（"真正缺口是裁剪"）被推翻，已撤回。**

### 26.3 对 A2 的最终判断

**A2 应该做。** 理由：

1. 它针对的正是滚动后的**主要**漏判来源（8/14、3/7）；
2. 静止状态下它没有额外开销的必要——遮挡为 0；
3. 它**从不误杀**（§25.2：六组全 0），方向安全。

**什么时候做**：观察本身是低频的（导航 / Page Map 刷新）。若一次观察里没有滚动或动态插入，
`paintOrder` 判遮挡的收益为零；因此**不需要无条件开启**，
但**需要在"页面已滚动或被动态内容覆盖"时能开启**。

### 26.4 仍未解释的部分

| 现象 | 说明 |
| --- | --- |
| 4399 滚动 `unknown` 5 例 | 七类原因都不是：既不在栈里，也没有裁剪/不可见/pointer-events。**未查清**，可能是快照与探测之间的异步更新 |
| 4399 静止 `not-found` 2 例 | 按 rect 找不到元素，说明两帧之间布局变了（懒加载/动画） |
| `in-stack-below-descendant` 占比高 | 这是**正常**：点在自己更深的孩子上。第一版把这当成"漏判"，得出 80–100% 的假不一致率 |

> 这一轮的价值有一半在"否定了我自己的推断"：§25 我推断主因是裁剪，
> 实测是遮挡。**推断与实测不符时，改的是推断。**

## 27. A1 落地：候选改用快照（2026-12-11）

### 27.1 做了什么

新增 `cdp-snapshot-candidates.ts`（纯逻辑，不 import electron）：
从一次 `DOMSnapshot.captureSnapshot` 里按 `isClickable` 取候选，
过滤视口、零面积、铺满视口的容器，排序确定化，限额截断。

`cdp-observe.ts` 的候选来源从"页面脚本扫全部元素"改为**快照优先 + 脚本补足**。

### 27.2 为什么是并集，不是纯快照

先按纯快照跑了一轮，发现一个**退步**：MDN 目标从 23 掉到 11、百度从 35 掉到 25。

随即做了一次召回核对（页面侧 `a[href]/button/input/[role]/[tabindex]` vs 快照 `isClickable`）：

| 站点 | 页面侧可交互（视口内） | 快照 `isClickable`（视口内） |
| --- | --- | --- |
| 4399 | 255 | **260** |
| 163 | 56 | **76** |
| MDN | 15 | 14（差异来自整数比对，未留 1px 容差） |
| 百度 | 32 | **47** |

⇒ `isClickable` 的召回**比我们自己匹配的还宽**。但它**也会漏**：

> 那些"容器元素"探测后会解析到某个可交互祖先，而那个祖先未必被标 `isClickable`。
> MDN 丢掉的 12 个目标就是这么丢的。

所以取**并集**：快照优先（一次 RPC 覆盖绝大多数），配额没满时用脚本按 rect 去重补齐。

### 27.3 实测对比（同一批站点，同一台机器）

| 站点 | 纯脚本（改前） | 纯快照 | **并集（最终）** |
| --- | --- | --- | --- |
| 4399 | 300候选 / **140目标** / 832 ms | 258 / 247 / 642 ms | 300 / **247** / **627 ms** |
| 163 | 183 / 55 / 510 ms | 74 / 54 / 226 ms | 205 / **57** / **325 ms** |
| MDN | 157 / 23 / 241 ms | 13 / 11 / 38 ms | 149 / **25** / **197 ms** |
| 百度 | 168 / 35 / 386 ms | 34 / 25 / 67 ms | 153 / 27 / 240 ms |

**净收益**：4399 的目标数近乎翻倍（140 → 247），三站探测耗时下降 25–55%。
百度从 35 掉到 27 属**运行间波动**（页面内容每次不同），不是结构性退步——
它仍然是"快照 + 脚本补足"的并集，覆盖范围不会比纯脚本小。

### 27.4 顺带确认的三条换算（都写进模块注释）

| 事实 | 依据 |
| --- | --- |
| `bounds` 是**设备像素**，要除以 `devicePixelRatio` | 根节点 `[0,0,1650,1023]`，视口 `1100×682`，dpr=1.5 |
| `computedStyles` 是**必填**，不给即 `command-failed` | 变异测试 |
| `layout.styles[i]` 是**按参数顺序**的值索引，不是 `"name:value"` | 打印原始字符串确认 |

### 27.5 未做的事

| 项 | 说明 |
| --- | --- |
| 没用候选里的 `backendNodeId` | 快照已经给出身份，理论上可**跳过命中测试**直接取 AX。本轮保持原链路不变（更小的改动面），留作下一步 |
| 未开 `paintOrder` | A2 需要它；当前 `computedStyles: []`、`includePaintOrder: false`，快照 42–93 ms / 0.2–0.85 MB |

## 28. 用快照身份跳过命中测试：做了，但不是我想的那样（2026-12-11）

### 28.1 做了什么

`observePageMap` 增加 `mode: 'probe' | 'snapshot'`：

| 模式 | 命中测试 | 目标几何 | 遮挡判定 |
| --- | --- | --- | --- |
| `probe`（**默认**） | 每个候选一次 `getNodeForLocation` | 每个目标一次 `getContentQuads` | **有**（被遮 → 命中到覆盖物） |
| `snapshot` | 跳过，直接用候选的 `backendNodeId` | 从同一份快照的 `backendNodeId → rect` 查 | **无** |

新增 `extractNodeBounds(snapshot, dpr)`：一次快照就能给出所有节点的几何，
所以 `snapshot` 模式下 `getContentQuads` 也省了。

### 28.2 我预测错了

预测：RPC 次数从 847 降到 300（每候选 2 次 + 每目标 1 次 → 每候选 1 次），
应省 **35–65%**。

实测（同页对比，两轮）：

| 站点 | probe | snapshot | 第一轮结论 |
| --- | --- | --- | --- |
| 4399 | 349 / **649** ms | 373 / — ms | 第二轮反而更慢 |
| 163 | 371 / **542** ms | 174 / — ms | 第一轮快一倍 |
| MDN | 128 / **219** ms | 112 / — ms | 略快 |
| 百度 | 152 / **343** ms | 143 / — ms | 略快 |

**同一份代码两轮差近 2 倍。** 噪声远大于要测的差异，这个实验在当前机器上**分辨不出 10% 的差别**。

### 28.3 真正的成本在哪

真正主导成本的是 **AX 取用本身**，不是 RPC 次数：
`maxCallMs` 在复杂页面上是 **45–70 ms**（单次 `getPartialAXTree`），而 `getNodeForLocation` 只有 0.09 ms、
`getContentQuads` 0.1 ms。少发几百次廉价 RPC，省不下多少。

⇒ 之前那个"成本主要来自 RPC 次数"的推断（§20.3 ② 的延伸）**不成立**。

### 28.4 为什么默认仍是 `probe`

| 维度 | probe | snapshot |
| --- | --- | --- |
| 速度 | 噪声内无差别 | 噪声内无差别 |
| 目标数 | 247 / 57 / 25 / 35 | **255 / 57 / 26 / 35**（持平或更好） |
| **遮挡判定** | **有** | **无**（实测滚动后 4399 有 8 例、163 有 3 例真遮挡） |

速度分不出胜负，目标数 `snapshot` 略好（因为用候选自己的身份，不会被覆盖物"抢走"目标），
**但它丢掉了遮挡判定**——而那正是我们刚测出来、形变后确实存在的东西。

在 A2（绘制次序判遮挡）落地之前，用 `snapshot` 会让 Agent 拿到"实际点不到的按钮"。
所以**默认保持 `probe`**，`snapshot` 作为可选模式保留，等 A2 补上遮挡判定后再考虑切换默认。

### 28.5 保留的代码不算浪费

| 产出 | 用途 |
| --- | --- |
| `extractNodeBounds` | A2 落地时同样要用（目标几何查表），已就绪 |
| `mode` 开关 | A2 之后可以对比"几何判遮挡 + 快照身份"与"命中测试"两条路的实际差异 |
| 14 条单测 | 钉住了两条路各自的行为（含"snapshot 模式不发命中测试、不发 getContentQuads"） |

## 29. 再调研的关键发现：`Accessibility.queryAXTree` 能批量取语义（2026-12-11）

起因：§28 测得"AX 取用是主导成本"（单次 `getPartialAXTree` 可达 45–70 ms），
而省 RPC 次数没用。既然单次调用贵，就该问：**能不能一次拿一批？**

### 29.1 协议里就有，只是被我们自己的白名单拦了

`Accessibility.queryAXTree` 支持按 **`role`** / **`accessibleName`** 过滤，
返回的 `AXNode` 带 `backendDOMNodeId`、`name`、`role`。

第一次探测直接返回 `unknown-method` —— 不是平台限制，是**我们自己的允许集没登记它**。
加进允许集后才测到真数据。

### 29.2 实测

| 站点 | 不带过滤 | 按 role（有结果的） |
| --- | --- | --- |
| 4399 | **576 ms** / 5187 节点 / 4004 带 backend | button 82 ms→1、**link 179 ms→1099**、textbox 111 ms→1 |
| MDN | 66 ms / 626 节点 / 475 | button 21→14、link 37→75、checkbox 10→1 |
| 百度 | 34 ms / 305 节点 / 252 | button 10→6、link 11→33、textbox 10→1、menuitem 8→10、slider 7→2 |

三个观察：

1. **单次按角色调用是"全文档"匹配**：4399 一次 `role:link` 就返回 **1099 个链接**，179 ms
   ——折合 **0.16 ms/节点**，比我们逐节点 `getPartialAXTree`（约 2 ms/候选）便宜一个数量级。
2. **空结果也照样收费**：4399 上 13 个角色全问一遍是 1838 ms，其中大部分花在返回 0 个的调用上
   （每次约 110 ms）。页越大，这个地板越高。
3. **不带过滤 ≈ 整棵树**（4399 5187 节点 / 576 ms），体量接近我们禁用的 `getFullAXTree`。

### 29.3 这改变了一条架构判断

现在的链路是**逐候选**取 AX：

```
候选(300) → 每个一次 getPartialAXTree → 沿 AX 祖先链回到交互型祖先 → 去重
```

`queryAXTree` 支持的是**逐角色**：

```
一次快照（候选 + 全部节点几何）
  → 每个关心的 role 一次 queryAXTree（全文档，带 name + backendNodeId）
  → 用 backendNodeId 把候选与 AX 节点对上（**不需要祖先链**）
  → 用快照几何过滤视口
```

**为什么不需要祖先链了**：`isClickable` 标出的候选本身就是可交互元素，
而 `queryAXTree(role)` 直接给出它们的 `name`。H24 那条"命中项是子节点、要靠祖先链回到按钮"
的问题，在这个组合下**根本不会出现**。

### 29.4 代价与不确定项

| 项 | 说明 |
| --- | --- |
| 空角色调用收费 | 问 13 个角色 vs 问 3 个，差 3–5 倍。需要定"问哪些角色"，可能得按页面规模自适应 |
| 全文档 vs 视口 | 返回的是全文档匹配，视口过滤要靠快照几何（免费）。4399 的 1099 个链接里视口内只有约 260 个 |
| 漏角色 | 只问常见角色会漏掉 `menuitem` / `slider` 之类（百度实测有 10 个 menuitem） |
| 是否也冻结主线程 | **未测**。若它和 `getFullAXTree` 一样要构建整棵树，`role` 过滤可能有同样的冻结问题——必须实测 rAF 间隔才能用 |

### 29.5 建议

**值得做，但先补一项测量**：`queryAXTree(role)` 期间页面的 rAF 间隔。
若它不冻结（更可能是增量匹配而非全树构建），那它就是比现在更好的主路径；
若它也冻结，那只能用于"低频的一次性观察"，不能频繁调。

这一条没测之前，不建议改架构。

### 29.6 决定：不做主路径（实测它会冻主线程）

补测了最关键的一项——`queryAXTree` 期间的页面 rAF 间隔（4399，同 §2.8.9 的方法）：

| 调用 | 耗时 | 返回节点 | **期间最大阻塞** | >50 ms 的帧 |
| --- | --- | --- | --- | --- |
| 基线（空闲） | — | — | 6.2 ms | 0 |
| `queryAXTree(role: link)` | 237 ms | 1099 | **179 ms** | 2 |
| `queryAXTree(role: button)` | 137 ms | 1 | **83.5 ms** | 6 |

⇒ **批量查询会把渲染进程主线程一次性冻住 83–179 ms**，和 `getFullAXTree` 是同一类问题，只是程度轻些。

对比现在的主路径：逐候选 `getPartialAXTree` 单次阻塞 45–70 ms（且我们不重叠地串行调用）。
**总量相近，但单次阻塞小得多**——按 H9b（阻塞上限）与整条"不冻结渲染进程"的原则，
逐节点调用反而是更守规矩的那一种。

**结论：`queryAXTree` 不进在线观察路径。**

- 它的价值在于**覆盖**（全文档 1099 个链接一次到手）和**省调用次数**，
  代价是**一次大阻塞**；
- 若将来需要"低频、全量、可接受一次 180 ms 冻结"的场景（例如离线导出页面语义），
  它可以作为显式选项——但**必须标注会冻结**，不能混进默认路径；
- 允许集里的登记**已撤回**：按 H31 的同一原则，没有合法生产者的权限不长期挂着。

> 这一轮调研的收获是"**排除了一个看似更优的方案**"，而不是采用它。
> 若不测 rAF，`queryAXTree` 在纸面上全面胜出（更快、更全、调用更少）——**测了才知道它更伤响应性**。

### 29.7 为什么会阻塞：每次调用都要全树更新（2026-12-11）

前面只说"它阻塞 83–179 ms"，没解释机制。补测后定性了。

| 调用 | 耗时 | 返回节点 | 最大阻塞 |
| --- | --- | --- | --- |
| `Accessibility.enable` | **1 ms** | — | — |
| `queryAXTree(button)` 第 1 / 2 / 3 次 | 143 / 138 / 136 ms | 1 | 137 / 133 / 86 ms |
| **`queryAXTree(spinbutton)` 结果=0** 第 1 / 2 次 | **151 / 137 ms** | **0** | **146 / 133 ms** |
| `queryAXTree(link)` | 254 ms | 1099 | 195 ms |

四条结论：

1. **`enable` 只要 1 ms**——启用域本身不建树（AX 是懒构建的）。
2. **同一查询三次一样慢**（143/138/136）⇒ **不是一次性建树**，而是每次调用都重新来一遍。
3. **返回 0 个节点照样阻塞 146 ms** ⇒ 成本**与结果集完全无关**。这是最干净的证据。
4. 返回 1099 个只比返回 1 个多约 110 ms ⇒ 序列化有成本，但不是主因。

**机制**：每次 `queryAXTree` 都要在主线程上做两件事——

```
① 确保 AX 树是最新的 → 全文档 AX 更新（依赖 layout/style，只能主线程）
② 遍历整棵树做 role / name 匹配 → O(全树节点数)
```

所以成本 ≈ **页面的 AX 节点总数**，而不是"返回多少个"。4399 有 5187 个 AX 节点 → 每次约 140 ms；
2000 行页面 14000+ 节点 → `getFullAXTree` 758 ms，同一量级关系。

**对照**：`getPartialAXTree(backendNodeId)` 只沿**那一个节点**的祖先链取值，
不要求整棵树最新、也不遍历，所以 0.3 ms——差两个数量级。

**代价只是转移了**：把"一次全树更新"摊成"N 次局部取值"，总时间相近，
但**没有单次大阻塞**。在"不能冻结渲染进程"的约束下只能选后者。

> 若内核提供**增量** AX 接口（例如 `Accessibility.getChildAXNodes` 这类按需取子节点），
> 才可能同时省掉两者。那属于"内核突破"候选，不在当前范围。

## 30. 要不要做内核增量 AX 接口？——不需要（2026-12-11）

§29.7 定性了"`queryAXTree` 贵在每次全树更新 + 全树遍历"。于是自然要问：
是不是该在内核里加一个增量接口。**先查了协议，发现增量接口已经存在。**

### 30.1 协议里已有的三个增量接口

| 方法 | 用途 |
| --- | --- |
| `Accessibility.getRootAXNode(frameId?)` | 取该帧的 AX 根节点（含 `childIds`） |
| `Accessibility.getChildAXNodes(id, frameId?)` | **按节点 id 取子节点**——真·增量 |
| `Accessibility.getAXNodeAndAncestors(nodeId / backendNodeId / objectId)` | 取某节点 + 其祖先链 |

### 30.2 实测（4399，同机）

| 调用 | 耗时 |
| --- | --- |
| `getRootAXNode` | **53 ms**（这一次付了"全树更新"的钱） |
| **`getChildAXNodes` 单次** | **1 ms** |
| 逐层下钻 2 次 | 合计 1 ms |
| **`getAXNodeAndAncestors`** | **1 ms / 1 节点** |
| `getPartialAXTree(fetchRelatives:true)` | 1 ms / 3 节点 |

⇒ **增量接口单次成本是 1 ms 量级，比 `queryAXTree` 的 110–140 ms 便宜两个数量级。**
贵的那个是"每次调用都重新确认全树最新 + 遍历整棵树做匹配"；按节点取值不碰全树。

### 30.3 结论：不需要内核补丁

| 问题 | 判断 |
| --- | --- |
| 缺增量接口吗 | **不缺**，`getChildAXNodes` / `getAXNodeAndAncestors` 就是 |
| 全树更新的钱要付吗 | 要，但只付一次（`getRootAXNode` 53 ms），不是每次查询都付 |
| 每候选成本 | **约 1 ms**（`getAXNodeAndAncestors` 实测 1 ms / 1 节点） |
| 300 候选的总价 | 约 **300 ms + 53 ms ≈ 350 ms**（4399 规模） |
| 内核补丁能改善吗 | **改善有限**：最多省掉那 53 ms 的一次性更新；300 ms 的逐节点取值是接口本身的下限 |

**所以不做内核补丁。** 真正该做的是"别用 `queryAXTree`"（已在 §29 决定），
而不是改内核——问题在**用法**，不在**能力**。

### 30.4 一个零风险的后续优化

`getAXNodeAndAncestors` 返回"节点 + 祖先链"，比 `getPartialAXTree(fetchRelatives:true)`
少返回兄弟/子节点（1 个 vs 3 个）。本轮实测两者都是 1 ms，**没测出差异**；
但语义上它更贴合 H24（只需要祖先链），**若将来要微调，换它是零风险的**。

允许集里那三个增量方法**已撤回登记**：目前没有调用方，按 H31 的原则不长期挂空权限。

## 31. 换用 `getAXNodeAndAncestors`（H25 废止）（2026-12-11）

### 31.1 为什么换

H24 的链路只需要**节点 + 祖先链**，而 `getPartialAXTree(fetchRelatives:true)`
会**连兄弟和子节点一起带回**——请求的是一张网，用的是其中一条线。

### 31.2 实测差异（受控 fixture，让差异显形）

之前测"没差别"是因为样本节点太简单（3 个节点）。造了两个极端节点后差别出来了：

| 样本 | 方法 | 耗时 | 节点数 | 字节 | 含 `RootWebArea` |
| --- | --- | --- | --- | --- | --- |
| 500 个子链接之一 | `getPartialAXTree(true)` | **6 ms** | 7 | 6507 | ✅ |
| 同上 | **`getAXNodeAndAncestors`** | **1 ms** | 6 | 6160 | ✅ |

**快 6 倍**，且两者都含 `RootWebArea`——H32 的截断判据不受影响。

### 31.3 但端到端差异在噪声内

| 站点 | 换之前（探测 ms） | 换之后 |
| --- | --- | --- |
| 4399 | 627 | 598 |
| 163 | 325 | 488 |
| MDN | 197 | 212 |
| 百度 | 240 | 124 |

**两轮都在这台机器上跑，噪声比差异大。** 所以这个改动的依据是：
**语义更准 + 微基准快 6 倍**，不是端到端的耗时数字。

### 31.4 连带的清理

| 项 | 变化 |
| --- | --- |
| **H25** | **废止**。它要求 `fetchRelatives` 必须为 `true`，那是"既要祖先又被迫要兄弟"的妥协；换成 `getAXNodeAndAncestors` 后不再需要 |
| 允许集 | `getAXNodeAndAncestors` 进入；`getPartialAXTree` **撤出**（无调用方，按 H31 不挂空权限），并在禁止表登记理由 |
| `checkParams` | 删掉 `fetchRelatives` 那条约束 |

> H25 从提出到废止只隔了一天。它当时的理由是"必须带祖先链"（对的），
> 但**没问"有没有只带祖先的接口"**——查一下协议就发现 `getAXNodeAndAncestors` 一直在那里。
> 这又一次说明：**规则的措辞（"必须为 true"）容易掩盖真正的问题（"我需要什么"）**。

## 32. "端到端噪声"到底是什么（2026-12-11）

前面反复说"噪声大于差异"，但没量化过。这里测了：同一页面**不刷新**连跑 5 次。

### 32.1 本地 fixture（内容完全不变）

```
probeMs: 294.3 → 243.5 → 197.1 → 122.9 → 111.8
```

**单调递减，首末差 2.6 倍。** 而 `clickable` 恒为 60、目标恒为 120、`maxCallMs` 1–10 ms。
内容没变，所以这是 **JIT / 缓存预热**，不是随机抖动。

### 32.2 4399（同一页面不刷新）

```
probeMs: 593 → 564 → 1060.8 → 580.5 → 1086.3
```

**双峰**：~570–590 与 ~1060–1090，相差约 1.9 倍。
但 `maxCallMs` 稳定在 55–60 ms（sd=2）、`clickable` 恒为 1621、目标恒为 247

⇒ **不是某一次调用慢，而是整体变慢**。这符合"页面自身在动"：
4399 首屏有轮播/定时器，AX 树被反复失效，每次取 AX 都要重算。

### 32.3 刷新之后再测，反而更稳

| 场景 | fixture | 4399 |
| --- | --- | --- |
| 不刷新 5 次 | sd **70**，spread 2.63 | sd **242**，spread 1.93 |
| 每次刷新后测 | sd **15**，spread 1.15 | sd **14**，spread 1.05 |

因为刷新后的页面是**新鲜静止态**，而长期存活的页面会自己动起来。

### 32.4 三种"噪声"（幅度与特征都不同）

| 来源 | 幅度 | 特征 |
| --- | --- | --- |
| **JIT / 缓存预热** | ~2.6 倍 | 单调递减，第一次最慢 |
| **页面自身活动**（动画/定时器） | ~1.9 倍 | 双峰；`maxCallMs` 稳定但整体变慢 |
| 内容差异 | 在这两个页面上为 0 | `clickable` 恒定 |

### 32.5 这解释了之前的 A/B 为什么不可信

§28、§31 的性能对比都是**先跑 A 模式、再跑 B 模式**——
两者落在不同的预热阶段和不同的页面活动状态上，**差异被这两项吃掉**。

**以后测这类对比必须：**

```
① 丢弃第一轮（预热）
② 取 ≥5 轮的中位数
③ A/B 在同一轮内交替跑，而不是先后跑
④ 同时记录 clickableTotal 与 maxCallMs，用来判断"这次测的是不是同一状态"
```

> 这也是本轮第 6 次"测量方法影响结论"的记录。前五次：
> `fetchRelatives` 默认值、截图归属、昂贵参数误判 DOMSnapshot、静止态测遮挡、
> 用单次最大值当平均成本。

## 33. 噪声要不要"去除"（2026-12-11）

分三层回答，因为"去除"在不同层面意思不同。

### 33.1 测量层面：必须去除（方法已定）

见 §32.5：丢首轮、取 ≥5 轮中位数、A/B 同轮交替、同时记 `clickableTotal` 与 `maxCallMs`。

### 33.2 产品层面：不能"去除"，只能"选择时刻"

波动来自**页面自身活动**（轮播、定时器、异步插入），不是我们的代码。
观测永远要在真实的动态页面上跑，这一层消除不掉。

### 33.3 能不能"避开"：可以缓解，有代价

4399 上交替对比（A 立即观察 / B 等 DOM 静止 400 ms 后再观察，各 4 轮丢首轮）：

| 方式 | probeMs | 观察期间 DOM 变更 |
| --- | --- | --- |
| A 立即观察 | 240 / 267 / **615** | 0 / 0 / **103** |
| B 等静止后 | 237 / 251 / 310 | 0 / 0 / 0 |

- A 里有一次 103 个 DOM 变更、耗时 615 ms（基线 240 ms 的 2.5 倍）——**变更与变慢相关**；
- B 的三次观察期间都是 0 变更，波动从 **2.6 倍压到 1.3 倍**。

### 33.4 建议：不做默认门控

理由：**观察是低频的**（导航 / Page Map 刷新各一次）。
对一个每次几百毫秒、每次导航才跑一次的操作，加一个最多 4 秒的固定等待不划算——
用户感知到的延迟增加，远大于"偶尔慢一倍"的影响。

更值得做的是**如实暴露**：把 `probeMs` 与"本次观察期间是否有页面活动"一起报给上层，
让调度能分辨"不是卡死，是页面在动"，而不是干等。

若将来某场景需要确定性（例如自动验收要稳定耗时），再把门控做成**显式选项**。

### 33.5 证据强度：弱，不作为结论写入合同

每种只有 **3 个有效样本**，而且 A 组里有一次 0 变更也慢（618 ms）——
说明 DOM 变更**不是唯一原因**（可能还有网络、GC、渲染进程调度）。

因此"等静止能压波动"这条**只作为观察记录**，不写成规则；
要写成规则需要更多样本与更细的归因（比如同时记录 GC 事件与网络完成时刻）。

## 34. 业界怎么处理多帧候选（2026-12-11）

起因：A1 修掉了"只读 `documents[0]`"，但那只是**停止静默丢弃**；
真正把 iframe 里的元素纳入 Page Map 还没做（H29）。查了四家怎么做的。

### 34.1 Chromium 自己的口径

协议文档写得很明确：

> `DOMSnapshot.captureSnapshot` 返回"包括 **iframes**、template contents 与 imported documents
> 在内的完整 DOM 树，**扁平化**成数组"，且 **index 0 是根文档**。

而 `DocumentSnapshot.frameId` 是 2017 年专门为"**知道一份 document 属于哪个帧**"加进去的
（[Chromium commit 6952677](https://chromium.googlesource.com/chromium/src.git/+/69526771be1f0c2be29df07bd926737e77012e54%5E%21/)）。
所以我们方向是对的，只是之前没按它的设计用。

### 34.2 四家做法

| 实现 | 帧的处理 | 坐标 |
| --- | --- | --- |
| **Playwright MCP** | 每帧**独立一块**（`- frame <url>`），ref 用 `fN:` 前缀区分帧；同源帧也一样 | 未强调 |
| **automatebrowser** | 同上：iframe 在页面树里只是 `- iframe` 标记，内容在单独的帧块里 | **同时给两个**：`at`（换算到顶层视口）与 `frame_at`（帧内视口），外加 `frame` 选择器链与 `frame_origin` |
| **browser-use** | 跨源 iframe 按 **target 递归**（`cross_origin_iframes` 开关 + `max_iframe_depth` 防无限递归）；**只处理可见 iframe**；**小于 10px 的帧直接跳过** | 用 `bounds`（文档坐标） |
| **openclaw** | 支持 `--frame "<iframe>"` 把快照限定到某个帧 | 未强调 |

### 34.3 对我们的四条直接影响

**① 每帧一块 + 帧前缀，而不是混在一张表里**

我们现在的候选是一条扁平列表。多家都选择"按帧分块、ref 带帧前缀"——
因为混在一起时，消费方无法判断"这个元素在哪个坐标系里"。

**② 一个元素必须同时给两个坐标空间**

automatebrowser 的做法直接印证了 **R1**：`at`（顶层视口）与 `frame_at`（帧内视口）并列给。
**这正是 A3 的 R1/R2 要表达的东西**——几何字段必须带适用域。

**③ 跨源帧必须按 target 递归，并且要有深度上限**

browser-use 的 `max_iframe_depth` 与"<10px 跳过"是两条便宜的护栏。
我们 H29 落地时应当一并带上，否则嵌套 iframe 会把观察时间炸开。

**④ 只处理可见帧**

不可见的 iframe 不必观察——这与我们的"视口∩可交互"口径一致。

### 34.4 落到 H29 的形态（待实现）

```
snapshot（含所有 document，各自带 frameId）
  → 按 frameId 分组候选
  → 主帧：现有路径
  → 子帧：把 frameId 映射到 CDP session（OOPIF 用 Target 的 session），
          用**该帧的视口**做探测与几何记录
  → Page Map 每条带 { framePath, topRect, frameRect }
```

**关键约束**：子帧的 `topRect` 需要把帧内坐标经过每一层 `<iframe>` 元素的位置累加——
而 R2 明确禁止"累加偏移"，要求用权威来源。可行做法是用该帧的
`Page.getLayoutMetrics` 拿帧的视口在页面中的位置，或直接用 `DOM.getContentQuads`
取每层 iframe 元素的 quad 逐层换算（**每层都取权威值，不是自己算**）。

## 35. A1 修正：`isClickable` 漏 `<button>`，配额分配改为按标签优先（2026-12-12）

### 35.1 挖到的判据问题

清点 fixture 上三份文档的同一种对比，结果稳定复现：

| 元素 | `isClickable` |
| --- | --- |
| `<a href>` | **true** |
| **`<button>`** | **false** |
| 三份文档（主帧 + iframe） | 结论一致 |

也就是说：**`DOMSnapshot` 的 `isClickable` 不按语义判，纯 `<button>` 不被标**。
（后续想进一步确认它是否按 `cursor: pointer` 判，但探针被包裹层的 `overflow:hidden`
与样式继承干扰，没拿到可信对照；不影响结论——**至少它漏按钮**。）

### 35.2 由此暴露的两个真缺陷

**缺陷一：按钮可能被挤出配额**

原来的合并顺序是"快照候选（全是 `isClickable`）在前，脚本补足在后"。
4399 上快照就有 258 个候选，接近 300 的上限——**按钮排在链接后面，很容易被截断**。
这是真实的可达性损失：Agent 看不见按钮。

**缺陷二：脚本补足只在"配额没满"时才跑**

`if (candidatePool.length < candidateLimit)`——快照一旦自己填满配额，
脚本这一路**永远不跑**，于是 `isClickable` 漏掉的按钮再也没机会进来。

### 35.3 改法

1. **脚本补足改为总是执行**（一次扫描十几毫秒，比丢掉按钮便宜得多）；
2. **合并后按"标签是否像可交互元素"重排，再截断**：
   `A / BUTTON / INPUT / SELECT / TEXTAREA` 排 0，其余排 1，同优先级内保持原顺序（稳定排序，可重放）。

### 35.4 实测（改后）

| 站点 | 候选 | 目标 | 探测 |
| --- | --- | --- | --- |
| 4399 | 300 | 247 | 340 ms |
| 163 | 208 | 57 | 467 ms |
| MDN | 149 | 23 | 207 ms |
| 百度 | 153 | 27 | 247 ms |

**不能从这组数字断言"更好或更差"**：站点内容每次不同（百度尤其），
而按 §32 的方法这里只跑了单轮。这轮改动的依据是**结构缺陷**（按钮可能被挤掉），
不是数字——**修的是可达性，不是性能**。

### 35.5 仍未解决

| # | 事项 |
| --- | --- |
| 1 | 子帧候选只计数（`otherDocumentTotal`）**尚未纳入地图**——需 H29 的帧路由 |
| 2 | 按帧分组的 Page Map 结构（研究结论 ①）未做 |
| 3 | `oversizeRatio = 0.8` 仍是估的，没有实测依据 |

## 36. A1 收尾：oversize 阈值有据了，Page Map 自报覆盖范围（2026-12-12）

### 36.1 `oversizeRatio = 0.8` 验证通过

之前这个 0.8 是拍的。实测三站上"面积超过视口 80% 且被标 `isClickable`"的元素：

| 站点 | 超阈值个数 | 都是什么 |
| --- | --- | --- |
| 4399 | 2 | `#document`（role=`RootWebArea`）、`BODY`（`generic`） |
| 163 | 3 | `#document`、`BODY`、一个 `DIV`（`generic`，面积 6.84 倍视口） |
| 百度 | 4 | `#document`、`BODY`、两个 `DIV`（`generic`，0.99 / 1.11 倍） |

**全部是 `RootWebArea` 或无名 `generic` 容器——没有一个按钮/链接被它误杀。**

⇒ 0.8 这个阈值可以保留，现在它有实测依据了。

### 36.2 Page Map 现在自报覆盖范围

研究结论 ① 说"每帧一块、且消费方必须知道元素属于哪个帧"。完整的帧路由要 H29，
但**至少先让地图说清自己覆盖了什么**：

```ts
scope: {
  documents: 2,          // 快照里有几份文档（主帧 + 子帧）
  includedDocuments: 1,  // 实际纳入的（当前恒为 1）
  excludedCandidates: 1  // 因属于其它文档而未纳入的可点元素数
}
```

并自动产生警告：`subframe-candidates-excluded: 1 (H29 未实现，子帧未纳入)`。

实测（带 iframe 的 fixture）：

```
scope: { documents: 2, includedDocuments: 1, excludedCandidates: 1 }
warnings: ["non-interactive-root: 2", "subframe-candidates-excluded: 1 (H29 未实现，子帧未纳入)"]
```

**为什么值得单独做**：在此之前，"子帧里没有可点元素"和"我们没看子帧"在返回值里长得一样。
现在消费方能分辨——这正是 A3 反复强调的"失效必须可区分"（R7）在覆盖范围上的体现。

### 36.3 A1 的剩余项

| # | 事项 | 状态 |
| --- | --- | --- |
| ① | 子帧候选纳入地图（H29 帧路由） | **未做**，需把 frameId 映射到 CDP session |
| ② | 按帧分组的 Page Map 结构 | 部分：`scope` 已声明范围，条目尚未带帧 |
| ③ | `oversizeRatio` | **已完成**，有实测依据 |

## 37. H29 v1：同源子帧并入地图（2026-12-12）

### 37.1 一个让问题缩小一半的实测

原以为子帧都要"把 frameId 路由到 CDP session"。实测发现：

| 事实 | 数据 |
| --- | --- |
| 同源 iframe 的 `children()` | **0 个**——它**不是独立 CDP target** |
| 用主 session 取同源子帧节点的 AX | **成功**（`doc[1] backend=3 → ok=true, role=RootWebArea`） |
| 快照里的 documents | 2 份（主帧 + 同源子帧各一份） |

⇒ **同源子帧根本不需要路由**，主 session 就能查。它们之前不在图上，
纯粹是因为我们把 `documents[1]` 的候选排除了。

### 37.2 改法（v1）

| 改动 | 说明 |
| --- | --- |
| `extractCandidates({ onlyDocumentIndex: null })` | 收录**全部** document 的候选 |
| 候选带 `documentIndex` / `frameId` | 供下游区分坐标系 |
| 子帧候选**不做主视口过滤** | 它们的 rect 是**帧内坐标**，拿主视口裁剪会把明明可见的元素判成视口外 |
| 子帧候选**必须用快照身份**（跳过命中测试） | `getNodeForLocation` 只吃**主帧视口坐标**，拿帧内坐标去打点会命中错的东西 |
| `PageMapEntry.frameId` | 有值即表示 `rect` 是帧内坐标（R1：几何必须带适用域） |

### 37.3 实测

带 iframe 的 fixture：

```json
[
  {"role":"link","name":"子帧里的链接","frameId":"E470DFA2…","rect":[175,1,96,21]},
  {"role":"button","name":"主帧按钮","frameId":null,"rect":[0,284,69,23]}
]
```

- `targets` 从 **1 → 2**（子帧元素真的进来了）
- `scope` 变成 `{ documents: 2, includedDocuments: 2, excludedCandidates: 0 }`
- 不再出现 `subframe-candidates-excluded` 警告

真实站点（顺便记录）：

| 站点 | 候选 | 目标 | 探测 |
| --- | --- | --- | --- |
| 4399 | 300 | 247 | 300 ms |
| 163 | 214 | 58 | 602 ms |
| MDN | 149 | 23 | 120 ms |
| 百度 | 173 | 35 | 132 ms |

### 37.4 v1 明确的局限

| # | 局限 | 后果 |
| --- | --- | --- |
| 1 | **跨源 OOPIF 未路由** | 跨源 iframe（支付、第三方登录）里的元素仍不在图上；`children()` 里会有它们的 target，但没接 |
| 2 | **子帧未做视口过滤** | 子帧里滚出可视区的元素也会进地图（宁可多给，不愿因坐标系错配丢元素） |
| 3 | **子帧 rect 只有帧内坐标** | 没有换算到顶层视口（R2 禁止累加偏移，需要逐层取 iframe 的权威 quad） |

**第 3 条是下一步的关键**：消费方若要"点这个元素"，需要顶层视口坐标；
而 R2 又禁止自己累加。可行路径是逐层用 `DOM.getContentQuads` 取 iframe 元素的权威几何再换算。

## 38. 子帧顶层坐标换算（R2 / H29 v2，2026-12-12）

### 38.1 链路与实测

把子帧元素的**帧内坐标**换到**顶层视口坐标**。R2 禁止"累加自己算的偏移"，
所以**每一层都取权威几何**：

```
DOM.getFrameOwner({ frameId })          → 该帧的 <iframe> 元素
DOM.getContentQuads({ backendNodeId })  → 它在**父帧视口**里的 quad
→ 逐层相加（每层值都来自浏览器，不是自测）
```

**实测（真值已知的 fixture）**：

| 项 | 值 |
| --- | --- |
| 页面侧真值（`getBoundingClientRect` 相加） | `[90, 240, 340, 20.67]` |
| 我们算出的 `topRect` | `[90, 240, 340, 21]` |
| 用 `topRect` 中心做顶层命中 | **命中自身 = true** |

### 38.2 设计决定：`topRect` 必须**自校验**

第一版直接输出换算结果。但两个 fixture 给出互相矛盾的读数（一个吻合、一个看起来不对），
我没能在合理代价内弄清原因——所以不猜，改成**让每条自己证明一次**：

> 用 `topRect` 的中心做顶层 `getNodeForLocation`，命中项必须**就是这个元素**。
> 不通过就**不发 `topRect`**（宁可缺，不可错——R1 要求几何必须可信）。
> 未通过的条数计入 `stats.topRectUnverified`。

事后看，这个自校验抓到了一个**真 bug**（见 38.3），而那个"看起来不对"的读数其实是对的——
我拿**文档坐标**（`rect`）去比**视口坐标**（`topRect`），又犯了一次坐标系混淆。

### 38.3 自校验抓到的 bug：索引旁表在重排后失效

`backendByIdx` 是"候选索引 → backendNodeId"的旁表，按**重排前**的顺序建的。
而候选会按可交互标签重排（§35.3），**重排后索引变了**，旁表就指错人——
快照模式与子帧路径都会拿错身份去查 AX。

**修法**：把 `backendNodeId` **挂在候选上**（`MapCandidate.backendNodeId`），
重排天然带着它走。旁表删除。

> 这个 bug 在纯命中测试（`probe`）路径下不显形，因为那条路用的是打点结果；
> 是**子帧自校验**（拿身份去比对）把它照出来的。

### 38.4 当前形态

| 项 | 状态 |
| --- | --- |
| 主帧条目 | `rect` = 文档坐标；无 `topRect` |
| 同源子帧条目 | `rect` = 帧内坐标；`frameId` 标明适用域；`topRect` = 顶层视口坐标（**自校验通过才有**） |
| DSL 输出 | 优先用 `topRect`（Agent 要按它点）；只有帧内坐标时补 `@frame` 标记 |
| 跨源 OOPIF | 仍未路由 |

## 39. OOPIF（跨站点 iframe）打通（2026-12-12）

### 39.1 先纠正一个前提：两个端口 ≠ OOPIF

第一版用 `127.0.0.1:A` 嵌 `127.0.0.1:B` 测"跨源"，结果 `children()` 仍是 0。
原因：**站点隔离按"站点"（scheme + 可注册域）划分，不是按 origin**——
两个端口是同一站点、同一进程，不产生 OOPIF。

改用真实外部站点（`https://example.com`）才得到真正的 OOPIF：

| 事实 | 数据 |
| --- | --- |
| `children()` | **1 个，`type=iframe`** |
| 该 target 的 `targetId` | **等于**该帧的 `frameId`（同值） |
| 主 session 的 `snapshot.documents` | **只有 1 份**——跨站点子帧的文档**不在里面** |

⇒ OOPIF 的候选**根本不在主快照里**，必须**在子 session 上单独取快照**。

### 39.2 实现

```
主快照（主帧 + 同源子帧）
  → 对每个 children() 里的 iframe target：
      DOM.getFrameOwner({ frameId: target.targetId })   → iframe 元素
      DOM.getContentQuads                                → 它在父帧里的位置
      子 session 上 DOMSnapshot.captureSnapshot          → 该帧自己的候选
      顶层 rect = 帧内 rect + iframe 左上角
  → 该帧的候选在**子 target** 上探测（AX 也要发到子 target）
```

### 39.3 一路修掉的四个问题（全是同一种毛病：子系统边界没对齐）

| # | 问题 | 现象 | 修法 |
| --- | --- | --- | --- |
| 1 | 用两个端口冒充跨源 | `children()` 恒为 0，测不出 OOPIF | 换成真实跨站点站点 |
| 2 | 子帧视口给成 `0×0` | 所有候选被视口过滤掉，**静默** | 子帧**不做视口过滤**（与 §37.2 同源子帧一致）；理由：拿不到可靠的帧内容区尺寸 |
| 3 | 域只在主 session 取 | 探测子帧时 `domain-not-acquired` | 域是**按 target 计数**的，每个子 target 单独包一层 `withDomain` |
| 4 | 误以为 `snapshot.documents` 含跨站点文档 | 以为能复用主快照 | 实测只有 1 份，必须子 session 单独取 |

### 39.4 实测结果

```json
[
  {"frame":"main",  "role":"button","name":"主帧按钮",   "rect":[0,283,69,23]},
  {"frame":"oopif", "role":"link",  "name":"Learn more","rect":[249,612,87,20],"topRect":[323,612,87,20]}
]
```

DSL：`#32 link "Learn more" 323,612 87x20`（用**顶层视口坐标**，Agent 可直接按它点）

### 39.5 已知局限

| # | 局限 |
| --- | --- |
| 1 | OOPIF 子帧**不做视口过滤**：帧内滚出可视区的元素也会进图 |
| 2 | 子帧视口尺寸**未精确获取**（`getContentQuads` 给的是 iframe 在父帧的盒子，不等于内容区） |
| 3 | 嵌套 OOPIF（OOPIF 里再套跨站点 iframe）未处理 |
| 4 | `scope.documents` 只统计主快照的文档数，未把 OOPIF 文档计入 |

## 40. A2 遮挡判定落地（2026-12-12）

### 40.1 做了什么

新增 `cdp-occlusion.ts`（纯逻辑）：按**绘制次序**求"谁压在谁上面"，
用切块法判断矩形是否被并集**完全**覆盖；背景全透明或 `opacity < 0.8` 的不算遮挡物
（前者对应 `pointer-events:none` 的透明层，实测不拦截点击）。

接线：`observePageMap({ occlusion: 'auto' | 'on' | 'off' })`，默认 `'auto'` = **只在页面已滚动时开启**
（实测遮挡只在形变后出现：静止 0 例，滚动后 4399 有 8 例、163 有 3 例）。

开启时快照参数变为 `computedStyles: ['background-color','opacity'], includePaintOrder: true`；
被判定遮挡的候选**剔除并计数**（`stats.occludedDropped`）。

### 40.2 实测：它到底在哪里起作用

受控 fixture：一个可见按钮、一个**被不透明 div 完全盖住的 `<a href>`**、一个下方按钮。

| 模式 | 遮挡判定 | 候选 | 目标 | 被盖住的链接 |
| --- | --- | --- | --- | --- |
| `snapshot` | off | 10 | **3** | **在图里** ❌ |
| `snapshot` | on | 9 | **2** | 已剔除 ✅ |
| `probe` | off | 10 | 2 | 已剔除（命中测试隐式处理） |
| `probe` | on | 9 | 2 | 已剔除 |

### 40.3 一个重要发现：A2 在 `probe` 模式下基本是冗余的

`probe` 模式的探测点打在元素中心，**被遮挡时命中测试会命中遮罩**，
解析不到交互型祖先 → 该候选被 `non-interactive-root` 剔除。
也就是说**命中测试本来就顺手做了遮挡判定**。

A2 的真正价值在 **`snapshot` 模式**——那里跳过了命中测试，
被盖住的 `isClickable` 元素（如上面那个链接）会**留在图里**，A2 正是补上这一块。

> 这也解释了 §25 记录的现象：`probe` 模式下滚动后仍有 8/3 例"图上有但点不到"，
> 那些是命中测试判不出来的残余（多半是 `overflow` 裁剪），不是遮挡。

### 40.4 已知局限

| # | 局限 |
| --- | --- |
| 1 | **漏判**：`overflow` 裁剪、圆角、`clip-path` 判不出来（实测 10–13%） |
| 2 | 只对**主帧**判定；子帧与 OOPIF 未做 |
| 3 | 用"完全覆盖"判据，部分覆盖不算（保守，方向安全） |
| 4 | `opacity 0.8` 阈值沿用 browser-use 的做法，未单独标定 |

## 41. 接通产品：Page Map 产出合同里的短引用（2026-12-12）

### 41.1 为什么不是"再包一层 API"

项目里已经有**统一能力合同**（`shared/capability.ts` + `main/capability-contract.ts`）：
`TargetRef` 带 `tabId` / `bindingId` / `navigationId` / `observationId` / `targetId` / `producedBy`，
并有唯一校验入口 `validateTargetRef`。**这正是 A3 地址模型该长的样子**，
所以不是新造接口，而是让 Page Map 产出这个类型。

新增 `capability-page-map.ts`：

```
toTargetRefs(map, identity, { producedBy, observationId }) → TargetRef[]
makeObservationId(identity, sequence) → "obs:<tabId>:<bindingId>:<navigationId>:<seq>"
```

三条取舍：

| 决定 | 理由 |
| --- | --- |
| `targetId` = `backendNodeId` 的字符串 | 它在**同一文档、同一绑定内**唯一——这正是短引用的语义；导航/重建后 `navigationId`/`bindingId` 变化，引用随之失效 |
| `kind` 一律 `'ax'` | 目标是经 Accessibility 祖先链解析出来的，即使回退成 `non-interactive` 也是 AX 节点，**不谎称 dom** |
| 主帧条目不写 `frameId` | 语义是"当前主帧"；写了就得保证它非空，反而容易出错 |

### 41.2 实测

`observeTabPageMap` 现在同时返回 `refs` 与 `observationId`。带 iframe 的 fixture：

```json
{"kind":"ax","tabId":1,"bindingId":2,"navigationId":4,"frameId":"2D9A…",
 "observationId":"obs:1:2:4:1","targetId":"29","producedBy":"agent"}
{"kind":"ax","tabId":1,"bindingId":2,"navigationId":4,
 "observationId":"obs:1:2:4:1","targetId":"13","producedBy":"agent"}
```

第二条是主帧，**不带 `frameId`**。

### 41.3 测试把"能过校验"当成验收点

8 条单测里最关键的四条：

| 断言 | 意义 |
| --- | --- |
| 转出来的引用**能通过 `validateTargetRef`** | 否则 Agent 拿到的引用第一步就判失效 |
| `navigationId` 变化后被拒 | 短引用确实会随导航失效——这是它存在的理由 |
| `observation` 失效后被拒 | 同上 |
| refs 与 entries **等长同序** | 按位置对照时错位会**静默**给出错误引用 |

smoke 也加了同样的等长/同序/身份断言。

### 41.4 还没做的

| # | 事项 |
| --- | --- |
| 1 | `page.observe` 还没登记进 `CapabilityAction`——合同的注释写着"只登记真的要做"，可以登记了，但还需要执行器 |
| 2 | **没有点击/输入能力消费这些引用**：A3 只产出了地址，还没有"按地址动作"的一侧（属 A4） |
| 3 | 短引用的**存活期**没有显式管理（什么时候该整批失效、失效后如何重取） |

## 42. 退出条件复验（2026-12-12）

第 41.4 节是当时的实现快照。当前 `page.observe` 走主进程能力分发，短引用的批次和生命周期已建立。退出证据按 [A3 立项 §9.3](a3-page-map.md#93-退出证据) 核对，实测入口与结果见 [A3 验收记录](../reports/2026-12-12-a3-acceptance.md)。

### 42.1 地址重查与持久配方

短引用先过 `validateTargetRef`，再从所属 CDP target 读取节点和最新 quad。命中必须落在同一帧，并匹配原始 `backendNodeId` 或解析到该节点的 AX 祖先。不同节点占据同个框时，返回显式失效。子 target 分离记为 `frame-gone`，标签代际变化时优先沿用契约的失效码。

持久配方 v1 支持 HTTP(S) 顶层文档的指定 origin 与精确元素 ID。它可保存为 JSON，跨导航时重新查完整顶层快照，唯一匹配且通过实时重查后产出新短引用。重复 ID 返回 `ambiguous`。v1 的字段限定为 `version`、`kind`、`origin` 和 `locator`。帧路径与其他定位策略需要独立版本定义。

### 42.2 坐标与覆盖

Page Map 对外矩形携带 `space` 和 `values`。子帧视口矩形还要求 `frameId`。主帧矩形使用顶层 CSS 视口坐标。文档、帧内视口、顶层视口、视图 DIP 和物理像素使用显式转换。往返在保留浮点的条件下检查，CSS 域容差为 `1e-7`，DIP 与物理像素域为 `1e-6`。命中点或像素输出的量化边界沿用 [A3 立项 §4.2](a3-page-map.md#42-两级容差分别定义)。

closed shadow root 的节点由 CDP 快照采集，地图给出 `closedShadowNodes` 和页面 JS 降级警告。Canvas 与 Flash 描述为 `not-structurable` surface。同页的普通 DOM 控件仍按 Page Map 规则进入地图。回归使用本地 fixture，Flash 测试要求插件实际加载成功后断言。

### 42.3 换内核基线

在 `app` 下运行 `node scripts/check-a3-kernel.cjs`。执行器构建应用层，并直接使用 `ELECTRON_EXEC_PATH` 指向的内核。默认取 `.runtime/win-x64/electron.exe`。

| Electron 45.6.1 / Chromium 156.0.8078.129 | 本地结果 | 能力不可用时的影响 |
| --- | --- | --- |
| `DOMSnapshot.captureSnapshot`，含 `bounds`、`paintOrders` 和 `styles` | 可用 | 缺失布局、遮挡与 surface 证据，Page Map 验收失败。 |
| `DOM.getNodeForLocation` | 可用 | 指针可达性未知，节点重查显式失效。 |
| `DOM.getContentQuads` | 可用 | 无法取得实时目标几何，节点重查显式失效。 |
| `DOM.getFrameOwner` | 可用 | 保留帧内矩形，省略无法验证的顶层矩形。 |
| `Accessibility.getAXNodeAndAncestors` | 可用 | 候选缺少 AX 身份，无法确认目标。 |
| Hub `Target.setAutoAttach`，跨站 iframe 子 target | 可用 | 当前 target 可观察，跨进程子帧无法寻址。 |

`Target` 的附加过程由 CDP Hub 持有。基线以真实跨进程子 target 能被自动发现和探测为判据。
