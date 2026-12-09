# M2 实施与验收：测试版

**状态：本机功能验收完成，M2 内部工程验收待独立复建与依赖校验。** 2026-12-08 调整阶段退出规则，可信签名和签名公开包验收移至项目开发完成后的正式发布阶段。

2026-11-23 建立；2026-11-24 按提交 `f87a769` 更新；2026-11-26 按提交
`0065e56` 回填 11-24 之后的 42 个提交，并重写 A1 进度口径；**2026-11-29 按提交 `f56d0ad` 回填 11-26 之后的
83 个提交**（收藏夹四轮、DevTools 全部收口、拖出与标签手势、单实例、审计修复批次）。

M2 的历史退出口径来自旧架构 §6：书签/历史、会话与下载基础能力通过；存储与清理验证覆盖异常退出；明确兼容矩阵、产物完整性、分发授权、更新及签名处置。现行补充要求见[Agent 与自动化架构 §18](../agent-automation-architecture.md#18-交付顺序)：M2 同步建立 Agent-ready 浏览器能力底座，但不交付正式 Agent。

单个增量的实现和测试结果可以确认；在全部退出条件完成前，M2 仍保持“尚未验收”。

## 1. 已交付增量

| 增量 | 结果 | 证据 |
| --- | --- | --- |
| SQLite v1 设置存储、主题与默认引擎 | 已交付；迁移、非法值、写失败和 smoke 有覆盖 | [设置存储报告](../reports/2026-11-23-m2-settings-storage.md) |
| `bao://settings` 内部设置页 | 已交付；独立 Session、内部 scheme 和窄 IPC | [设置页报告](../reports/2026-11-23-m2-settings-page.md) |
| 齿轮快捷设置叠加层 | 已交付；与设置页共享状态 | [快捷设置报告](../reports/2026-11-23-m2-quick-settings.md) |
| 叠加层合并、预热与资源治理 | 已交付；单一视图、预热策略、隐藏时停动画 | [单视图报告](../reports/2026-11-24-overlay-single-view.md) |
| Flash 插件导入与自动发现 | 已交付；来源校验、有界扫描、手动导入优先 | [自动发现报告](../reports/2026-11-24-flash-auto-discovery.md) |
| 后台标签休眠 | 已交付；设置开关、TTL、唤醒、用户保持活跃 | [标签休眠报告](../reports/2026-11-24-tab-discard.md) |
| 新标签页对齐 Chromium | 已交付 P0+P1+P1.5；`bao://newtab` 内部页、设置就地覆盖、realbox/设置入口/Flash 状态、Back 回 NTP | [新标签页报告](../reports/2026-11-24-newtab-alignment.md) |
| 标签活动租约（A1 第一步） | 已交付；`ActivityLeaseManager`，`keepAwake` 映射为 `user` 长期租约，休眠判定改由租约驱动，关闭/过期确定性清理 | [活动租约报告](../reports/2026-11-24-activity-lease.md) |
| 会话恢复（崩溃恢复） | 已交付；默认正常退出后重启不恢复、异常退出才提示且用户点「恢复标签页」才重建；设置项 `session.startup=continue` 可改成每次恢复；保留置顶/引擎/静音/保持活跃，后台标签以休眠状态恢复，存储升级 schema v2 | [会话恢复报告](../reports/2026-11-24-session-restore.md) |
| 会话数据清理（存储清理首档） | 已交付；设置页「数据」分区可清除已保存的会话与退出标记，清除后本次运行停止记录、下次启动恢复记录 | [会话恢复报告 §8](../reports/2026-11-24-session-restore.md#8-后续增量同日会话数据清理入口) |
| 站点引擎规则清理（存储清理第二档） | 已交付；「数据」分区可清除全部「记住的引擎」规则，已打开的标签不重载、来源回到默认，新导航按默认引擎 | [会话恢复报告 §9](../reports/2026-11-24-session-restore.md#9-后续增量同日站点引擎规则清理存储清理第二档) |
| 新窗口形态对齐 Chrome | 已交付；`target=_blank` 与无 features 的 `window.open` 开新标签，只有带 features 的才开弹窗（保留 `window.opener`），弹窗继续沿用同站限制 | [新窗口形态报告](../reports/2026-11-24-popup-vs-newtab.md) |
| **两阶段引擎切换** | 已交付；候选 WebContents 准备 → 提交/取消，提交前校验导航代际，候选准备不再无限期占用原视图，失败保留原引擎与原视图。**切换过程可见**（2026-11-27）：候选在准备阶段就挂到旧页上面、旧视图留作退路，引擎面板点档位即关 | `engine-switch` 用例 11 条；[反馈报告](../reports/2026-11-27-engine-switch-feedback.md)（§7 实施记录）；`c174ca2`、`3c47247`、`9089b9b` |
| **休眠硬门禁（ADR-0004）** | 已交付；含 Flash 内容与加载中的标签一律不休眠，判据是帧树 DOM 探测而不是引擎类型；阴性结果不缓存 | [ADR-0004](../adr/0004-liveness-over-memory-reclaim.md)、`a5e5d5a`、`1337064`、`0a53381` |
| **拖出标签失败回滚** | 已交付；休眠标签拖出失败时按休眠态退回原窗口，不丢标签 | `tearoff` 用例 8 条；`aa46086` |
| **会话异常退出语义收口** | 已交付；退出标记新增 `pending`（重启中崩溃仍算异常）、零标签投影清掉旧会话、站点规则迁移原子化 | `session-restore` 用例 7 条；`44422fa` |
| **运行时导出/导入互通** | 已交付；来源标记（runtime-prefixed）与包完整性分离，双 profile 往返门禁接入打包 | `runtime-roundtrip`；`cdf2a0e` |
| **观测底座（外壳心跳 + 浮层长任务）** | 已交付；主进程 ↔ 外壳渲染线程 100 ms RTT 心跳，浮层在自己的执行环境上报 `longtask`/LoAF，落诊断文件 | `heartbeat` 用例 3 条 + 单测 6 条；`b0bef6e` |
| **安全与正确性修复一批** | 已交付；broker 重定向逐跳授权、crossdomain 收紧到同源并 fail-closed、开发态代理只对回环放行并下发生产 CSP、Flash 自动发现不再扫用户目录、引擎诊断按导航版本校验 | `engine-broker`、`ruffle-cors`、`internal-page`、`flash`；`1d1ff51`、`513ac19`、`35b92a2` |
| **窗口控制器判据纯化（A1 前置）** | 已交付；地址/文档身份判断与 Flash 内容判定从 2340 行闭包里抽出为纯模块，行为零变化，Flash 判据从此可被能力层复用（ADR-0004 只允许一份实现） | [判据纯化报告](../reports/2026-11-26-window-extraction.md) |
| **最小化→还原白屏修复** | 已交付并**真机手动验收通过（2026-11-27）**；`layout()` 在最小化/内容区为 0 时不再套用（`getContentSize()` 返回 `0×0` 会把页面视图压扁，而还原不补发 `resize`），`restore`/`maximize`/`show` 三个事件补一次布局；页面视图**不设** `backgroundThrottling:false`（那是 Electron #52844 的入场券，39 线无此修复） | `host-restore` 用例（前台，先红后绿）；[根因报告](../reports/2026-11-27-host-restore-white-screen.md) |
| 测试与发布门禁增量 | 已交付部分；并行 smoke、按改动/按名字选跑、构建指纹、PPAPI 沙箱进程断言、来源校验、前台闸门 85/85 | [前台冒烟基线](../reports/2026-11-25-foreground-smoke.md)、`cda66c0` |
| **收藏夹四轮** | 已交付；存储层（schema v3 文件夹树）→ 星标与编辑气泡 → 收藏夹横条 → `bao://favorites` 管理页（增删改、拖动排序、导入 Chrome/Edge 书签 HTML）；尺寸与 favicon 管道同期对齐 Chromium 142 | [存储层](../reports/2026-11-26-bookmarks-store.md)、[横条](../reports/2026-11-26-bookmark-bar.md)、[管理页](../reports/2026-11-27-favorites-page.md)、[尺寸与图标](../reports/2026-11-26-chrome-metrics-favicon.md)；`bookmarks`/`bookmark-bar`/`favorites`/`favicon` 用例 |
| **历史记录** | 已交付并封板（2026-11-29）；schema v4 URL/visit 分表、v5 favicon、成功网页主导航入库、同日同 URL 聚合、搜索/继续分页/单组删除/全部清除、设置飞窗入口与临时工具栏按钮、`Ctrl+H` / `bao://history` 完整页 | [历史记录报告](../reports/2026-11-29-history.md)；unit `history-store` 6 条 + smoke `history` 2 条 |
| **标签手势对齐 Chromium** | 已交付；拖拽排序动画（Transform + FLIP，模型只在松手时变一次）、落点三分区（tabs / chrome / content / outside）、拖动期跟随窗口、按住指回标签栏即时取消、单标签整窗拖动 | [拖出跟随窗口](../reports/2026-11-28-tearoff-follow-window.md)；`tabs`、`tearoff`、`tab-ops` 用例；`d629e4a`、`07ae383`、`c3be5e3` |
| **DevTools 全部收口** | 已交付；F12 单键入口、停靠侧/语言按分区记忆、焦点在 DevTools 里也能按 F12 关、右侧停靠走内核 0010+0011、白边由内核 0012 根治并换成 `scrollX` 判据的门禁 | [F12](../reports/2026-11-28-devtools-f12.md)、[持久化](../reports/2026-11-28-devtools-persistence.md)、[交接单](../reports/2026-11-28-devtools-handoff.md)、[ADR-0005](../adr/0005-devtools-right-dock-kernel-patch.md)；上游 [electron#56086](https://github.com/electron/electron/issues/56086) |
| **审计复核与修复批次** | 已交付；主进程 P1/P2 修复（DevTools 归属、拖出回滚、手势归属…）、9 条审计回归用例、白边门禁 | [审计复核](../reports/2026-11-28-audit-verification.md)；`7bf58d6`、`e66b44c` |
| **单实例与二次启动** | 已交付；`requestSingleInstanceLock`，二次启动在已运行实例里开新窗口（argv 带地址时当首个标签） | `startup` 用例；`c750309` |
| 测试与发布门禁增量（续） | 已交付部分；历史封板后 smoke **38 文件**、unit **29 文件 / 405 条**，data 11 条 | 本文 §6 |

“已交付”只描述对应增量，不表示 M2 整体通过。

## 2. Agent-ready 浏览器底座（A1）

A1 属于当前 M2 的基础工作，采用增量重构。为避免“多线并行互相踩”，本轮把它拆成**串行五步**，
每步单独验收、单独留证据：

| 步骤 | 内容 | 状态 |
| --- | --- | --- |
| A1-a | Capability 合同与纯层：`ActorKind`/`ActionContext`、`BrowserTarget`、`TargetRef`（含 `producedBy`）、`ShellRef`、动作与稳定错误码、结构化调用记录、纯校验器 + 合同 harness | **已交付（2026-11-26）**，见[能力合同报告](../reports/2026-11-26-capability-contract.md) |
| A1-b | 提取 Tab / Window / BrowsingContext 注册表（只提取 Capability 需要的部分，不做目录式重写） | **TabRegistry 已交付（2026-11-26）**：代际收口（字段已删）+ 生命周期事件；Window/BrowsingContext 注册表按“无消费者不建空壳”原则随第一个消费者落地，见[接线报告](../reports/2026-11-26-tab-registry-wiring.md) |
| A1-c | Capability 服务接线：动作走统一入口、代际可观察、休眠持有租约的标签不被销毁 | **已交付（2026-11-26）**：统一入口 + 世界快照 + 调用记录落地，外壳 10 类标签动作及原生标签菜单回调全部走入口；只读 `snapshot` 不需要进入能力层，见[能力入口报告](../reports/2026-11-26-capability-service.md) |
| A1-d | 外壳 UI 的关键标签动作改走 Capability API | **已完成（2026-11-26）**：外壳 10 类标签动作全部经 `runCapability`（`select`/`close`/`duplicate`/`pin`/`mute`/`move`/`navigate`/`reload`/`set-engine`/`tearoff`）；原生标签菜单的状态变更也经 `dispatchTabAction()` → `runCapability`；`snapshot` 是只读投影。2026-11-29 按代码与 [A1 退出核对](../reports/2026-11-26-a1-exit-review.md) 第 1 条复核 |
| A1-e | A1 退出条件回填与全量验证 | **已完成（2026-11-26，2026-11-29 复跑一致）**：六条中五条有直接证据、harness 达成于合同层；SSOT §18 已回填最终状态，遗留项与延期理由见[退出条件核对](../reports/2026-11-26-a1-exit-review.md) |

**进度（2026-11-29）**：活动租约已落地（`user` 为唯一生产者，`keepAwake` 映射为无期限
`preventsDiscard` 租约，休眠判定统一走 `blocksDiscard()`，标签关闭/窗口关闭/过期均确定性清理），
见[活动租约报告](../reports/2026-11-24-activity-lease.md)。A1-a（合同与校验器）、A1-b（TabRegistry 账本）、
A1-c（统一入口接线，外壳 10 类标签动作全部经 `runCapability`）均**已交付并接通**，条件见
[能力入口报告](../reports/2026-11-26-capability-service.md)；A1-d（UI 适配到新 API）与
A1-e（退出条件回填与全量验证）的状态见下表。`session-restore` / `download` / `devtools` / `system`
四种租约 owner 仍只有登记能力，接入时须同时交付 holder 身份与定向清理。

M2 不包含 CDP Hub、Page Map、Automation Runtime、Agent Host、模型 Adapter 或无人值守写操作；这些从 M3 按 A2–A6 独立立项。

## 3. 剩余范围

| 项目 | 当前状态 | M2 退出要求 |
| --- | --- | --- |
| 书签与历史 | **已完成**：收藏夹四轮；历史于 2026-11-29 完成 schema v4/v5、导航入库、查询/搜索/继续分页/清理、Edge 风格飞窗、临时工具栏按钮与 `bao://history` 完整页 | 已满足；见[历史记录报告](../reports/2026-11-29-history.md)与对应回归测试 |
| 会话恢复 | 已交付崩溃恢复（正常退出不恢复、异常退出提示 + 用户确认）；会话数据清理入口已交付；遗留：滚动/表单/窗口布局不恢复 | 正常退出、异常退出、休眠标签和引擎信息恢复 |
| 下载 | 已有原生保存、可固定的飞窗、完整管理页与下载设置。SQLite 保留下载记录，公开直链可跨重启手动续传。支持文件定位、搜索筛选、清除记录和按失败原因继续或返回原网页 | — |
| 标签分组与搜索 | 已实现。标签栏可按标题和网址查找当前窗口的标签；支持分组折叠、改名换色、整组跨窗口拖放及会话恢复 | 已覆盖组内搜索、跨窗口移动、标签身份与分组恢复（`tab-ops`、`session-restore`） |
| i18n | 已实现简体中文和英文。设置可实时切换外壳、内部页、飞窗与应用菜单，并保留语言偏好 | 共享词典及缺失检查已覆盖，内部页冒烟验证了切换和重启 |
| 两阶段引擎切换 | **已交付**（见 §1） | 候选准备、提交校验、取消与回滚均有用例；切换过程可见（候选先挂载、面板点即关、失败提示可达） |
| 存储清理与异常退出 | 已实现会话、历史记录、收藏夹、站点引擎规则、网页缓存及浏览器设置的分类清理 | `data-cleanup` 验证缓存失效、登录状态保留、设置写入失败保护，以及强制退出重启后的数据与恢复状态 |
| 兼容矩阵与独立复建 | 本机矩阵与内部分发边界已记录，独立复建和依赖校验待验收 | 在独立环境从源码和锁定依赖复建内核，留存补丁、依赖与许可来源的校验证据 |
| A1 浏览器能力底座 | **M2 内达成（2026-11-26；2026-11-29 复核）**：`TabRegistry`、Capability 合同与统一入口、UI 接线、代际、租约、结构化调用记录均已交付；`ShellRef` 生产者与 Window/BrowsingContext 注册表按首个消费者延期，无 UI 集成 harness 由合同单测 + smoke 暂代 | 已达到权威架构 §18 的 A1 退出条件；延期项不得在后续消费者落地时绕过 |

### 存储清理与异常退出验收

- 网页缓存清除后，资源重新向服务器请求，Cookie 与本地存储保留。恢复默认设置遇到 SQLite 写锁时保留原偏好，解除写锁后重试成功。下载记录和文件在设置重置后仍可用。[数据清理用例](../../app/tests/smoke/data-cleanup.test.cjs)
- 测试直接终止 Electron 主进程并使用原配置目录重启。已清除的历史和会话没有重新出现，清理后的访问记录与收藏仍在。两条新增重启场景的数据库均通过 `PRAGMA quick_check`。[清理后重启用例](../../app/tests/smoke/data-cleanup.test.cjs)
- 保留会话时，异常退出后由用户确认恢复。下载中强制退出后保留续传进度，由用户手动继续并校验最终文件。[会话恢复用例](../../app/tests/smoke/session-restore.test.cjs) [下载用例](../../app/tests/smoke/downloads.test.cjs)
- 2026-12-06 在 Windows x64 的 156 内核上运行 `npm run check`，420 条单元测试、11 条存储测试、40 个默认冒烟文件均无失败。内部验证包通过 `npm run pack:win` 与 `npm run smoke:packaged`，成品冒烟 4 条通过，BYOP 前台专用用例跳过。

## 4. 阶段退出条件

M2 按内部工程验收结项。以下条件全部完成后可回填“已通过”。M2 本机功能验收和 A1 退出条件均已达标，可按 [M3 立项规则](m3-specialized-capabilities.md#立项规则)先启动 A2。M2 待结项的独立复建与依赖校验须在 M3 整体验收前完成，并将证据回填到本阶段收尾记录。

1. 第 3 节纳入 M2 的产品范围全部完成，或经明确裁决移出本阶段；
2. 存储、清理、恢复和下载覆盖正常及异常路径；
3. A1 达到退出条件，现有浏览器功能无回归；
4. 应用 smoke、单元测试和内部成品 smoke 通过；
5. 记录本机兼容矩阵和内部分发范围，完成独立复建与依赖校验；
6. 回填验收提交、命令输出、证据和未承诺边界。

项目开发完成后申请可信签名。签名公开包验收和对外发布评审在首次正式公开发布前完成，适用 §5 的正式发布门禁。

## 5. 收尾记录

| 项 | 内容 |
| --- | --- |
| 本机功能验收日期 | 2026-12-06 |
| 交付范围 | 收藏夹与历史、会话恢复、下载、标签搜索与分组、多语言、分类清理和 A1 浏览器能力底座 |
| 构建基线 | 应用功能截至 `b6aa3c3`，使用 Electron 45.6.1 / Chromium 156.0.8078.129（`b24d26ab2e72a`）。本文所在提交记录打包门禁调整 |
| 内部工程验收 | 本机功能通过，待独立复建与依赖校验，完成后回填内部工程验收提交和证据 |
| 证据 | §3 的存储测试、下方兼容矩阵与[内核迁移验证](../reports/2026-12-05-kernel-migration-156.md) |
| 正式发布遗留 | 申请可信签名、签名公开包验收、对外范围与内核安全维护评审 |

### 兼容矩阵

| 环境或运行方式 | 验证结果 |
| --- | --- |
| Windows 11 Pro 26H2 x64，build 26300.9974 | `npm run check` 覆盖日常功能。前台补跑 7 个文件，13 条通过、0 跳过，覆盖最小化还原、飞窗预热、DevTools 停靠、原生 Flash 与 Ruffle 的输入 |
| Win x64 内部包 | 运行时版本及许可来源锚通过，成品前台冒烟 4 条通过。Ruffle 和随包 PPAPI 均可用，已验证 PPAPI 进程沙箱 |
| Win x64 未签名 BYOP 预览 | 来源哈希、内核版本、许可来源锚及 BYOP 归档往返通过。成品前台冒烟 4 条通过、0 跳过。Ruffle 可用，投放目录中的 PPAPI 插件在沙箱中运行。预览目录无随包 Adobe 插件，打包前后的内部包清单一致 |
| 其他 Windows 版本、Windows ARM64、macOS、Linux | 本轮未验收 |

### 分发、更新与停发

- 内部包随附 Adobe Flash 二进制，分发范围限项目内部。对外候选使用 BYOP，用户自行提供插件。未签名 BYOP 预览只用于内部验证，输出到 `app/.cache/unsigned-public-preview`。[许可与分发说明](../../app/NOTICE.md)
- 正式发布前运行 `npm run gate:release`，使用 `WIN_CSC_LINK` / `CSC_LINK` 提供签名配置。公开包需要通过主程序和原生模块的 Authenticode 验签、运行时来源与归档往返校验，以及同一公开成品的前台冒烟。2026-12-08 复核时，预检因缺少签名配置返回 2。此前的预检也验证了允许未签名、跳过归档往返和放宽来源校验的选项均被拒绝。
- 当前应用采用整包手工更换，自动更新留待正式分发方案评审。正式渠道开放前须明确签名包的投放与撤回方式、内核安全修复责任、更新和回退方案。遇到可信签名或来源校验失败、严重兼容性回归，或关键安全修复无法交付时，保持停止分发状态并撤下受影响版本。
- 运行时归档往返验证的是既有运行时的交付完整性。独立复建还需在隔离构建环境从源码和锁定依赖生成内核，重新核对补丁、依赖及许可来源。

## 6. 复核方式（2026-11-29 实测，作为当前基线）

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"   # 不设就每条用例都红
npm run typecheck                     # 通过
node scripts/test.cjs unit            # 29 个文件 / 405 条通过，约 2 s
node scripts/test.cjs data            # 11 条通过，约 20 s
node scripts/test.cjs smoke           # 38 个文件 / 0 失败，136.0 s
```

`smoke` 的用例数随迭代增长，**以 `scripts/test.cjs` 的 `suites.smoke` 数组为准**；
跑法、选范围与新增用例要登记的三处见 [`app/README.md`](../../app/README.md#跑测试先设环境变量再选范围)。

> 已知抖动（2026-11-29 实测一次）：4 并发全量里 `tabs.test.cjs` 的「拖拽换位按重叠一半判定」偶发
> `Cannot finish Animation with an infinite target effect end`——是测试辅助函数对**无限循环动画**
> （标签加载转圈 `throbber-*`）调用 `animation.finish()` 抛错，单跑该文件 9/9 通过。
> 属测试工具问题，不是产品缺陷；复跑仍现时应改 `dragTabToClientX` 只 finish 有限时长动画。

## 7. 挂起（明确不在 M2 本轮开工范围）

| 项 | 挂起理由 | 解除条件 |
| --- | --- | --- |
| 多窗口共用一个外壳进程（A4 前提） | 需要「多窗口是否一等公民」的产品裁决；技术路径已验证，不需要再实验 | 产品裁决 |
| 标签进程合并（内核补丁） | 零代码路径已被实验证否（`--renderer-process-limit` 不合并 `WebContents`），要改内核 | M2 验收后单独立项 |
| 外壳硬保证（心跳超时杀进程自愈） | 现网只有一个自家浮层，纪律 + 前台用例足够 | 出现「外壳真卡死」的实测证据，或浮层承载第三方内容 |
| `audio` 租约 owner | 无真实生产者 | 首个音频活动租约生产者落地 |

> 规则：验收完成前不得把 M2 写成“已通过”；本文未覆盖的行为一律按**未验收**处理。
