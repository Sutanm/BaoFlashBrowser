# A3 观察链路验收记录（2026-12-12）

> 本文件记录 **A3「Page Map 与坐标」观察链路主体**的交付状态与验收证据。
> 实现细节与逐条实测见 [A3 CDP 会话契约](../kickoff/a3-cdp-session-contract.md)（§1–§40），
> 数据模型见 [A3 Page Map](../kickoff/a3-page-map.md)。
>
> **范围**：本次交付的是「能看见、能换算、能判遮挡」的观察能力；
> **不含** A3 的地址模型部分（`DurableTargetSpec` / 统一校验入口），也不含接入产品。

## 1. 交付了什么

| 能力 | 实现位置 | 状态 |
| --- | --- | --- |
| 候选生成（一次快照 ∪ 脚本补足） | `cdp-snapshot-candidates.ts` | 完成 |
| 目标解析（AX 祖先链） | `cdp-ax-target.ts`、`cdp-observe.ts` | 完成 |
| 探测点规划（H26 三分） | `cdp-page-map.ts` | 完成 |
| 同源子帧 | 多 document 收录 | 完成 |
| 跨站点 OOPIF | 子 target 单独快照 + 逐帧探测 | 完成 |
| 子帧顶层坐标 | `cdp-frame-offsets.ts`（**自校验**） | 完成 |
| 遮挡判定 | `cdp-occlusion.ts` | 完成 |
| 覆盖范围自报 | `PageMap.scope` + `warnings` | 完成 |
| DSL 序列化 | `toDsl` | 完成 |

## 2. 验收证据

### 2.1 自动化测试

| 项 | 结果 |
| --- | --- |
| 单元测试 | **971 通过 / 0 失败**（58 个文件） |
| A3 smoke | `a3-page-map`、`a3-observation` 通过 |
| 全量 smoke | 见 §2.3 |
| `check-links.ps1` | 0 断链 |
| `vue-tsc --noEmit` | 通过 |

### 2.2 真实站点与受控 fixture 实测

| 场景 | 验收要点 | 结果 |
| --- | --- | --- |
| 4399 / 163 / MDN / 百度 | 候选、目标、折叠、耗时 | 300/247、214/58、149/23、173/35 目标数（单轮，见契约 §32 的噪声说明） |
| 同源 iframe | 子帧元素进图并带 `frameId` | 通过（`targets` 1→2） |
| 跨站点 OOPIF | `example.com` 里的链接进图且带 `topRect` | 通过，`topRect` 与页面真值一致 |
| 子帧坐标 | 与 `getBoundingClientRect` 真值比对 | 真值 `[90,240,340,20.67]` vs `[90,240,340,21]`，命中原元素 |
| 遮挡判定 | 被不透明遮罩盖住的 `<a href>` | `snapshot` 模式下：off 在图里 / on 被剔除且 `occludedDropped:1` |
| oversize 阈值 | 被 0.8 排除的元素身份 | 三站共 9 个，全部是 `RootWebArea` 或无名 `generic`，**0 误杀** |

### 2.3 全量 smoke

```
并行 4 个文件跑完：45 个文件，用时 211.7 s，失败 0 个
最慢的 5 个：tab-discard 98.6s，tearoff 80.5s，session-restore 63.2s，tabs 54.7s，downloads 51.6s
```

（历史基线 43 文件 / 209.6 s / 0 失败；本次新增 2 个 A3 文件。
输出留存于 `app/.tmp/smoke-full-a3.log`，未入版本库。）

## 3. 明确未做的部分

| # | 未做项 | 影响 | 归属 |
| --- | --- | --- | --- |
| 1 | Shadow DOM | 开放影子根里的元素不可见 | A3 原清单 |
| 2 | `DurableTargetSpec` / 统一校验入口 | 没有可持久化的地址模型 | A3 地址模型 |
| 3 | Canvas / Flash fixture | 这两类页面未验收 | A3 原清单 |
| 4 | **接入产品** | 只挂在调试钩子 `__baoObservePageMap` 上，无正式调用方 | 下一步 |
| 5 | 跨源 OOPIF 的视口过滤与遮挡 | 子帧内滚出可视区的元素也会进图 | 后续 |
| 6 | 嵌套 OOPIF | OOPIF 里再套跨站点 iframe 未处理 | 后续 |
| 7 | `overflow` 裁剪判不了 | 遮挡判定漏 10–13% | 几何手段的固有限制 |

## 4. 已知的测量教训（写进契约，供后续复用）

本阶段记录到 **8 次「测量装置与真实格式/坐标系不一致」**，每次都被写进契约而不是删掉：

1. `fetchRelatives` 默认值理解错；
2. 把截图当成 A3 的范围；
3. 昂贵参数误判为 `DOMSnapshot` 的固有代价；
4. 用静止态测遮挡；
5. 用单次最大值当平均成本；
6. 先 A 后 B 的对比受预热污染；
7. 合成 fixture 里 `frameId` 是字符串、真实是 `StringIndex`；
8. 拿文档坐标比视口坐标。

**结论：任何"快/慢""有/无"的判断，都必须写明参数、坐标系与测量方法，否则不可复现。**

## 5. 复现方式

```powershell
cd app
npm run typecheck
node scripts\test.cjs unit
node scripts\build.cjs
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
node scripts\test.cjs smoke --only=a3-page-map,a3-observation
```

真实站点采样脚本在 `app/.tmp/a3-real/`（gitignored，按需重建）。

## 6. 审计修补与复验（2026-12-12）

- `page.observe` 已接入主进程能力分发，接受显式标签 ID，走现有操作者政策与调用记录。返回 Page Map、DSL、诊断统计和同序的 `TargetRef`。
- 短引用校验核对标签绑定、导航代际、观察批次和该批次的目标与产出者。每个标签保留最近 8 批，单批有效 60 秒。关闭、换绑、导航及子帧导航会使已有批次失效。带帧引用还要核对当前帧树。
- Page Map 按帧与节点编号去重。目标几何从其所属 CDP 目标读取，跨进程子帧中的普通按钮也进入候选。顶层矩形仅在命中结果同时确认所属帧和目标节点后返回。无法确认时保留帧内矩形。
- 单测覆盖主帧与跨进程子帧的节点编号碰撞。正式运行时的 A3 冒烟覆盖产品能力调用、伪造引用与导航后失效、真实跨进程子帧的目标与几何。
- 复跑 980 项单测、11 项数据层用例和 45 个后台冒烟文件，零失败。后台模式按原有条件跳过需前台的用例。

A3 仍待整体验收。`DurableTargetSpec` 的持久化、重解析，以及完整坐标样例验收仍按 [A3 立项合同](../kickoff/a3-page-map.md)跟踪。

## 7. A3 退出证据复验（2026-12-12）

以下为第 6 节之后的交付，口径以 [立项 §9.3](../kickoff/a3-page-map.md#93-退出证据) 和 [CDP 会话契约 §42](../kickoff/a3-cdp-session-contract.md#42-退出条件复验2026-12-12) 为准。

| 退出证据 | 复验结果 |
| --- | --- |
| 1 · 实时重查 | 滚动、缩放和调整窗口大小后返回原节点 ID 或明确失效。摘除节点、同位置同尺寸替换均无法沿用旧引用。跨文档导航后返回 `navigation-stale`。 |
| 2 · 坐标往返 | 四条转换边覆盖整数、浮点、零宽、负坐标和超视口场景。错误缩放或帧身份使往返校验抛错。 |
| 3 · 坐标域 | Page Map 输出带类型与坐标域，子帧坐标必须带帧 ID。类型检查拒绝裸矩形以及未经转换的跨域用法。DSL 数值格式沿用原有约定。 |
| 4 · 样例与执行证据 | 普通页面、同源与跨站子帧、Canvas、实际加载并桥接的 PPAPI Flash 样例通过。透明后台窗口的本地同源 iframe 样例验证同帧校验及写入、可信指针派发的正确落点，以及遮挡后回执捕获实际落点。该证据来自测试夹具。 |
| 5 · 失效处置 | `capability-failure-matrix.test.ts` 对应 §6.3 的七行决策，覆盖重取、换帧、降级、消歧、终止和视觉重取决策。视觉重取的实际执行归 A6。 |
| 7 · closed shadow root | 开放和封闭根内按钮均进入地图。封闭根按钮可经 CDP 实时重查，页面 JS 无法直接取其 shadow root，结果列出降级原因与节点数。 |
| 8 · 换内核回归 | `node scripts/check-a3-kernel.cjs` 在 Electron 45.6.1 / Chromium 156.0.8078.129 上通过，逐项输出 CDP 能力及其缺失影响。 |

`DurableTargetSpec` v1 已验证写入 JSON 文件并跨文档导航重新解析。同一 origin 的顶层文档按精确元素 ID 查找，重复 ID 判 `ambiguous`。成功时返回属于新观测与新导航代际的 `TargetRef`。通用自动化动作分发与补偿仍归 A4，视觉引用判歧义仍归 A6。

复验通过类型检查、1,000 项单测、内核基线 4 项用例、单独启用的执行证据 1 项，以及 Flash／CDP Hub 6 项用例。反向验证使替代节点判定、坐标超差、歧义写入处置、closed root 计数和 Canvas 标记各自的测试如期失败，随后恢复实现并重跑通过。
