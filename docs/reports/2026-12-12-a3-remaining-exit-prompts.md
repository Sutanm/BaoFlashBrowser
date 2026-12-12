# 交接提示词：A3 剩余退出条件（7 项）

> 用法：**每个 Pn 段单独作为新会话的第一条消息**。不要一次全发——它们改同一批文件，并发会互相覆盖。
>
> 共享前言（每个会话都要带上）：见文末「附录 A 共享前言」。
>
> 依据：[A3 CDP 会话契约](../kickoff/a3-cdp-session-contract.md)（§1–§41）、
> [A3 立项 §9.3 退出证据](../kickoff/a3-page-map.md)、
> [A3 验收记录](2026-12-12-a3-acceptance.md)。
>
> **不属于本套**：退出条件第 6 条（视觉引用判 `ambiguous`）按立项明文归 A6，不要在这里做。

---

## P1 · 地址重查与失效判定（退出条件 1）

### 任务

实现「按地址重新查询」：给定一个短引用（`TargetRef`）与当前页面状态，判定**还是同一个目标**、
**已失效**，还是**歧义**——**不允许静默漂移**（判成"还在"但实际指向了别的元素）。

### 已验证的事实（不要重新推导）

- 三查（`getNodeForLocation` / `describeNode` / `getPartialAXTree`）3×CDP p50 **0.32 ms**；
  单次 `DOM.getNodeForLocation` **0.090 ms**。见契约 §2.8。
- `TargetRef` 已由 `cdp-observe` 的产出侧生成（`capability-page-map.ts`），
  字段：`tabId/bindingId/navigationId/frameId?/observationId/targetId/producedBy`，`kind:'ax'`。
- `validateTargetRef`（`main/capability-contract.ts`）已实现代际校验，但**没有生产调用方**——本任务可能是它的第一个调用方。
- 契约 §6.3 已有「失效原因码 → 消费方行为」表，**先读它再动手**。

### 验收

1. 滚动后重查：**判同一目标**（同一 `targetId`）或**明确报失效**，二者之一，不得返回"看起来还在"的近似；
2. 导航（`navigationId` 变化）后重查：`navigation-stale`；
3. 元素被移除后重查：明确失效码，不抛未分类异常；
4. 元素被替换成同位置同尺寸的另一元素后重查：必须判出"不是同一个"，**不许因为几何相同就认成同一个**；
5. 单测覆盖上述 4 条；其中第 4 条要有**反向验证**（把判据改坏，用例必须变红）。

### 落点

新增 `app/src/main/cdp-address.ts`（纯逻辑 + 可注入的 port）；单测 `app/tests/unit/cdp-address.test.ts`；
契约追加一节（**append-only，不改旧节**）。

---

## P2 · 坐标域类型化（退出条件 3）

### 任务

让「**没有适用域的坐标在类型上不可表达**」。现在页面地图里的 `rect` 是裸 `[x, y, w, h]`，
是文档坐标、视口坐标还是帧内坐标**靠命名和约定**区分——本项目已因此错判过三次。

### 已验证的事实

- 三种坐标域同时存在：`rect`（**文档坐标**，主帧）、`frameId` 条目的 `rect`（**帧内坐标**）、`topRect`（**顶层视口坐标**）。
- 实测踩坑记录：契约 §32/§38.2 各记了一次"拿文档坐标比视口坐标"。
- `PageMapEntry` 定义在 `app/src/main/cdp-page-map.ts`；`toDsl` 已优先用 `topRect`。

### 验收

1. 类型层面：**构造一个不带域标签的矩形应当编译失败**（用 `@ts-expect-error` 断言，不要用运行时检查）；
2. 现有三种域各自有标签，且转换必须显式（`toViewport` 之类），不允许隐式赋值；
3. `toDsl` 输出不变（坐标值不变，只是来源被标了域）；
4. 全部既有单测仍绿；新增类型层用例。

### 注意

这是**纯重构**。不许顺手改坐标计算逻辑——只加标签。如果发现某个坐标本来就该是另一个域，**单独报告，不在本任务里改**。

---

## P3 · 两空间往返与容差（退出条件 2）

### 任务

提供「两空间往返」的可测接口：给定一个矩形，换到另一个空间再换回来，**差值必须在容差内；
超限必须报错，不得返回近似值**。

### 已验证的事实

- `DOM.getContentQuads` 与 `getBoundingClientRect` 的 Δ = 0（契约 §9.2 M3 已完成）；
  取整只来自命中入参与截图输出；相似度阈值 0.70；B 类判据 MAD ≥ 1。
- CSS 坐标 → 物理像素的链路：`×zoom → DIP → ×devicePixelRatio`（契约 §4.1 七个空间）。
- 子帧换算已实现**自校验**（`topRect` 命中测试不通过就不输出），可作参照写法。

### 验收

1. 往返接口：`A→B→A'`，`|A - A'| ≤ 容差`；容差按域分别定义（不要一个常数打天下）；
2. 超限时**抛错**（不是返回 `A'`）；
3. 至少覆盖：CSS↔DIP、DIP↔物理像素、文档↔视口、帧内↔顶层；
4. 每条边界用例（整数/浮点/零宽/负坐标/超视口）都要有单测。

---

## P4 · 失效码 → 行为 逐行用例（退出条件 5）

### 任务

把契约 §6.3 那张「码 → 消费方行为」表**逐行**落成可执行用例。一行一条，缺一行不算完成。

### 已验证的事实

- 表在契约 §6.3；`TargetRef` 与 `validateTargetRef` 已存在；`CapabilityFailureCode` 在 `shared/capability.ts`。
- 现有实现会返回的部分码：`binding-stale`、`navigation-stale`、`observation` 失效、`ax-truncated`、`probe-failed`、`non-interactive-root`。

### 验收

1. 表格每一行都有对应用例（用测试名直接对齐表格行，便于人工核对）；
2. 用例断言的是**消费方该做什么**（重取 / 报错 / 放弃 / 降级），不只是"码对不对"；
3. 新增 `app/tests/unit/capability-failure-matrix.test.ts`；
4. 若发现表格里有"现实中不可能出现"的行，**在契约里注明并给出理由**，不要默默跳过。

---

## P5 · closed shadow root 寻址 + JS 通道降级（退出条件 7）

### 任务

closed 影子根里的元素要能**经 CDP 通道**被寻址；经由页面 JS 的通道若做不到，必须**如实标降级**（不得静默返回"看不见"）。

### 已验证的事实

- 现行候选来自 `DOMSnapshot`（会展开 shadow DOM，协议说"Shadow DOM in the returned DOM tree is flattened"），但**closed root 的实际行为未测**。
- 观察脚本走 isolated world（`OBSERVATION_WORLD_ID = 1000`），页面 JS 拿不到 closed root。
- **先做一次探针**确认：`DOMSnapshot` 与 `AX` 能否看到 closed root 内部节点；拿不到就如实记录，不要硬做。

### 验收

1. fixture：开放 / closed 两种 shadow root，各含一个可点按钮；
2. 地图里**closed root 内的按钮必须出现**（经 CDP 通道）；
3. 若某条通道拿不到，返回结果里要有明确的降级标记 + 原因，且**计数**（照 A3 现有 `scope`/`warnings` 的写法）；
4. 有探针脚本留存（放 `app/.tmp/`，gitignored）+ 结论写进契约新节。

---

## P6 · Canvas / Flash fixture（退出条件 4）

### 任务

补上第三类 fixture：Canvas/Flash 页面。A3 **不截图**（视觉引用归 A6），
要证明的是：这类页面里**有结构的部分照常进地图**，纯绘制部分**明确标为不可结构化**。

### 已验证的事实

- 现有 fixture：普通表单、同源 iframe、跨站点 OOPIF（`example.com`）已跑通。
- 4399 首页可作 Flash 相关参考，但**它现在未必还挂 Flash**；本机有 Flash 插件（老项目在用）。
- `surfaceId` 可由 `backendNodeId` 派生（契约 §9.2 M2 已完成）。

### 验收

1. Canvas fixture：canvas 元素本身进图或明确标 `not-structurable`，**不许静默缺席**；
2. Flash fixture：`<embed>`/`<object>` 同上；若插件未加载，测试要**跳过并说明**，不许假装通过；
3. 两类都要有"有结构的部分仍可见"的正向断言（例如 Flash 旁边的普通按钮）；
4. 结论写进契约新节 + 验收记录更新。

---

## P7 · 换内核回归清单（退出条件 8）

### 任务

把「换内核必须复跑什么」写成**可执行的清单 + 脚本**，而不是文档里的一句话。

### 已验证的事实

本版所有实测基于 **Electron 45.6.1 / Chromium 156.0.8078.129**。用到的 CDP 能力：

| 域/方法 | 用途 |
| --- | --- |
| `DOMSnapshot.captureSnapshot` | 候选与几何（含 `paintOrders`、`layout.styles`） |
| `DOM.getNodeForLocation` / `getContentQuads` / `getFrameOwner` | 命中与几何 |
| `Accessibility.getAXNodeAndAncestors` | 目标解析 |
| `Target.setAutoAttach`（hub 内） | OOPIF |

### 验收

1. 一条命令跑完的回归脚本（`app/scripts/` 下，非 gitignored），逐项打印**能力可用/不可用**；
2. 每项给出"不可用时 A3 会怎样降级"的判据（而不是只说 fail）；
3. 脚本本身不依赖特定站点（用本地 fixture）；
4. 在**当前内核**上跑一次并把输出写进契约新节，作为基线。

---

## 附录 A · 共享前言（每个会话都要带）

```
仓库：D:\java_workspace\BaoFlashBrowserNext（应用在 app/ 子目录）。

背景：A3「Page Map 与坐标」的观察链路主体已完成并通过验收
（单元 979 通过 / 全量 smoke 45 文件 0 失败），现在补 §9.3 的剩余退出条件。
权威文档（先读再做）：
  docs/kickoff/a3-cdp-session-contract.md     实现与逐条实测（§1–§41，append-only）
  docs/kickoff/a3-page-map.md                 A3 立项与 §9.3 退出证据
  docs/reports/2026-12-12-a3-acceptance.md    交付清单与明确未做项

硬约束：
1. 不许修改这 11 个文件（另一 agent 的标注）：.workbuddy/memory/MEMORY.md、
   docs/adr/0001-next-branch-strategy.md、docs/adr/0002-next-stack-baseline.md、
   docs/archive/2026-11-14-electron138-flash-port.md、
   docs/archive/2026-11-14-flash-port-ai-runbook.md、
   docs/archive/2026-11-17-chromium140-ppapi-revival-ai-guide.md、
   docs/archive/2026-11-17-electron-upgrade-module-impact.md、
   docs/archive/2026-11-18-140-experiments.md、
   docs/discussions/2026-11-21-bfb-next-architecture.md、
   docs/kernel/2026-11-25-e39-backport-plan.md、
   docs/specs/2026-11-15-forward-version-feasibility.md
2. 不许 kill 那 9 个 D:\java_workspace\BaoFlashBrowser 的 electron 进程（用户正在用）。
3. 不要例行跑全量 smoke（~212 s）。按需用 --only=<文件>；必须全量时把输出写文件，
   不要用 Select-Object -Last 管道接活流。
4. 真实站点探针前必须先 node scripts/build.cjs，否则测到的是旧的 out/main/index.js。
5. 真实站点导航必须走**地址栏**；直接 loadURL 会破坏 resolveCdpPage（CdpHubError: unavailable）。
6. **可能有另一个 agent 在同一工作树里改扩展相关文件**（violentmonkey.ts 等）。
   提交时**按文件精确 git add**，绝不 git add -A。
7. 现行合同/记录 append-only：不改旧节，新增节；修正写在原处并注明"已修正"。
   没验收前不写"已通过"。docs/scripts/check-links.ps1 必须 0 断链。
8. 提交用 git commit -F（多行中文说明 + 验收 行）；不要用 -m 拼多行。

验证纪律（本项目一贯要求）：
- 改完必须做**反向验证**：故意把代码改坏，确认测试变红。不会变红的测试等于没测。
- 任何"快/慢""有/无"的结论都要写明**参数与坐标系**；性能对比要丢首轮、取 ≥5 轮中位数、
  同轮交替 A/B，并同时记录 clickableTotal 与 maxCallMs（否则预热与页面活动会污染结论）。
- 已知教训：本项目已记录 8 次"测量装置与真实格式/坐标系不一致"，
  详见契约 §32、§38.2 与验收记录 §4。动手前先读，别重犯。

常用命令：
  cd app
  npm run typecheck
  node scripts\test.cjs unit
  node scripts\build.cjs
  $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
  node scripts\test.cjs smoke --only=a3-page-map,a3-observation
```

## 执行结果索引（2026-12-12）

本文保留修补前的交接口径。本轮实现、坐标口径修正和逐项复验结果见 [A3 验收记录 §7](2026-12-12-a3-acceptance.md#7-a3-退出证据复验2026-12-12)。持久配方 v1 的范围见 [CDP 会话契约 §42.1](../kickoff/a3-cdp-session-contract.md#421-地址重查与持久配方)。
