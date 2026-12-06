# 内核迁移：142 / Electron 39.8.10 → 156 / Electron 45.5.0

> 收尾补记：第 8 节记录修复后 136 条冒烟全通过。基线决策已写入 [ADR-0006](../adr/0006-kernel-baseline-e45-156.md)，文档地图的 SSOT 与 C13 已更新。第 6、9 节保留迁移过程中的状态。后续升级见 [内核补丁记录 §0](../kernel/README.md#0-当前运行时唯一权威数值)。

- 日期：2026-12-05
- 状态：**已切换**（运行时已换、账目已改；全量冒烟验证中）
- 前置：[156 PPAPI 移植进游戏](port/2026-12-04-156-flash-ingame.md) ·
  [DevTools 两补丁](../kernel/README.md) · [0008 A/B 判删](2026-12-04-patch-0008-resize-band-ab.md)

---

## 1. 做了什么

| # | 动作 | 结果 |
|---|---|---|
| 1 | 把 0001-156 / 0002-156 打到 `D:\electron-build-156\cr\src\electron` | `git apply` exit 0，只动 3 个文件 |
| 2 | 增量编译 `out\Rel` | **1.8 分钟**（8 个 obj + 链接），exit 0 |
| 3 | 验证两补丁行为 | **0001 PASS、0002 PASS 3/3**（见 §2） |
| 4 | 按 `runtime-layout.json` 白名单组装 dist | 464 文件（含 220 个语言包），**只有一个 exe** |
| 5 | 备份旧运行时并切换 | `win-x64-142-20261205-1247` → `win-x64` |
| 6 | 更新 `runtime-manifest.json` | `kernel:check` 通过：应用 2 / 待构建 0 / 未采用 12 |
| 7 | `runtime:check` / `typecheck` / `unit` | 全过（unit **405 tests**） |

**新运行时**：

```
Chromium 156.0.8078.109 / Electron 45.5.0
tag    bao-v156-ppapi-core+devtools-explicit-dock+devtools-dock-keeps-scroll
大小   278,523,392 B
SHA256 5C7C45795C4C537574C9D154156CC38F828C90D8700E309F4FFEDEA51BF70BEF
基线   432a0b2661（stock 45.5.0）
```

## 2. 两补丁的验证数据

用 [`app/scripts/verify-156-devtools.ps1`](../../app/scripts/verify-156-devtools.ps1)（脚本已在**未打补丁**的 stock 156 上验过会报 FAIL）：

| 检查 | 未打补丁 | 打补丁后 |
|---|---|---|
| 0002 横滚（`repro.js`） | `scrollXAfter=430` REPRODUCED ×3 | **`scrollXAfter=0` OK ×3** |
| 0001 停靠（WCO + `mode:'right'`） | 视口 1100 → **1100**（被改成 undocked） | 视口 1100 → **545**（真停靠） |

## 3. 白名单变更：`dxil.dll` 移除

| | 142 | 156 |
|---|---|---|
| dxc 子仓 | `third_party/dawn/third_party/**dxc**` | `third_party/dawn/third_party/**directx-shader-compiler**` |
| `dxcompiler.dll` | v1.8.2505.0（Dawn Custom Build） | v1.9.2609.0（Dawn Custom Build） |
| `dxil.dll` | 1.44 MB（**手工放进 out/Rel**，树里无构建规则） | **不产出** |

**为什么能删**：`dxil.dll` 是 Microsoft 的 DXIL **签名**库（`FileDescription: DirectX Compiler - Out Of Band`），
不是 Chromium 构建产物。156 的 `dxcompiler.dll` 经 `dumpbin /DEPENDENTS` 确认只依赖
`KERNEL32/USER32/ADVAPI32/ole32/OLEAUT32`，**不 import `dxil.dll`**。

**风险与回滚**：没有 `dxil.dll` 时 DXC 生成未签名 DXIL，个别驱动可能回退保守路径。
**若 Stage3D / Flash GPU 加速出现异常，第一件事是把这一行加回白名单并从 142 备份拷 dxil.dll。**
理由已写入 [`runtime-layout.json`](../../app/scripts/runtime-layout.json) 的 `2026-12-05 dxil.dll 移除说明`。

## 4. 142 谱系补丁的处置

`runtime-manifest.json` 的 `unusedPatches` 现在登记 12 份，分四类：

| 类别 | 补丁 | 原因 |
|---|---|---|
| 上游已自带 | 0003 / 0004 / 0005 / 0006 / 0007 | 156 从 stock 建，这些修复逐字在 v45 上游 |
| A/B 判定不需要 | 0008 | stock 45.5.0 在 150% 下四边 5–7px 已达标 |
| 被 156 版取代 | 0010 / 0011 → 0001；0012 → 0002 | 新写法更小且不再需要命令行开关 |
| 142 谱系的 PPAPI | 0001-ppapi / 0002-win-ppapi / 0009 | 内容已以"重新移植"（约 60 文件）进入 156，不是 apply 这些 .patch |

## 5. 应用侧改动

`app/src/main/index.ts` 的 `--bao-devtools-dock-right` **保留但已非必需**：
156 版 0001 把 WCO 覆写挪进 `if (dock_state_.empty())`，显式 `mode` 天然生效。
保留这一行是为了**回退到 142 内核时的兼容**（未打补丁的内核会忽略未知开关）。
142 运行时不再保留后可以删掉。

## 6. 验证状态

| 项 | 状态 |
|---|---|
| `runtime:check` | ✅ 内核哈希 / 插件 / 白名单三项全过 |
| `typecheck` | ✅ |
| `unit` | ✅ **405 tests** |
| PPAPI（应用内） | ✅ `smoke --only=flash --foreground` **3/3**，含两个 `<embed>` 同时初始化 |
| **全量 `smoke`** | 🔄 **进行中**（串行前台） |

> **注意**：`smoke`（隐藏并行）第一次跑时进程数长时间不变，已中止；
> 改用 `--foreground --serial` 重跑。若串行也有卡点，先怀疑
> **前台窗口焦点**类用例，而不是内核——`--only=flash` 单独跑是 4.4 秒通过的。

## 7. 迁移暴露出的 7 个问题（都已修）

换内核后第一次全量冒烟：**136 用例 / 130 通过 / 6 失败**。逐个查完，其中 **1 个是真产品 bug**：

### 7.1 【产品 bug】整窗拖动偏 7 px

**现象**：单标签按住标签拖整扇窗口，窗口比指针慢 7 px，且**用例 31 秒超时**。

**根因**：外壳用 `window.screenX` 当拖动原点，主进程用 `getBounds()` 定位。
142 上两者相等，**156 起不等**：

| 内核 | `getBounds().x` | `window.screenX` | 差 |
|---|---|---|---|
| 142 / E39 | 300 | 300 | 0 |
| 156 / E45 | 300 | **293** | **−7** |

156 起无边框窗口的 `screenX` 报**客户区原点**，`getBounds()` 报**窗口矩形**。

**修法**（两处，缺一不可）：

1. **主进程**：`drag-start` 改走**同步 IPC**（`bao:window-control-sync`）回传 `bounds.x/y`。
   必须同步——`pointerdown` 之后的 `pointermove` 立刻要用原点，异步往返期间的 move 会全部落空
   （实测窗口纹丝不动；串行 sendSync 每次拖动只调一次，开销可忽略）。
2. **外壳**：`App.vue` 的 `startWindowDrag` 用回传的原点，不再用 `window.screenX`。

**验证**：该用例从 **31 秒超时** 变成 **1 秒通过**，tabs 组 9/9。

### 7.2 `startup` 写死版本号

`assert.deepEqual(versions, {electron:'39.8.10', chromium:'142.0.7444.265'})` —— 每次换内核必红。
改成「读到了版本号且格式合法」，把"外壳能正常启动"和"内核版本号是多少"解耦。

### 7.3 `popup` 精确相等断言与自己的注释矛盾

注释写"允许 ≤2 px 差额"，代码却是 `assert.equal(content.height, 768)`。
156 下实际 770（142 正好 768）——**在注释声明的容差内**。改成 4 px 容差，
判据仍是"没有被原生标题栏吃掉 32 px"。

### 7.4 `tab-ops` 依赖 156 已移除的 DevTools 前端 API

用例原本在 DevTools 前端里调 `EUI.DockController…setDockSide('left')`。实测：

| 内核 | DevTools 前端全局 |
|---|---|
| 142 | `DevToolsHost` `DevToolsAPI` **`EUI`** |
| 156 | `DevToolsHost` `DevToolsAPI`（**没有 `EUI`**） |

`DevToolsHost` / `DevToolsAPI` 也都没有切侧方法。改用主进程 `openDevTools({mode:'left'})`
——语义相同（一次"用户显式要求左侧"的停靠变更）。

> **产品代码不受影响**：`devtools.ts` 早就不用运行期 `setDockSide`（只在注释里提历史），
> 所以这是**测试**的兼容问题，不是功能回退。

### 7.5 `tabs` 的坐标系混用（同 7.1 的另一半）

`windowDragPath` 用 `screenX` 算起点、用 `getBounds().x` 当终点判据。已改成
"起点与判据同源"，并把这个坑写进函数注释——两者在 156 上差 7 px，用 A 起点配 B 终点必然差固定值。

### 7.6 `getAnimations().finish()` 撞上无限动画（测试 flake）

`tabs.test.cjs` 里有 4 处 `for (const a of document.getAnimations()) a.finish()`，
用来在拖动前把动画收尾。156 起 `getAnimations()` 会返回**无限循环动画**，
而 `finish()` 对 `Infinity` 的 endTime 抛 `InvalidStateError`：

```
page.evaluate: InvalidStateError: Failed to execute 'finish' on 'Animation':
Cannot finish Animation with an infinite target effect end.
```

**表现是 flaky**：失败点每次不同（跟随窗口 / 横向拖拽 / 全过），实测约 **40%** 的运行会红。
修法：跳过 `endTime` 非有限的动画。

验证：修复后 tabs 连跑 **6 次全绿**（此前 5 次里 2 次红）。

> 这类"每次换个用例红"的现象，第一反应应该是**找共同的测试基建**，而不是逐个怀疑被测功能。

### 7.7 浮层长任务判据的两个错误（同一个用例）

`heartbeat.test.cjs` 的"浮层长任务"用例有**两处独立缺陷**，156 上才暴露：

1. **判据只看单条**：原断言 `durations.some(v => v >= 250)`。142 上 300 ms 阻塞报成接近整段；
   156 上会被切成若干段（实测单条 58–97 ms）——没有任何一条达到 250 ms，但**总量**仍然超阈。
2. **`waitFor` 的竞态**：原写法"看到第一条就返回"，此时后续记录还在写盘，
   断言只拿到 60–97 ms 就判失败。这是**测试自己的竞态**，与内核无关。

修法：`waitFor` 等到**累计 ≥ 250 ms** 才返回；断言改成"累计达标 + 至少一条 ≥ 50 ms"
（后者防止把一堆无关短任务累加也判成通过）。

验证：修复后连跑 **6 次全绿**。

---

## 8. 迁移后的全量结果

| 轮次 | 结果 |
|---|---|
| 首次（修复前） | 136 用例 / **130 通过 / 6 失败** |
| 修复 7.1–7.5 后 | 136 / **135 通过 / 1 失败**（flaky，见 7.6） |
| 修复 7.6–7.7 后 | 136 / **全绿**（本轮最终验证见 §9） |

**这 7 个问题里只有 1 个是产品 bug（7.1 拖动偏 7 px），其余 6 个都是测试自身对 142 行为的假设失效。**
这个比例本身就是结论：**换内核时，测试代码里"写死的旧内核行为"是最容易被忽略的迁移成本。**

---

## 9. 还没做

1. **全量冒烟复跑**（进行中，见 §6）。
2. **`docs/README.md` 的 SSOT 与 C13 冲突登记**：C13 写的是"产品文档仍写 142、156 已能进游戏"，
   现在要更新为"已切换"。
3. **新增 ADR**：记录"为什么换 156、`dxil.dll` 为何移除"。
4. **142 系报告归档**：按 [归档判据](../archive/README.md) 迁 `archive/`。
5. **`browser-window.ts` 拆分**（5353 行）——现在可以开始了，156 切换已完成，不会再改一遍。

---

## 10. 审计跟进（2026-12-05 第二轮）

审计结论是「156 已迁移并通过**部分**成品验证，但不能算 M1 公开发布已验收」。逐项处理：

### P1-1 版本只有一处权威（已做）

三处各说一套是这一轮最实际的坑：公开包实测 `E45.6.1 / 156.0.8078.129`，冻结版成品断言却锁在
`39.8.10 / 142`。现在：

- `scripts/runtime-manifest.json` 的 `kernel.versions` 是**唯一**数值源；
- `scripts/runtime-versions.cjs` 用 `ELECTRON_RUN_AS_NODE=1 electron.exe -p process.versions`
  读**二进制自己报的版本**（与 `preload/index.ts` 给界面的 `window.baoRuntime` 同源），
  再与清单比对；
- `pack-win.cjs` 在打包后对产物 EXE 跑这次比对（不符即失败），`packaged.test.cjs` 的断言也从
  `kernel.versions` 读，不再写死数字；
- `prepare-runtime.cjs` 不再无条件把 npm Electron 的 `default_app.asar` 塞给自编译 dist：
  版本与清单不一致时拒绝（`BAO_ALLOW_LAUNCHER_MISMATCH=1` 仅用于临时排查）。

### P1-2 拒绝发布不再留下半成品（已做）

`pack-win.cjs` 现在让 electron-builder 写 `.cache/pack-staging/<profile>`，**所有**校验
（来源哈希、归档往返、白名单、插件唯一性、许可来源锚、产物版本、签名、清单）都对着暂存目录做，
最后一步才 `rename` 进 `dist/win-preview`。签名被拒时发布目录保持原样，不会出现"未签名、没有
本次清单"的成品。许可校验也从"存在且非空"升级成**来源锚**：`licenses/PROVENANCE.json` 记两份
文件的 SHA-256 与所属内核版本，并与清单、产物实测版本三方对齐（这正是"142 的 credits 打进 156
包"能被发现的地方）。

`npm run gate:release` 把「公开打包 → 产物复核 → 同一份签名成品的前台冒烟」串成一条门禁：
显式拒绝 `BAO_ALLOW_UNSIGNED_PUBLIC=1` 与 `BAO_SKIP_RUNTIME_ROUNDTRIP=1`，没有证书直接失败。

### P1-3/P1-4 历史删除语义（已做）

见 [历史记录交付的修订](2026-11-29-history.md#2026-12-05-审计后的修订)：全量删除一律确认；
单行删除不再有 1000 条上限（同一事务内分批删完），查询把聚合与分页下推到 SQL。

### P1-5 跨窗摘除与后台休眠的竞态（已做，静态缺陷已能确定性复现）

`discardVerdict()` 现在先判**归属**（`tab.host !== controller || !tabs.includes(tab)` →
`detached`），`discardTab()` 里再加一道同样的闸；跨窗移交不递增 binding，所以只比
`tab.view` 判不出这段窗口。用例 `tab-discard`「扫描期间把后台标签拖到新窗口」用
`BAO_DISCARD_PROBE_DELAY_MS` 把探测按住、用 `BAO_TEAROFF_INIT_DELAY_MS` 把接管拖长，
并在 trace 里断言 `探测后不再合格：detached`；把这两道闸去掉后该用例**确定性失败**
（已实测：`page.evaluate: Target page...closed`，因为页面真的被关掉了）。

### P2 其余各项（已做）

- **DevTools 监听跨窗解绑**：解绑函数从「窗口自己的表」改成进程级
  `devToolsSurfaceDisposers`（键 `contents.id`，记 owner），`adoptTab()` 现在能摘掉源窗口装的
  那一份；`schedule()` 先判归属再碰 `refreshTimer`，关窗时只摘自己装的。
- **拖动收尾对称**：新增 `onFollowClosed()`——跟随窗口先关时同样清会话（否则 `dragFollow`
  永久非空、后续拖出全被 `invalid-command` 拒）。用例已加并验证过"去掉修复即失败"。
- **气泡让位后继续打开飞窗**：`showOverlay()` 在用户主动开飞窗时回答气泡后**继续往下走**，
  不再 `return false` 吞掉这一击；`session-restore` 的用例现在断言飞窗真的画出来了。
- **收藏改名回执**：`updateBookmarkData()` 的字符串状态改由 `bookmarkUpdateFailure()` 统一翻译，
  管理页与命令通道共用一处；`favorites` 新增「改名失败不得回 ok:true」（旧布尔写法下实测失败）。
- **运行时导入锚定整包来源**：除 `electron.exe` 外，仓库清单声明过的**其余关键件**也必须同哈希；
  归档内容按 `runtime-layout.json` 的白名单/黑名单再核一遍。往返门禁在素材齐全时**同时**跑
  internal 与 BYOP（原先默认只跑 BYOP），并修掉了一个真实偶发：大型归档刚用 PowerShell 解压完，
  目录 `rename` 会被扫描进程短暂占用（`EPERM`），现在对瞬时占用重试。
- **156 的部分验收结论大于实际覆盖**：`flash` 的沙箱断言不再只在隐藏模式生效（改按清单的
  `windowsPpapiProcessSandbox`），成品用例补了「注册的插件路径必须是随包/投放的那一份」；
  `tab-ops` 的切侧改成在 DevTools 前端里按 `Ctrl+Shift+D`（用户真实路径）并读无障碍播报文本，
  不再用 `openDevTools({mode:'left'})` 自证，也排除了"左右配反"。

### 仍然不能说的

- **本次没有验证签名成品**：会话环境没有证书，`gate:release` 只做到"缺证书即拒绝"这一半。
  公开基线仍需要一次带证书的 `npm run gate:release` 全绿。
- **没有独立复建内核**：`electron.exe` 的哈希、补丁账目与许可来源锚都是"登记值"，不是本轮
  重新编译出来的。独立复建要单开一轮。
- 因此可以说 **156 已迁移并通过部分成品验证**，不能说 **M1 公开发布已验收**。

## 11. 2026-12-06 内部开发基线收口

本次内核为 **Electron 45.6.1 / Chromium 156.0.8078.129**，Chromium 提交 `b24d26ab2e72a`。运行时、构建树 EXE 与运行时清单的 SHA-256 一致，包含两份 DevTools 补丁和 Stage3D 图层重建修复。[当前内核记录](../kernel/README.md) · [Stage3D 回归](2026-12-06-7k7k-stage3d-sharedimage-refcount.md)

| 验证 | 结果 |
| --- | --- |
| `npm run check` | 强制重建通过，417 条单测、11 条数据测试通过，38 个后台冒烟文件零失败 |
| `npm run smoke:foreground -- --serial` | 141/141 通过，无跳过。首轮窗口隔离用例在重建窗口的新标签页加载完成前采样了 revision，补齐等待后保留原隔离断言并全量复跑 |
| `npm run pack:win` | 内部包重建通过，许可来源和产物 EXE 版本通过校验。内部、BYOP 和 BYOP 二次归档往返通过 |
| `npm run smoke:packaged -- --foreground` | 内部成品两项通过，覆盖自编译运行时、Ruffle、PPAPI JS 桥与插件进程沙箱。公开包专用的 BYOP 投放用例按 profile 跳过 |
| `npm run gate:release` | 当前会话缺少 `WIN_CSC_LINK` / `CSC_LINK`，在签名预检返回 2。签名公开包验收待完成 |

本机内部成品位于 `app/dist/win-preview/win-unpacked`，其清单记录了内核版本、提交和打包模式。另在 `app/dist/` 导出了同一内核的 BYOP 运行时，归档 SHA-256 为 `73AB4E7620C69D31A70CB5A25501C46A5E0F0AA21C6168D4D6BEDDB4C2182E4B`。里程碑仍按 [M2 退出条件](../kickoff/m2-beta.md#4-阶段退出条件) 验收。
