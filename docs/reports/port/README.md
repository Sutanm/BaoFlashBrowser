# 移植系列：142 → 156 / Electron v45（34 篇）

> **这是目录索引，不是结论页。** 结论以每篇自己的「状态词」为准，跨篇口径以
> [文档地图 §2 单一事实源](../../README.md#2-单一事实源ssot) 为准。
>
> 2026-12-04 从 `docs/reports/` 根目录收拢到此。**收拢不改正文**，只重排位置。

## 1. 为什么单独成目录

这一段工作（把 PPAPI 从 Chromium 142 / Electron 39 搬到 Chromium 156 / Electron 45）跨越了
**可行性论证 → 159 spike → 构建前置 → 补丁面仲裁 → 156 落地**五个阶段，前后 34 篇报告。
留在 `reports/` 根目录时，它们占据 66 篇里的一半，且与外壳/收藏夹/DevTools 等功能报告混排，
按文件名检索不出「这是同一条工作线」。

本目录的回答是：**一条工作线一个目录**；`reports/` 根目录只留产品功能与缺陷报告。

## 2. 阶段与阅读顺序

想了解现状，**从第 5 组读起**（那是已经落地的结论）；想复盘过程，按 1→5 顺序读。

### 1) 可行性论证（2026-11-29 → 11-30）

| 文档 | 是不是结论 |
| --- | --- |
| [高版本 PPAPI 移植可行性：结论与证据（spike 收口）](2026-11-30-ppapi-port-feasibility-verdict.md) | **结论**：做，2–2.8 周；ppapi 源码 0 处需重写 |
| [高版本 PPAPI 移植 Spike —— 新会话提示词（v5）](2026-11-29-ppapi-port-spike-prompts.md) | 过程：分阶段提示词，v2→v5 的判据演进 |
| [Chromium 159 Spike —— 非源码文件改动清单](2026-11-29-159-gn-changes.md) | 过程：gn/构建配置面改动 |
| [PPAPI 移植缺口盘点（142 → 156）](2026-12-02-ppapi-port-gap-inventory.md) | **结论**：真正剩余约 60 个文件 |

> **注意 spike 用的是 159，落地用的是 156。** 159 是侦察载体（验证 IPC/符号/链接能不能过），
> 真正的移植在 156 / Electron 45.5.0 上完成。不要把 159 的数值当成 156 的实测值。

### 2) 阶段 3 / 3.5 实施记录（2026-11-30，16 篇）

按依赖顺序读：

1. [阶段 3 进度与中断状态](2026-11-30-159-ppapi-stage3-progress.md)
2. [阶段 3 完成报告](2026-11-30-159-ppapi-stage3-result.md)
3. [阶段 3.5：集成层量级估算（159 → 4399 可玩）](2026-11-30-159-ppapi-stage35-estimate.md)
4. [溯源：142 上游的 pepper host 侧在哪？](2026-11-30-159-ppapi-stage35b3-provenance-142-vs-139.md)
5. [7 个类逐个对号](2026-11-30-159-ppapi-stage35b4-seven-classes-triage.md)
6. 链接三轮：[第一轮仲裁](2026-11-30-159-ppapi-stage35-link-arbitration.md) ·
   [第二轮 ppapi/v8 探针](2026-11-30-159-ppapi-stage35-ppapi-v8-link.md) ·
   [第三轮 ipc 接线](2026-11-30-159-ppapi-stage35-ipc-wiring.md)
7. 编译与阻塞：[DXC 本地镜像](2026-11-30-159-ppapi-stage35-dxc-and-link-attempt.md) ·
   [dawn 缺失 + `EnableFeatureCHROMIUM`](2026-11-30-159-ppapi-stage35-dawn-and-enablefeature.md) ·
   [gpu/ 重放](2026-11-30-159-ppapi-stage35-block2-glcommands.md) ·
   [present() 链路](2026-11-30-159-ppapi-stage35-block2b-present-chain.md)
8. host 侧：[同步发送正路 + BMF 定性](2026-11-30-159-ppapi-stage35b-host-sync-and-bmf.md) ·
   [补头 + mojom `[Sync]` 语义](2026-11-30-159-ppapi-stage35b2-headers-and-sync-semantics.md)

### 3) 构建前置与工具链（2026-11-30 → 12-01，9 篇）

按发生顺序，这是一条「把 v45 树从零建到能跑」的时间线：

| # | 文档 | 当时的阻塞 |
| --- | --- | --- |
| 1 | [v45.3.2 构建前置](2026-11-30-v45-build-prerequisites.md) | 需要什么才能开始 |
| 2 | [工具链就位](2026-12-01-toolchain-156-ready.md) | 四件套 |
| 3 | [离线可建性盘查](2026-12-01-offline-buildability-156.md) | 建树是否需要代理 |
| 4 | [CIPD 32 个包](2026-12-01-cipd-bundle-156.md) | 离线复用 |
| 5 | [树已建成，卡 SDK 28000](2026-12-01-v45-tree-built-sdk-blocker.md) | Windows SDK |
| 6 | [SDK 已装，零修改通过编译](2026-12-01-sdk-28000-installed.md) | 解除 |
| 7 | [**构建成功，electron.exe 可运行**](2026-12-01-v45-build-success.md) | **结案** |
| 8 | [Linux 构建指南](2026-12-01-linux-build-guide.md) | 平台映射 |

### 4) Electron 层补丁面（2026-11-30 → 12-01，3 篇）

| 文档 | 结论 |
| --- | --- |
| [**Electron 层补丁面结案：9 份里 6 份不用搬**](2026-11-30-electron-layer-patch-surface.md) | **结论**；含「怎么判定补丁已在上游」的方法（`--check` 退出码不可用） |
| [核验：8 补丁 × v45/v47 复核](2026-11-30-patch-v45-v47-recheck.md) | 结论复核 |
| [Electron 层可行性验证 —— 新会话提示词](2026-12-01-electron-layer-prompts.md) | 过程 |

> 这一组用到的**上游基线源码**已收进 [`docs/kernel/electron-layer/`](../../kernel/electron-layer/README.md)
> （stock Electron 45.5.0 的 9 个文件），A/B 时直接对照，不必再解一份树。

### 5) 156 落地记录（2026-12-04，4 篇）—— **已进游戏**

| 文档 | 状态 |
| --- | --- |
| [**156 PPAPI 移植 · Flash 进入游戏的完整修复记录**](2026-12-04-156-flash-ingame.md) | **已落地**：三个 156 特有缺陷（`navigator.plugins` 硬编码、画面上下颠倒、`skip_orb` 断链）根因与修复 |
| [142 → 156 移植：API 变化与 IPC 层实录](2026-12-04-142-to-156-api-ipc.md) | **已落地**：文件级差异、`ParamTraits<Message>` 重写、逐项核对清单 |
| [为什么 `skip_orb` 会被漏掉：跨层标记的移植陷阱](2026-12-04-skip-orb-port-trap.md) | **已落地**：跨 13 文件传递链，缺任一处都不报编译错误 |
| [排查方法论：为什么这一轮绕了 300 轮](2026-12-04-debugging-methodology.md) | 复盘：6 次错误归因与正确做法 |

### 6) 迁移后的能力复核（2026-12-06）

| 文档 | 状态 |
| --- | --- |
| [**156 上 Flash 字体修复是否随升级带过来：分层核对**](2026-12-06-156-flash-font-carryover.md) | **已核对**：142 的字体修复是「应用层 A + 内核 B/C」三层、无一在 Electron 本体；三层都随 156 带过来（A 有运行时实测，B/C 有源码+exe↔PDB 符号证据）。**156 上的像素级观感未复验** |

这 4 篇**在 `D:\port-archive` 有逐字节相同的原件**（那里与 `patches/`、`manifests/`、
`verify-*.ps1` 放在一起，是移植成果的发布入口）。两份都留是刻意的：

- `port-archive` 是**发布入口**，读者 clone 那份就能复现，补丁和叙事不分离；
- 本仓库是**产品仓库**，156 已于 2026-12-05 成为默认内核。这里保留可离线阅读的移植证据；运行时切换见[迁移报告](../2026-12-05-kernel-migration-156.md)，后续升级状态见[内核补丁记录 §0](../../kernel/README.md#0-当前运行时唯一权威数值)。

改动规则见下一节。

## 3. 与 port-archive 的同步规则（4 篇镜像）

| 本仓库文件 | port-archive 原件 | 编辑源 |
| --- | --- | --- |
| [`2026-12-04-142-to-156-api-ipc.md`](2026-12-04-142-to-156-api-ipc.md) | `docs/142-to-156-api-ipc.md` | port-archive |
| [`2026-12-04-156-flash-ingame.md`](2026-12-04-156-flash-ingame.md) | `docs/156-ingame-report.md` | port-archive |
| [`2026-12-04-debugging-methodology.md`](2026-12-04-debugging-methodology.md) | `docs/debugging-methodology.md` | port-archive |
| [`2026-12-04-skip-orb-port-trap.md`](2026-12-04-skip-orb-port-trap.md) | `docs/skip-orb-port-trap.md` | port-archive |

1. **先改原件**（`D:\port-archive`），再把正文整段拷过来；
2. 每篇文件顶部有一对 `<!-- mirror-sync:begin -->` / `<!-- mirror-sync:end -->` 注释包住
   同步说明，**校验时会被剥掉**，因此两侧的「正文字节」必须完全一致；
3. 交付前跑校验：

```powershell
pwsh -File docs/scripts/check-mirrors.ps1
```

脚本逐篇剥掉同步块、统一换行后比对 SHA-256，任一侧被单独改过都会报 `DRIFT`。

> 只留一份的方案被否决过：**两份都留 + 机器可校验** 比「留一份 + 另一个仓库放链接」在
> 断网、单仓库 clone 场景下更可靠；代价只是多一个 30 行的校验脚本。

## 4. 新增/归档规则

- 这一段工作再出新报告 → 直接写进本目录，文件名仍用 `YYYY-MM-DD-` 前缀；
- 本目录里的报告**只增不改**（实测证据性质）；结论被推翻时新增一篇并在旧文顶部标注；
- 156 真正换掉 142 成为默认内核后，`142` 系的报告按
  [归档判据](../../archive/README.md#判据满足任一即归档) 迁进 `docs/archive/`，不是删除；
- 本目录的索引（本文）随新增报告同步更新，**不要求**同步 `docs/README.md` 的逐篇清单。
