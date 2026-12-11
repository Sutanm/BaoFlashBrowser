# A3 立项：Page Map 与坐标

> **状态：已立项，未验收。** 本文是 A3 的实现合同；验收证据未回填前，不得表述为"已通过"。
>
> 依据：[技术评估与实测报告](../reports/2026-12-11-a3-page-map-assessment.md)（含全部实测数据与被推翻的判断）·
> [权威架构 §9/§10](../agent-automation-architecture.md#9-page-map-与观察) ·
> [M3 立项记录](m3-specialized-capabilities.md#候选工作流)

## 1. 范围

**一句话**：让页面变成**可寻址、可校验、可回放**的地址空间，供后续 A4/A5 消费。

| 纳入 | 不纳入（归属） |
| --- | --- |
| 观察：Page Map v1（跨帧、视口内可交互子集） | 动作注入 / wait / assert / Workflow IR（A4） |
| 地址：`TargetRef`（短引用）+ `DurableTargetSpec`（可序列化配方） | OCR / 模板匹配 / 视觉断言（A6） |
| 坐标平面：七个空间的权威来源与换算 | **surface 内部的视觉定位与 OCR**（A6，见 §5.4） |
| 有效性：三查 + 失效原因码 | Agent Host / 审批 / Adapter（A5） |
| 执行落点：semantic / pointer 分治 + 回执 | user activation 绕过（架构 §10.6 已判出 M3 范围） |

**进入条件已满足**：A2 CDP Hub 已验收（2026-12-08）、Userscript 平台已验收（2026-12-10）。

## 2. 决定性前提：复用 CDP，不自研

2026-12-11 在本项目运行时（Electron 45.6.1 / Chromium 156.0.8078.129）实测，以下能力全部可用，
**A3 不再自研对应的基础设施**：

| 能力 | 用途 |
| --- | --- |
| `Page.getLayoutMetrics`（`cssLayoutViewport` / `cssVisualViewport` / `cssContentSize`） | 坐标平面的权威来源；`zoom` 直接读 `cssVisualViewport.zoom` |
| `DOM.getNodeForLocation` | 命中测试，一步给出 `backendNodeId` + **`frameId`** |
| `DOM.getContentQuads` | 元素几何（**根视口坐标**，旋转元素给 8 角） |
| `DOM.getDocument({pierce:true})` / `DOM.resolveNode` | 解析，**可穿 closed shadow root** |
| `DOM.requestNode({objectId})` | 备选通路（需多开一个 `Runtime.*`）；R1 实测后**不采用**，见 §5.2 |
| `Accessibility.getPartialAXTree`（**仅按节点**，链路要求 `fetchRelatives:true`） | Page Map 的语义来源；`getFullAXTree` 已禁（§5.2） |
| `Target.attachToTarget({flatten:true})` | 跨源 OOPIF 独立接管 |
| `DOMSnapshot.captureSnapshot` | 批量布局盒 —— **已移出在线观察路径**（无裁剪参数、无法在执行前限量） |
| `Overlay.highlightQuad` | 高亮渲染。**A3 不调用**——视觉提示与截图互斥的约束留给 A6（见 §6.4） |

## 3. 合同：十条硬规则

| # | 规则 |
| --- | --- |
| **R1** | 任何数值型几何字段必须与**适用域**成对出现（frame / space / zoom / 容差）。裸 `x/y` 不是数据，是 bug |
| **R2** | 跨帧坐标必须取「根文档坐标」的权威来源（CDP quads），**不得自己逐层累加偏移** |
| **R3** | 「地址命中」= **现在能解析 AND 现在能测量**；视觉引用永不静默重测 |
| **R4** | 容差下界 = `取整次数 × 0.5 / zoom`，且须计入 `getNodeForLocation` 的 **±0.5 px 整数化**；数值由 M3 标定 |
| **R5** | 「找到它」「点得到它」「点了有反应」是**三件事**，必须分开表达 |
| **R6** | 执行通道必须与观察通道一致；执行前必须回答「该目标此刻对用户可见吗」 |
| **R7** | 失效必须给**可区分**的原因码，不得表现为「找不到」 |
| **R8a** | 语义类动作在目标帧内、同一次脚本执行中完成校验与执行 |
| **R8b** | 指针类动作 = 帧内校验 → 主进程派发 → **真实派发时捕获监听**记录落点 → 比对；**指针类不可能帧内原子化** |
| **R8c** | 指针类必须产出 `actionReceipt`；确认失败按 §6.3 固定表处置，不得默认重试 |
| **R9** | 观察主通道是 CDP 而非页面 JS ⇒ **closed shadow root 内元素可 locator 化**；仅页面 JS 通道降级为视觉引用 |
| **R10** | 裁剪规则**不得删除可交互角色**；保留率是逐站点门禁用例，不是目测 |

## 4. 坐标平面

### 4.1 七个空间

元素 CSS → 帧文档 → **根视口** → 截图/视口 → 页面视图 DIP → 窗口客户区 → 屏幕；
surface 另有局部/归一化坐标。

**权威来源**：`cssLayoutViewport`（`clientWidth/Height`、`pageX/pageY`）、
`cssVisualViewport`（含 `zoom`、`scale`）、`cssContentSize`、`devicePixelRatio`。

> 实测口径：页面缩放时 **CSS 坐标不变**，变化全部体现在 `cssVisualViewport.zoom` 与
> `clientWidth/Height` 上（zoom 1→1.5 时 `clientWidth` 1186→790、DPR 1.5→2.25）。

### 4.2 两级容差，分别定义

| | `T_geom`（几何容差） | `T_point`（期望点不确定度） |
| --- | --- | --- |
| 问的是 | 同一个数算两遍一致吗 | 我这个期望点准不准 |
| 来源 | 取整次数 × 0.5 / zoom | **每个引用自带**（视觉定位、OCR 框偏差） |
| DOM 引用 | 非零 | **恒为 0** |

**不得给二者指定同一默认值**——把 `T_point` 压到算术精度量级，视觉引用的 `within` 将永不成立。
**声明不了 `T_point` 的引用不许声称 `within`**；另设全局上限 `T_pointMax` 防止滥用。

**已测定的取整来源（M3）**：`getContentQuads` 与 `getBoundingClientRect` 在各档缩放下**完全一致（Δ=0）**，
不引入误差；取整只发生在两处——`getNodeForLocation` 的整数入参（±0.5 CSS px）
与截图输出的 ±0.5 物理像素。

**像素换算链（M3 实测，务必按此实现）**：

```
CSS px  ──× zoom──▶  DIP（capturePage 的 rect 单位）
        ──× devicePixelRatio──▶  物理像素（截图输出尺寸）
```

`devicePixelRatio` **已包含 zoom**（zoom 1.5 时由 1.5 变 2.25）：
zoom 1 / 1.25 / 1.5 下，120×60 CSS 的元素截图分别为 180×90 / 225×113 / 270×135。
**把 CSS px 直接当 `capturePage` 的 rect 传，在 zoom≠1 时会截错区域。**

## 5. 观察：Page Map v1

### 5.1 口径与表示（三条都是默认）

1. **绝不调用 `getFullAXTree`**——见 §5.2 的实测：它会冻结渲染进程主线程。
2. **只留「视口内 ∩ 可交互」子集**——不做全树。实测：4399 从 5218 节点降到 345。
3. **紧凑 DSL 序列化**，不发原始 `AXNode` JSON。实测：同样 345 节点，**173 KB → 11 KB（1%）**。

> 原始 `AXNode` 每节点 500–700 B，绝大部分是样式/属性对象；它不是"压缩过的表示"。
> 外部也有同向证据：a11y 快照在链接密集页可能比原始 HTML 还大。

### 5.2 观察的实现形态：分片扫描 + 逐候选取证

**背景事实**（Chromium 自身无障碍架构文档）：AX 树住在**渲染进程主线程**，
浏览器进程读它自古就是阻塞 IPC（早年的 proxy-tree 方案正因如此被弃用）。
所以"消除阻塞"不可能，**唯一根本解是把一次大读切成很多小读**。

**实测对照**（同一张 2000 行页面，机器人侧同时记录页面 rAF 间隔）：

| 取法 | 耗时 | **最大阻塞** | 备注 |
| --- | --- | --- | --- |
| `getFullAXTree` 一次 | **758 ms** | **470 ms**（掉 122 帧） | 18,004 节点 |
| 按容器 `getPartialAXTree` | 1 ms | 0 | **只返回 1 个节点，不含子树** ⇒ 这条路不通 |
| **分片扫描几何（8 ms 预算让出）** | **20 ms** | **8.3 ms** | 8,003 个元素 |
| 分片扫描几何（4 ms 预算） | 15 ms | 4.4 ms | 同上 |
| **逐节点 `getPartialAXTree` × 50** | **7.6 ms** | 4.3 ms | ≈0.15 ms/次，基本等于纯 IPC |

**因此观察分六步实现**：

```
① 扫描几何：页面内跑 A3 自有的只读脚本（isolated world），遍历 DOM 取 getBoundingClientRect。
   **按元素数自适应**：≤12000 一次扫完（实测 8004 元素 14–42 ms / 阻塞 8–33 ms）；
   超过才每 8 ms 让出一次。**无条件分片会把总耗时拉长 10–19 倍**，是净亏。
   产出：候选的 rect（**只是几何提示，不是身份**）
② 探测点 = intersect(候选 rect, 视口 rect) 的中心；空交集三分：
   not-rendered / out-of-viewport / probe-failed（H26）
③ 命中：DOM.getNodeForLocation(探测点) → backendNodeId + frameId       ≈0.09 ms
   —— 必须在**候选所属帧**的 session 上执行（H29）
④ 取语义：getPartialAXTree({backendNodeId, fetchRelatives: true})       ≈0.33 ms
   → 祖先链 + role
⑤ 定目标：沿 AX 的 parentId 从命中项往上走，取**最近的交互型祖先**；
   无则回退到命中项并标 non-interactive；链被截断则判 ax-truncated     （H27 / H32）
⑥ 按目标 backendNodeId **去重** + getContentQuads(目标) 得最终几何     ≈0.10 ms
```

> **为什么要去重（H28）**：实测一个按钮内 7 个内联子元素作为候选，
> 命中项各不相同（`<span>`×3、`<b>`×2、`<i>`×2），**解析出的目标全是同一个 `backendNodeId`**，
> 折叠比 **0.143**。不去重的话 Page Map 会输出 7 条指向同一按钮的条目。

> **交互型怎么判（H27）**：角色闭集 + **属性信号 `focusable`/`editable`**。
> 实测：`<td contenteditable>` 的 role 是 `LayoutTableCell`（不在闭集里），
> 但带 `focusable, editable` 属性，靠属性才兜得住；
> 而 `<li onclick>`（role=`listitem`）、`<div onclick>`/`<span onclick>`（role=`generic`）
> **没有任何信号**——AX 看不到事件监听器，这类只能回退到命中项。

> **截断要显式（H32）**：`getPartialAXTree` 的返回**没有 `truncated` 字段**（协议已核），
> 所以我们自己合成：链未到达 `RootWebArea` 即判截断。实测正常链是
> `button / generic×7 / none×2 / RootWebArea`，共 11 节点。

> 单候选 ≈0.5 ms；300 候选 ≈150 ms，单次阻塞 < 1 ms（对比 `getFullAXTree`：758 ms / 冻结 470 ms）。
> **150 ms 是"一次观察"的成本，不是"每动作"的成本**——观察只在导航与 Page Map 刷新时发生。

> **两条支撑上表的关键实测**：
> 1. **命中的通常不是候选本身**——点 `<button><span><b>` 的中心返回的是 `<b>`（role=`none`）。
> 2. **`describeNode` 不返回 `parentId`**，所以 DOM 祖先链走不通；祖先只能从 AX 拿，
>    而 `getPartialAXTree({fetchRelatives:true})` 正好带回完整祖先链（实测 5–11 节点 / 2.3 KB）。
>
> 因此这条链路**完全不需要 `Runtime.*`**：脚本只提供几何，身份一律来自命中测试 + AX。
> 早期设想的 `objectId → DOM.requestNode` 已作废（H31 已把 `DOM.requestNode` 移出允许集）。

**语义仍来自 Blink 的 AX**，不是自己推断 role——这是与"纯 DOM 猜测"的关键区别。

> **分片期间若发生导航或绑定变更，整轮候选丢弃**（契约 H22）——
> 逐条判失效会得到"一半旧帧、一半新帧"的混合地图，比整轮重来更危险。

### 5.3 预算与兜底

- 默认走 §5.1 的三条；**硬上限只兜病态页面**；
- 分片预算（8 ms / 4 ms）是**阻塞上限**，不是速度旋钮：页面越卡，分片越小；
- 裁剪顺序**确定化**（同样输入必须裁出同样结果，否则工作流不可重放）；
- 被裁项必须进 `warnings` 并带计数；
- **`Accessibility` 域短持有**：`acquire → 读取 → disable`，不常驻（实测长持有会持续涨内存）。

### 5.4 surface（Flash / canvas）的边界

`on-surface` 是**协议事实**：点在 embed 上 `getNodeForLocation` 返回 embed 自身、
`getContentQuads` 只给 embed 的盒子、AX 里只有一个插件节点、内部结构不存在。

- `surfaceId` 由 A3 自维护（生命周期、引擎切换、canvas 重建），**取值直接用 `backendNodeId`**——
  实测一页两个 `<embed>` 的 `backendNodeId` 为 18/20，quads 与命中都能各自对上，不需要按 DOM 顺序另行编号；
- **几何与命中复用 CDP，不自研**；
- **surface 内部的再识别属 A6**。因此 A6 之前，Flash 内单次操作失败只能整段重来——
  这是范围事实，不是能力缺陷。

## 6. 地址与有效性

### 6.1 两类地址

| | `TargetRef` | `DurableTargetSpec` |
| --- | --- | --- |
| 性质 | 观察快照内的**短期句柄** | 可序列化的**定位配方** |
| 生命周期 | 绑 `(observationId, captureId)`，**严格一次性** | 每次使用重新解析 |
| 跨导航 | 禁止 | 允许（结果取决于当时页面） |

不承诺 Page Map 临时目标一定能反推出 `DurableTargetSpec`。
预留 `reobserve(node)` 扩展点（工业界的降级链：exact hash → stable hash → xpath → ax-name → attribute），
**但不启用特征匹配**。

### 6.2 三查（每一步都有 CDP 原语）

| 检查 | 原语 | 必知的边界语义 |
| --- | --- | --- |
| ① 解析 | `DOM.getDocument({pierce:true})` / `DOM.resolveNode` | — |
| ② 几何 | `DOM.getContentQuads`（**用 quad 不用 rect**，旋转元素的 rect 是包围盒） | **视口坐标**（滚动后随视口平移，文档坐标 = quad + scroll）；**不按 `overflow` 裁剪**；`display:none` 返回**空数组而非错误** |
| ③ 可达 | `DOM.getNodeForLocation({x:round(x),y:round(y)})` | **视口外返回 `No node found`**；同源 iframe 会**进入子帧**（`frameId` = 子帧）；跨源 OOPIF 返回 **`<iframe>` 本身且 `frameId` = 父帧** ⇒ 这是 OOPIF 边界的检测规则 |

**性能口径（实测）**：三查 **p50 0.32 ms**；取一次 AX 树 30–740 ms。
⇒ **校验便宜、观察贵**：每动作三查可行，每动作重新观察不可行。

### 6.3 失效原因码 → 消费方行为

| 码 | 消费方应做 |
| --- | --- |
| `not-resolved` | 重新观察，或换配方次选策略 |
| `rect-moved` | 用新 rect 更新缓存后重试 |
| `not-visible` | 换语义通道，或滚进视口 |
| `ambiguous` | 读可用；写须先消歧 |
| `frame-gone` | 换帧或终止 |
| `binding-stale` / `navigation-stale` | 丢弃全部短引用，重新观察 |
| `surface-rebuilt` | 重新截取 surface，丢弃视觉引用 |

两套语汇**都不进 `CapabilityFailureCode`**（那是拒绝语汇，且要求每码被测试真的走通）。

### 6.4 视觉引用的有效性

> **范围说明**：本节定义视觉引用的**判据**（属地址模型），
> 但视觉引用的**实现**——截图、相似度比对、多尺度搜索、OCR——**归 A6**。
> A3 的观察链（§6.2 三查、§5.2 分片扫描）**全程不含截图**，也不调 `Overlay.highlight*`。
> 视觉引用只在两种情况下出现，两种都不在 A3：
> ① 页面 JS 通道降级（R9，A3 用的是 CDP）；② surface 内部（D2，划给 A6）。

视觉引用没有 locator，「重测」只能是对偶形式：

| 通道 | 重取 | 比对对象 | 判据 |
| --- | --- | --- | --- |
| DOM | 重新解析 + `getContentQuads` | 记录的 doc-rect | 空间容差 `T_geom` |
| **视觉** | **重截局部（rect + padding）** | 记录的小图 | **相似度阈值** |

**起手数值（M3 实测校准，非照搬老项目）**：

| 项 | 值 | 依据 |
| --- | --- | --- |
| 相似度阈值 | **0.70** | 正确目标在非整数倍缩放下 0.81–0.84，错误目标 −0.75；间隔约 1.56。**老项目的 0.9 会把正确目标判成不匹配** |
| 多尺度 | **[0.75, 1, 1.25]** | 沿用；仅在预测尺度不可用时兜底 |
| DPI 兜底 | **[0.5, 1/1.75, 1/1.5, 0.8]**，**仅 miss 时用** | 沿用 |
| B 类（动画）判据 | **MAD ≥ 1**（100 ms 两帧） | 实测：静态 0.00，CSS 动画 4.65，canvas 5.38 |

每条视觉引用必须自带 **`viewportTransform{scaleX, scaleY}`** 与 `T_point`。
缩放预测须过护栏：各向异性 skew ≤ 3%、预测值 ∈ [0.25, 4]、多引用离散度 ≤ 2%；
**过不了护栏就不给预测**，退回多尺度兜底。

**必须记录的假阳性**——像素相等不等于语义同一：同构兄弟（列表行）、纯色区、重复图标。
所以像素比对只能回答"这个位置上还是同一张画"。

| 类别 | 适用 | 有效期 |
| --- | --- | --- |
| **A 静态区域** | 普通页面上由视觉/OCR 得到的目标 | 分钟级（需唯一性确认） |
| **B 动画表面** | `<embed>` / `<canvas>` / `<video>` / GIF | `maxAgeMs` 短、【M3 定】，单次使用 |

三条护栏：① 长时效晋升时做一次低分辨率模板搜索，命中点多于 1 ⇒ 标 `ambiguous`，不许长时效；
② `ambiguous` 只可用于读，写操作须先消歧或重新 grounding；③ padding 只降边缘噪声，**不能消除同构兄弟**。

> **同构兄弟的假阳性已被实测证实**（评估报告 §2.8.7）：60 行文本完全相同的列表，
> 滚动一行后同一位置的相似度 **0.9306**——**高于 0.70 阈值**。所以阈值挡不住"相同的东西"，
> 必须靠唯一性确认。该项单次成本 **60 ms**（截图 20 + 扫描 39），因此 D7「仅在写操作前做」成立。

> **禁止**：在窗口不可见/被遮挡时做视觉判定——实测后台 rAF 被节流到 ~1 fps，拿到的渲染状态不可信（§8）。

## 7. 执行与回执

### 7.1 按动作类分治

| 动作类 | 路径 | 原子性 |
| --- | --- | --- |
| **semantic**（fill / focus / selectOption / setInputFiles） | 目标帧内一次脚本完成校验+执行 | **可真正原子** |
| **pointer**（click / drag / hover by point） | 帧内校验 → 主进程 `sendInputEvent` → 捕获监听记录落点 | **天然存在 TOCTOU 窗口，必须显式承认** |

指针类不可能帧内原子化：帧内 `el.click()` 是不可信合成事件，**到不了 PPAPI 插件进程**。

### 7.2 动作结果（回执字段，非失败码）

`exact` / `within` / `on-surface` / `miss` / `nothing` / **`unconfirmed`**。

> `unconfirmed`（监听未回）必须与 `nothing`（确认命中根）区分：前者不可重试。

### 7.3 补偿：按失败形态分治

| 失败形态 | 反应 |
| --- | --- |
| `hit-nothing` | 允许最多 1 次重试（门槛见下） |
| `occluded` | **不重试**，中止并上报"命中了观察外的元素" |
| `hit-miss` | **同一 observation 内不得重试**，须重新观察 |
| `stale` 族 | 不重试，重建引用 |

**重试门槛**：① 动作在**静态动作表**里被标 `retryable`（**Page Map 不提供该位**，否则不可信源可让写操作重放）；
② 形态属上表允许的；③ 重试前重新校验通过。默认上限 1 次。

**回滚不作动作级选项**（属 A4）；回执须留下足够证据供将来补偿。

### 7.4 记录

| 腿 | 内容 | 生命期 |
| --- | --- | --- |
| **记录腿** | `targetId` / `actualTargetId` / `hit` / `hitDxPx` / `hitDyPx` / `retryPolicy` / `refCode` | 环形缓冲（默认 500，纯内存） |
| **载荷腿** | 元素描述、rect、截图片素 | 仅即时返回值，**默认不落库** |

`hitDxPx`/`hitDyPx` 单位 **CSS px**、坐标系为**目标所在帧视口坐标**、符号 `实际 − 期望`。

## 8. 已知成本与风险

| 项 | 实测/评估 | 处置 |
| --- | --- | --- |
| 三查（校验） | 0.32 ms | 每动作做，无压力 |
| 观察（分片扫描 + 逐候选 AX） | **≈70 ms，最大阻塞 <10 ms** | 每步一次；见 §5.2 |
| ~~`getFullAXTree`~~ | **758 ms / 冻结 470 ms**（2000 行页面） | **禁止调用**（§5.1 第 1 条） |
| `capturePage` | 小矩形 3.89 ms / 全窗 5.66 ms（**固定开销主导，裁小只省 30%**） | 视觉引用偶发校验，不逐帧 |
| `getDocument({depth:-1})` | 4.49 ms | 尽量用局部接口 |
| **常驻 debugger** | 帧率无影响；内存 **+1.4 MB（attach）/ +2.2 MB（含三域）**；可与 DevTools 共存；**重复 attach 抛错** | 必须幂等保护；多标签按 2 MB/页 计预算 |
| **后台/隐藏页的渲染状态** | 隐藏窗口 rAF 被节流到 **~1 fps** | **后台观察的渲染不可信**：视觉判定与 B 类动画判定须先确认窗口可见 |
| 跨源 OOPIF | `frameTree` 不含、`pierce` 不穿透，必须 sessionId | 帧枚举走 `Target.setAutoAttach` |
| `Overlay.highlightQuad` | 会进截图 | 与 `capturePage` 互斥；**A3 不调用**，约束留给 A6 |
| `getNodeForLocation` | **只吃整数**（±0.5 px 量化）；视口外报错 | 计入 `T_geom`；命中前先确认点在视口内 |
| AX 树 per-frame | 子帧要 `{frameId}`，跨源要 sessionId | 按帧取 |

## 9. 验收

### 9.1 已有证据

| 项 | 状态 |
| --- | --- |
| 地址模型演示（8 步） | 完成，[可交互](../design/a3-address-model-demo.html) |
| 演示可复跑验证 | [`probe-a3-address-demo.cjs`](../../app/scripts/probe-a3-address-demo.cjs) **11/11 通过** |
| CDP 能力实证（8 项） | 完成，[报告 §2.8](../reports/2026-12-11-a3-page-map-assessment.md) |
| 成本实测 T1 / T2 / T2b | 完成，同上 |

### 9.2 待跑探针

| 编号 | 内容 | 依赖 |
| --- | --- | --- |
| ~~M3~~ | ~~误差分布 → `T_geom` / `T_pointMax`~~ | **已完成**（评估报告 §2.8.6）：quads 与 rect Δ=0；取整只来自命中入参与截图输出；相似度阈值定为 0.70；B 类判据 MAD ≥ 1 |
| ~~M1~~ | ~~跨源 OOPIF 动态挂载 + AX 大页面成本~~ | **已完成**（§2.8.7）：动态插入 3/3 自动挂载、移除会 detach；**`depth` 对扁平大页面无效**（2000 行 `depth:2` 仍 8000 节点），只有视口过滤有效 |
| ~~M2~~ | ~~sessionId 下的 DOMSnapshot + 多实例 embed~~ | **已完成**（§2.8.7）：可按 sessionId 调 `DOMSnapshot`；两个 embed 的 `backendNodeId` 为 18/20 且各自命中 —— **`surfaceId` 直接由 `backendNodeId` 派生** |
| ~~M4~~ | ~~同构兄弟假阳性率 + 唯一性确认耗时~~ | **已完成**（§2.8.7）：同构行 NCC **0.9306**（超 0.70 阈值，假阳性成立）；唯一性确认 **60 ms / 14 个候选** |
| ~~T3~~ | ~~常驻 debugger 副作用~~ | **已完成**（见评估报告 §2.8.4）：帧率无影响、内存 +2.2 MB、可与 DevTools 共存、重复 attach 抛错 |
| ~~T4~~ | ~~边界语义~~ | **已完成**（同上）：quads 是视口坐标且不裁剪、`display:none` 给空数组、跨源命中停在 `<iframe>` 且 `frameId` 是父帧 |

### 9.3 退出证据

1. 滚动/缩放/resize 之后重新查询：要么判同一目标，要么**明确判失效**，不允许静默漂移；
2. 两空间往返在容差内，超限**报错而非返回近似值**（依赖 M3，已有数值）；
3. 无适用域的坐标**在类型上不可表达**；
4. 三类 fixture（普通表单 / 复杂 iframe / Canvas-Flash）跑通，且通道一致（R6）、
   semantic 原子化（R8a）、pointer 产出回执（R8b/R8c）；
5. §6.3 的"码→行为"表**逐行**有对应用例；
6. 显式失败用例：列表滚动后视觉引用像素比对仍通过但语义已变，必须判 `ambiguous`
   —— **归 A6 验证**（A3 不截图，见 §6.4 范围说明）
   （实测 NCC 0.9306 已复现该场景，见评估报告 §2.8.7）；
7. closed root 经 CDP 通道可正常寻址；页面 JS 通道下如实标降级（R9）；
8. **换内核回归**：CDP 域（`Accessibility` / `DOM.getNodeForLocation` / `DOMSnapshot` / `Target.attachToTarget`）
   在目标内核上仍可用——本版实测基于 Chromium 156.0.8078.129，换基线必须复跑。

## 10. 开工前待确认

按"会不会阻塞开工"排序。**K 类不解决就不能动手。**

### K. 架构前提（阻塞）

> 编号改用 K/V/P/S/W 前缀，避免与工作流 A1–A6 重名。

| # | 事项 | 现状与风险 |
| --- | --- | --- |
| **K1** | **A3 与 A2 hub 的接口契约** | A2 的 `CdpSession` 只暴露 `children / getFrameTree / watchPage / commitIme / close`，**没有通用 `sendCommand`**；而 hub 对同一 `WebContents` 只维护一个 `Connection`，并且 `debugger.isAttached()` 时直接抛 `busy`。**A3 无法自己 attach，必须经 hub**。<br>需要定：① hub 是否开放受控的通用命令面；② `DOM` / `Accessibility` / `DOMSnapshot` 的 domain 启停是否照 `Page` 那样按消费者引用计数；③ sessionId（跨源子帧）的归属与回收归谁 |

> 这条决定 A3 的实现形态。若不解决，A3 要么重复 attach（抛错），要么绕开 hub 自建连接（违反 A2 的单物理连接约定）。

**可行性与代价（已读 `app/src/main/cdp-hub.ts` 源码确认）——改动是加法，不是重写：**

| 现状 | 对 A3 的意义 |
| --- | --- |
| `request(consumer, method, target)` 已是通用入口，但**把 params 丢了**（内部 `this.send(method, {}, target)`） | A3 要传坐标与 `backendNodeId`，**这是唯一必须改的签名** |
| domain 引用计数只对 `Page` 实现（`pageUsers`），`DOM` / `Accessibility` 没有 | **模式已存在**（订阅先于 enable、最后一个消费者才 `disable`），抽象成 `domainUsers(domain, target)` 即可 |
| `Consumer` 模型、`pending` 回收、`assertLive` 的 target 存活校验 | 全部现成，A3 直接受益，不用自己做失效传播 |
| `children` 已维护在 `this.children` | 跨源 sessionId 只需定"谁负责 detach" |

⇒ **A2 当时的设计（单连接 + 多消费者 + 域引用计数）是对的，A3 只是它的第二个消费者。**
所以现在起草**不算补手续**——A3 要的这些能力从来不在 A2 的验收范围里；
但也**必须现在动**：拖到 A3 按某个假设写完再改，代价会明显更高。

**接口增量已裁决**：[A3 ↔ A2 CDP Hub 接口契约](a3-cdp-session-contract.md)——
新增 `acquireDomain` / `send` / `withExclusive` 三个方法、**15 条规则（H1–H15）**、
方法分类表与 12 组测试，改动集中在 `cdp-hub.ts` 约 80–120 行，不触碰 A2 既有调用路径。

> **K1 状态：已裁决，待实现。** 实现顺序见契约 §10：
> H1（params 透传）是一切的前提；H10（子 target 句柄 + `generation`）会改 `children()` 返回类型，
> 必须**先于 A3 使用**落地。
>
> 三条裁决里有一条改变了原设计：**`Emulation` 从 `CdpDomain` 移除并归入禁止类（H8）**，
> 因为它会同时改变 quads 与 `capturePage` 的视口而不报错；另一条把视觉锁从
> `withVisualLock` 泛化成 `withExclusive(resource, run)`，且**锁挂在 `WebContents` 而非 `Connection`**。

### V. 数值待定（可边做边定）

| # | 事项 | 建议 |
| --- | --- | --- |
| B1 | Page Map 每步预算（候选数 / token 数） | 用 T2b 的口径跑真实站点定；起手可先用"视口内可交互全部 + 上限 300" |
| B2 | `T_pointMax` | M3 给了正负样本分布（0.81–0.84 vs −0.75），先按 0.70 阈值反推一个上限 |
| B3 | `maxAgeMs`（B 类动画表面） | M3 给 MAD ≥ 1 的判据，时效按 100 ms 起，实测再调 |
| B4 | 观察频率：每动作前是否重新观察 | AX 取用在大页面 **703 ms**（M1），**每动作重新观察不可接受**；倾向"按需 + 引用失效才重观察" |

### P. 产品确认

| # | 事项 | 需要确认什么 |
| --- | --- | --- |
| C1 | **A6 之前 Flash 内单次操作失败只能整段重来** | 这是范围事实（surface 内部不可观测），但要产品明确接受 |
| C2 | 观察开销进入交互体验 | 一步观察在大页面可达数百 ms；是否接受"Agent 步骤变慢"换取准确性 |
| C3 | 后台/隐藏页不做视觉判定 | 实测后台 rAF 节流到 ~1 fps；确认"后台不做视觉校验"这条限制可接受 |

### S. 安全与隐私

| # | 事项 | 说明 |
| --- | --- | --- |
| D1 | **AX 树含页面文本，会进 LLM 上下文** | 观察结果按 `source: 'untrusted-page'` 包装（架构 §14.3），但**是否需要对表单值/敏感字段做脱敏**尚未定 |
| **S2** | **`Accessibility` 域长持有会泄漏**：DOM 持续变化下，enable AX 比对照组多涨 **5.6 MB / 20 s** | 契约 **H16** 已定：`acquire → 读取 → disable`，不常驻。§5.2 的"逐候选取证"天然是短读，**按此实现不会积累** |
| D2 | 常驻 debugger 的权限边界 | 每页 +2 MB、可与 DevTools 共存；需确认"页面能感知到自己被调试"是否可接受（`navigator.webdriver` 无关，但 DevTools 协议风险存在） |

### W. 流程

| # | 事项 | 说明 |
| --- | --- | --- |
| E1 | T1/T2/T3/T4/M1–M4 的脚本仍在 `app/.tmp`（gitignore） | 与演示探针同样的问题：**审计者无法复跑**。建议参照 `probe-a3-address-demo.cjs` 收敛入库 |
| E2 | M2 独立复建与依赖校验仍欠账 | M3 整体验收前必须完成（见 [M2 收尾记录](m2-beta.md#5-收尾记录)） |

## 11. 回填位

| 项 | 内容 |
| --- | --- |
| 立项日期 | 2026-12-11 |
| 验收日期 | — |
| 构建/提交标识 | — |
| 验收结果 | — |
| 证据链接 | — |
| 遗留事项 | §10 的 A1 未解决前不开工；B 类数值待定；C/D 类待产品与安全确认 |

> 规则：验收完成前不写入任何"A3 已通过"表述；单个探针通过不等于 A3 验收。





