# A3 Page Map 与坐标：技术评估与实测报告

> **状态：已交付（技术评估完成，供 A3 立项使用）。** 本文**不是**验收记录，也不构成实现合同；
> 合同在 [A3 立项文档](../kickoff/a3-page-map.md)。
>
> 本文记录 2026-12-11 的讨论、外部调研、演示与**在本项目自编译运行时上的实测**，
> 以及过程中**被数据推翻的六次判断**。实测口径与复跑命令均随文给出。
>
> 配套材料：
> [A3 地址模型演示](../design/a3-address-model-demo.html)（8 步剧本，可交互）·
> [演示验证探针](../../app/scripts/probe-a3-address-demo.cjs)（11/11 通过）·
> [CDP 实证脚本](../../app/.tmp/a3-cdp-verify)（未入库，gitignore）·
> [证据截图](../evidence)。
>
> **诚实提示**：本文含多次自我推翻（几何代际、closed root 可寻址性、AX 树成本、剪枝方案），
> 否决与修正理由都留在原地不删。读结论前请先看对应的"修正记录"小节。

## 1. 问题起点

A3 的范围在 [M3 立项记录](../kickoff/m3-specialized-capabilities.md#候选工作流)里只写了一行：
「Page Map、TargetRef、Coordinate Plane」。而 [权威架构 §9/§10](../agent-automation-architecture.md#9-page-map-与观察)
把 Page Map 的字段、两阶段观察、通道选择、Coordinate Plane 的九个空间都写了，
但**没有定义**：值什么时候失效、命中意味着什么、点不到的边界在哪、误差允许多少。

本文指向一件事：**在写代码之前，先把「有效性」定义清楚。**

### 1.1 一个决定范围的判断

A3 的产物不是「一组正确的坐标」，而是**一个可查询、可转换、可追踪变化、可判断有效性的地址模型**。

判据很直接，来自演示：**坐标是一次测量，地址是一次解析**。裸 `x/y` 在页面变化后会静默失效——
滚动 190px 后，同一组坐标的落点从登录按钮变成列表项，没有异常、没有错误码
（[第 2 步](../design/a3-address-model-demo.html)，[截图](../evidence/2026-12-11-a3-demo-naked-drift.png)）。

如果 A3 交付的只是「坐标算得准」，上面这件事无法被表达，也就无法被检测。

外部同样有失败记录：视觉模型直接给像素坐标的实测命中率是 **0/15**，改成"给元素编号、让模型选编号"
后是 **15/15**，根因被总结为*"模型推理的那张图，和点击落下去的那个空间，不是同一个坐标系"*
（[第三方实测](https://www.scrapeless.com/en/blog/set-of-mark-browser-agent)）。
WebArena/WebVoyager 的工具代码里也有一段[坐标归一化补丁](https://huggingface.co/spaces/AUXteam/webvoyager_local_vision_models_free_api/blob/8c0f164fa0745cf684b815adf48bd83f4a652bae/utils_webarena.py)，
用除一个比例系数的方式绕开同一个坑。

## 2. 已实测的结论

以下每条都有可复跑的演示或探针支撑。

### 2.1 几何必须有适用域

| 结论 | 实测 |
| --- | --- |
| 同一元素在七个空间里有七组不同的数，不能互相替代 | 登录按钮：元素 CSS `(36.67, 96.80)`、屏幕 `(166.00, 201.00)`（zoom 125%） |
| 缩放会让**缓存几何**与当前几何分离，但地址仍然有效 | 缩放 125% 后，缓存值与重测值在截图空间相差 **38.00 px**（[截图](../evidence/2026-12-11-a3-demo-zoom-stale-geometry.png)） |
| 视觉引用在滚动后必须失效，且必须给原因码 | 返回 `spatial-stale`，不是「找不到」（[第 4 步](../evidence/2026-12-11-a3-demo-visual-stale.png)） |
| 表面重建后，视觉引用死、DOM 地址活 | 同时返回 `surface-rebuilt` 与 `VALID`（第 7 步） |

### 2.2 坐标换算的四个真实坑（构造演示时实际写错的地方）

1. **`getBoundingClientRect()` 给的是窗口客户区坐标，不是页面文档坐标。**
   根文档里的元素还包含滚动容器自身在窗口中的偏移。混用导致覆盖框比目标低 **145 px**。
2. **根文档的滚动量有两个来源。** `document.scrollingElement` 反映 window 滚动；
   若滚动发生在内层容器，它是 0。取错来源 → 整体偏移且不报错。
3. **iframe 内元素的 rect 是「父帧视口」坐标，不是窗口坐标。** 按窗口坐标转换会让嵌套坐标层层错位。
4. **`transform: scale()` 不改变布局尺寸。** 缩放后内容视觉溢出但滚动范围不变，目标被顶出可视区且滚不回来。

> **R1 任何数值型几何字段都必须与「适用域」成对出现**（frame、space、zoom、容差）。
> 单独出现的 `x/y` 不是数据，是 bug。

### 2.3 跨帧坐标不能靠逐层累加

演示最终收敛到 **帧内容原点的绝对坐标**：有了它，任意帧内坐标与根文档坐标只差一次加法。
累加式实现在两层嵌套时就已错位（坑 3）。

> **R2 跨帧坐标必须取「根文档坐标」的权威来源，不得自己逐层累加偏移。**
> **实现依据（2026-12-11 实测）**：`DOM.getContentQuads` 返回的就是根视口坐标——
> 对根文档内元素与 `getBoundingClientRect()` **偏差 0 px**；嵌套帧里的元素同样直接可得。
> 因此本条从"自建帧原点"改为"用 CDP 的 quad"，自研部分只剩可视化与校验。

### 2.8 CDP 实测：这些能力浏览器已经提供（2026-12-11）

在本项目自编译运行时（Electron 45.6.1 / Chromium 156.0.8078.129，`webContents.debugger.attach('1.3')`）
上逐项实测，**全部可用**：

| 能力 | 实测证据 | 取代了我们草案里的什么 |
| --- | --- | --- |
| `Page.getLayoutMetrics` | `cssLayoutViewport{1186×738,pageX,pageY}`、`cssVisualViewport{…,scale:1,zoom:1}`、`cssContentSize` | §3.1 的七空间定义；`zoom` 直接读 `cssVisualViewport.zoom` |
| `DOM.getNodeForLocation` | 返回 `{backendNodeId, frameId, nodeId}`——**`frameId` 确实存在** | 自研 `pickDeep` 逐帧递归；一步给出"命中谁"+"属于哪一帧" |
| `DOM.getContentQuads` | 普通元素 8 数；**旋转元素返回 8 个浮点角** | 自研几何与 R2 的帧原点累加 |
| `DOM.getDocument({pierce:true})` | **取到 closed root 内 button**：`{nodeId:42,backendNodeId:23}` | R9 的降级结论（见 §3.2.1） |
| `Accessibility.getFullAXTree` | 每节点带 `backendDOMNodeId`；**包含 closed root 内部节点** | Page Map 骨架 |
| `DOMSnapshot.captureSnapshot` | `layout.bounds / clientRects / offsetRects / scrollRects / textBoxes` | 备用几何来源 |
| `Target.attachToTarget({flatten:true})` | 返回 `sessionId`；Electron `sendCommand(m,p,sessionId)` 支持第三参 | 跨源 OOPIF 的独立接管 |
| `Overlay.highlightQuad` | 成功（但见下方坑 7） | 高亮渲染可以不自研 |

**页面缩放口径（Electron `setZoomFactor`，本项目的真实路径）**：

| | zoom=1 | zoom=1.5 |
| --- | --- | --- |
| `cssLayoutViewport` | 1186×738 | **790×492**（=1186/1.5） |
| `cssVisualViewport.zoom` | 1 | **1.5** |
| `devicePixelRatio` | 1.5 | **2.25** |
| `getContentQuads` / `getBoundingClientRect` | `40,40,120×30` | **完全不变** |

即 **CSS 坐标在页面缩放下不变，变化全部体现在 `cssVisualViewport.zoom` 与 `clientWidth/Height`**。
这正是 R1「值必须带适用域」的浏览器原生实现——协议自己就把值和它的域放在一起。

#### 2.8.1 T1 成本实测（2026-12-11，决定 D1 是否成立）

在自编译运行时上，走应用真实路径（`webContents.debugger.attach('1.3')` → `sendCommand`），
fixture 372 个 DOM 节点、含 open/closed shadow root 与 iframe、隐藏窗口、n=120：

| 调用 | p50 | p95 | max |
| --- | --- | --- | --- |
| `Runtime.evaluate`（基线） | 0.10 ms | 0.16 | 0.27 |
| `Page.getLayoutMetrics` | 0.10 ms | 0.22 | 0.66 |
| `DOM.getNodeForLocation` | **0.10 ms** | 0.18 | 0.30 |
| `DOM.getContentQuads` | **0.09 ms** | 0.17 | 0.30 |
| `DOM.describeNode` / `DOM.resolveNode` | 0.10 / 0.09 ms | 0.18 | 0.41 |
| **三查 = 3×CDP（describe+quads+hit）** | **0.32 ms** | 0.67 | 1.08 |
| 三查合一（单次 `Runtime.evaluate`） | 0.15 ms | 0.20 | 0.34 |
| `capturePage`（小矩形 120×30） | **3.89 ms** | 5.00 | 5.29 |
| `capturePage`（全窗 1200×800） | 5.66 ms | 6.96 | 9.00 |
| `DOM.getDocument({depth:-1})` | 4.49 ms | 5.96 | 8.30 |
| **`Accessibility.getFullAXTree`** | **16.65 ms** | 17.72 | 19.94 |

**三条结论，直接改设计：**

1. **D1「取消代际」成立，而且不是勉强成立。** 一次三查 **0.32 ms**，比原先担心的"十几毫秒"低两个数量级。
   每动作做一次完全无所谓；之前的整个论证是对的，只是当时没有数据。

2. **AX 树贵，但"贵"的量级取决于你怎么取**（下表是同一份树的不同取法）：

   | 取法 | 节点数 | payload | 耗时 |
   | --- | --- | --- | --- |
   | `getFullAXTree`（原始） | 737 | **272.6 KB** | 16.6 ms |
   | **剪枝后**（近似 BrowserGym 过滤） | **123** | **82.3 KB**（30%） | 剪枝 CPU **0.074 ms** |
   | `getFullAXTree({depth:2})` | 131 | **48.5 KB** | — |
   | `getFullAXTree({depth:3})` | 374 | 171.8 KB | — |
   | `getFullAXTree({depth:4})` | 617 | 243.5 KB | — |
   | `getPartialAXTree({backendNodeId})` | **1** | **675 B** | — |

   ⇒ **"整页拉 AX 不可行"这个结论是错的，我上一轮下早了**——那 272 KB 是**未剪枝的协议原文**，
   而业界消费的从来是剪枝后的树。**剪枝成本可忽略（0.07 ms），真正的成本是 Blink 计算 AX 树本身（~17 ms）**，
   与剪不剪枝无关。

3. **两阶段观察有协议级实现**：`getFullAXTree({depth:2})` 就是 Overview（48 KB），
   `getPartialAXTree({backendNodeId})` 就是 Inspect（675 B/节点）。
   [架构 §9](../agent-automation-architecture.md#9-page-map-与观察)要求的"Overview 低成本 / Inspect 按区域"，
   不需要自研调度，直接映射到这两个 API。

4. **`capturePage` 的固定开销占绝对主导**：小矩形 3.89 ms vs 全窗 5.66 ms——**裁小块只省约 30%**。
   ⇒ §3.3 的"重截局部做像素比对"成本约 **4 ms/次**，可用于偶发校验，
   **不能用于逐帧**；且"截小一点就便宜"这个直觉是错的。

> 口径：隐藏窗口、372 节点 fixture。真实站点更大，AX 树成本会显著上升；
> 可见窗口/复杂合成页面的 `capturePage` 也可能更贵。这些数字是**下界**，不是上限。
> 另外，剪枝用的是**近似** BrowserGym 的规则（ignore generic/none/InlineTextBox/StaticText 等 +
> 去冗余静态文本），不是它的完整实现。

#### 2.8.2 T2 多站点实测（2026-12-11，决定 D5 的预算形态）

同一套取法（原始 → 剪枝 → 计数）在本地合成页与真实站点上的结果：

| 页面 | DOM | AX 节点 | 原始 payload | 取 AX 耗时 | 剪枝后 | 保留率 | **可交互元素丢失** |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 合成·浅文档 | 10 | 18 | 7 KB | 1.8 ms | 5 | 27.8% | 0 |
| 合成·深嵌套 14 层 | 47 | 87 | 30 KB | 2.5 ms | 15 | 17.2% | 0 |
| **合成·2000 行列表** | 8006 | **18004** | **6881 KB** | **739.6 ms** | **4001** | 22.2% | 0 |
| 合成·表单 300 控件 | 506 | 904 | 490 KB | 34.2 ms | 502 | 55.5% | 0 |
| 合成·Shadow 80 个 | 87 | 564 | 197 KB | 14.0 ms | 81 | 14.4% | 0 |
| example.com | 6 | 38 | 14 KB | 2.2 ms | 2 | 5.3% | 0 |
| **4399.com** | — | **5218** | **2168 KB** | **153.1 ms** | **1812** | 34.7% | 0 |
| baidu.com | — | 90 | 35 KB | 3.7 ms | 22 | 24.4% | 0 |
| MDN/Accessibility | — | 1182 | 433 KB | 34.2 ms | 261 | 22.1% | 0 |
| **news.163.com** | — | **4198** | **1532 KB** | **127.7 ms** | 966 | 23.0% | 0 |
| bilibili.com | — | 904 | 324 KB | 23.4 ms | 94 | 10.4% | 0 |
| github.com | — | 3 | 1 KB | 10.1 ms | 1 | 33.3% | 0 |

> github.com 只有 3 个 AX 节点，**明显不是真实首页**（多半是反爬/中转页），
> 该行不作为"github 很小"的证据。bilibili 的 904 节点同理需存疑。

**四条结论：**

1. ~~**剪枝解决不了"大页面"**~~ → **这条结论下错了方向，已由 §2.8.3 修正**。
   我当时把"去掉噪声但保留结构"当作剪枝，于是 4399 剪完仍有 1812 节点。
   业界成熟做法是**只留可交互子集 + 换紧凑表示**，两步之后 4399 只剩 **345 行 / 11 KB**。
2. **AX 取用成本随内容超线性上升**：2000 行列表要 **740 ms / 6.9 MB**。
   取一次 AX 可以接受（每步一次），但**绝不能每动作一次**——这正好与 T1 的"三查 0.32 ms"互补：
   **校验便宜、观察贵**。
3. **我自己的剪枝规则曾经丢 33 个可交互元素**（4399 首轮）。
   定位后确认元凶是"名字与父相同且无子则删"的去冗余步骤——
   **一旦把可交互角色豁免出去，全部页面 lost 归零**。
   ⇒ 这给 D5 的裁剪规则加了一条硬约束（见 R10）。
4. **E13（Puppeteer #14284）不是传闻**：我复现了同类事故，只是发生在自己的近似实现里。

> **R10 裁剪规则不得删除可交互角色。** 去冗余、折叠、泛化等任何裁剪手段，
> 对"可交互 + 有名/有状态"的节点一律豁免；保留率必须作为**门禁用例**逐站点回归，
> 而不是抽样目测。

#### 2.8.3 T2b 四种口径对照（决定 D5 的正确形态）

同一批页面，四种取法的实测（视口 1280×900）：

| 页面 | A 原始 AX | B 去噪保结构 | C 只留可交互 | **D 视口 ∩ 可交互** | **E D 的紧凑 DSL** |
| --- | --- | --- | --- | --- | --- |
| **4399** | 5218 / 2168 KB | 1812 | 2139 / 1134 KB | **345 节点 / 173 KB** | **345 行 / 11 KB（1%）** |
| 163 新闻 | 3840 / 1421 KB | 928 | 1276 / 627 KB | 107 / 50 KB | **107 行 / 3 KB** |
| MDN | 1182 / 433 KB | 261 | 316 / 166 KB | 69 / 35 KB | **69 行 / 2 KB** |
| 百度 | 90 / 35 KB | 22 | 38 / 20 KB | 23 / 11 KB | **23 行 / 1 KB** |

**这张表推翻了上一节的主结论，也推翻了"需要硬上限砍内容"的设想：**

1. **C 单独不够**：只留可交互仍有 2139 节点 / 1134 KB（占原始 52%）——
   因为要保持祖先链且原始 JSON 每个节点 500–700 B，绝大部分是样式与属性对象。
2. **D（视口∩可交互）是关键一步**：4399 降到 **345 节点**。这就是
   [BREAKINGWEB 说的 "visible, addressable, clickable subset"](https://browse-export.arxiv.org/pdf/2609.35814)、
   [BrowserGym 的 `filter_visible_only` + `filter_with_bid_only`](https://github.com/servicenow/browsergym/blob/HEAD/browsergym/core/src/browsergym/utils/obs.py)、
   以及 [Claude 浏览器工具的 `filter: "interactive"`](https://platform.claude.com/docs/zh-CN/agents-and-tools/tool-use/browser-use-tool) 在做的事。
3. **E（换表示）才是数量级的那一步**：同样 345 个节点，原始 JSON 173 KB → 紧凑 DSL **11 KB（1%）**。
   原始 AXNode JSON 根本不是"压缩过的表示"，它带着一整套样式/属性对象。
   [grip 的实测](https://pypi.org/project/grip-browser/0.8.7/)甚至记录过
   **a11y 快照在链接密集页上比原始 HTML 还大**（13,773 vs 13,701 token）——
   "a11y 树很紧凑"是典型页面的性质，不是 a11y 树的性质。
4. 对照外部数据：[一份独立实测](https://www.scrapeless.com/en/blog/accessibility-tree-web-scraping)
   在目录页上得到 full AX 5,951 token、**交互角色过滤后 742 token / 114 节点**——与本表的比例一致。

> **D5 的形态据此改写**：预算不是"给一棵大树加硬上限"，而是
> **视口∩可交互（默认）+ 紧凑 DSL（默认）+ 其余作为兜底**。
> 硬上限只需覆盖病态页面（如 2000 行列表那种），不再是主要手段。

#### 2.8.4 T3 / T4：副作用与边界语义（2026-12-11）

**T3 · 常驻 debugger 的副作用**（可见窗口、动画页、3 s 采样）：

| 条件 | 帧率 | 长帧（>50 ms） | 渲染进程内存 |
| --- | --- | --- | --- |
| 不 attach | 240.0 fps | 0 | 91,672 KB |
| attach（未 enable 域） | 240.2 fps | 0 | 93,064 KB（**+1.4 MB**） |
| attach + `Page`/`DOM`/`Accessibility` | 240.1 fps | 0 | 93,888 KB（**+2.2 MB 累计**） |

- **帧率无影响**；内存代价约 **2 MB/页**（含三个域），可接受但需计入多标签预算。
- **与 DevTools 共存**：attached 时 `openDevTools()` 成功，`sendCommand` 仍正常。
- **重复 attach 抛错**：`Debugger is already attached to the target` ⇒ attach 必须幂等保护。
- **PPAPI 仍出帧**：SWF 页在 attached 状态下截图 600×450、采样到 11 种颜色（非纯色）。
- **隐藏窗口 rAF 被节流到 ~1 fps**（同一脚本 `show:false` 时三档都是 1 fps）——
  这不是 debugger 的副作用，但**直接推翻了"后台观察拿到的渲染状态可信"这个假设**，
  与审计提过的 G2（节流导致动画表面被误判为静态）同源。

**T4 · 边界语义**（决定性细节）：

| 观察 | 结论 |
| --- | --- |
| `getContentQuads` 的坐标系 | **视口坐标**。滚动 300 px 后同一元素 `y: 120 → −180`，与 `getBoundingClientRect` 一致 ⇒ 文档坐标 = quad + scroll |
| 被 `overflow:hidden` 裁剪的元素 | **仍返回完整盒子**（不按可见区裁剪）⇒ 遮挡/裁剪**必须靠命中测试**，不能用 quads 判断可见性 |
| `display:none` 的元素 | 返回 **`ok: true` + 空数组**（不是错误）⇒ 必须把"空 quads"当作"无盒" |
| 视口外的元素 | **仍返回坐标**（不报错） |
| 命中视口外/负坐标 | `No node found at given location` |
| **同源 iframe** | 命中**进入子帧**，返回子帧节点，`frameId` = **子帧** |
| **跨源 OOPIF** | 命中返回 **`<iframe>` 元素本身**，`frameId` = **父帧** ⇒ 这就是 OOPIF 边界的检测规则 |
| 页面 JS 的 `elementFromPoint` | 对同源/跨源 iframe **都只返回 `<iframe>` 元素**，不进子帧 |
| `includeUserAgentShadowDOM` / `ignorePointerEventsNone` | 本组用例下无差异 |

> **可直接落地的两条**：
> ①「命中结果是 `<iframe>` 且 `frameId` 等于当前帧」⇒ 判定为 OOPIF 边界，
> 要进去必须 `Target.attachToTarget` 取 sessionId；
> ② quads 为空数组 ⇒ `not-visible`，不是异常。

#### 2.8.5 老项目（BaoFlashBrowser）自动化实现的可用遗产

老项目是 Electron 11 / Chromium 87、用户脚本形态，**代码不可直接搬**（我们没有 `webview`、有 CDP）。
但它把同一批问题在真实产品里跑过，留下了**具体数值和失败教训**。源码在本机
`D:\java_workspace\BaoFlashBrowser`，以下逐条标注文件与位置。

| 老项目的做法 | 位置 | 对我们的价值 |
| --- | --- | --- |
| 模板匹配阈值 **0.9**；多尺度 **[0.75, 1, 1.25]**；DPI 兜底 **[0.5, 1/1.75, 1/1.5, 0.8]**，且注明"**仅 miss 时的兜底，不参与常规快跑**" | `src/shared/automation/vision-policy.ts:1-9` | **我们 §3.3 的"相似度阈值"一直没数**——这里有一个在产线跑过的起点 |
| 每个引用自带 `viewportTransform{scaleX, scaleY}`，用它做缩放预测 | 同上 `:28-69` | 这正是 **R1「值必须带适用域」** 的实现形态：存变换本身，而不是存一个 `transformVersion` 计数器（我们已按此方向取消代际） |
| 缩放预测带**有效性护栏**：各向异性 skew ≤ 3% 才接受、预测值须落在 [0.25, 4]、多引用间离散度 ≤ 2%，否则**返回 undefined 交给兜底** | 同上 `:52-69` | 与我们"声明不了 `T_point` 就不许声称 `within`"是同一思路：**算不准就不给预测** |
| 捕获类型分 `viewport` / `region` / `surface` 三类，各自不同的缩放语义（region 恒为 1） | 同上 `:37-97` | 比我们的"A/B 两类"更细，可直接采用为引用分类的第三维 |
| **"DPI 兜底"专治物理像素 vs 逻辑像素**：注释写明外部截图常是 Windows 物理像素，而 BrowserView 帧是逻辑像素 | 同上 `:3-8` | **与我们 T4 实测的"`capturePage` 返回物理像素（120×30 CSS → 180×45 @DPR1.5）"是同一个坑**，老项目已为它建了兜底梯子 |
| Surface 绑定记住 `viewport{width,height}`；**视口尺寸一变就重新探测** | `automation-frame-assistant.user.js:650-657` | 这是"几何变化要判失效"的**具体而窄的落法**：只对 surface 绑定做，不搞全局代际 |
| `visibleGameSurfaceRect()` 把 surface 矩形**按视口裁剪** | 同上 `:643-649` | 与我们 T4 的"quads 不按 `overflow` 裁剪"正好互补：老化项目自己补了裁剪 |
| 坐标为**相对 surface 的归一化 0..10000**，并显式记视口尺寸做步长补偿 | 同上 `:658-668` | 就是我们 §4.1 的"surface 局部/归一化坐标"，且给了具体刻度 |
| Surface 指纹 token `BFG1:`（base64 了 version/kind/label/source/frameUrl/width/height） | 同上 `:671-676` | **surface 上的 `DurableTargetSpec` 先例**：可序列化、带来源与尺寸、带版本号 |
| 识别前**先把面板收起**，等 **260 ms** 过渡结束再截帧；注释写明"过渡会被截进识别帧" | 同上 `:291-306` | 与我们"`Overlay.highlightQuad` 会进截图"是同一类污染，他们用**时间**解决 |
| 用 `viewport revision` 变化 → **重试捕获**；并有 REPRO 用例："运行时页面缩放与授权时不同"导致匹配失败，改为**重算 surface 缩放** | `tests/automation-vision-policy.test.ts:72`、`:337` | **缩放不一致是真实踩过的 bug**，不是假想；我们把它列为 `transform-stale` 是对的 |

**不适用**：OCR sidecar（Paddle/Tesseract，属 A6）· `webview` 形态的注入通道 · 用户脚本打包分发。

> **净结论**：老项目没有给我们"新架构"，但给了三样东西——
> ① 一组**在产线跑过的数值**（阈值 0.9、多尺度、DPI 兜底）；
> ② 一个**更细的引用分类**（viewport / region / surface）；
> ③ 两条**已经付过代价的教训**（物理像素 vs 逻辑像素、过渡动画污染截帧）。

#### 2.8.6 M3 标定实测（2026-12-11）：容差、相似度阈值、动画判据

**A. 坐标与像素换算（又抓到一个单位陷阱）**

| zoom | quad 尺寸 | quad − rect | 截图输出 | 物理像素/CSS px | `devicePixelRatio` |
| --- | --- | --- | --- | --- | --- |
| 1 | 120×60 | **0 / 0** | 180×90 | 1.5 | 1.5 |
| 1.25 | 120×60 | **0 / 0** | 225×113 | 1.875 | 1.875 |
| 1.5 | 120×60 | **0 / 0** | 270×135 | 2.25 | 2.25 |

- **`getContentQuads` 与 `getBoundingClientRect` 在各档缩放下完全一致（Δ=0）**——R2 的"用 CDP quad"没有精度损失。
- **新陷阱**：`capturePage(rect)` 的 rect 是 **DIP**，不是 CSS px。DIP = CSS × zoom；
  输出物理像素 = CSS × `devicePixelRatio`（该值已含 zoom：zoom 1.5 时 dpr 由 1.5 变 2.25）。
  按 CSS 直接传会在 zoom≠1 时截到错误区域——本轮第一版就因此让相似度一路掉到 0.30。
- 非整数缩放下截图尺寸有 **±0.5 物理像素**的取整（225×113 而理论 225×112.5）。

**B. 视觉相似度：老项目的 0.9 阈值在本内核上偏严**

以 zoom 1 的目标按钮为参考帧，逐档放大后比对：

| zoom | 截图尺寸 | 网格归一化 NCC | **按预测尺度重采样后 NCC** | 与"另一个元素"的 NCC |
| --- | --- | --- | --- | --- |
| 1 | 180×90 | 1.000 | **1.000** | −0.749 |
| 1.1 | 198×99 | 0.998 | **0.836** | −0.758 |
| 1.25 | 225×113 | 0.994 | **0.813** | −0.762 |
| 1.5 | 270×135 | 0.997 | **0.817** | −0.757 |
| 1.75 | 315×158 | 0.999 | **0.830** | −0.756 |
| 2 | 360×180 | 0.999 | **0.970** | −0.758 |

- 内容本身**尺度不变**（网格归一化后 0.994–1.0）；
- 但按最近邻重采样回参考尺寸后，**非整数倍缩放只有 0.81–0.84**；
  zoom 2 能到 0.97 是因为 2× 是整数倍、最近邻退化为精确取样。
- **负样本稳定在 −0.75 附近**，与正样本间隔约 **1.56**，分离度极大。

⇒ **结论：0.9 在"最近邻重采样"这条实现上会把正确目标判成不匹配（0.81 < 0.9）。**
两条可行路线：① 起步阈值降到 **0.7**（间隔仍然极宽，安全）；
② 改用面积/双线性重采样后再评估 0.9。**不要照搬 0.9。**

**C. 动画表面判据：MAD 足够干净**

同一区域相隔 100 ms 两次采样：

| 区域 | NCC | **MAD** |
| --- | --- | --- |
| 静态 `div` | 1.000 | **0.00** |
| CSS 动画 `div` | 0.884 | **4.65** |
| canvas 每帧重绘 | 0.808 | **5.38** |

⇒ **B 类（动画表面）判据可用 `MAD ≥ 1`**（静态为精确 0，动画 4.6–5.4），
NCC 也能分（1.0 vs 0.81–0.88）但间隔较窄，**优先用 MAD**。

> 附：这三组都必须在**可见窗口**下测——隐藏窗口 rAF 被节流到 ~1 fps（§2.8.4），
> 动画类样本会退化成"看起来静止"。

#### 2.8.7 M1 / M2 / M4 实测（2026-12-11）

**M1 · 跨源 OOPIF 的动态挂载**

| 观察 | 结果 |
| --- | --- |
| 动态插入 3 个跨源 iframe | **3/3 收到 `Target.attachedToTarget`**（`type: iframe`） |
| 移除其中一个 | 收到 **1 条 `Target.detachedFromTarget`** |
| `Target.getTargets` | 3 个子帧都在列表里 |

⇒ `Target.setAutoAttach({flatten:true})` 对**运行时新增**的跨源帧可靠，不需要轮询补挂。

**M1 · AX 树在 2000 行页面上的成本**

| 取法 | 节点 | payload | 耗时 |
| --- | --- | --- | --- |
| `getFullAXTree` | 18,003 | 6,784 KB | **703.6 ms** |
| `depth:2` | 8,003 | 4,006 KB | 488.4 ms |
| `depth:4` | 18,003 | 6,784 KB | 678.9 ms |
| 只留可交互 | 4,000 | 2,562 KB | — |

⇒ **`depth` 对扁平页面几乎无效**（2000 行都挂在浅层，`depth:2` 仍有 8000 节点）。
大页面的唯一有效手段是**视口过滤**，这与 §2.8.3 的结论一致：`depth` 适合"深树浅看"，不适合"宽树"。

**M2 · sessionId 下的 DOMSnapshot 与多实例 embed**

| 观察 | 结果 |
| --- | --- |
| 跨源子帧的 `DOMSnapshot.captureSnapshot` | **可按 sessionId 调用**：`ok`、6 个节点、有 `bounds` |
| 一页两个 `<embed>` | `backendNodeId` 分别为 **18 / 20**，quads 各自独立 |
| 分别命中两个 embed 的中心 | **都返回自身**（`matchesSelf: true`） |

⇒ **`surfaceId` 可以直接由 `backendNodeId` 派生**，不必自己按 DOM 顺序编号。
（注意：iframe 的 target 在 `about:blank` 阶段就 attach，那时 URL 还不是最终地址——
按 URL 过滤会拿不到 sessionId。**按 `type === 'iframe'` 取**。）

**M4 · 同构兄弟的假阳性（退出证据 6 的实测）**

60 行**文本完全相同**的列表，模板取自第 3 行：

| 比对对象 | NCC | 结论 |
| --- | --- | --- |
| 滚动恰好一行后，同一屏幕位置 | **0.9306** | **超过 0.70 阈值 ⇒ 判为"有效"，但语义已变** |
| 背景与文字都不同的一行 | 0.4266 | 低于阈值，正确拒绝 |

⇒ **阈值能挡住"不同的东西"，挡不住"相同的东西"。** 这正是必须引入唯一性确认的原因。

**唯一性确认的成本**（低分辨率模板搜索，步长 4 px）：

| 项 | 值 |
| --- | --- |
| 命中峰 | 34 |
| 合并后候选 | **14 个** |
| 截图 | 20 ms |
| 扫描 | 39 ms |
| **合计** | **60 ms** |

⇒ 候选数 > 1 ⇒ 必须标 `ambiguous`；**60 ms 的单次成本使"仅在写操作前做"（D7）成立**。

> 测量装置两次出错，都记在这里：① 首版每行文本带序号，行与行其实不同，假阳性等于没测；
> ② M2 首版按 URL 过滤子帧事件，而 iframe 在 `about:blank` 阶段就 attach，永远拿不到 sessionId。

#### 2.8.8 两条调研结论（2026-12-11）：WebMCP 用不了、AX 域长持有会漏

**① WebMCP：本机构建上不可用，不作为 A3 依赖**

Chromium 149–156 是 WebMCP 的 origin trial 窗口，而本项目内核正是 156，所以值得验。
在四种启动模式下探测 `document.modelContext` / `navigator.modelContext`：

| 启动模式 | `document.modelContext` | `navigator.modelContext` |
| --- | --- | --- |
| 默认 | `undefined` | `undefined` |
| `--enable-blink-features=WebMCP` | `undefined` | `undefined` |
| `--enable-features=WebMCP` | `undefined` | `undefined` |
| 两者同时 + `WebMCPTesting` | `undefined` | `undefined` |

**结论：不可依赖。** 需要说明边界——origin trial 的开关按**来源**通过 token（`Origin-Trial` 头或 meta）下发，
而探测用的是 `data:` URL，本来就没有来源，**因此不能断言"未编入内核"**；
但可以断言"**不申请 token 就拿不到**"。A3 不把 WebMCP 当路径，只留一条"将来若可用则作为高精度补充"的记录。

**② 常驻 `Accessibility.enable` 会泄漏内存（有对照）**

调研发现 Chromium 存在"只有 DevTools/CDP 打开无障碍、没有真实屏幕阅读器时
`pending_objects_to_serialize_` 无界增长"的问题。在本运行时上做了**带对照组**的实测：
同一页面（每 50 ms 增删一个节点、上限 400 个子节点），20 秒采样：

| 组 | t=0 | t=5s | t=10s | t=15s | t=20s | 增量 |
| --- | --- | --- | --- | --- | --- | --- |
| **对照：不 enable AX** | 100,656 KB | 101,724 | 101,632 | 102,040 | 102,776 | **+2.1 MB** |
| **实验：enable AX** | 103,708 KB | 107,372 | 108,744 | 109,328 | 111,376 | **+7.7 MB** |

**差值约 5.6 MB / 20 s（≈0.28 MB/s）**，且这是在 DOM 持续变化的压力条件下。
静态页面不会这样涨；但自动化会话恰恰经常陪着 SPA/计时器页面。

⇒ **契约新增 H16：`Accessibility` 域不得长持有**——`acquire → read → disable`，
不要在整个会话期间持有。另观测到 `Accessibility.disable()` 之后内存未回落
（该次观测时页面仍在变化，故只作现象记录，不作结论）。

> 又一次测量装置错误（记录备查）：第一次"带 flag"的探测脚本里**根本没 append 任何 switch**，
> 变量名写着 `withFlag` 而已。补测四个模式才有上表。

#### 2.8.9 根本解法实测：把一次大读切成很多小读（2026-12-11）

上一节把"AX 长读冻结主线程"当成需要**避免**的问题。进一步调研后确认：
**阻塞本身无法消除**——Chromium 自身的无障碍架构文档写明 AX 树住在渲染进程，
浏览器进程读它自古就是阻塞 IPC（早年的 proxy-tree 方案正因如此被弃用）。
Chrome 官方的长任务指引给的也是同一个方向：`scheduler.yield()` + **50 ms 预算内分段**。

所以问题变成：能否把一次 758 ms / 冻结 470 ms 的读，切成多次小读？

| 取法 | 耗时 | rAF 帧数 | **最大阻塞** | >50 ms 的帧 | 产出 |
| --- | --- | --- | --- | --- | --- |
| `getFullAXTree` 一次 | **758.3 ms** | 70 | **470.7 ms** | 1 | 18,004 节点 |
| 按容器 `getPartialAXTree(#list)` | 1 ms | 0 | 0 ms | 0 | **1 个节点（不含子树）** |
| **分片扫描几何，8 ms 预算** | **20.3 ms** | 4 | **8.3 ms** | 0 | 8,003 个元素 |
| 分片扫描几何，4 ms 预算 | 15.2 ms | 4 | 4.4 ms | 0 | 8,003 个元素 |
| **逐节点 `getPartialAXTree` × 50** | **7.6 ms** | 2 | 4.3 ms | 0 | 50 个节点 |

**三条结论：**

1. **"按容器分片读 AX"这条路不通**：`getPartialAXTree` 只返回该节点（加祖先链），
   **不返回子树**——所以拿不到"一次读一小块 AX"的粒度。这是一个有用的否定结果。
2. **但逐节点读极便宜**：50 次共 7.6 ms，≈**0.15 ms/次**，基本就是 IPC 成本，
   AX 计算本身几乎免费。
3. **几何扫描分片后毫无压力**：8,003 个元素 20 ms，单次阻塞 8.3 ms（4 ms 预算时 4.4 ms）。

⇒ **可行形态**：分片扫描几何定位候选（≈20 ms，阻塞 <10 ms）→ 只对候选逐个取 AX
（300 个 ≈45 ms，单次阻塞 <1 ms）→ 合成 DSL。合计 **≈70 ms、最大阻塞 <10 ms**，
语义仍来自 Blink 的 AX 而非自行推断。

**这是用户态的根本解，不需要内核补丁。** 内核那条候选（Blink 内做过滤+紧凑序列化）
因此从"值得做"降级为"暂无必要"，其触发条件不再是"大页面慢"，而是
"即便按上法仍需进一步降低单步开销"。

> 测量装置错误（记录备查）：本脚本第一版在 `send` 包装里引用了浏览器侧的 `window`；
> 第二版因默认 userData 被占而 `Unable to move the cache` 直接起不来。
> 两者都不是结论问题，但都得先修才能出数。

#### 2.8.10 R1：候选 → CDP 节点的桥（2026-12-11）

设计观察链路时假设可以「脚本出候选 → `objectId` → `DOM.requestNode` → 节点」。
核对协议后发现两个硬事实，之后实测又推翻了第三条假设。

**三个否定结果：**

| 假设 | 实测 |
| --- | --- |
| 一次 `Runtime.evaluate` 能给每个候选一个 `objectId` | ❌ 只回**整个返回值**的一个 `objectId`；拆元素要 `Runtime.getProperties`，等于多开第二个 `Runtime.*` |
| `DOM.describeNode` 能给出 `parentId`，从而沿 DOM 祖先链回溯 | ❌ **`parentId` 不返回**，walk 在第 0 跳就断 |
| 命中测试返回的就是候选本身 | ❌ 点 `<button><span><b>` 的中心，返回的是 **`<b>`**（role=`none`） |

**七种形态的命中结果：**

| 候选 | 命中自身 | 说明 |
| --- | --- | --- |
| 容器 div / 普通按钮 / 四层嵌套按钮 / 纯文本 p | ✅ | — |
| 按钮内含 span/b | ❌ | 返回最内层 `<b>` |
| 被浮层遮挡的按钮 | ❌ | 返回浮层（**这是正确行为**） |
| 半出视口 | ❌ | `No node found`（中心已在视口外） |

**解法：`getPartialAXTree({fetchRelatives:true})` 带回祖先链。**

命中 `<b>` 时，一次调用拿到的 role 序列是
`["none","button","generic","none","RootWebArea"]`——按钮就在里面，5 节点 / 2.3 KB。

**成本（p50, n=50）**：

| 调用 | p50 |
| --- | --- |
| `getPartialAXTree(false)` | 0.174 ms |
| **`getPartialAXTree(true)`** | **0.325 ms** |
| `getNodeForLocation` | 0.090 ms |

⇒ 带祖先**不到两倍**，不必为省钱先取一次再补。

**最终链路（不需要 `Runtime.*`）**：

```
script 出 rect（只是几何提示）
  → getNodeForLocation(中心)           0.09 ms
  → getPartialAXTree(fetchRelatives:true) 0.33 ms → 祖先链 + role
  → 取最近的交互型祖先为目标
  → getContentQuads(目标)               0.10 ms
──────────────────────────────────────
单候选 ≈ 0.5 ms；300 候选 ≈ 150 ms，单次阻塞 < 1 ms
```

> 300 候选的 150 ms 比早先估的"≈70 ms"高，因为那版假设了 `fetchRelatives:false`。
> 但仍远优于 `getFullAXTree` 的 758 ms / 冻结 470 ms。

**副产品**：脚本产出的只是几何提示，**身份一律来自命中测试 + AX 祖先链**。
于是"把脚本里的 JS 对象映射回 CDP 节点"这个缺口根本不存在——H21 原设想的 `objectId` 路线作废。

#### 2.8.11 观察链路的三个补充实测（2026-12-11）

R1 闭合后的红队又提出三条，它们都要变成规则，所以逐个验证。

**① 交互型角色的假阴性（H27 的依据）——成立**

| 元素 | AX role | 属性 | 能否判为交互 |
| --- | --- | --- | --- |
| `<li onclick>` | `listitem` | `level` | ❌ |
| `<div onclick>` | `generic` | — | ❌ |
| `<span onclick>` | `generic` | — | ❌ |
| `<div role=button tabindex=0>` | `button` | `focusable` | ✅ |
| `<td contenteditable>` | `LayoutTableCell` | `focusable, editable` | ✅ **靠属性兜住** |
| 原生 `<button>` | `button` | `invalid, focusable` | ✅ |

⇒ **AX 看不到事件监听器**。纯 `onclick` 的 `li`/`div`/`span` 确实识别不出，
所以 `isInteractive()` 在角色闭集之外**必须**补 `focusable`/`editable` 属性信号，
识别不出时按 H27 回退到命中项而非丢弃。

**② 折叠比预想严重（H28 的依据）**

一个按钮内 7 个内联子元素（span×3 / b×2 / i×2）作为候选，逐个打点：

```
候选 7 个 → 解析出 1 个不同目标（backendNodeId=14），折叠比 0.143
每个候选的命中项各不相同（24/25/26/27/28/29/30），但目标全是 14
```

⇒ 不去重的话，Page Map 会输出 **7 条指向同一按钮**的条目。若一页 300 个候选
落在少数容器里，地图会被同构条目灌满。

**③ AX 链是否到根（H32 判据）——可用**

`#many` 的链共 **11 节点**，role 序列为
`button / generic ×7 / none ×2 / RootWebArea`，**含 `RootWebArea`**。

⇒ "链不含 `RootWebArea`" 是可用的截断判据。
（**协议没有 `truncated` 字段**——已核对 `getPartialAXTreeReturnValue` 只有 `nodes`，
所以这个标志只能由我们合成。）

> 附带踩到一个命名陷阱：AX 节点字段叫 **`backendDOMNodeId`**，
> 而 `DOM.*` 返回的叫 **`backendNodeId`**。新模块统一用后者，测试里一度写成前者导致假失败。

#### 实测到的七个坑（每一条都会改变实现）

| # | 坑 | 后果 |
| --- | --- | --- |
| 1 | **`getNodeForLocation` 拒收浮点坐标**（传 `100.4` → `Invalid parameters`） | 输入侧固有 **±0.5 CSS px 量化**，必须计入 `T_geom` |
| 2 | **`Page.getFrameTree` 不含跨源 OOPIF**（只在 `Target.getTargets` 里，`type:"iframe"`） | 帧枚举必须走 `Target.setAutoAttach`，不能只靠 frameTree |
| 3 | **`pierce` 不穿跨源 iframe**（`hasContentDocument:false`） | 跨源子帧必须用 sessionId 单独取 |
| 4 | **AX 树是 per-frame 的** | 子帧要 `getFullAXTree({frameId})`；跨源要 sessionId |
| 5 | **`Emulation.setPageScaleFactor` 桌面端无效** | 桌面没有 pinch zoom，视觉视口只能靠 `setZoomFactor` 改变 |
| 6 | **`capturePage` 返回物理像素**（120×30 CSS → 180×45 px @DPR 1.5） | 截图比对必须显式换算，否则整条视觉链路差一个 DPR |
| 7 | **`Overlay.highlightQuad` 会进截图** | 与 `capturePage` 互斥——正是老项目"框被识别帧截到"的翻版 |

#### 顺带确认的两件事

- **`capturePage()` 确实包含 PPAPI 插件内容**：真实 `pepflashplayer64.dll` + SWF，
  截 embed 区域得到 300×180、**284 种颜色**、非纯色，截图里是游戏画面。
  这回答了 M2 的断言 ④（此前只是"正向前兆"）。
- **`on-surface` 从推断升级为协议事实**：embed 的 quads 可得（`[40,40,440,40,440,340,40,340]`）、
  命中的是 embed 自身（`backendNodeId:12`）、AX 里只有一个插件节点，内部结构确实不存在。

### 2.4 「地址命中」的定义

绿框曾用**选中那一刻**缓存的 `topDoc` 绘制，缩放后偏移到下一个字段、滚动后完全脱靶。

> **R3「地址命中」= 现在能解析 AND 现在能测量。**
> DOM/表面地址在每次使用前重新解析并重测；**视觉引用永不静默重测**。

### 2.5 容差是算出来的

一次整数 DIP 取整在 125% 缩放下产生 **0.40 px** 往返误差（`27.5 × 1.25 = 34.375 → 34`）。
演示的容差滑块 0.25 px 判 FAIL、1.00 px 判 PASS。

> **R4 容差下界是 `取整次数 × 0.5 / zoom`。** 具体数值待 M3 实测分布确定（§5），不在本文拍数。
>
> **`取整次数` 必须逐点枚举，不能估算**——否则 M3 的断言无法执行：
>
> | 路径 | 取整次数 | 说明 |
> | --- | --- | --- |
> | 只读（观察、测几何） | **1** | 顶层视口 → 页面视图 DIP 一次整数化 |
> | 指针注入 | **2** | 视口 → DIP，DIP → `sendInputEvent` 注入点 |
> | 跨帧 | **不额外计次** | 帧内坐标是浮点 CSS，祖先偏移是加法，不落栅格 |
>
> 上表是初值【推断】，M3 的职责是**逐点标定这份枚举**，而不是套一个公式。

### 2.6 「能不能点」是三件事

演示第 8 步造了 9 个「隐形按钮」，用**真实可信鼠标输入**对照 `el.click()`
（[截图](../evidence/2026-12-11-a3-demo-operability.png)）：

| 目标 | 真实鼠标（可信） | `el.click()`（不可信） |
| --- | --- | --- |
| `display:none` | ✗ 无布局盒 | **✓ 触发** |
| `visibility:hidden` | ✗ | **✓ 触发** |
| **`opacity:0`** | **✓ 触发** | ✓ |
| `pointer-events:none` | ✗ | **✓ 触发** |
| `0×0` 尺寸 | ✗ 无布局盒 | **✓ 触发** |
| 移出可视区 | ✗ | **✓ 触发** |
| 被遮罩盖住 | ✗ 打在遮罩上 | **✓ 触发** |
| 可见但 `disabled` | 命中自己，**无反应** | **也不触发** |
| `aria-hidden=true` | **✓ 触发** | ✓ |

合计：**坐标通道可达 3/9，DOM 通道触发 8/9**。
（口径说明：3/9 的"可达"指 `hitSelf=true`，其中第 3 个是 `disabled`——命中自身但无反应；
若按"触发成功"口径则是 2/9。）

> **R5「找到它」「点得到它」「点了有反应」是三件事**，必须分开表达。
>
> **R6 执行通道必须与观察通道一致，且执行前必须回答「该目标此刻对用户可见吗」。**
> DOM 通道能点中用户完全看不见的元素（含刻意隐藏的蜜罐按钮），且**表现为成功**——
> 与「裸坐标静默打偏」是同一类失败。

### 2.7 与业界实现对齐

[Playwright actionability](https://playwright.dev/docs/actionability) 是同一问题的成熟实现，
其判据清单可直接借用（`opacity:0` 算可见、零尺寸不算，与本演示实测逐条吻合）：

| 检查 | 定义 | 本项目 |
| --- | --- | --- |
| Visible | 非空盒 + 非 `visibility:hidden` | 可直接用 [`checkVisibility()`](https://developer.mozilla.org/en-US/docs/Web/API/Element/checkVisibility)（`opacityProperty` / `visibilityProperty` / `contentVisibilityAuto`） |
| Stable | 盒子连续两帧不变 | 新增 |
| Receives Events | 该点命中的是不是它自己 | 演示已做 |
| Enabled | 含 `aria-disabled`、`fieldset[disabled]` | 新增 |
| Not Inert | `inert` 子树不可交互 | 新增 |
| Editable | enabled 且非 `readonly` | 新增 |

注意 `checkVisibility()` 返回 true **不代表用户看得见**（视口外、被遮挡仍返回 true），
它只覆盖"可渲染性"；可达性仍须命中测试。两者互补。

## 3. 有效性模型（V 方案）

### 3.1 契约字段只留三类

| 类别 | 字段 | 来源 |
| --- | --- | --- |
| **换算用** | `cssLayoutViewport`（`clientWidth/Height`、`pageX/pageY`）、`cssVisualViewport`（含 **`zoom`**、`scale`）、`cssContentSize`、`dpr`、`surfaceId` | **`Page.getLayoutMetrics` 直接给**（§2.8）；`surfaceId` 仍自维护 |
| **图绑定用** | `captureId` | 自维护 |
| **时间** | `maxAgeMs` / `expiresAt` | 自维护 |
| （已有） | `bindingId`、`navigationId` | A1 |

**与草案初版的差别**：`zoom` 不再由我们维护成 `transformVersion`——直接读 `cssVisualViewport.zoom`
（实测：`setZoomFactor(1.5)` 后该字段变 1.5，而 CSS 坐标不变）。协议自己就把值和适用域放在一起。

七个空间（与实测对齐）：
元素 CSS → 帧文档 → **根视口（CDP quads 直接给）** → 截图/视口 → 页面视图 DIP → 窗口客户区 → 屏幕；
surface 另有局部/归一化坐标。

> **对齐 [权威架构 §10.5](../agent-automation-architecture.md#105-coordinate-plane)**：该节已列
> 「输入注入坐标」，本文只承接。**须补一项**：`cssVisualViewport` 的 `offset`/`scale`
> 与 `devicePixelRatio`（实测 DPR 会在 zoom 变化时跟着变：zoom 1→1.5 使 DPR 1.5→2.25）。

### 3.2 DOM / 表面引用的有效性：三查

**三查的每一步都有 CDP 原语，不必自研**（2026-12-11 实测）：

| 检查 | 自研时 | 现在 |
| --- | --- | --- |
| **① 解析** | `querySelector`（进不了 closed root） | `DOM.getDocument({pierce:true})` 或 `DOM.resolveNode({backendNodeId})` |
| **② 几何** | `getBoundingClientRect` + 逐帧累加 | `DOM.getContentQuads`（**根视口坐标，0 px 偏差**；旋转元素给 8 角） |
| **③ 可达** | 自写 `elementFromPoint` 递归 | `DOM.getNodeForLocation({x:round(x), y:round(y)})` → `backendNodeId` + **`frameId`** |

三个结果仍是**可区分的证据**，不是"变了"这种笼统信号。

**必须记住的两条实现约束**：
1. `getNodeForLocation` **只吃整数坐标**（浮点直接 `Invalid parameters`），
   因此输入侧存在 **±0.5 CSS px** 的量化——必须计入 `T_geom`（§2.5）；
2. 几何一律用 **quad 不用 rect**：旋转元素的 rect 是包围盒，quad 才是真实形状。

#### 3.2.1 Shadow DOM 的可寻址性（**R9 已由实测推翻并改写**）

草案原文写的是「closed shadow root 内元素不可 locator 化，只能视觉/坐标引用」。
**这条只对"页面 JS 通道"成立**（2026-12-11 实测）：页面里 `document.querySelector('#closed-btn')` 与
`host.shadowRoot` 都返回 `null`，隔离真实存在；但 CDP 是特权通道：

| 观察通道 | closed root 内 button |
| --- | --- |
| 页面 JS（`querySelector` / `shadowRoot`） | ✗ `null` |
| `DOM.getDocument({pierce:true})` | ✅ `{nodeId:42, backendNodeId:23}` |
| `DOM.getNodeForLocation` 点在它身上 | ✅ 返回 `backendNodeId:23`（就是它本身） |
| `Accessibility.getFullAXTree` | ✅ 含 `{role:"button", backendDOMNodeId:23}` |

> **R9（改写）A3 的观察主通道是 CDP 而非页面 JS，因此 closed shadow root 内元素**
> **可以** locator 化（用 `backendNodeId` + CDP 侧 DOM 路径）。
> 只有走页面 JS 时才降级为"仅视觉/坐标引用"，且该降级必须显式表达，不得伪装成 `not-resolved`。

| 情况 | 页面 JS 通道 | CDP 通道 |
| --- | --- | --- |
| `mode:'open'` shadow root 内元素 | 能（`host.shadowRoot`） | 能 |
| `mode:'closed'` shadow root 内元素 | **不能** | **能（`pierce:true`）** |
| closed root 的宿主元素本身 | 能 | 能 |
| 跨源 iframe 内元素 | 不能 | 能（需 `Target.attachToTarget` 的 sessionId，**`pierce` 不穿跨源**） |

> **R7 失效原因码必须可区分**（`not-resolved` / `rect-moved` / `spatial-stale` /
> `surface-rebuilt` / `ambiguous` / `disabled` / `inert`…），消费方须能按码分支处理，
> 不得折叠成单一"失败"。

### 3.3 视觉引用的有效性：重截局部 + 相似度比对

> **成本前提（T1 实测）**：`capturePage(小矩形 120×30)` **p50 3.89 ms**，全窗 5.66 ms——
> **裁小块只省约 30%**，固定开销（合成器回读 + 位图产出）占绝对主导。
> 所以"重截局部"是**偶发校验**手段（秒级/写操作前），**不能**逐帧做；
> 且不要指望"截得更小就更便宜"。

视觉引用没有 locator，「重测」只能是对偶形式：

| 通道 | 重取 | 比对对象 | 判据 |
| --- | --- | --- | --- |
| DOM | 重新解析 + `getBoundingClientRect` | 记录的 doc-rect | 空间容差（px） |
| 视觉 | 重截小块（rect + padding） | 记录的小图 | 相似度阈值 |

**必须记录的假阳性类别**——像素相等不等于语义同一：

| 形态 | 后果 |
| --- | --- |
| **同构兄弟**（列表第 3 行与第 5 行像素一致） | 滚动后比对通过，但目标已经换了记录 |
| 纯色/空白区域 | 永远通过 |
| 重复图标 | 同一图标多处出现 |

所以像素比对能回答"**这个位置上还是同一张画**"，不能回答"**还是同一个东西**"。
读操作可接受，**写操作致命**。

三条护栏：

1. **唯一性确认**——长时效引用晋升时，对该 patch 在当前帧内做一次低分辨率模板搜索，
   命中点多于 1 ⇒ 标 `ambiguous`，不允许长时效；
2. **动作分级**——`ambiguous` 或仅像素级佐证的引用可用于读/观察；用于写时须先消歧或重新 grounding；
3. **上下文 padding 只降边缘噪声，不能消除同构兄弟**，不得当作唯一性手段。

**分类（按区域判，不按表面判）**：

| 类别 | 适用 | 有效期 | 判据 |
| --- | --- | --- | --- |
| A 静态区域 | 普通页面上由视觉/OCR 得到的目标 | 分钟级 | 像素比对 + （长时效时）唯一性确认 |
| B 动画表面 | `<embed>` / `<canvas>` / `<video>` / GIF/APNG | `maxAgeMs ≤ 100 ms`【推断，M3 定】，单次使用 | 结构先验整块判 B；其余区域采两次间隔 ~100 ms 比对，差超阈值判 B |

**诚实说明**：除重截比对外，**没有第二种通用手段**能让一个纯视觉引用活过 10 分钟。
可选加固是观察时顺手挂一个 `backendNodeId`（复核时用
[`DOM.resolveNode`](https://chromedevtools.github.io/devtools-protocol/tot/DOM/#method-resolveNode) 廉价反解），
但这**只是复核路径，不是 locator 承诺**，且见 §4 的 N1 约束。

### 3.4 校验接口：每帧一次、身份比较在帧内完成

`elementFromPoint` 返回的元素对象**不能跨进程传出来做 `===`**，因此校验必须整段跑在目标帧里，
只回布尔与几何：

```ts
// 在 frameId 对应的渲染帧内执行，一次 IPC
validateFrame(frameId: FrameId, reqs: ValidateRequest[]) => FrameReport

ValidateRequest = {
  key: string
  locator?: LocatorSpec          // DOM/表面引用
  expectDocRect?: Rect           // 期望的文档矩形（换算用）
  expectPoint?: Point            // 指针类动作的帧内视口坐标
  actionClass: 'pointer' | 'semantic'
}

FrameReport = {
  frameId, origin: Point, scroll: Point, zoom, dpr,   // 顺带回传几何上下文，省掉单独换算 RPC
  verdicts: [{ key, resolved: boolean, rect?: Rect,
               checkVisibility?: boolean, hitSelf?: boolean,
               inert?: boolean, ariaDisabled?: boolean,
               code: ReasonCode }]
}
```

**帧死亡必须显式**：`validateFrame` 对已销毁的 OOPIF 帧、崩溃后的 renderer、正在导航中的帧，
不得含糊地返回 `not-resolved`——返回 `frame-gone` 并附帧的 `bindingId`。区别在于消费方处置不同：
`frame-gone` ⇒ 换帧或终止；`not-resolved` ⇒ 元素没了，可重新定位。动作中段发生帧死亡同样适用。

**校验时机：按动作、按目标、按帧懒校验**——每次动作只校验本次要用的那个目标，
不做全屏候选预校验（那是观察刷新时的一次批量操作，不是逐动作操作）。

### 3.5 为什么取消「几何代际」（否决记录）

草案第一版主张两个代际：`scrollEpoch`（滚动，可重建）、`layoutEpoch`（重排，判死）。已否决，理由：

1. **代际的唯一作用是"免于校验"，而校验已是 O(1) 且本来就发生在每次动作前**（R3）。
2. **代际是有损信号，校验有证据。** `spatial-stale` 只说"变了"；三查能给出
   `rect-moved-by-38px` / `occluded-by:#cover` / `not-resolved` / `disabled` / `inert`。
3. **代际是全系统最脆弱的一环。** `scrollEpoch` 要求：每个 document 挂 capture 监听、
   帧树动态增删时补挂、OOPIF 跨进程挂、防**滚动锚定**（浏览器会自行修改 `scrollTop`，
   见 [CSSWG 2026 提案](https://lists.w3.org/Archives/Public/public-css-archive/2026Oct/0317.html)）、
   区分用户/程序/锚定来源。任一处漏掉即静默失效。
4. **代际过度失效。** 任意滚动让全部视觉引用作废，而真实失效集只是"这个 rect 变了没有"。

**代价对比**：校验的增量成本 = 每个动作 1 次帧内 IPC，**实测三查 0.32 ms**（§2.8.1），
可按需批量化；代际的成本 = 常驻监听 + 全帧树的补挂纪律，与页面结构复杂度成正比且**不可批量**。

> **这条结论现在有数据支撑**：此前它只是推理，而"一次 CDP 往返到底多贵"直接决定它成不成立。
> T1 实测把下限钉在了 0.32 ms——比担心的量级低两个数量级，D1 不需要回退。

**副作用（须一并接受）**：视觉引用的有效期由"时间 + 像素比对"决定，不再由"几何是否变了"决定。
这是 §3.3 那套机制的由来。

### 3.6 校验与执行的原子性：按动作类分治

上面只解决"校验便宜且精确"，没解决 TOCTOU：t 时刻校验通过，t+Δ 才派发，中间页面可变。
**两类动作的可行形态不同，不能一刀切。**

#### semantic 类（fill / focus / selectOption / setInputFiles …）

**可以真正原子化**：在目标帧内、同一次脚本执行里完成校验与执行。

```js
// 帧内一次执行
if (!el.isConnected) throw 'not-resolved'
if (movedBeyondTolerance(el, expectDocRect)) throw 'rect-moved'
el.focus(); el.value = v
```

> **R8a 语义类动作必须在目标帧内、同一次脚本执行中完成校验与执行。**
> 不得"先校验、再另行派发"。

#### pointer 类（click / drag / hover by point）

**不可能帧内原子化**。这是硬约束，不是选择：[权威架构 §10.6](../agent-automation-architecture.md#106-输入通道的实测边界2026-12-03)
已实测指针注入走主进程 `sendInputEvent`（首选），且 **PPAPI Flash 只有这条路径能到插件进程**；
而帧内 `el.click()` 是不可信合成事件，对 `<embed>` 根本到不了插件。

唯一合规形态是**主进程三步序列**，并**显式接受一个 TOCTOU 窗口**：

1. 帧内校验（`validateFrame`，一次 IPC）；
2. 主进程 `sendInputEvent` 派发；
3. **事后确认落点**。

**事后确认的正确形态**：不是"再命中测试一次"（那又是一次预测，窗口仍在），
而是**在真实派发时用一次性捕获监听记录实际命中者**，派发后回取比对：

```js
// 派发前在目标帧注入一次性监听
document.addEventListener('pointerdown', e => {
  report({ target: describe(e.target), x: e.clientX, y: e.clientY })
}, { capture: true, once: true })
```

监听器看到的是**真实结果**，不是又一次猜测。

> **对 surface 的承诺要收紧**：`<embed>` / PPAPI 只承诺粒度到 **`<embed>` 节点**，
> 不承诺插件内部哪个控件——插件内部命中不可观测（与 §3.3 的 surface 盲区一致）。
> 把这一条写进合同，否则会出现"确认失败但其实是成功"的假告警。

> **R8b 指针类动作 = 帧内校验 → 主进程派发 → 真实派发时捕获监听记录落点 → 比对。
> 该路径天然存在 TOCTOU 窗口，必须显式承认并交付补偿协议（§3.6.1）。**

#### 3.6.1 补偿协议：按失败形态分治（D10）

点击已经发生，可能打错元素。**此前只写"中止/重试/回滚三选一"太粗**——失败形态不同，正确反应也不同，
且必须写成**固定表**，调用方只允许收窄、不允许放宽。

| 失败形态 | 反应 | 理由 |
| --- | --- | --- |
| `hit-nothing`（命中根/body） | 允许**最多 1 次**重试（门槛见下） | 多来自瞬时动画/重渲染；**但它是一次真实点击**，会 blur 输入框、收起菜单、dismiss 蒙层 |
| `occluded`（被覆盖） | **不重试**；中止并上报"命中了观察外的元素" | 页面在提示有事发生，重试只会再撞一次 |
| `hit-miss`（命中别的已知目标） | **同一 observation 内不得重试**；须重新观察、重新校验后才允许 | 无法区分「没停稳」与「意图过期」，只能重新取证 |
| `stale` 族（`binding/navigation/observation/capture/surface-stale`） | 不重试；重新观察或重建引用 | 旧引用已失效 |

**重试门槛（三条同时满足）**：① 该动作在**静态动作表**里被标为 `retryable`——调用方**不得**自行声明幂等，
**Page Map / 页面派生数据也不得提供该位**（D13）；② 失败形态属上表允许的两类；③ 重试前重新校验通过。
默认上限 1 次，**不得盲重派**。

> 为什么不用"调用方声明幂等"：那是最容易被滥用的合同条款。做成静态位，
> 才能被"每个码都要在测试里真的走通一次"这条既有纪律覆盖。
>
> 为什么不由 Page Map 提供：`retryable` 是**安全位**。Page Map 是页面派生载荷
> （`source:'untrusted-page'`），若由它携带，恶意页面可把提交按钮标成"可重试"，
> 导致写操作被重复派发。

**surface 目标的恢复路径（不是"失去恢复能力"）**：surface 不提供**能力层**自动重试——
原因不是禁止重试，而是**这一层判断不了 surface 内部是否真的落下**（`on-surface` 只表示"打在那块画布上"，见 §3.7）。
恢复路径为：重新观察 → 重新定位 surface → 由工作流层（A4）决定是否重做。
**A3 的重新识别粒度止于 surface 元素本身**；surface 内部控件的再识别属 A6（D2 carve-out）。
因此在 A6 之前，Flash 内单次操作失败只能整段重来——**这是范围事实，不是能力缺陷**。

> **`on-surface` 已是协议事实，不是我们的推断**（2026-12-11 实测）：
> embed 的 quads 可得（`[40,40,440,40,440,340,40,340]`）、点在中心命中的是 embed 自身
> （`backendNodeId:12`）、AX 里只有一个插件节点、`capturePage` 能截到真实 SWF 画面（284 种颜色）。
> 「内部不可观测」不是实现缺陷，是插件模型的边界。

**回滚不作为动作级选项**：Web 动作缺少通用逆操作，承诺它等于承诺一个永远用不了的选项。
补偿属工作流层（A4），A3 只负责**留下够用的证据**（见 D11）——所以 D11 是删掉回滚的前提条件。

> **R8c 指针类动作必须产出 `actionReceipt`；确认失败时的补偿按 D10 的固定表执行，不得默认重试。**

### 3.7 可判定结果 → 消费方行为（R7 的可验收形态）

R7 只要求"给原因码"，但没定义消费方拿码之后做什么——**没有这张表，R7 不可验收**。
注意这里有两套**互不混用**的语汇：

**① 引用有效性码**（判"这个引用还能不能用"）

| 码 | 含义 | 消费方应做 |
| --- | --- | --- |
| `not-resolved` | 元素没了 | 重新观察，或换 `DurableTargetSpec` 次选策略 |
| `rect-moved` | 元素还在，位置/尺寸超容差 | 用返回的新 rect 更新缓存后重试（通常可直接继续） |
| `not-visible` | 渲染不可见 | 换语义通道，或滚动进视口后重试 |
| `ambiguous` | 视觉引用有多个候选（同构兄弟） | 读可用；写须先消歧 |
| `frame-gone` | 帧没了 | 换帧或终止 |
| `binding-stale` / `navigation-stale` | 页面换了 | 丢弃全部短引用，重新观察 |
| `surface-rebuilt` | 表面重建 | 重新截取 surface，丢弃视觉引用 |

**② 动作结果**（判"这一下打中没有"）——这是**回执字段**，不是失败码：

| 取值 | 判定 | 阈值 |
| --- | --- | --- |
| `exact` | 命中点命中的就是期望元素 | 无（恒等比较） |
| `within` | 未命中期望元素，但点落在其 rect 外扩 `T_point` 内 | `T_point` = **该引用自带的不确定度**（见下） |
| `on-surface` | 目标是 surface（`<embed>`/canvas），命中了该 surface | 无；**内部像素对错不可验证** |
| `miss` | 命中另一个**已知**目标（含被遮挡，`actualTargetId` 给出是谁） | 无 |
| `nothing` | 命中根/body/空 | 无 |
| **`unconfirmed`** | 派发后**没拿到确认**（监听未回：失焦 / 帧死亡 / 事件被吞） | 无 |

> **`unconfirmed` 必须与 `nothing` 区分**：`nothing` 是"确认命中了根"，`unconfirmed` 是"根本没拿到确认"。
> 处置不同——前者可重试，**后者不可重试**（不知道发生了什么）。

> **`T_point` 不是全局常量，而是引用的字段**：观察者必须声明"我这个点有几 px 不确定"
> （来自模板匹配误差、OCR 框偏差等）。只保留一个全局上限 `T_pointMax`（初值待 M3），
> 防止某个观察者声明过大把一切判成 `within`。
> **不知道自己多准的引用，不许声称 `within`**——声明不了 `T_point` 的，只能得 `exact` 或 `miss`。
>
> 这样定还有一个好处：`within` **立即可产生、可测**（造一个 `T_point=3` 的合成引用即可），
> 不会成为"M3 之前永远产生不出来"的死枚举——那会违反"每个码都要在测试里真的走通一次"的既有纪律
> （`app/src/shared/capability.ts:146`）。

> **`T_point` 与 §2.5 的几何容差 `T_geom` 是两回事**：`T_geom` 是算术精度界（`取整次数 × 0.5 / zoom`），
> `T_point` 是测量不确定度（DOM 引用的期望点由 rect 直接算出，**恒为 0**）。
> 不得给二者指定同一默认值——把 `T_point` 压到算术精度量级，视觉引用的 `within` 将永不成立。
>
> **为什么必须有 `on-surface`**：surface 上 `elementFromPoint` 返回的就是 `<embed>`/canvas 本身，
> 命中恒为"打在那块画布上"。若没有这个值，审计会把它读成"打准了"——
> 正是本项目反复要避免的"成功没有可观测语义"。

> **边界**：以上两套都**不进 `CapabilityFailureCode`**。后者是**拒绝**语汇，且既有纪律要求
> "每个码都必须在测试里被真的走通一次"（`app/src/shared/capability.ts:146`）；
> 而"被允许并执行了但落错位置"与"拒绝"正交。若将来确要并入，须独立立项。

> **语义类动作的失败也要有落点**：`outcome` 只有 `'ok' | 'denied'`，而 §3.7① 的码不进拒绝语汇，
> 于是"被允许但没做成"的语义动作在记录里无处安放。故 `CapabilityCallRecord` 增
> **`refCode?: ReasonCode`**，与 `code`（拒绝码）正交：`code` 回答"为什么不许"，`refCode` 回答"为什么没成"（D15）。

## 4. 裁决记录

### 4.1 已定

| # | 议题 | 结论 |
| --- | --- | --- |
| **D1** | 几何变化是否做成代际 | **取消代际**，改三查 + `captureId` 图绑定 + 视觉引用短时效；代际至多留一个不参与 gate 的 `geometryHint` 供 UI 展示 |
| **D2** | 范围档位 | **B 档 + carve-out**：surface 只做登记/几何/生命周期/失效判据，**surface 内部的视觉定位与 OCR 不做**（归 A6）。C 档门槛化为"出现跨会话重放需求再评估" |
| **D3** | 短 ID 语义 | **严格一次性**；`targetId` 必须绑 `(observationId, captureId)`，任一校验失败即拒；预留 `reobserve(node)` 扩展点，**不启用特征匹配** |
| **D4** | 不可见目标策略 | **按动作语义分治**（见表），不按通道分治；不可见目标上执行必须带 `reason` 进审计 |
| **D5** | Page Map 预算 | **形态改为：视口∩可交互 + 紧凑 DSL 序列化（两者都是默认），硬上限只兜病态页面**。T2b 实测：4399 从 2168 KB 降到 **11 KB（1%）**。裁剪顺序确定化保留，`warnings` 保留 |
| **D6**（原 N1） | 视觉引用是否允许挂 `backendNodeId` 复核锚 | **允许**，但硬约束：锚**只用于重新识别，绝不用于执行**；执行一律回到观察通道（R6）。所需的 `DOM.resolveNode` 最小 hub 增量**由 A3 自带交付**——按项目惯例（0026–0033 系列每项能力自带内核补丁），能力与其依赖的 hub/内核增量一起交付 |
| **D7**（原 N2） | 唯一性确认的时机 | **仅在写操作前做**；读/观察场景接受像素级佐证 |
| **D8**（重述 N3） | R8 的落地形态 | **按动作类分治**：semantic 类 = 帧内原子脚本（R8a）；pointer 类 = 帧内校验 → 主进程 `sendInputEvent` → 真实派发时捕获监听记录落点（R8b）。**指针类不可能帧内原子化**——帧内 `el.click()` 是不可信合成事件，到不了 PPAPI 插件进程 |
| **D9**（已由 §10.8 修订） | closed shadow root | **A3 观察主通道走 CDP，故 closed root 内元素可 locator 化**（`pierce:true` / `getNodeForLocation` / AX 三路实测均可达）。仅"页面 JS 通道"降级为视觉/坐标引用（R9 改写） |
| **D10**（原 N4） | 指针类事后确认失败后的补偿 | **按失败形态分治**（§3.6.1 固定表）：`hit-nothing` 可重试 1 次、`occluded` 不重试、`hit-miss` 须重新观察、`stale` 族重建引用。**回滚不作为动作级选项**（属 A4） |
| **D11**（原 N5） | `actionReceipt` 的归属与形态 | **两条腿**：记录腿（`targetId` / `actualTargetId` / `hit` / `hitDxPx` / `hitDyPx` / `retryPolicy`，进 `CapabilityCallRecord`，只含身份、指标与意图）+ 载荷腿（元素描述、rect、截图，只作即时返回值、默认不落库、须标 `source:'untrusted-page'`）。不采用独立回执日志 |
| **D12**（原 N6） | `hit` 枚举与阈值来源 | 5 值 `exact / within / on-surface / miss / nothing`；`within` 用**测量不确定度 `T_point`**，与几何容差 `T_geom` **分开定义且默认值不同**；新增 `on-surface` 以免把"打在那块画布上"读成"打准了" |
| **D13**（原 N7） | `retryable` 的归属 | **静态动作表**（`Record<CapabilityActionName, boolean>`），**Page Map 不产出该字段**；页面派生信息只能收窄、不得放宽。仅 `page.focus` / `page.scrollIntoView` / `page.scroll` 可重试 |
| **D14**（原 N8） | 重试意图的显式记录 | 记录 `retryPolicy?: 'default' \| 'none'`，**不用布尔 `noRetry`**（布尔是相对当前默认值的否定，默认策略变化会让历史记录语义漂移）。**仅在 `outcome:'ok'` 且产生 `hit` 的记录上出现**；`outcome:'denied'` 上一律缺省，**出现即约束违反**（用 schema 断言，不靠约定） |
| **D15**（本轮新裁） | 语义类动作的失败落点 | `CapabilityCallRecord` 增 `refCode?: ReasonCode`，与 `code`（拒绝码）**正交**：`code` 答"为什么不许"，`refCode` 答"为什么没成" |
| **D16**（本轮新裁） | 指针类拿不到确认时填什么 | `hit` 增第 6 值 **`unconfirmed`**，必须与 `nothing` 区分：`nothing` = 确认命中根（可重试），`unconfirmed` = 没拿到确认（**不可重试**） |
| **D17**（本轮新裁） | `T_point` 的形态 | 从全局常量改为**引用自带字段**，另设全局上限 `T_pointMax`（初值待 M3）。声明不了 `T_point` 的引用只能得 `exact`/`miss`，**不许声称 `within`** |

**D4 的分治表**（依据 [Playwright actionability](https://playwright.dev/docs/actionability)：

| 动作类 | 要求 |
| --- | --- |
| 指针/坐标类（click / drag / hover by point） | visible + receivesEvents + notInert + stable（连续两帧） |
| 语义类（fill / setValue / focus / setInputFiles / scrollIntoView / selectOption） | attached + enabled + notInert，**不要求 visible** |

理由：一刀切"默认拒绝"会打死合法场景（`<input type=file>` 多数不可见、自定义 checkbox 用 `opacity:0`）。
Playwright 的表中 `setInputFiles` / `focus` / `dispatchEvent` 同样**不要求** Visible。

**D5 起手值**【推断，待 M3 校准】：每文档 ≤ 300 候选、每帧 ≤ 80、frame 递归深度 ≤ 4；
裁剪顺序固定为 **可见性 → 面积 → 帧深度 → 交互密度**，同样输入必须裁剪出同样结果（否则工作流不可重放）。

### 4.2 剩余事项（无待裁决项）

**裁决项已清零。** 原 N1–N11 全部关闭：N1/N2 → D6/D7，N3 → D8，N4/N5 → D10/D11，
N6/N7/N8 → D12/D13/D14，N9 → D17，N10 = 分层结论（§3.6.1 改措辞），N11 → D14 的 schema 约束。
收口扫描另发现的 4 处缺口：`refCode`（D15）、`unconfirmed`（D16）、`T_point` 形态（D17）、
hub 增量归属（D6 修订）均已裁定；R4 的 `取整次数` 已给出逐点枚举定义（§2.5）。

剩余全部是**实测依赖**，没有任何需要现在拍板的东西：

| 待实测项 | 依赖 | 出数后填什么 |
| --- | --- | --- |
| `T_geom`（几何容差） | M3 | §2.5 的容差数值 |
| `T_pointMax` | M3 | D17 的全局上限 |
| D5 预算数值（300/80/4） | M3 | §4.1 起手值 |
| `maxAgeMs`（B 类时效） | M3 | §3.3 分类表 |
| 同构兄弟假阳性率 | M4 | 退出证据 6 的判据 |
| surface 上 `elementFromPoint` 返回 embed 本身 | M2 | §3.6.1 的推断转实测 |
| closed root 是否可反取 | M1 | 若可反取，R9 须改写 |

## 5. 实测（讨论不可替代的部分）

**四项**，建议按 **M3 → M1 → M2 → M4** 顺序启动：M3 最便宜且不阻塞任何人。

### M3 `probe-a3-coordinate-error.cjs` — 误差分布 → 容差

- **扫描**：zoom {1, 1.1, 1.25, 1.5, 1.75, 2} × DPR {1, 1.25, 1.5, 2} × 滚动 {0, 1, 3.3, 190}（**小数滚动是关键**）× 帧深度 {0,1,2}。
- **做法**：元素 CSS rect → 按 R2 换算到根文档 → 经 DIP 取整与注入坐标往返 → 记录绝对误差；顺带测 `capturePage()` 与 `capturePage(rect)` 的耗时及与面积的相关性。
- **断言**：报告 p50/p95/p100；**容差取 `ceil(p100) + 1 px`**，且与 `取整次数 × 0.5 / zoom` 理论下界相符。
- **追加断言（审计 G2）**：在**窗口最小化 / 被遮挡 / 后台标签**三种状态下各做一次「两次间隔 100 ms 采样」，
  验证节流时两次采样是否恒等。**若恒等，则 B 类（动画表面）判定在这三种状态下会把动画表面误判为静态 A 类**——
  本项目自身有隐藏期节流/冻结机制（见 `app/src/main/activity-lease.ts`、`app/src/main/browser-window.ts`），
  这个坑是自家的，必须显式处理：B 类判定须叠加结构先验，或在该状态下禁用 A 类晋升。
- **判定**：p100 远大于理论下界 ⇒ 换算链有未识别的取整点，先查清再定容差；G2 断言失败 ⇒ 收紧 A/B 分类规则。

### M1 `probe-a3-frame-reach.cjs` — 跨源 iframe 与 closed shadow root

> **前提已变**：本节原设计假设观察走页面 JS。2026-12-11 实测已证明 CDP 通道可用
> （`pierce:true` 取到 closed root、`Target.attachToTarget` 接管跨源 OOPIF），
> 所以 M1 的任务从"能不能看到"变成"**在真实站点规模下是否仍然可靠**"。

- **API**：`DOM.getDocument({pierce:true})`、`Accessibility.getFullAXTree({frameId})`、
  `Target.setAutoAttach` / `attachToTarget({flatten:true})`。
- **fixture**：同源 iframe、跨源 iframe（`127.0.0.1` ↔ `localhost`）、两层嵌套、
  `attachShadow({mode:'closed'})`、`mode:'open'` 对照。
- **已知结论（不必重测）**：closed root 内元素对 CDP 可达；`pierce` **不穿跨源**；AX 树是 per-frame 的；
  `Page.getFrameTree` **不含**跨源 OOPIF。
- **仍需测**：① 跨源 OOPIF 在**动态创建/销毁**时 `Target.setAutoAttach` 的补挂可靠性；
  ② AX 树在大页面上的**体积与耗时**（本轮 fixture 只有 18 节点）；
  ③ `DOMSnapshot` 在 sessionId 下对跨源子帧的表现（本轮只验了主帧）。
- **判定**：①失败 ⇒ 跨源观察必须降级为"仅可见性/截图"；②超预算 ⇒ D5 的裁剪规则要重定。

### M2 `probe-a3-embed-domsnapshot.cjs` — PPAPI `<embed>` 的形态

> **断言 ④ 已由 2026-12-11 实测回答**：`capturePage()` **确实包含** PPAPI 插件内容
> （真实 `pepflashplayer64.dll` + SWF，截 embed 区域得 300×180、284 种颜色、游戏画面可见）。
> 断言 ①–③ 也已实测通过（quads 可得、命中返回 embed 自身、AX 里是单个插件节点）。

- **剩余待测**：`DOMSnapshot` 在**同时含 embed 与大量 DOM** 的页面上是否仍给出可用几何（体积/耗时）；
  多实例 embed（一个页面多个 SWF）时 `surfaceId` 的区分方式。
- **判定**：若多实例无法区分 ⇒ `surfaceId` 必须由我们自己按 DOM 顺序或 quads 分配。

### M4 `probe-a3-visual-ambiguity.cjs` — 同构兄弟的假阳性率（审计 G4）

退出证据 6 要求"像素比对通过但语义已变"必须判 `ambiguous`，但 M1–M3 都不产这个 fixture，
此前只写了"A3 内补"，没有归属。补一个探针：

- **fixture**：① 等高列表 ≥ 20 行（行内容完全相同）；② 表格重复行；③ 单选组；④ 纯色区块；
  ⑤ 同图标出现两处的工具栏；⑥ 上述形态轻微差异版（仅一个字符不同）作为对照。
- **做法**：对同一元素在滚动前后做局部像素比对，记录"比对通过率"与"语义是否真的变了"，
  得出**假阳性率**；再叠加唯一性确认（低分辨率模板搜索），记录其命中点数分布与耗时。
- **断言**：① 同构兄弟必须被唯一性确认标 `ambiguous`；② 假阳性率有量化值（不是"存在风险"）；
  ③ 唯一性确认的单次耗时（决定 D7 的"仅在写前做"是否付得起）。
- **判定**：若唯一性确认的耗时高到写操作不可接受 ⇒ 收紧到"写操作前重新 grounding"，
  即放弃长时效视觉引用在写路径上的使用。

## 6. 建议的退出证据

不按功能清单，按性质：

1. 同一元素在**滚动/缩放/resize 之后**重新查询，要么被判为同一目标，要么**明确判失效**——不允许静默漂移；
2. 任意两空间往返换算在容差内；超限**报错而不是返回近似值**（**依赖 M3 的 `T_geom`**）；
3. 无适用域的坐标**在类型上不可表达**（编译期挡住）；
4. 三类 fixture（普通表单、复杂 iframe、Canvas/Flash）各自跑通，且**执行通道与观察通道一致**（R6）、
   **semantic 类原子化**（R8a）、**pointer 类产出 `actionReceipt` 且补偿策略已定义**（R8b/R8c）；
   **依赖 M2**——若 M2 证明 surface 拿不到可用几何，此项降为"仅登记"；
5. 失效原因码可被消费方区分处理（R7），且 §3.7 的"码→行为"表逐行有对应用例；
6. **显式失败用例**：列表滚动后视觉引用仍像素比对通过、但语义已变（同构兄弟），必须被判为 `ambiguous` 而非 VALID；
   **判据由 M4 给出**——在此之前 `ambiguous` 只能由人工 fixture 产生；
7. **closed shadow root** 内的目标经 CDP 通道可被正常 locator 化；**页面 JS 通道**下则如实标为
   "仅视觉/坐标引用"，不伪装成 `not-resolved`（R9 改写版，§3.2.1）；
   **依赖 M1**——若 M1 证明 closed root 可反取，R9 须改写。

## 7. 非目标（本轮不做）

- 动作注入、wait/assert、Workflow IR（A4）；
- OCR、模板匹配、视觉断言（A6）；截图/OCR 不得作为默认路径；
- 不重新引入 `kind: 'shell'`（外壳用独立 `ShellRef`）；
- 不承诺 Page Map 临时目标能反推出 `DurableTargetSpec`；
- 不做 user activation 绕过（[§10.6](../agent-automation-architecture.md#106-输入通道的实测边界2026-12-03) 已判出 M3 默认范围）；
- **surface 内部的视觉定位与 OCR**（D2 carve-out）。

## 8. 演示与证据

| 材料 | 位置 |
| --- | --- |
| 交互演示（8 步剧本 / 7 个坐标空间 / 失效码 / 操作性矩阵） | [`a3-address-model-demo.html`](../design/a3-address-model-demo.html) |
| **可复跑验证探针**（11 项检查，覆盖 A1–A11） | [`app/scripts/probe-a3-address-demo.cjs`](../../app/scripts/probe-a3-address-demo.cjs) |
| 裸坐标命中 | [`2026-12-11-a3-demo-naked-on-target.png`](../evidence/2026-12-11-a3-demo-naked-on-target.png) |
| 滚动后漂移 | [`2026-12-11-a3-demo-naked-drift.png`](../evidence/2026-12-11-a3-demo-naked-drift.png) |
| 视觉引用失效 | [`2026-12-11-a3-demo-visual-stale.png`](../evidence/2026-12-11-a3-demo-visual-stale.png) |
| 两层 frame + Shadow DOM | [`2026-12-11-a3-demo-cross-frame.png`](../evidence/2026-12-11-a3-demo-cross-frame.png) |
| 缩放 125% | [`2026-12-11-a3-demo-zoom125.png`](../evidence/2026-12-11-a3-demo-zoom125.png) |
| 缓存几何过期 | [`2026-12-11-a3-demo-zoom-stale-geometry.png`](../evidence/2026-12-11-a3-demo-zoom-stale-geometry.png) |
| 操作性矩阵 | [`2026-12-11-a3-demo-operability.png`](../evidence/2026-12-11-a3-demo-operability.png) |

**诚实边界**：演示里的 `captureId`、整数 DIP 取整、代际推进、surface 重建是**模拟**；
元素 rect、滚动、iframe 嵌套、Shadow DOM 与命中测试是**浏览器真实计算**。
操作性矩阵的「坐标通道」结论由外部探针用 Playwright 真实鼠标事件验证，
页面内只能做命中测试，无法发出可信输入。

## 9. 审计清单

供逐条核对。**类型**只取三种：`实测`（本仓库可复跑）、`外部`（有 URL，但见"证据强度"）、`推断`（未验证）。

### 9.1 实测（可复跑）

**一条命令跑完全部**（在 `app/` 下）：

```powershell
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
node scripts/probe-a3-address-demo.cjs
```

探针：[`app/scripts/probe-a3-address-demo.cjs`](../../app/scripts/probe-a3-address-demo.cjs)。
当前结果 **11/11 通过**。"复核项"列即该探针的检查编号。

| 编号 | 论断 | 复核项 | 证据 |
| --- | --- | --- | --- |
| A1 | 滚动 190px 后，同一组裸坐标的落点从登录按钮变成「列表第 5 项」 | **C1** | [naked-drift.png](../evidence/2026-12-11-a3-demo-naked-drift.png) |
| A2 | 缩放 125% 后，缓存几何与重测值在截图空间差 **38.00 px**，而地址仍 VALID | **C3** | [zoom-stale-geometry.png](../evidence/2026-12-11-a3-demo-zoom-stale-geometry.png) |
| A3 | 往返误差 **≈0.33–0.40 px** @125%；容差 0.25 px 判 FAIL、1.00 px 判 PASS | **C4** | 演示「往返换算与容差」卡片 |
| A4 | 视觉引用滚动后返回 `spatial-stale`，不是「找不到」 | **C5** | [visual-stale.png](../evidence/2026-12-11-a3-demo-visual-stale.png) |
| A5 | 表面重建后，旧表面/旧视觉引用 → `surface-rebuilt`，同块画面的 DOM 地址仍 VALID | **C6** | 演示日志 |
| A6 | 两层 frame + Shadow DOM 的地址携带 `frame-a > frame-b` 与 `shadow-css` locator | **C7** | [cross-frame.png](../evidence/2026-12-11-a3-demo-cross-frame.png) |
| A7 | 9 个隐形按钮：**坐标通道可达 3/9，DOM 通道触发 8/9** | **C9** | [operability.png](../evidence/2026-12-11-a3-demo-operability.png) |
| A8 | 真实可信鼠标：`opacity:0` ✓、`aria-hidden` ✓ 可点；`display:none`/`visibility:hidden`/`pointer-events:none`/`0×0`/离屏/被遮罩 ✗；`disabled` 命中但无反应 | **C10** | 同上 |
| A9 | 覆盖框位置与命中判定 8 步全部一致（绿框中心命中的就是选中目标） | **C8** | 探针输出 |
| A10 | 四个坐标坑（窗口 vs 文档 145 px、根文档滚动双来源、嵌套帧坐标、`transform` 不改布局） | 构造记录 | 见 §2.2；探针 C0 保证演示本身无回归 |
| A11 | 地址命中 → 缩放 → 滚动，绿框仍落在目标上（用户实际报告的偏路径） | **C2** | 探针输出 |
| A12 | CDP 八个能力在本运行时全部可用；`getNodeForLocation` 返回 `frameId`；`getContentQuads` 与 `getBoundingClientRect` 偏差 **0 px** | 复跑 `node .tmp/a3-cdp-verify/verify.cjs` | `app/.tmp/a3-cdp-verify/out1.json` |
| A13 | **closed root 内元素对 CDP 可达**（`pierce:true` 取到 `nodeId:42`；命中返回它；AX 含它），而页面 JS 取不到 | `verify.cjs` / `verify2.cjs` | `out2.json` |
| A14 | 页面缩放（`setZoomFactor`）：CSS 坐标不变，`cssVisualViewport.zoom` 1→1.5，*DPR 1.5→2.25* | `verify2.cjs` | `out2.json` |
| A15 | **`capturePage()` 包含 PPAPI 内容**：真实 SWF，300×180、284 种颜色 | `verify3-flash.cjs` / `verify4-shot.cjs` | `out3.json`、`flash-shot.png` |
| A16 | 跨源 OOPIF：`Page.getFrameTree` 不含、`pierce` 不穿透；`Target.attachToTarget({flatten:true})` + sessionId 可取 AX 与 DOM | `verify5-crossframe.cjs` | `out5.json` |
| A18 | `getNodeForLocation` **拒收浮点坐标**（`Invalid parameters`） | `verify.cjs` | `out1.json` |
| A19 | 三查走 CDP **p50 0.32 ms**；`capturePage` 小矩形 3.89 ms（固定开销主导） | `node .tmp/a3-cdp-verify/t1/main.js` | `t1-out.json` |
| A20 | AX 树：原始 737 节点/272.6 KB/16.6 ms；**剪枝后 123 节点/82.3 KB，剪枝 CPU 0.074 ms**；`depth:2` → 48.5 KB；`getPartialAXTree` → 1 节点/675 B | `node .tmp/a3-cdp-verify/t1/ax.js` | `t1b-out.json` |
| A21 | 多站点：4399 = 5218 节点/2168 KB/153 ms，剪枝保留 34.7%（**1812 节点**，只剪枝不够）；2000 行列表 = 18004 节点/6881 KB/**739.6 ms** | `node .tmp/a3-cdp-verify/t2/t2.js --fixtures` / `--sites` | `t2-fixtures.json`、`t2-sites.json` |
| A22 | **我的剪枝规则曾在 4399 上丢 33 个可交互元素**；把可交互角色从去冗余步骤豁免后，全部页面 **lost=0** | 同上（`lost` / `lostNoDedup` 两个字段） | `t2-sites.json` |
| A23 | 四种口径对照：4399 原始 2168 KB → 视口∩可交互 345 节点/173 KB → **紧凑 DSL 11 KB（1%）**；163 新闻 1421 KB → 107 行/3 KB | `node .tmp/a3-cdp-verify/t2/t2b.js` | `t2b-out.json` |

> A2/A3 的精确数值随布局变化（实测出现过 38.00 px 与 0.33/0.40 px 两组），
> 所以探针断言的是**量级与相对关系**，不是小数点。写进合同的容差仍待 M3 定。

### 9.2 外部依据

| 编号 | 论断 | 来源 | 证据强度 |
| --- | --- | --- | --- |
| E1 | actionability 判据：Visible / Stable / Receives Events / Enabled / Not Inert / Editable；`opacity:0` 算可见、零尺寸不算；`setInputFiles`/`focus`/`dispatchEvent` 不要求 Visible | [Playwright 文档](https://playwright.dev/docs/actionability) | 强（一手官方文档，已逐字核对表格） |
| E2 | `checkVisibility()` 2024-03 起可用；返回 true **不代表**用户看得见（视口外、遮挡仍 true） | [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Element/checkVisibility) | 强（一手规范文档） |
| E3 | Layout Instability API 每次最多 5 个来源、给出 `previousRect`/`currentRect`、主线程空闲后上报、仅 Chromium | [web.dev](https://web.developers.google.cn/articles/debug-layout-shifts?hl=zh-tw) | 强（一手）；**遗留存档**：原为"几何代际"的旁证，代际已否决（§3.5），正文不再使用 |
| E4 | 视觉模型直接给像素坐标 0/15 命中；改成选编号 15/15 | [第三方博客](https://www.scrapeless.com/en/blog/set-of-mark-browser-agent) | **弱**（厂商博客，非同行评审） |
| E5 | WebArena/WebVoyager 用除比例系数的方式校准 DOMSnapshot bounds | [工具源码](https://huggingface.co/spaces/AUXteam/webvoyager_local_vision_models_free_api/blob/8c0f164fa0745cf684b815adf48bd83f4a652bae/utils_webarena.py) | 中（一手代码，非正式论述） |
| E6 | 浏览器会自行调整 `scrollTop`（scroll anchoring），CSSWG 有 2026 提案 | [CSSWG 邮件列表](https://lists.w3.org/Archives/Public/public-css-archive/2026Oct/0317.html) | 中（提案文本，非已定规范） |
| E7 | GUI grounding 对微小视觉扰动不稳定（裁几个像素即翻错） | [MVP, CVPR 2026](https://openaccess.thecvf.com/content/CVPR2026/papers/Zhang_MVP_Multiple_View_Prediction_Improves_GUI_Grounding_CVPR_2026_paper.pdf) | 强（同行评审） |
| E8 | browser-use 每步重建索引 | 搜索摘要 | **弱：仅见摘要，未逐字核原文** |
| E9 | 业界默认对 AX 树做剪枝：`getFullAXTree` 有 `depth` 参数（服务端裁剪）；Puppeteer `interestingOnly` 默认开启；BrowserGym 的 `flatten_axtree_to_str` 有 `skip_generic`/`ignored_roles`/`remove_redundant_static_text`/`with_center_coords` 等一整排过滤参数 | [CDP Accessibility](https://chromedevtools.github.io/devtools-protocol/tot/Accessibility)、[Puppeteer PR #14643](https://github.com/puppeteer/puppeteer/pull/14643)、[BrowserGym obs.py](https://github.com/servicenow/browsergym/blob/HEAD/browsergym/core/src/browsergym/utils/obs.py) | 强（一手代码/协议） |
| E10 | 原始 AX 树确实大到不可直接消费：典型电商页 **10 万–40 万 token**；专用剪枝工具可减 **75–95%** | [mcprune](https://github.com/hamr0/mcprune/blob/main/blueprint.md) | 中（开源项目蓝图，非论文） |
| E11 | 结构化压缩：线性化 AX 树 → 紧凑表示，OSWorld 上降到 **22% token** 且成功率 **+5.1%** | [A11y-Compressor (ACL 2026)](https://aclanthology.org/2026.acl-srw.50/) | 强（同行评审） |
| E12 | 检索式裁剪：用轻量 retriever 按任务挑行，减 **>50%**，同时降低注入攻击面 | [FocusAgent](https://browse-export.arxiv.org/pdf/2510.03204) | 强（论文） |
| E13 | 剪枝过度会成为 bug（"unexpectedly pruning more elements"）——剪枝规则必须保守并有用例 | [Puppeteer issue #14284](https://github.com/puppeteer/puppeteer/issues/14284) | 中（issue，但现象具体） |
| E14 | 成熟形态是**三层叠加**：① 只留 "visible, addressable, clickable" 子集 ② 每个可交互节点带短 id（bid）③ 紧凑文本表示而非 JSON | [BREAKINGWEB A.2.1](https://browse-export.arxiv.org/pdf/2609.35814)、[BrowserGym `filter_visible_only`/`filter_with_bid_only`](https://github.com/servicenow/browsergym/blob/HEAD/browsergym/core/src/browsergym/utils/obs.py)、[Claude 浏览器工具](https://platform.claude.com/docs/zh-CN/agents-and-tools/tool-use/browser-use-tool) | 强（论文 + 一手产品文档） |
| E15 | 独立实测：目录页 full AX **5,951 token** → 交互角色过滤后 **742 token / 114 节点**（1.3× innerText） | [Scrapeless 实测](https://www.scrapeless.com/en/blog/accessibility-tree-web-scraping) | 中（厂商博客，但给了可复现数字，与我们实测比例一致） |
| E16 | **a11y 快照在链接密集页可能比原始 HTML 更大**（13,773 vs 13,701 token）——"a11y 树紧凑"是典型页面的性质，不是树的性质 | [grip-browser](https://pypi.org/project/grip-browser/0.8.7/) | 中（厂商自述，但方向与我们实测一致） |
| E17 | 多步 agent 可用**增量 diff 快照**把 token 再降 75–99%；另有分层观察（Tier1 树 ~100–500 token / Tier2 树+DOM / Tier3 树+截图） | [silktab](https://pypi.org/project/silktab/)、[temm1e prowl](https://github.com/temm1e-labs/temm1e/blob/v5.4.7/tems_lab/prowl/PHASE_1_OBSERVATION.md) | 中（开源项目说明，未见独立复现） |

### 9.3 推断（**未经实测，审计时请按假设对待**）

| 编号 | 推断 | 影响 | 何时能验 |
| --- | --- | --- | --- |
| I1 | `capturePage(rect)` 固定开销 1–10 ms，且与面积相关性可能很小 | 决定视觉引用校验的成本上界 | M3 |
| I2 | 帧内 IPC（`executeJavaScript` 到 OOPIF）为数毫秒 | 决定"每动作一次校验"是否可接受 | M1 |
| I3 | 动画表面 `maxAgeMs ≤ 100 ms` | 决定 B 类引用的可用性 | M3 |
| I4 | D5 起手值 300/80/4 | 决定 Page Map 体积与 token 成本 | M3 |
| I5 | `layout-shift` 天然不报滚动 | **遗留存档**：原为"滚动可重建/重排不可重建"代际区分的旁证，代际已否决（§3.5），正文不再使用；保留仅备未来参考 | M3 |
| I6 | 同构兄弟假阳性在真实站点上的频率 | 决定像素比对是否够用 | **M4**（审计 G4 已定归属） |
| I7 | 节流/遮挡时两次采样恒等，导致 B 类误判为 A 类 | 决定 A/B 分类规则 | M3 追加断言（审计 G2） |
| I8 | 指针类事后确认的捕获监听对 `<embed>` 记录到的 target 是 embed 节点本身 | 决定 surface 上的确认粒度承诺 | M2 顺带验 |

### 9.4 审计缺口

| # | 缺口 | 说明 | 状态 |
| --- | --- | --- | --- |
| ~~1~~ | ~~A1–A11 的验证脚本不在仓库里~~ | 原位于 gitignore 的 `app/.tmp/demo-harness/`，审计者无法复跑 | **已补**：收敛为 [`app/scripts/probe-a3-address-demo.cjs`](../../app/scripts/probe-a3-address-demo.cjs)，11/11 通过 |
| 2 | 演示中标注为"模拟"的部分 | `captureId`、整数 DIP 取整、surface 重建均为模拟；真实计算的是 rect/滚动/iframe 嵌套/Shadow DOM/命中测试 | 已在 §8 声明；审计时不要当作内核实测 |
| 3 | 4399 PPAPI 截图是否来自 `capturePage()` | 仓库有 [该截图](../evidence/2026-11-22-4399-254626-ppapi.png)，但**从未断言**它由 `capturePage` 产出 | M2 的断言 ④ 补 |
| 4 | E8 未读原文 | 仅凭搜索摘要引用 | 审计时降级处理或补读 |

## 10. 外部审计与处置（2026-12-11）

本文经过一次外部 agent 审计（4 条错漏 + 5 条缺口，评估总体可行性 ~80–85%）。**全部采纳并已改**，
逐条留痕如下，便于复核"改了没有、改得对不对"。

### 10.1 错漏

| # | 审计结论 | 核对 | 处置 |
| --- | --- | --- | --- |
| E1 | **N3 的两个选项都漏了真解**：指针注入必须走主进程 `sendInputEvent`（PPAPI Flash 只有这条路通），帧内 `el.click()` 是不可信合成事件，到不了插件进程 ⇒ 指针类**不可能**帧内原子化 | ✅ 成立（对照架构 §10.6） | N3 重述为 **D8**（按动作类分治）；§3.6 拆成 R8a（semantic 帧内原子）/ R8b（pointer 主进程序列） |
| E2 | **事后确认失败后的补偿协议完全缺失**——点击已发生，重试会二次触发 | ✅ 成立，确为实质缺漏 | 新增 **§3.6.1**（中止/重试/回滚三选一）+ **R8c**（必须产出 `actionReceipt`）；补偿策略升为 **N4** 待裁决 |
| E3 | **`::shadow` 是展示语法**（演示为 `mode:'open'`，真实解析走 `shadowRoot.querySelector`，`::shadow` 属 shadow DOM v0 遗留）；推论：**closed root 内元素没有 locator 路径** | ✅ 成立（演示 `:523` / `:603-606` 逐行核对） | 新增 **§3.2.1** + **R9**（closed root 仅视觉/坐标引用）；D9 入裁决表；M1 补断言 ⑥ |
| E4 | **"建议增加输入注入坐标"过时**——架构 §10.5 已列 | ✅ 成立 | §3.1 改为"承接 §10.5 既定项"，另补 `visualViewport` 缺口 |

### 10.2 缺口

| # | 缺口 | 处置 |
| --- | --- | --- |
| G1 | 帧死亡错误路径未定义 | `FrameReport` 增加 `frame-gone`，并区分其与 `not-resolved` 的消费方处置（§3.4） |
| G2 | **节流/遮挡下两次采样恒等 → 动画表面被误判为静态 A 类**（本项目自身有隐藏期节流机制） | 并入 **M3 追加断言**；新增推断 I7 |
| G3 | 换算链缺 `visualViewport` | 并入 §3.1 |
| G4 | I6 未挂任何探针，退出证据 6 无归属 | 新增 **M4 `probe-a3-visual-ambiguity.cjs`**；I6 指向 M4 |
| G5 | R7 缺"码 → 消费方行为"表，不可验收 | 新增 **§3.7** 原因码行为表；退出证据 5 加"逐行有用例" |

### 10.3 我未完全采纳的一点

E2 建议"事后确认落点"。本文采用**更强的形态**：不用"再命中测试一次"（那又是一次预测，窗口仍在），
而是在**真实派发时用一次性捕获监听记录实际命中者**——监听器看到的是真实结果（§3.6）。
代价是需要在派发前注入监听并回取，且对 `<embed>` 只能确认到 embed 节点本身（新增推断 I8 待 M2 验）。

### 10.4 审计未覆盖、仍存疑的部分

- `capturePage()` 是否包含 PPAPI 插件内容（仓库有 [4399 截图](../evidence/2026-11-22-4399-254626-ppapi.png)，
  但**从未断言**它出自 `capturePage`）→ M2 断言 ④；
- 同构兄弟的假阳性率没有任何量级概念 → M4；
- `actionReceipt` 的保留期与隐私边界 → 已由 **D11** 定（记录腿随环形缓冲、载荷腿不落库）。

### 10.5 第二轮：N4 / N5 的收敛与一处既有缺陷

| 事项 | 结论 |
| --- | --- |
| N4 → **D10** | 按失败形态分治；重试门槛改成"动作目录里的 `retryable` 静态位"，而非调用方自称幂等；`hit-miss` 由"永不重试"改为"须换观察快照"；**回滚从动作层删除**（归 A4） |
| N5 → **D11** | 两条腿：记录腿只放身份与指标（`targetId` / `actualTargetId` / `hit` / `hitDeltaPx`），载荷腿只作即时返回值 |
| **发现的既有缺陷** | `CapabilityCallRecordTarget` **没有 `targetId`**，`describeTarget()`（`app/src/main/capability-contract.ts:272-280`）对页面 `TargetRef` 只记 `kind/tabId/bindingId/navigationId/observationId/producedBy`。**后果：同一次观察内点 A 元素与点 B 元素，在 A1 的审计日志里完全无法区分**——记录声称记了"对什么"，实际只记到"哪个标签、哪次观察"。D11 的 `targetId` 字段同时修掉这个缺陷 |
| 语汇边界 | `hit` 与引用有效性码**都不进 `CapabilityFailureCode`**（那是拒绝语汇，且要求每码被测试真的走通） |

### 10.6 第三轮：N6 / N7 / N8 与回执字段定稿

| 事项 | 结论 | 我原方案的漏洞 |
| --- | --- | --- |
| N6 → **D12** | `hit` 改 5 值，新增 `on-surface`；`within` 用测量不确定度 `T_point` | 我说"分开定义但默认数值相同"——数值一旦相同，`T_point` 会被钉在 0.4 px 量级，而视觉定位误差通常是几到十几 px，**`within` 会成为永不成立的死枚举** |
| N7 → **D13** | `retryable` 是**静态动作表**，Page Map 不产出 | 我提的"实例级"方案会让**不可信源决定可否重放写操作**——恶意页面可自我标注重试 |
| N8 → **D14** | `retryPolicy: 'default' \| 'none'`，不用布尔 | 布尔是相对当前默认值的否定，默认策略一改，历史日志语义就漂移 |
| 补充 | `hitDeltaPx` 标量 → `hitDxPx` / `hitDyPx` 带方向 | 标量在横向滚动、侧栏挤压、焦点移动三类故障下无法区分左右/上下 |

> **R1 的自我执行**：新增的 `hitDxPx` / `hitDyPx` 必须随值写明适用域——
> 单位 **CSS px**、坐标系为**目标所在帧的视口坐标**、符号为 `实际命中点 − 期望点`。
> 否则本文自己就违反了 §2.2 的 R1。

**A1 缺陷已修（2026-12-11）**：`CapabilityCallRecordTarget` 增加 `targetId`（`app/src/shared/capability.ts`），
`describeTarget()` 对页面 `TargetRef` 记录该短引用（`app/src/main/capability-contract.ts`）。
反向验证：摘掉接线后新增断言必红（1 failed），恢复后 64/64 通过；全量单元 **800/800**、`vue-tsc` 通过。

### 10.7 第四轮：收口扫描（裁决项清零）

对全文 655 行做完备性扫描后，除 N9/N10/N11 外另发现 **4 处此前从未被定为待办的缺口**，
其中 3 处当场裁定、1 处是定义缺口：

| 缺口 | 处置 |
| --- | --- |
| 语义类动作失败无记录落点（`outcome` 只有 ok/denied，而 §3.7① 的码不进拒绝语汇） | **D15**：增 `refCode?: ReasonCode`，与 `code` 正交 |
| 指针类可能根本拿不到回执（监听因失焦/帧死亡/事件被吞而不触发） | **D16**：`hit` 增第 6 值 `unconfirmed`，与 `nothing` 区分 |
| `T_point` 若为全局常量，`within` 在 M3 前永远产生不出来（违反"每个码都要被真的走通"） | **D17**：改为**引用自带字段** + 全局 `T_pointMax`，`within` 立即可测 |
| **R4 的 `取整次数` 从未定义**，M3 的断言无法执行 | §2.5 给出逐点枚举表（只读 1 次 / 注入 2 次 / 跨帧不计次） |

另有三处"可关闭"项：§5 的"三项"改"四项"并统一顺序 **M3 → M1 → M2 → M4**；
D6 的 hub 增量归属裁定为 **A3 自带**（依项目惯例，能力与其依赖的增量一起交付）；
N10 由"产品裁决"改判为**分层结论**并重写了 §3.6.1 的措辞。

> **收口判定：裁决项已清零，剩余全部是实测依赖。**

### 10.8 第五轮：CDP 复用调研与实证（**本轮改动最大**）

外部调研发现 CDP 已提供坐标平面、命中测试、跨帧归属与 AX 树；随后派子代理在**本项目运行时上实证**，
八个能力全部可用。**这轮成果不是补充，是收缩——A3 的自研面大幅缩小。**

| 结论 | 对草案的影响 |
| --- | --- |
| **R9 被推翻**：closed root 内元素对 CDP 可达（`pierce:true`/`getNodeForLocation`/AX 三路都取到），只对页面 JS 不可达 | §3.2.1 重写；M1 前提改写 |
| **R2 实现依据变更**：`getContentQuads` 直接给根视口坐标，与 `getBoundingClientRect` 偏差 0 px | R2 从"自建帧原点"改为"用 CDP quad" |
| **坐标平面不必自研**：`Page.getLayoutMetrics` 的 `css*` 字段；`zoom` 直接读 `cssVisualViewport.zoom` | §3.1 重写；`transformVersion` 取消 |
| **命中测试不必自研**：`getNodeForLocation` 一步给出 `backendNodeId` + `frameId` | §3.2 三查改挂 CDP 原语 |
| **`on-surface` 由推断升为协议事实**（embed quads 可得、命中返回自身、AX 单节点） | §3.6.1 措辞收紧 |
| **`capturePage` 含 PPAPI 内容**（真实 SWF 284 种颜色） | M2 断言 ④ **已答** |
| **新坑 7 条**（浮点被拒 / frameTree 缺 OOPIF / pierce 不穿跨源 / AX per-frame / pageScaleFactor 无效 / capturePage 物理像素 / Overlay 进截图） | 写进 §2.8；`T_geom` 必须加 ±0.5 px 输入量化 |

**新增的实测依赖**（比原来更硬，因为涉及成本）：
- **每次 `sendCommand` 的 IPC 延迟未量化**——这直接决定"三查能不能每动作做一次"，是 D1（取消代际）成立与否的关键；
- AX 树在真实大页面上的体积与耗时（本轮 fixture 仅 18 节点）；
- `DOMSnapshot` 在 sessionId 下对跨源子帧的表现；
- `getNodeForLocation` 在 OOPIF 边界的返回值语义（实测返回父帧的 `<iframe>`，能否稳定识别边界未验）。

### 10.9 第六轮：**我自己的一处结论被数据推翻**（T1b）

T1 之后我写了「整页拉 AX 树不可行，D5 是可行性前提」。**这句话是错的**，错在口径：
我量的是 `getFullAXTree` 的**原始 payload**（737 节点 / 272.6 KB），而业界消费的从来是**剪枝后的树**。

补测（同一份树，四种取法）：

| 取法 | 节点 | payload |
| --- | --- | --- |
| 原始 | 737 | 272.6 KB |
| 剪枝（近似 BrowserGym） | **123** | **82.3 KB** |
| `depth:2` | 131 | **48.5 KB** |
| `getPartialAXTree`（单节点） | 1 | 675 B |

**三条修正：**

1. **剪枝成本可忽略（0.074 ms），成本在 Blink 计算 AX 树本身（~16.6 ms），与剪不剪无关。**
   ⇒ 预算解决的是"每步花多少 token"，不是"能不能做"。
2. **两阶段观察有协议级实现**：`depth:2` ≈ Overview，`getPartialAXTree` ≈ Inspect。
   架构 §9 要求的"低成本概览 + 按区域取证"不必自研调度。
3. **业界早已有分层方案**（E9–E13）：协议层 `depth`/`partial`、客户端剪枝（Puppeteer `interestingOnly`、
   BrowserGym 参数化过滤）、结构化压缩（A11y-Compressor 降到 22% token）、检索式裁剪（FocusAgent -50%）。
   **我们的问题不是没人解过，是我没查就下了结论。**

> 教训记在这里：**测"能力能不能用"和测"消费成本多少"，是两个口径。**
> 混用会得出方向相反的结论。

### 10.10 第七轮：T2 多站点，以及我自己剪枝规则的一次误删

T2 在本地合成页 + 真实站点上跑完（§2.8.2）。三条值得单独记的：

1. **剪枝不是万灵药。** 真实站点保留率 10–35%，但 4399 剪完仍 1812 节点、163 新闻 966 节点。
   ⇒ D5 的"视口过滤 + 硬上限 + 确定性裁剪顺序"**不是可选项**，剪枝只是第一层。
2. **AX 成本随内容超线性**：2000 行列表 **739.6 ms / 6.9 MB**。
   与 T1 的"三查 0.32 ms"合起来，得到 A3 的成本结构：
   **校验便宜（0.3 ms）、观察贵（数十到数百 ms）**。
   所以"每动作三查"没问题，"每动作重新观察"不行。
3. **我复现了 Puppeteer #14284 那类事故**：首轮剪枝在 4399 上丢了 33 个可交互元素。
   元凶是"名字与父相同且无子则删"的去冗余步骤；把可交互角色豁免后，全站 lost=0。
   ⇒ 立 **R10**（裁剪不得删除可交互角色），并把"保留率"变成逐站点门禁而不是目测。

> 顺带记一个方法问题：首轮把 github / 163 误判成"加载失败"，
> 因为 `loadURL` 在重定向时会以 `ERR_ABORTED` 拒绝，而页面其实已经加载完。
> 改成"看文档里有没有内容"之后两者都测到了。**导航成败不等于内容可用。**

### 10.11 第八轮：**"剪枝不够用"这个结论我又下调了一次**

T2 之后我写「只剪枝不够，必须叠加视口过滤 + 硬上限」。用户追问"业界肯定有更成熟的方案"，
再查之后发现：**方向是对的，但我把解法想错了。**

| 我当时的想法 | 实际成熟做法 |
| --- | --- |
| 剪掉噪声，保留结构树 | **只留"视口内 ∩ 可交互"子集**（不做全树） |
| 给大树加硬上限、按预算砍内容 | **换紧凑 DSL 表示**（同样 345 节点：173 KB → 11 KB） |
| 预算 = 砍多少 | 预算 = **表示形式**，砍只是兜底 |

4399 实测：**2168 KB → 345 行 / 11 KB（1%）**，完全不需要"砍内容"。

三条修正已改进 §2.8.3 与 D5：
1. **观察口径**：视口∩可交互（默认），不是"全树去噪"；
2. **表示形式**：紧凑 DSL（默认），不是原始 `AXNode` JSON——后者带着整套样式/属性对象，
   [甚至可能比原始 HTML 还大](https://pypi.org/project/grip-browser/0.8.7/)；
3. **硬上限**：降级为病态页面兜底（如 2000 行列表），不再是主要手段。

> 这一轮又是同一个毛病：**我停在"这个方案不够用"，而没有去问"那更好的方案长什么样"。**
> 两次都是用户追问才往下走。记为过程问题，不是知识问题。

## 11. 交接：本报告的结论去哪了

**本报告的结论已全部落入 [A3 立项文档](../kickoff/a3-page-map.md)**（2026-12-11 立项）：

| 本报告的产出 | 在立项文档里的位置 |
| --- | --- |
| R1–R10 十条硬规则 | §3 合同 |
| D1–D17 已定裁决 | 分散在 §4–§7（坐标 / 观察 / 地址 / 执行） |
| 七个坐标空间 + 两级容差 | §4 |
| Page Map 口径（视口∩可交互 + 紧凑 DSL） | §5.1 |
| 三查与失效原因码表 | §6.2 / §6.3 |
| 执行分治与回执 | §7 |
| 成本与风险清单 | §8 |
| 待跑探针与退出证据 | §9.2 / §9.3 |

**仍未完成、由立项文档继承的实测**：

本报告的实测全部完成（T1/T1b/T2/T2b/T3/T4/M1/M2/M3/M4）。
剩下的不是实测能解决的，已按"是否阻塞开工"整理进
[立项文档 §10 开工前待确认](../kickoff/a3-page-map.md#10-开工前待确认)。

> 其中 **A1「A3 与 A2 hub 的接口契约」是阻塞项**：A2 的 `CdpSession` 只暴露
> `children / getFrameTree / watchPage / commitIme / close`，没有通用 `sendCommand`；
> 而 hub 对同一 `WebContents` 只维护一个 `Connection`，已 attach 时直接抛 `busy`。
> **A3 不能自己 attach**，必须先定 hub 的开放面。
>
> T3 / T4 的结论见 §2.8.4；M1–M4 见 §2.8.7。

> 报告与演示、探针、CDP 实证脚本目前均未提交（untracked），待一并入库。

> A1 缺陷（页面目标在调用记录里没有元素身份）**已修并反向验证**，见 §10.6。

> 本文与演示都只是输入。实测未回填之前，不应据此开工。
