# 自动化设计的两处缺口：消费 与 互通（2026-12-12 讨论稿）

> 状态：**讨论稿，未裁决**。结论需要写进
> [Agent/自动化架构](../agent-automation-architecture.md) 或新 ADR 之后才算数。
>
> 起因：A3「Page Map 与坐标」做到 41 节、约 1000 项单测、8 条退出条件全绿，
> 却发现**没有任何动作能消费它的产物**。由此追出两处结构性缺口。

---

## A. 缺口一：设计了自动化，没设计"谁调用"

### A.1 事实

| 事实 | 证据 |
| --- | --- |
| `TargetRef` 类型存在，`Page Map` 会产出它 | `app/src/main/capability-page-map.ts` |
| **没有任何能力动作以 `TargetRef` 为目标** | `ActionPolicy.target` 取值域仍是 `'none' \| 'browser' \| 'shell'`（`capability-contract.ts:93`） |
| `validateTargetRef` 有真实调用链，但只挂在**调试钩子**上 | `recheckObservedTarget` → `checkObservedTarget`；对外只经 `globals.__baoRecheckObservedTarget` 与 smoke |
| 动作词表只有 `tab.*` + `shell.invoke` + `page.observe` | `shared/capability.ts` |

⇒ **地址先进了合同，动词至今没有。** 架构 §6.4 那条「所有消费短引用的能力必须经过
`validateTargetRef`」——消费短引用的能力**一个都不存在**，规则为一个不存在的对象立了法。

### A.2 更麻烦的三处"没有"

| # | 缺什么 | 后果 |
| --- | --- | --- |
| 1 | **执行模型**：Runtime 如何调 Capability（进程内 / IPC / IR 解释器）、谁重试、谁持租约、谁记轨迹 | 无法实现；若两边都重试会重复点击 |
| 2 | **交付单元**：包的字段、安装、授权、预算、启停、卸载 | 自动化只能由开发者在调试钩子里跑 |
| 3 | **重观察归属**：导航后旧引用全失效，谁负责重取 | A4 无人值守时没有 Agent 可依赖 |

架构 §16 只写了「Automation Runtime 和 Agent Host 是同级消费者，不互相包裹」——
这句排除了坏设计，但没有给出好设计。

### A.3 根因：退出条件缺一个维度

A3 的 8 条退出条件**全部内向**：滚动后重查、两空间往返、坐标域类型化、
三类 fixture、失效码用例、shadow root、换内核回归。**没有一条**是
"至少一个非测试消费者在真实路径上端到端用了它"。

所以一个工作流可以在**完全合规**的前提下，从产品上够不着。

架构 A1 段其实写过「**不为没有消费者的能力建空壳**」，`ShellRef` 生产者与
Window 注册表都据此延期。**原则写下来了，但没有变成退出条件的检查项。**

### A.4 建议的裁决

1. **通用退出条款（R-consume）**：任何工作流的退出条件必须包含一条
   ——「至少一个非测试消费者在真实产品路径上端到端调用它，并留下可复跑探针」。
   做不到就写明延期的消费者是谁、何时接。
2. **垂直切片优先**：在切片跑通前，不再往任何单层加深度。
3. **地址类型必须配动作**：任何新地址类型，**先有动作消费者**才能进合同。
4. **包格式优先于 IR 表达力**：先定"一个自动化包长什么样、怎么装、怎么停"。
5. **责任边界写死**：建议**动作只做一次、不重试**；等待/退避/预算/轨迹/租约全在 Runtime。
6. **调试面早于编辑器**：单步、看当前步骤、失败现场要在第一个切片就有；积木排最后。

---

## B. 缺口二：用户脚本与自动化互不相通

### B.1 老项目（BaoFlashBrowser）的实测事实

**桥是有的，但单向且只覆盖作者辅助。** `GM.baoAutomation` 的实际方法：

| 分类 | 方法 |
| --- | --- |
| 包管理 | `listPackages` / `status` / `start` / `cancel` |
| 取材 | `captureFrame` / `saveCapture` / `assetPreview` / `match` / `ocrTest` |
| 游戏 surface | `detectGameSurfaces` / `bindGameSurface` / `clearGameSurface` |
| 坐标拾取 | `beginCoordinatePick` / `endCoordinatePick` |
| 日志 / UI | `listAutomationLogs` / `readAutomationLogs` / `openAutomationLog` / `toast` / `warmup` |

**没有**：`click` / `type` / `key` / `scroll` / `wait` / `assert` / `observe` / `locate`。
**反向（自动化 → 脚本）完全没有**：流程里没有"调用某个 userscript 的函数"这种步骤。

即：脚本是自动化的**作者助手**（选区域、截素材、绑 surface、启停），不是它的**动作使用者**。

### B.2 三处隔阂

| 隔阂 | 现状 |
| --- | --- |
| 脚本不能调动作/感知 | 缺（只有取材） |
| 流程不能调脚本 | 缺 |
| 地址空间不共享 | 缺（脚本手里是 DOM/像素，流程手里是 locator/坐标，两套 ID） |

### B.3 共享靠"特征串 + 剪贴板"传

`shared/automation/core/game-surface-feature.ts` 里有一个可移植的 surface 描述符：

```ts
{ version: 1, kind: 'flash' | 'ruffle' | 'canvas' | 'frame',
  label, source, frameUrl, width, height }
```

编码为 `BFG1:<base64url(JSON)>`。链路是：

```
页面脚本探测 surface → 人挑一个 → 得到 BFG1 串 → 手动复制 →
粘进积木的 game-surface 字段 → 运行时 decode 后重新找区域
```

解码失败的报错原文是「剪贴板中没有游戏画面特征码」——说明这条链靠人肉传递。
而「选择脚本运行的游戏页面」这个功能，候选列表只喂给了助手 UI，**没有接到流程绑定**。

### B.4 关键区分：知识共享 ≠ 能力共享

|  | 上层共享（**知识**） | 底层互通（**能力**） |
| --- | --- | --- |
| 共享什么 | 识别配方、surface 描述、判定谓词、取数 | 动作与感知 API |
| 脚本得到什么 | 被流程复用 | 能调 `click/type/wait` |
| 风险 | 低（只提供描述，动作仍由内核发起） | **高（直接扩大治理面）** |
| 难点 | 发布/发现、版本失效、信任等级 | 地址互通、预算/租约/审计开口 |

**关键事实：脚本本来就能操作页面**——它有 DOM、能派发事件。
它缺的从来不是"动作能力"，而是**跨帧/跨标签、表层（Flash/Canvas）操作、治理、编排**。

⇒ **知识共享的收益更大、风险更小。**

### B.5 上层共享平台的形态

**① 发布：声明式清单**

```js
// ==BaoProvider==
@provider  bfb:4399-fish
@match     https://www.4399.com/*
@provide   surface   name=game   returns=SurfaceRef
@provide   predicate name=bite   returns=boolean
@provide   data      name=score  returns=number
```

真实能力仍是脚本里的 JS 函数，但**接口是声明的**——可发现、可校验、可版本化。

**② 发现：平台列出当前页面可用的 provider**
（含 id / 版本 / 信任等级 / 提供的条目）

**③ 引用：包依赖语义名，不依赖字面量**

```yaml
- wait:
    provider: bfb:4399-fish
    entry: bite
    timeoutMs: 60000
```

**收益**：页面改版时脚本作者更新 provider，**所有引用它的包自动跟着修**——
这比"省一次粘贴"大一个量级。本质是把特征串从「值」升级成「引用」，
与 A3 把坐标从「值」升级成「地址」是同一个思想。

**④ 返回值必须是封闭集合**：`SurfaceRef | boolean | number | string | TargetRef | 数据表`。
不能返回任意对象，否则流程无法校验、审计无法记录、换实现时语义漂移。

**⑤ 失败必须可区分**

| 情况 | 码 | 消费方该做什么 |
| --- | --- | --- |
| 当前页没有该 provider | `provider-absent` | 换路径或升级给人 |
| 版本不兼容 | `provider-version` | 提示更新脚本 |
| 调用抛错 | `provider-threw` | 记轨迹，按策略重试/跳过 |
| 返回不合契约 | `provider-contract` | 拒绝使用，**不猜** |
| 已声明但脚本被禁用 | `provider-disabled` | 提示启用 |

最忌讳"provider 没了就静默跳过"——挂机会跑一夜什么都没做。

### B.6 两阶段建议

| 阶段 | 内容 | 理由 |
| --- | --- | --- |
| **一** | 上层共享平台（知识）+ **流程调用脚本**（单向、受控、可审计） | 不削弱治理；覆盖游戏与表单场景的大部分 |
| **二** | 脚本调用动作（能力） | 直接放大治理面，必须在治理面（预算/租约/审计/取消）就位后再做 |

阶段一做完后，阶段二的需求可能自动消失——因为"我想让脚本帮我点"的真实诉求，
多数其实是"我想让流程用脚本的识别结果"。

**降级形态保留**：`BFG1` 特征串作为离线/跨机迁移的兜底，与 provider 引用不冲突。

---

## C. 待裁决

| # | 事项 | 建议 |
| --- | --- | --- |
| 1 | 是否加通用退出条款 R-consume | 加 |
| 2 | 动作重试归属 | 动作一次，Runtime 重试 |
| 3 | provider 平台是否先于底层互通 | 是 |
| 4 | 积木编辑器与录制（轨迹编译）谁先 | **录制先**（降低门槛的杠杆在录制，不在积木本身） |
| 5 | 包格式字段（参照老项目 `package-v3`） | 需单独立项 |
