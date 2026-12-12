# A4 立项：确定性自动化

> 状态：**立项稿，未批准**。批准前不写"已通过"。
>
> 前置：[A2 CDP Hub](m3-specialized-capabilities.md#a2-立项记录) 已验收；
> [A3 Page Map 与坐标](a3-page-map.md) 的合约补全已落地（`536f4d4`），
> 但**尚无动作消费者**——详见
> [自动化设计的两处缺口](../discussions/2026-12-12-automation-consumer-and-interop-gaps.md)。

---

## 1. 目的

**一句话**：把 A3 的「地址」变成「能被重复执行的步骤」，让自动化第一次能被交付给用户。

三条具体目的：

1. **给 A3 接上第一个消费者**——A3 产出的 `TargetRef` 目前零动作可用，
   地址层不被动用就无法验证它是否好用；
2. **提供"稳定、长期、重复"的执行能力**——等待、断言、重试、超时、预算、取消、轨迹；
   这一层架构 §3.2 明确列为独立层（Automation Runtime），与 Agent Host 同级；
3. **交付单元**——一个包（脚本 + 流程 + 权限 + 预算）能被安装、启动、停止、审计。

**不追求**：覆盖通用 Web 自动化。本项目的差异化在**能跑 PPAPI Flash**
——Flash 游戏、老 OA/ERP、老站点。通用场景里我们赢不了 Playwright / browser-use。

## 2. 范围

| 纳入 | 不纳入（归属） |
| --- | --- |
| 页面动作词表（语义 + **指针**两条通道） | OCR / 模板 / 视觉断言的真实现（A6，但**谓词接口**在此立） |
| `Predicate` 闭集 + `wait` / `assert` | Agent Host / Adapter / 审批 UI（A5） |
| Workflow IR 最小子集 + 解释执行 | 从轨迹编译工作流（A6） |
| 预算 / 取消 / 租约 / 轨迹 / 回执 | 积木编辑器（专项，排最后） |
| 包格式 + 安装 / 授权 / 启停 / 审计 | 云端编排、分布式执行（明确不做） |
| 调试面：单步、当前步骤、失败现场 | 跨设备 / 移动端（明确不做） |

## 3. 实施顺序（四刀，每刀带端到端证据）

**每刀都必须有可演示的端到端**，否则重演 A3 的"合规但够不着"。

### 第一刀 · 单步动作闭环

- `ActionPolicy.target` 增加 `'target-ref'`；
- `page.click` / `page.type` / `page.key` / `page.scroll`；
- 执行器：`validateTargetRef` → 重查 → 失效则按 `addressRecovery` 决策 → **动作前检查** → Input 动作 → `ActionReceipt`；
- **动作前检查照 Playwright 的六项清单**，不自创（见 §6.6）：

  | 检查 | 判据 |
  | --- | --- |
  | `visible` | 非空包围盒、非 `visibility:hidden`、非 `display:none`（**与 opacity 无关**） |
  | `stable` | 不在动画中 / 动画已结束 |
  | `receives-events` | 该点命中自己或自己的子孙（≈ 已有遮挡判定） |
  | `enabled` | 未禁用 |
  | `editable` | 可编辑（仅输入类动作） |
  | `not-inert` | 不在 `inert` 子树内 |

- **失败码由"哪一项没过"派生**，不再另立一套；
- 提供 `force`（跳过非必要检查），并在回执里**标明跳过了哪些检查**；
- **每个动作自带描述符**（见 §6），并附反向校验与一个 CLI 探针；
- **端到端**：一次 `observe` → 一次真实点击 → 回执与审计可见；
- **端到端（可驱动性）**：CLI 探针只读描述符就能列出动作、校验参数、执行并打印回执。

### 第二刀 · 谓词与等待（视觉在此预留）

- `Predicate` 闭集：`element-exists` / `text-matches` / `dom-quiet` / `network-idle` /
  **`pixel-matches`** / `region-stable`；
- `wait` 与 `assert` **共用同一谓词**；
- `pixel-matches` 的参数不是一个布尔，而是 **`{ algorithm, threshold, confidence }`**：

  | 参数 | 含义 |
  | --- | --- |
  | `algorithm` | `template` / `multiscale-template` / `feature` 等；**未指定时按顺序轮转**直到超时 |
  | `threshold` | 脚本设的筛子，**默认 0.7**（Airtest 默认值，且与本项目 A3 实测的相似度阈值同值） |
  | `confidence` | 算法给出的分，**只读回填到回执**，不参与判定 |

- **硬要求**：`pixel-matches` 第一版哪怕只做"整块平均色"也必须实现一个，
  因为它决定视觉是"谓词实现"还是"新功能"；
- **端到端**：点击后等到某个条件成立，其中包含一个视觉条件。

> **招牌演示点**：Flash/游戏页 `observe`（surface 标记）→ 指针点击 →
> `waitFor(pixel-matches)` → `assert` → 报告。


### 第三刀 · 流程骨架

- IR 最小子集：`step` / `if` / `loop` / 变量 / 预算 / 取消；
- 一条流程能跑、能中途停、有语义轨迹；
- **端到端**：10 步流程跑完、中途取消、轨迹可读。

### 第四刀 · 包与治理

- 包格式（脚本条目 + 流程 + 权限 + 预算，参照老项目 `package-v3`）；
- 安装 / 授权 / 启停 / 审计；
- 调试面：单步、看当前步骤、失败现场快照；
- **端到端**：一条流程打包、从 UI 启动、跑完出报告。

### 之后（不在 A4）

provider 共享平台（上层知识共享）、录制 → 轨迹编译、积木编辑器、OCR/模板真实现。

## 4. 能力清单（分层，标明归属）

### A. 感知

| 能力 | 归属 | 现状 |
| --- | --- | --- |
| Page Map（跨帧、视口内可交互） | A3 | ✅ |
| 同源 iframe / OOPIF | A3 | ✅ |
| surface 标记（Flash/Canvas 区域） | **A4 立类型，A6 填充** | ⚠️ |
| 可点性（遮挡/裁剪） | A3 | ⚠️ 部分 |
| **页面状态信号**（loading / ready / DOM 静默 / 网络空闲） | **A4** | ❌ |
| 视觉兜底（截图 / OCR / 模板） | A6 | ❌ |

### B. 动作

| 能力 | 归属 | 备注 |
| --- | --- | --- |
| 语义动作：`click` / `type` / `select` / `check` / `hover` / `scrollIntoView` | A4 | 有结构的页面 |
| **指针动作**：`move` / `down` / `up` / `wheel` / 坐标点击 / 拖拽 | A4 | **Flash 与游戏只能走这条，是并列通道而非兜底** |
| 键盘（含输入法） | A4 | |
| 文件上传 / 下载接管 | A4 后段 | |
| **`ActionReceipt`** | A4 | 命中谁、被谁挡、耗时、是否生效 |
| 区域锁定（人在看时不抢） | A4 | ADR-0004 已裁决游戏优先 |

### C. 运行时

`wait`（六类条件）/ `assert` / 重试退避 / 超时 / 循环 / 分支 / 变量 /
断点与 checkpoint / **预算**（调用数、墙钟、节点数、循环数）/ **取消** / 租约 /
**语义轨迹** / 报告 / escalation（升级到人或 Agent）/ **取消粒度**（默认当前动作结束后，§6.5）。

### D. 交付与治理

包格式 / 安装卸载 / 版本回滚 / 授权 / 启停（手动、定时、事件）/ 隔离 /
审计 / **调试面**（单步、当前步骤、局部重跑、失败现场）。

## 5. 八个生死点（定了就难改）

1. **重试归属**：动作只做一次、不重试；等待/退避/预算/轨迹全在 Runtime。
   否则双重重试 → 重复点击/重复提交。
2. **失败必须四类可分**：`没找到` / `找到了但点不到` / `点了无反应` / `有反应但结果不对`。
   A3 已三分，动作层必须延续，不许塌成一个 `failed`。
3. **Flash 是一等公民**：指针与视觉判定是并列通道。
4. **可解释性**：轨迹是语义的，不是坐标日志（架构 §16、§19 明写）。
5. **预算 + 停止**：Flash 挂机真会烧机器；上限在包声明、超限拒绝导入、运行中可取消。
6. **人机冲突先定**：ADR-0004 已裁决游戏连续性优先；自动化遇到有人在玩的标签要让。
7. **能力必须自描述**：每个动作带一份可机器读取的描述符（参数/回执/失败码/危险等级），
   UI 与积木都从它生成。没有描述符 = 后补 UI 必然改接口，见 §6。
8. **`visible` 与 `opaque` 不得混用**：前者是"有没有渲染面"，后者是"能不能挡住别人"。
   混用会漏掉 `opacity:0` 的可点元素，或判不出透明浮层遮挡，见 §6.6。

## 6. 能力自描述（决定"先能力后 UI"是否安全）

### 6.1 为什么单独一节

"先做能力、后做 UI"本身可行，但**能力的常规写法是按实现者视角**——我有个 `click(params)`，
参数是什么只有看代码才知道。于是做 UI 时必然发现缺口，然后回头改接口。

真正的判据不是顺序，而是：**能力是否自描述**。

> 只给一份 `describeActions()` 的输出，一个前端能不能把界面搭出来、把参数校验做对、
> 把失败提示写出来？能 → 顺序安全；不能 → 一定会在做 UI 时回头改能力。

### 6.2 描述符的字段

**`params` 用 JSON Schema，不自创结构**——这样积木、表单、CLI 都能直接套现成校验器，
也与 MCP 的 `inputSchema` 口径一致（缺 schema 不得解释为"无参数"）。

```ts
{
  name: 'page.click',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['target'],
    properties: {
      target:     { type: 'object', description: 'TargetRef' },
      button:     { enum: ['left', 'right', 'middle'], default: 'left' },
      timeoutMs:  { type: 'number', minimum: 0, maximum: 600000, default: 5000 },
      force:      { type: 'boolean', default: false, description: '跳过非必要检查' }
    }
  },
  // 哪些字段不适合暴露给最终用户（积木/表单据此隐藏）
  advanced: ['timeoutMs', 'force'],
  receipt: ['hitTarget', 'occludedBy', 'elapsedMs', 'effective', 'skippedChecks', 'confidence'],
  failures: [
    { code: 'not-found',      text: '没有找到目标',            retriable: true },
    { code: 'not-visible',    text: '目标没有渲染面',          retriable: true },
    { code: 'not-stable',     text: '目标仍在动画中',          retriable: true },
    { code: 'not-receiving',  text: '目标被遮挡，点击打不到',  retriable: false },
    { code: 'not-enabled',    text: '目标已禁用',              retriable: false },
    { code: 'no-effect',      text: '点击已发出但页面没有反应', retriable: false }
  ],
  danger: 'write',      // read | write | destructive
  confirm: false        // 是否需要人确认
}
```

**失败码必须带 `text` 与 `retriable`。** 这不是形式主义：MCP 的错误通道
**按设计是无类型的**，而 IETF 的批评正是"类型声明不等于契约、
对 schema 的符合性是声明方自证"。我们这两条（反向校验 + 带类型的失败通道）
补的就是这个缺口。


`advanced` 列出的字段不适合暴露给最终用户（只给调试面或高级用户）——
积木与表单据此决定是否显示。

### 6.3 防遗漏的三条机制

| 机制 | 做法 |
| --- | --- |
| **反向校验测试** | 每个注册动作必须有描述符；描述符的每个参数执行器必须真的接受；执行器接受的每个参数必须在描述符里；每个失败码必须有文案与 `retriable`。任何一边多/少即测试变红 |
| **CLI 探针当"假 UI"** | 读描述符 → 列动作 → 拼参数 → 执行 → 打印回执。它证明描述符信息足够支撑前端，比"我保证够了"可靠 |
| **一份描述符两处消费** | 积木的块与表单**都从描述符生成**，不再出现"块注册表"与"动作参数"两套。<br>老项目 `automation-blockly-v2-schema.ts` 的 `AUTOMATION_V2_BLOCK_TYPES` 就是单独一份，与执行器是否一致**没有机制保证** |

### 6.4 UI 会要、能力层最容易漏的五类

| 类别 | 内容 |
| --- | --- |
| **描述** | 参数名/类型/必填/默认/枚举/范围 |
| **回执展示** | 返回字段、失败码文案、是否可重试 |
| **状态** | 当前第几步/共几步、已用与剩余预算、当前持有哪个租约、取消粒度 |
| **调试** | 单步、从某步重跑、跳过、**失败现场快照**（当时的地图/变量）、试运行（只校验不执行）、预检（这个包在当前页能不能跑） |
| **人机协同** | 需要人确认的步骤、人工接管后如何恢复、数据源分页（第 3/50 行） |

其中只有**回执展示**属于实现，其余四类是**能力的暴露面**——接口定死后再补就要改接口。

### 6.5 取消粒度（必须在能力层定）

| 粒度 | 用户感受 |
| --- | --- |
| 立即中断（打断当前动作） | 可能停在半个点击上，页面状态不确定 |
| **当前动作结束后停下**（默认） | 可预测，回执完整 |
| 当前步骤结束后停下 | 用户觉得"点了没反应" |

**裁决建议**：默认"当前动作结束后"；允许调用方显式选"立即"。
UI 的取消按钮语义、轨迹的最后一条记录都依赖这条。

### 6.6 `visible` 与 `opaque` 是两个判据，不得混用

这是最容易写错的一处，必须在实现前说清：

| 词 | 判据 | 回答的问题 | 来源 |
| --- | --- | --- | --- |
| **visible** | 非空包围盒 + 非 `visibility:hidden` + 非 `display:none`。**与 `opacity` 无关**（`opacity:0` 仍算 visible） | 这个元素**有没有渲染面** | Playwright actionability |
| **opaque** | 背景非全透明 **且** `opacity ≥ 0.8` | 它**能不能挡住别人** | 本项目 A3 遮挡判定 |

混用的后果：

- 拿 `visible` 判遮挡 → 透明浮层挡住点击却判不出来；
- 拿 `opaque` 判可见 → 一个 `opacity:0` 但仍可点的元素被判成"看不见"，直接漏掉目标。

所以：**动作前检查用 `visible`，遮挡/覆盖判定用 `opaque`**，两者各有独立失败码
（`not-visible` 与 `not-receiving`）。

### 6.7 参考的外部实现（各地做法与默认值）

| 项 | 来源 | 我们采用什么 |
| --- | --- | --- |
| 动作前六项检查、`force` 逃生舱、`opacity:0` 仍 visible | [Playwright Auto-waiting](https://playwright.dev/python/docs/actionability) | 检查清单与 `force` 语义 |
| 图像识别：多算法轮转、`threshold` 与 `confidence` 分离、默认阈值 0.7 | [Airtest 图像脚本](https://airtest.doc.io.netease.com/IDEdocs/airtest_framework/3_airtest_image/) · [兼容性](https://airtest.doc.io.netease.com/tutorial/9_Improved_compatibility/) | `pixel-matches` 的参数形态与默认值 |
| 工具用 JSON Schema 自描述；缺 schema 不得解释为无参数 | [MCP tools 规范](https://github.com/mcpdesc/mcpdesc-specification/blob/24d46b5ec5d74c0a052968a035ab65f8c86fa25f/spec/draft/sections/09-tools.md) | `inputSchema` |
| 「类型声明不等于契约；schema 符合性由声明方自证；错误通道无类型」 | [Bounded Capabilities for Agent Tool Interfaces](https://datatracker.ietf.org/doc/html/draft-pelov-bounded-agent-capabilities-00) | **反向校验测试 + 带类型的失败通道**（我们补的正是这个缺口） |
| 先产出候选动作、再执行（observe → act） | [Stagehand](https://docs.stagehand.dev/v4/first-steps/ai-rules) | 试运行 / 预检的交互形态 |


## 7. 退出条件

除能力自身的性质外，**必须**包含消费证据（本条即
[缺口讨论稿](../discussions/2026-12-12-automation-consumer-and-interop-gaps.md) §A.4 建议的通用条款）：

1. **至少一个非测试消费者在真实产品路径上端到端调用 A4**，并留下可复跑探针；
2. 第一刀的端到端：`observe` → `click` → 断言 DOM 真的变了；
3. **可驱动性**：CLI 探针只读 `describeActions()` 就能列动作、校验参数、执行、打回执；
   反向校验测试通过（动作 ↔ 描述符双向一致）；
4. 第二刀的端到端：含一个**视觉谓词**的等待生效（Flash 场景）；
5. 第三刀的端到端：10 步流程跑完、可取消、轨迹可读；
6. 第四刀的端到端：打包 → 从 UI 启动 → 报告；
7. 六个生死点逐条有对应用例；
8. 反向验证：把关键判据改坏，相应用例必须变红。

## 8. 明确不做

- 不做通用 Web 自动化去和 Playwright / browser-use 拼覆盖；
- 不做云端编排 / 多机分布式；
- 不做"录制鼠标宏"式回放（架构 §16 已否）；
- 不做移动端；
- 不做让模型直接生成并执行任意脚本。

## 9. 与用户脚本的关系

A4 **不与** Userscript 平台合并，但两者**共享同一套能力内核与治理**：

| 阶段 | 内容 |
| --- | --- |
| A4 内 | 流程调用脚本（单向、受控、可审计）**留接口**，实现按需 |
| A4 之后 | provider 共享平台（上层知识共享），替代老项目的 `BFG1` 手动粘贴 |
| 最后 | 脚本调用动作（能力），必须在治理面就位后 |

判断依据见 [缺口讨论稿](../discussions/2026-12-12-automation-consumer-and-interop-gaps.md) §B。





## 10. 第一刀落地记录与已知局限（2026-12-12）

### 10.1 已落地

| 项 | 状态 |
| --- | --- |
| `ActionPolicy.target: 'target-ref'` + 四个动作登记 | 完成（加动作时**类型系统强制**补策略） |
| `describeActions()` 自描述（JSON Schema + `targetKind` + 失败码/文案/可重试） | 完成 |
| 动作前六项检查（visible / not-inert / enabled / editable / stable / receives-events） | 完成，失败码由"哪项没过"派生 |
| 执行器（决策与副作用分离，不重试） | 完成 |
| 真实 `ActionWorld`（CDP 取状态 + `sendInputEvent` 发输入 + `zoomFactor` 换算） | 完成 |
| `page.click` / `page.type` / `page.key` / `page.scroll` 接进能力分发器与调用记录 | 完成 |
| 端到端：`observe` → `click` → **DOM 文本真的变了** | 完成（`tests/smoke/a4-page-action.test.cjs`） |
| `inert` 判定（AX `ignoredReasons` 的 `inertElement` / `inertSubtree`） | 完成，smoke 实测能拦 |
| `visible` 与 `opaque` 分离（`ariaHidden` 不算不可见） | 完成 |

### 10.2 顺带发现的接线缺口（A3 遗留）

窗口侧 `CapabilityWorld` **没有实现 `observation` / `frame` / `observedTarget`**，
而 `validateTargetRef` 的写法是"钩子缺失即判失效"：

```ts
if (!world.observation || !world.observation(ref.tabId, ref.observationId))
  return fail('observation-stale')
```

后果：**任何 `TargetRef` 走能力链路都会被拒**。A3 产出短引用之后一直只有调试钩子在用，
能力链路这一段没人走过。已补 `pageAddressWorld()`。

> 这是"没有消费者就发现不了"最隐蔽的一例：类型、校验、产出都齐，唯独中间一段没人走过。

### 10.3 未落地：`stable` 对合成器动画不可靠

> **已被 §10.8 取代（2026-12-12）**：根因是"订阅与域启用同处一个作用域"，修好后 `stable` 对合成器动画已能判准。
> 本节保留原判断，作为"当时为什么没做到"的记录。

`stable` 用"相隔一帧两次取 `DOM.getContentQuads`"实现。实测：

- 间隔 20 ms 连续取样，transform 与 width 动画**都能看到变化**；
- 但间隔一帧（16 ms）时 **transform 动画不一定反映**——它跑在合成器上，
  主线程的几何查询未必拿到最新变换。

所以当前 `stable` 只对**改布局的动画**可靠。补法是 CDP 的 `Animation` 域
（事件驱动，`animationStarted` 带 `backendNodeId`），放进第二刀。

smoke 里对动画元素**只断言回执结构**，并写明"第二刀补上后应改成断言 `not-stable`"——
不留一个假装做过的检查。

### 10.4 尚未支持

| 项 | 影响 |
| --- | --- |
| 跨站点子帧（OOPIF）内的动作 | 报 `frame-unsupported`；需要为该帧建立独立 target 才能支持 |
| 子帧内的 `receives-events` 检查 | 无法判定，如实跳过（见 §10.5） |
| `page.type` 依赖焦点 + 全选删除，未做输入法/组合输入 | 中文输入可能需要走页面侧 |

### 10.5 子帧动作（2026-12-12 补）

同源子帧里的元素现在**可以动作**，smoke 实测：点 iframe 里的按钮，iframe 内部的文本真的变了。

关键发现（本轮第三次坐标系混淆，值得单独立规矩）：

| 来源 | 坐标空间 |
| --- | --- |
| `DOMSnapshot.layout.bounds`（子帧文档） | **帧内坐标**（如 `[40,60]`） |
| `DOM.getContentQuads`（同一节点，主 session） | **已经是顶层视口坐标**（如 `[64,180]`） |

所以动作层**不需要**再自己加 iframe 偏移。第一版加了，结果整整差了
`(24,120)`——正好是 iframe 自己的位置，点击落在几百像素之外。

> **规矩**：报坐标必须同时报来源。同一个元素从两个 API 拿到的坐标可能在不同空间里，
> 这不是"其中一个错了"，而是**它们本来就在不同空间**。

另一个必然踩到的限制：`DOM.getNodeForLocation` **只在根文档里解析**，
同一个 session 也看不到 iframe 内部（命中会停在 `<iframe>` 元素上）。
所以子帧的 `receives-events` 检查**无法判定**——现在的做法是
**明确跳过并写进回执的 `skippedChecks`**，而不是报一个假的 `not-receiving`。

跨站点子帧（OOPIF）仍是独立 target，动作层用 `children()` 把它们标出来，
报 `frame-unsupported`（不可重试的明确失败），不退化成 `not-found`。


### 10.6 第一刀的局限（完整清单）

第一刀只做到「一次动作能可靠地发出去，并且失败原因可分辨」。以下都是**明确没做**的：

#### A. 设计上刻意不做

| # | 局限 | 原因 |
| --- | --- | --- |
| 1 | **动作只做一次，不重试、不等待** | 生死点 1：动作层重试会与 Runtime 退避叠成双重重试。调用方目前得自己 `sleep`，因为 `wait` 在第二刀 |
| 2 | 没有 `timeoutMs` 参数 | 没有等待就没有超时；之前声明过，已删除（见下） |
| 3 | `no-effect`（点了但页面没反应）**未实现** | 需要比较动作前后的状态，属第二刀与 `assert` 一起做；已从描述符里撤下 |

#### B. 检测能力不足

| # | 局限 | 现状 |
| --- | --- | --- |
| 4 | ~~`stable` 对合成器动画不可靠~~ | **已解决**（§10.8）：改走 `Animation` 域事件，按 `source.backendNodeId` 判目标或其祖先；几何两次取样降为回退路径 |
| 5 | ~~子帧内 `receives-events` 无法判定~~ | **已证伪（2026-12-12）**：`DOM.getNodeForLocation` 对同源子帧内的点**能**返回内部节点（`frameId` 是子帧）。之前那次判定失败是双重偏移 bug 造成的，已修并去掉 `skipChecks` |
| 6 | `inert` 依赖 AX `ignoredReasons` | 若某内核不提供该原因，会退回"不判"（当前 156 实测可用） |

#### C. 覆盖不到的场景

| # | 局限 | 影响 |
| --- | --- | --- |
| 7 | ~~跨站点子帧（OOPIF）~~ | **点击与键盘都已打通**（§10.11 / §10.16）：键盘必须走子会话的鼠标点击 + `Input.*`；遮挡判定如实跳过 |
| 8 | 只有四个动作：`click` / `type` / `key` / `scroll` | 没有 `hover` / `drag` / `select` / `check` / `upload` |
| 9 | ~~无输入法/组合输入~~ | **已改**（§10.7）：走 `insertText` + 编辑命令；**未验证**与用户正在输入法组合时的相互影响 |
| 10 | `key` 只发 `keyDown`/`keyUp`，不发 `char` | 对"按一下产生一个字符"的场景可能无效（该用 `type`） |
| 11 | ~~`scroll` 用固定坐标~~ | **已改**（§10.7）：优先用目标中心，无目标时用视口中心 |
| 12 | 无 `wait` / `assert` / 循环 / 预算 / 轨迹 | 全部属第二、三刀 |

#### D. 两处"描述符撒谎"，本轮已修

| 位置 | 问题 | 处理 |
| --- | --- | --- |
| 四个动作都声明 `timeoutMs` | 执行器**从不读取** | 删除该参数；并加**结构性测试**：描述符声明的参数集必须等于执行器的 `CONSUMED_PARAMS`，多一个少一个都变红 |
| `click`/`type`/`scroll` 声明 `no-effect` | 只在"空按键"这一退化输入下返回过 | 从描述符撤下；加测试禁止在实现前声明 |

> 教训：**反遗漏测试要覆盖"声明与实现一致"，不能只覆盖"声明之间自洽"。**
> 前者才防得住"给 UI 一个改了没用的输入框、一个永远不会出现的失败码"。


## 11. 局限的可行性调查（2026-12-12）

逐条查"到底是做不到，还是代价大"，先本地实测，再联网核对。

### 11.1 本地实测（`app/.tmp/a3-real/limits-probe.cjs`）

| 探针 | 结果 | 结论 |
| --- | --- | --- |
| `Animation.enable` | `unknown-method` | **是我们白名单没登记**，不是 CDP 不支持 |
| `getNodeForLocation` 打同源子帧内的点 | `backendNodeId` 是内部节点，`frameId` 是子帧 | **子帧命中测试本来就能用** |
| `webContents.insertText` | 存在 | 输入法/中文有便宜的正路 |
| `Animation.source.backendNodeId` | 协议里有 | `stable` 可按**节点**判动画 |

### 11.2 联网核对（三条关键）

| 来源 | 结论 | 对我们的意义 |
| --- | --- | --- |
| [Playwright actionability 拆解](https://iqilian.com/learn/pw-actionability-jiedu/) | `stable` 的实现是"**连续两个动画帧里 bounding box 不变**"，跑在**页面注入脚本**里（`requestAnimationFrame` + `getBoundingClientRect`），阈值 `_stableRafCount` | 我们的思路没错，**错在执行位置**：CDP 的 `getContentQuads` 走主线程，合成器动画看不到 |
| [Claude in Chrome #85779](https://github.com/anthropics/claude-code/issues/85779) | OOPIF 里**点击可以到，键盘输入根本到不了** | OOPIF 的 pointer 通道比键盘通道成熟；两者要分别评估 |
| [pydoll Shadow DOM 架构](https://github.com/autoscrawl-labs/pydoll/blob/07f4d9a934c6c1bd4e68a63da0ce7ce902ecb27e/docs/zh/deep-dive/architecture/shadow-dom.md) | OOPIF 的正规做法是**把 CDP 命令路由到该帧的会话**（含 `Input.dispatchMouseEvent`），坐标相对该帧视口 | 与我们的 `children()` 路由思路一致；键盘另需焦点处理 |

补充：orca 的 [`fix(browser): refuse agent fill and focus while the user composes with an IME`](https://github.com/stablyai/orca/pull/44331)
说明**我们的 `page.type` 清空策略（Ctrl+A + Backspace）在用户正在输入法组合时会把未提交的音节吞掉**——
这是产品级风险，不只是技术局限。

### 11.3 结论：没有一条是"不能实现"

| # | 局限 | 判定 | 正路 | 代价 |
| --- | --- | --- | --- | --- |
| 4 | `stable` 判不出合成器动画 | **能，位置错** | 挪到页面侧按 rAF 比两帧（同 Playwright），或登记 `Animation` 域按 `source.backendNodeId` 判 | 中：前者要 Element↔TargetRef 桥；后者要事件状态机 |
| 5 | 子帧 `receives-events` | **本来就能** | 无需做——原判定是被偏移 bug 误伤 | 0 |
| 6 | `inert` 依赖 AX 原因 | 能 | 保持；AX 不给原因时降级为"不判"并记录 | 0 |
| 7 | OOPIF 动作 | **能，代价中** | pointer：顶层坐标 + 浏览器路由（待实测）；键盘：路由到子会话 + 焦点 | 中 |
| 9 | 输入法/中文 | **能，便宜** | `webContents.insertText`；清空前检查是否有正在进行的组合 | 小 |
| 10 | `key` 不发 `char` | 能 | 补 `char` 事件 | 很小 |
| 11 | `scroll` 固定坐标 | 能 | 用目标中心或视口中心作为滚轮坐标 | 很小 |
| 3 | `no-effect` | **部分已做**（§10.14）：`page.type` 用 AX value 前后对比；`page.click` 仍无可靠判据 | 小（已做一半） |

> **一句话**：这 12 条局限里，只有 `stable` 与 OOPIF 键盘是"要先补基础设施"，其余是工作量问题，没有一条是原理上做不到。

### 10.7 三个小活落地（2026-12-12）

| # | 改动 | 结果 |
| --- | --- | --- |
| 9 | `page.type` 改走**编辑命令**：`selectAll` + `delete` 清空、`insertText` 写入 | **中文一次写入成功**，smoke 断言 `field.value === '中文输入测试'` |
| 10 | `page.key` 对可打印字符补 `char` 事件（有修饰键时不补） | 组合键不产生字符，单字符键能插入 |
| 11 | `page.scroll` 用**目标中心**（无目标时用视口中心）作为滚轮坐标 | 不再是固定的 `(0,0)` |

#### 三个必须记下来的教训

**① `page.type` 必须先真点一下目标。**
只调 `DOM.focus` 时，节点会成为 `activeElement`，但 `selectAll` / `insertText`
仍然**静默无效**——它们要的是 **frame 级编辑焦点**，这只能靠一次真实点击拿到。
Playwright 的 `fill` 也是这么做的。现在 `page.type` 会先点一下再输入。

**② AX 的 `editable` 属性值是空字符串，不是 `true`。**
我用"读布尔值"的写法判，普通文本框被误判成**不可编辑**，
`page.type` 直接报 `not-editable`——元素完全正常。正确判据是**属性存在即可编辑**，
再用 `readonly` 排除只读。

**③ `page.key` / `page.scroll` 不能登记成"没有目标"。**
它们作用于页面但不针对元素，目标是**标签**（`target: 'browser'`）。
登记成 `'none'` 会导致分发器拿不到 `tabId`，直接 `unknown-tab`。
描述符的 `targetKind` 因此扩成 `'target-ref' | 'browser' | 'none'`。

> 第 ②③ 条都是"看起来显然、实际会静默错"的类型：
> 一个让正常元素被拒，一个让合法动作拿不到上下文。


### 10.8 `stable` 按动画事件判定：**已生效**（2026-12-12）

按前面的可行性结论动手，把 CDP `Animation` 域接进来。进展与卡点都要记清：

#### 已打通（可复跑）

| 项 | 证据 |
| --- | --- |
| 事件能流到 `watchPage` | 探针收到 `Animation.animationCreated` 等事件（改 hub 的派发过滤为 `Page.* \|\| Animation.*`） |
| `Animation` 成为正式域 | `CdpDomain` 增 `'Animation'`；`Animation.enable` / `disable` 进允许集 |
| 判定函数 | `animationRunningFor(events, nodeIds)`：只认 `playState === 'running'`，且 `source.backendNodeId` 属于**目标或其祖先** |

`nodeIds` 取目标的 AX 祖先链：祖先上的位移/缩放同样会让目标在动。

#### 已解决（原来的两个待查项，第 1 个就是根因）

在动作路径里调用后，判定仍返回 false ⇒ 走回退路径（几何两次取样），
所以**行为与之前一致，没有回归**，但也没变准。

两个待查方向：

1. `watchPage` 内部会 `Page.enable`（hub 的 `watchPage` 实现），而调用处正处在
   `withDomain('Animation')` 作用域里——**域作用域与订阅可能互相干扰**；
2. 收集到的事件里**是否包含 `animationStarted`**：探针只确认了 `animationCreated`
   （它只带 `id`，不带 `source`）。若内核按需才报 `animationStarted`，
   需要先 `Animation.setPlayed` 或先 `animationCreated` 再等着配对。

#### 现状

`stable` 现在对**合成器动画**也判得准，smoke 断言 `not-stable` 通过。

> 值得记的教训：**"订阅 + 域启用"这两件事必须分处不同作用域**。
> 出问题时它不报错，只是静默回退——所以每一层回退都留下了 `skippedChecks` 或回执字段，
> 否则根本发现不了自己在走退路。



#### 结论（已解决）

| 项 | 内容 |
| --- | --- |
| **根因** | `watchPage` 内部持 `Page` 域并发 `Page.enable`；把它放进 `withDomain('Animation')` 里，两个作用域互相干扰，**订阅静默失败** → 判定恒 false → 静默回退几何取样 |
| **修法** | 订阅放在域作用域**外面**，只把 `Animation.enable` 关在作用域里 |
| **证伪的怀疑** | "事件不完整"不成立：`animationStarted` 带完整负载（`playState: "running"`、`source.backendNodeId`），与页面侧 `document.getAnimations()` 真值一致 |
| **验证** | smoke 把动画元素的断言从"回执结构完整"改成**断言 `not-stable`**，通过 |

> 教训：**"订阅 + 域启用"必须分处不同作用域**。这类错误不报错，只是静默回退——
> 所以每层回退都要留下 `skippedChecks` 或回执字段，否则根本发现不了自己在走退路。

### 10.9 OOPIF 动作：查到哪、卡在哪、下一步怎么查（2026-12-12）

目标：让跨站点子帧（OOPIF）里的元素也能动作。**未完成，接线已回退**，但把调查结果写清楚。

#### 已证实可行的部分

子会话上这两步**单独调用都成功**（探针 `app/.tmp/a3-real/oopif-steps.cjs`）：

| 步骤 | 结果 |
| --- | --- |
| `withDomain('Accessibility', …, child)` + `getAXNodeAndAncestors` | ok |
| `withDomain('DOM', …, child)` + `getContentQuads` | ok |
| 不带 `withDomain` 直接调 | `domain-not-acquired` |

也就是说：**域必须在对应 target 上单独取**，这一点和 A3 观察链路里 OOPIF 的做法一致。

#### 坐标语义（与同源子帧不同，必须分开处理）

| 来源 | 坐标空间 |
| --- | --- |
| 同源子帧的 `getContentQuads`（主 session） | **已经是顶层视口坐标** |
| OOPIF 的 `getContentQuads`（子 session） | **帧内坐标**，必须加 iframe 元素在父帧的偏移 |

#### 卡点

把上述路由接进动作层后，端到端仍返回 `frame-unsupported`（说明进入了 OOPIF 分支但某一步失败）。
当前**拿不到失败原因**：动作层对这些失败是静默降级（返回 unsupported），
而 main 进程的 console 在探针里不可见。

#### 下一步（按成本排序）

1. **先让失败可见**：给 `ActionabilityInput` 加一个 `frameFailure?: string`，把
   AX 失败 / `!self` / owner 几何失败三类原因分别带出来，回执里可读。
   没有这一步，剩下的都是猜。
2. 分别验证三类原因；最可能的是 **`frameId` 在观察与动作之间变化**
   （target 重挂后 `targetId` 变了，导致 `frameTargets` 查不到，
   于是走进"同源"分支却在主 session 上查 OOPIF 节点而失败）。
3. 若是上面这条，修法是**在动作时用 frameId 反查当前 child target**，
   并允许"target 变了但帧还在"的情况（这属于 H29 的帧生命周期问题）。

> 判断依据：子会话单步成功、端到端失败，两者之间只多了"路由选择"这一层，
> 所以最可疑的是路由键（`frameId` ↔ `targetId`）在时间上不一致。

### 10.10 OOPIF 卡点的调研（2026-12-12，先调研未改代码）

#### 一、否掉了一个假设：路由键没问题

本地实测 `app/.tmp/a3-real/oopif-route-keys.cjs`：

| 检查 | 结果 |
| --- | --- |
| 观察写进 `TargetRef.frameId` | `591D0CBE…` |
| 动作时 `children()` 的 `targetId` | `591D0CBE…` → **一致** |
| 主 session `Page.getFrameTree` 的子帧列表 | **空** |

所以"frameId 在观察与动作之间变了"**不成立**（§10.9 的怀疑作废）。

#### 二、`Page.getFrameTree` 不列 OOPIF，是协议行为不是 bug

外部证据一致：

- [browser-use `session.py`](https://github.com/browser-use/browser-use/blob/85ddbfed/browser_use/browser/session.py#10)：
  对每个会话单独取 `Page.getFrameTree`，并给帧记 `frameTargetId`（"能访问这个帧的 target"），
  OOPIF 的 `frame.parentId` 指向**另一个 target** 里的父帧；
- [hyperagent CDP 深潜](https://github.com/hyperbrowserai/hyperagent/blob/a7ec1f45e2f7b99ea505218b0516d156da7597b5/docs/cdp-overview.md)：
  `getFrameTree` 只覆盖加载时存在的帧（含同源 iframe），**OOPIF 要靠 `Target.setAutoAttach` 发现**，
  `backendNodeId` 用 `DOM.getFrameOwner(frameId)` 取，session **独立**；
- [Playwright 报错说明](https://errors.standardbeagle.com/microsoft/playwright/this-frame-does-not-have-a-separate-cdp-session-i/)：
  OOPIF 有自己的 target/session，同进程帧共用父会话。

⇒ 我们的做法（`children()` 发现 OOPIF、按 targetId 路由）**方向与业界一致**。

#### 三、新的首要嫌疑：父会话上的 `DOM.getFrameOwner`

按 §10.9 的实现顺序，OOPIF 分支里**唯一还在主会话上做的调用**是：

```ts
port.withDomain('DOM', () => port.send('DOM.getFrameOwner', { frameId }))   // 取 iframe 元素的几何
```

而子会话上的 AX 与 quads **已被单独证实可用**。所以最可能失败的就是这一步：
跨进程帧的 owner 节点虽然在父文档里，但父会话的 DOM 代理未必认这个 `frameId`
（Chromium 侧 frame ownership 校验很严，见
[chromium-bidi 的 frame ownership 校验提交](https://chromium.googlesource.com/chromium/src/+/a708acf0d9371becda4f00bff8ac0f3480cc0356)）。

#### 四、另一个可选路径（不依赖 `getFrameOwner`）

父帧里 `<iframe>` 元素的几何**已经可以从主快照拿到**——A3 的观察本来就为每个 OOPIF 记录了
`topRect`（带自校验）。动作层可以：

1. 先用观察记录里的 `topRect` 作候选偏移（零额外 RPC）；
2. 用一次 `getNodeForLocation`（顶层坐标）验证该点确实落在**该 iframe 元素**上；
3. 验证通过才用它，否则报 `frame-unsupported`。

这条路把"取 owner 几何"换成"用已验证过的旧几何 + 一次校验"，与 A3 `topRect` 的自校验思路一致。

#### 五、下一步（调研结论）

| 顺序 | 动作 | 成本 |
| --- | --- | --- |
| 1 | 给 `ActionabilityInput` 加 `frameFailure?: string`，把 AX 失败 / `!self` / owner 几何失败分开带出 | 小 |
| 2 | 若确认是 `getFrameOwner` 失败 → 改走"观察时的 `topRect` + 命中校验" | 中 |
| 3 | 键盘另议：OOPIF 键盘输入在业界仍是难题（见 §11.2 的 Claude issue） | 大 |

### 10.11 OOPIF 动作：打通（2026-12-12）

按 §10.10 的调研结论做完，**跨站点子帧里的元素现在能点了**。

#### 关键的两条实测

| 问题 | 实测结论 |
| --- | --- |
| 路由键是否一致 | 观察写下的 `frameId` 与动作时 `children()` 的 `targetId` **一致**（`591D0CBE…`），假设作废 |
| 子会话能取状态吗 | `withDomain('Accessibility', …, child)` + `getAXNodeAndAncestors`、`withDomain('DOM', …, child)` + `getContentQuads` **都能** |
| 子会话能做命中测试吗 | **不能**：`DOM.getNodeForLocation` 在子会话里对帧内与顶层坐标**都返回 `command-failed`** |
| 主会话能命中帧内节点吗 | 不能：顶层坐标命中**停在 `<iframe>` 元素**上 |

#### 实现要点

1. **按帧路由**：`frameId == child.targetId`，用它把 AX / quads / 后续调用发到子会话；
   域必须在**对应 target** 上单独取（不带 `withDomain` 直接调会 `domain-not-acquired`）。
2. **坐标**：同源子帧的 quads 已是顶层坐标；**OOPIF 的是帧内坐标**，要加 iframe 元素在父帧的偏移
   （`DOM.getFrameOwner(frameId)` + `getContentQuads`，在主会话上取）。
3. **遮挡判定跳过**：OOPIF 的 `receives-events` 判不了，如实写进回执的 `skippedChecks`，
   **不报假的 `not-receiving`**。
4. **失败可观测**：`ActionabilityInput.frameFailure` 带出 `ax-failed` / `node-not-in-frame-ax` /
   `owner-geometry-failed` 等原因，回执可读。这一条是这轮能推进的前提——
   上一轮正是失败被静默降级成"不支持"，才查不出卡在哪。

#### 验证

探针 `app/.tmp/a3-real/oopif-action.cjs`（跨站点 `example.com`）：

```
effective: true
skippedChecks: ['receives-events']
passedChecks: [visible, not-inert, enabled, stable]
point: {...}
```

**诚实边界**：跨源读不到 iframe 内部 DOM，所以无法像同源那样断言"文本变了"；
证据是"回执生效 + 各检查通过 + 命中判定如实标记为跳过"。

#### 仍未做

| 项 | 说明 |
| --- | --- |
| OOPIF **键盘输入** | 业界公开的难题（见 §11.2 的 Claude issue：点击能到、键入到不了）。`page.type` 对 OOPIF 仍不可靠 |
| OOPIF 的遮挡/裁剪判定 | 命中测试不可用，只能跳过 |


### 10.12 OOPIF 键盘输入：能自动化，但通道不同（2026-12-12 调研 + 护栏）

#### 结论：能，但**不是**主会话的输入通道

[orca #29000 的 Electron 实测对照](https://github.com/stablyai/orca/pull/29000/files)：

| 方式 | 到达 | 结果 |
| --- | --- | --- |
| `webContents.sendInputEvent` key/char（同站点 iframe 内有焦点） | 该 iframe | ✅ |
| **CDP key / `insertText` 发到 OOPIF 自己的会话** | 该 iframe | ✅ |
| **`webContents.insertText`，焦点在跨站点 iframe 里** | — | 💥 **渲染进程崩溃** |

[browser-use 的 JetBlue 记录](https://browser-use.com/skills/jetblue.md)（支付卡 PAN/CVV 在 TokenEx OOPIF 里）：
向**顶层会话**发 `Input.dispatchKeyEvent` **不会路由进 OOPIF**，`type_text()` 与页面会话 CDP 按键
**都静默失败**；**有效做法是附加到 OOPIF 会话**。

原因见 [orca 的焦点隔离文档](https://github.com/stablyai/orca/blob/136dc46477b22981afc4cb574b2b29982ce405fe/docs/reference/agent-browser-focus-isolation.md)：
**Chromium 按窗口 frame tree 的焦点路由输入，而不是按命令来自哪个 debugger。**

#### 这条结论直接命中我们的实现，所以先加了护栏

我们的 `page.type` 走 `webContents.insertText`。对 OOPIF 目标它原本会：
probe 通过 → 点击聚焦 → `insertText` → **按上表可能崩渲染进程**。

已加护栏：`ActionabilityInput.oopif` 标记 + `page.type` 在 OOPIF 上直接拒绝：

```
failure.code  = frame-unsupported
frameFailure  = oopif-keyboard-unsupported
副作用         = 无（不点击、不插入）
```

`page.click` 在 OOPIF 上**仍放行**（点击通道是好的，§10.11 已验证）。

#### 要做 OOPIF 键盘，需要一次架构裁决

必须允许 **`Input.insertText` / `Input.dispatchKeyEvent` 发到 OOPIF 的会话**。
而 A2 已裁决「禁 `Input.*`」（与 `sendInputEvent` 选路重复）。所以需要开一个**受限例外**：

| 约束 | 内容 |
| --- | --- |
| 只允许两个方法 | `Input.insertText` / `Input.dispatchKeyEvent` |
| **必须带子会话 target** | 主会话使用一律拒绝——那正是"静默失败"的那条路 |
| 参数白名单 | 文本长度、事件类型、修饰键枚举 |
| 审计 | 记录"这次输入走的是 OOPIF 通道" |

未做这一步之前，OOPIF 里的表单**只能点击、不能输入**——这是当前明确的边界。

### 10.13 OOPIF 键盘：按调研方案试了，**仍然静默失败**（2026-12-12）

按 §10.12 的结论动手：给 `Input.insertText` / `Input.dispatchKeyEvent` 开受限例外
（必须带子会话 target，由 hub 强制 `child-session-required`），OOPIF 的 `page.type` 走子会话。

#### 结果：回执说成功，文本没进去

fixture：外层 `127.0.0.1`，内层 `localhost`（不同 host ⇒ 真 OOPIF）。
内层在 `input` 事件里 `postMessage` 把值传回外层，用来**证明文字真的落进去了**。

```
oopif: true
role: textbox
effective: true        ← 回执说成功
innerValue: null       ← 但内层从未收到输入
```

**这就是 browser-use 记录的那种"静默失败"**，而我们的回执**在撒谎**。

#### 为什么这条特别值得记

- 如果只看到 `effective: true`，就会以为 OOPIF 键盘通了；
- 真正的证据是"内层收到了值"，而它没有；
- 说明 **`effective` 只能表示"命令发出去了"，不能表示"生效了"** ——
  这正是 `no-effect` 那条局限（§10.6 第 3 条）在真实场景里的复现。

#### 处理

**回退**（回到 §10.12 的护栏状态）：

| 项 | 状态 |
| --- | --- |
| `Input.*` 的受限例外 | 已撤回（无验证通过的生产者，按 H31 不挂空权限） |
| OOPIF 的 `page.type` | 明确拒绝：`frame-unsupported` + `oopif-keyboard-unsupported` |
| OOPIF 的 `page.click` | 仍可用（点击通道已验证） |

#### 下一步的正确顺序

1. **先做"效果验证"**（`no-effect` 的检测）：动作前后对比状态。
   没有它，OOPIF 键盘"通没通"永远只能靠猜——这次就吃了这个亏；
2. 再做 OOPIF 键盘，并用**同样的 postMessage 式检验**判定成败。
   候选路径仍是"子会话 `Input.*`"（业界有成功报告），但必须先能观测到结果。

> 这一轮的实际产出是**否掉了一个看起来成功的假象**，不是功能。
> 记在这里，避免下次有人只看到 `effective: true` 就宣布 OOPIF 键盘可用。

### 10.14 效果验证（`no-effect`）：先做最有把握的那一条（2026-12-12）

§10.13 的教训是：**`effective: true` 只表示命令发出去了**。所以先给 `page.type` 加效果验证。

#### 做法

`page.type` 执行前后各读一次目标的 **AX `value`**：

```
valueBefore 读到 + valueAfter 读到 + 文本非空 + 两者相等  ⇒  no-effect（不可重试）
任一次读不到（AX 不提供 value）                          ⇒  不判（看不见 ≠ 没生效）
```

#### 为什么只做 `page.type`

| 动作 | 可靠的"生效"信号 | 结论 |
| --- | --- | --- |
| `page.type` | 目标自己的 value 变了没有 | ✅ **可靠**，先做 |
| `page.click` | 可能是别处变化（弹窗、列表刷新、导航） | ❌ 不是可靠判据，**不声明 `no-effect`** |

**宁可只覆盖一种动作，也不报"假失败"**——把成功的点击判成失败，比不判更糟。

与此同时，描述符里的 `no-effect` **只在 `page.type` 上声明**，并有测试钉住
"其它动作不得声明"（声明了等于骗调用方）。

#### 它本来能抓住什么

如果 §10.13 那次 OOPIF 输入当时就有这条验证：
`insertText` 之后 value 没变 ⇒ 直接判 `no-effect`，不会出现"回执说成功、文本没进去"。

#### 仍未做

| 项 | 说明 |
| --- | --- |
| `page.click` 的效果验证 | 需要"页面某处变了"的可靠信号（DOM 变更计数 / 导航 / 目标自身属性） |
| OOPIF 内的效果验证 | 跨源读不到，`value` 也读不到 ⇒ 只能靠子会话 AX（`getAXNodeAndAncestors` 在子会话可用，理论上可读 value，**未验证**） |


### 10.15 OOPIF 键盘：第二条路也不行，且能证明（2026-12-12）

在 §10.13 之后，带着**观测手段**（内层 `input` → `postMessage` → 外层 → 主进程读取）
再试了一次，这次把子会话也拉进来：

#### 试过的三种通道

| # | 通道 | 结果 |
| --- | --- | --- |
| 1 | 主会话发键（`sendInputEvent`） | 不路由进 OOPIF（业界共识） |
| 2 | `webContents.insertText`（焦点在跨站点 iframe） | 业界实测会**崩渲染进程**（orca #29000），我们用护栏禁止 |
| 3 | **子会话 `DOM.focus` + `Input.insertText`**（本次） | 命令被接受、**不报错**、`effective: true`，但内层 **`postMessage` 从未收到输入** |

第 3 条是这次新增的实证：**`Input.*` 发到子会话也没能让文字落进去**。

#### 一个关键的连锁发现

试第 3 条时顺手加了"子会话 AX value 前后对比"的效果验证，结果是 **value 读不到**
（AX 对 OOPIF 输入框未提供 `value`），于是产品内**无法判定**这次到底成没成——
而外部 `postMessage` 已经明确告诉我们"没成"。

⇒ **不能证明成功，就不能 claim 成功**，所以回退到明确拒绝：

```
OOPIF 的 page.type → frame-unsupported + oopif-keyboard-unsupported（无副作用）
```

#### 下一个可测试的假设（写清楚，避免重猜）

我们的**点击**走的是主会话 `sendInputEvent`；它可能只命中 `<iframe>` 元素、
**没有把 frame 级焦点交给 OOPIF**，于是后续 `Input.insertText` 落到了别处。

可测方案：**用子会话的 `Input.dispatchMouseEvent` 在帧内坐标上点击**（而不是主会话
`sendInputEvent`），让 OOPIF 的渲染进程自己收到点击并取得焦点，再 `Input.insertText`。

判定标准现成：**内层 `postMessage` 收到 `typed:<文本>`**。

#### 结论

| 项 | 状态 |
| --- | --- |
| OOPIF 点击 | ✅ 可用（§10.11） |
| OOPIF 键盘 | ❌ 三条通道都不行；**失败可被证明**（`postMessage`） |
| 产品行为 | 明确拒绝，不假装成功 |


### 10.16 OOPIF 键盘：打通了（2026-12-12）

§10.15 留下的那个假设是对的：**问题在"点击"这一步没把 frame 级焦点交给 OOPIF**。

#### 关键差别

| 点击方式 | 结果 |
| --- | --- |
| 主会话 `sendInputEvent`（顶层坐标） | 可能只命中 `<iframe>` 元素，**焦点留在父帧** |
| **子会话 `Input.dispatchMouseEvent`（帧内坐标）** | **该帧渲染进程自己收到点击并取得焦点** |

改了这一处之后，配合子会话的 `DOM.focus` + `Input.insertText`，
文字**真的落进了**跨站点 iframe 的输入框。

#### 验证（不是看 `effective`，是看内层收到了什么）

smoke `tests/smoke/a4-oopif-type.test.cjs`：外层 `127.0.0.1`、内层 `localhost`
（不同 host ⇒ 真 OOPIF），内层在 `input` 事件里 `postMessage` 回传值：

```
effective: true
skippedChecks: ['receives-events']
innerValue: 'hello-oopif'     ← 关键断言
```

**这条断言盯的是"文字真的进去了"**，而不是回执自己的说法——因为这一路
已经有两次"回执说成功、其实没进去"（§10.13、§10.15）。

#### 落地形态

| 项 | 内容 |
| --- | --- |
| 允许集 | 只开三个方法：`Input.insertText` / `Input.dispatchKeyEvent` / `Input.dispatchMouseEvent` |
| hub 强制 | `requiresChildSession`：这三个方法**不带子会话 target 一律拒绝**（`child-session-required`） |
| 其它 Input | 仍然禁止（`Input.synthesizeScrollGesture` 有测试钉住） |
| OOPIF `page.type` | 子会话鼠标点击取焦 → `DOM.focus` → 全选删除 → `insertText` |
| 回执 | `skippedChecks` 里如实记着 `receives-events`（OOPIF 的遮挡判定做不到） |

#### 仍未做

| 项 | 说明 |
| --- | --- |
| OOPIF 内的遮挡/裁剪判定 | 命中测试在子会话不可用（`command-failed`） |
| OOPIF 的 `page.key` 等其它动作 | 只有 `page.type` 走了这条通道 |

