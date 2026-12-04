# BaoFlashBrowser Next

自带**自编译 Chromium 142 内核**（原生 PPAPI Flash 已在沙箱内跑通）的 Windows 浏览器，正在重建为
**Agent-native 通用浏览器**：Flash/游戏是差异能力，不是产品定义。

- **内核**：Electron 39.8.10 / Chromium 142.0.7444.265，自编译，带 11 条已验证补丁
  （PPAPI 路径复核、Windows 插件进程沙箱、E39 上游回拣、Flash 字体管线、DevTools 停靠…）
  > **版本策略（2026-11-30）**：**「Modern 分支」已废弃**——它的「不自建内核」前提被实测证伪
  > （摘掉 Flash 后，4 份自研补丁在官方 Electron 45.5.0 上一份不少）。追新版本的路线改为
  > **把 PPAPI 移植到高版本主线**，可行性已实测（2–2.8 周，ppapi 源码 0 处需重写），
  > 是否开工等 Electron 层验证。
  > 见 [ADR-0005 §Modern 分支的废弃](docs/adr/0005-devtools-right-dock-kernel-patch.md) ·
  > [移植可行性结论](docs/reports/port/2026-11-30-ppapi-port-feasibility-verdict.md)
- **内核下一版**：Chromium 156.0.8078.109 / Electron 45.5.0 的 PPAPI 移植**已能进真实游戏**（4399 两个游戏），
  现处于非 DCHECK 构建的性能验证阶段；**尚未替换 142 成为默认内核**——切换条件与全部证据见
  [移植系列索引](docs/reports/port/README.md)。移植成果（补丁 / manifest / verify 脚本）与叙事原件在
  [bao-flash-chromium-port](https://github.com/Sutanm/bao-flash-chromium-port)，本仓库留有可校验的镜像。
- **外壳**：Electron + Vue 3 + Pinia，无边框两行/三行 chrome，尺寸与视觉照抄 Chromium 142 的布局常量
- **双引擎**：每标签可选原生 PPAPI Flash（BYOP，自动发现本机已有插件）或 Ruffle 0.8.0
- **阶段**：M0 已通过 · M1 已验收 · **M2 实施中（未整体验收）** · M3 未立项

> **第一次进这个仓库，先读 [文档地图](docs/README.md)**——它说明哪份文档算数、冲突登记在哪、
> 过时文档收在哪。本页只做入口，不承载结论。

## 从这里开始

| 你想做什么 | 去哪 |
| --- | --- |
| 搞清「现在到底做到哪一步」 | [docs/README.md 的状态与 SSOT 表](docs/README.md#2-单一事实源ssot) · [M2 实施与验收](docs/kickoff/m2-beta.md) |
| 看产品定位、Agent/自动化合同 | [Agent 与自动化架构](docs/agent-automation-architecture.md)（**现行权威**） |
| 看浏览器工程合同（内核/外壳/标签/隔离/数据） | [架构提案](docs/discussions/2026-11-22-bfb-next-architecture.md)（**部分现行**） |
| 装环境、跑起来 | [开发环境搭建](docs/kickoff/dev-environment.md) · [app/README.md](app/README.md) |
| **跑测试 / 又红了** | [app/README.md 的「跑测试」一节](app/README.md#跑测试先设环境变量再选范围) |
| 改内核、查补丁 | [内核补丁记录](docs/kernel/README.md)（§0 是当前运行时的唯一权威数值） · [未采用补丁登记册](docs/kernel/patch-candidates.md) · [Electron 层上游基线](docs/kernel/electron-layer/README.md) |
| **看 156 / Electron 45 的移植到哪一步** | [移植系列索引](docs/reports/port/README.md)（33 篇：可行性 → spike → 构建 → 落地）。**已能进真实游戏，但尚未替换 142** |
| 查某个结论是怎么定的 | [ADR 0001–0005](docs/adr) |
| 找历史文档 | [docs/archive/](docs/archive/README.md)（已失效但保留的） · [docs/reports/](docs/reports)（实测证据） |

## 最快跑起来

```powershell
git clone <repo> && cd BaoFlashBrowserNext\app
npm ci
npm run runtime:import -- '<自编译运行时 zip>'   # 或从旧机器拷贝 .runtime/win-x64
npm run runtime:check
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
npm run dev
```

运行时不在仓库里（`electron.exe` 单个 221 MB，两家平台都拒）。**`ELECTRON_EXEC_PATH` 每个新
PowerShell 窗口都要重设**，不设的话每条冒烟用例都会红。完整步骤与已知坑见
[开发环境搭建](docs/kickoff/dev-environment.md)。

## 仓库结构

```text
BaoFlashBrowserNext/
├── app/                     应用包（Electron + Vue 3 + Pinia）
│   ├── src/main/            主进程：窗口、标签、会话、PPAPI 注册、能力层
│   ├── src/preload/         受信任外壳的预加载入口
│   ├── src/renderer/        Vue 外壳（地址栏、标签栏、飞窗、设置页、收藏夹页）
│   ├── src/shared/          跨进程共享的类型与纯逻辑（不依赖 electron/vue）
│   ├── tests/               smoke（真内核）/ unit（vitest）/ data（真 SQLite）
│   ├── scripts/             构建、测试调度、运行时门禁、打包
│   └── vendor/ruffle/       固定版本的 Ruffle 运行时
└── docs/                    文档（规则见 docs/README.md）
    ├── agent-automation-architecture.md   ← SSOT：产品定位与 Agent/自动化
    ├── adr/                 决策记录
    ├── kickoff/             阶段立项、实施与验收
    ├── kernel/              内核补丁、候选登记册、上游原文
    │   └── electron-layer/  stock Electron 45 基线：判「补丁上游是否已有」
    ├── reports/             实测报告（缺陷根因、增量交付证据）
    │   └── port/            142→156 / v45 移植系列（33 篇，一条工作线一个目录）
    ├── api/                 上游 Electron API 原文快照（不改正文）
    ├── discussions/ specs/  讨论稿与技术评估（过程存档）
    ├── design/ evidence/    设计稿与实测截图
    ├── scripts/             文档校验：断链、跨仓库镜像一致性
    └── archive/             ← 已失效的历史文档
```

## 当前能跑成什么样（M2 增量）

外壳、标签、双引擎、输入、焦点、恢复已结项（M1）。M2 之后新增的是——

- **内部页**：`bao://settings` / `bao://newtab` / `bao://favorites`，首帧由主进程注入主题与快照；
- **收藏夹**：树形存储（schema v3）、地址栏星标与编辑气泡、收藏夹横条、管理页（拖动排序 / 导入书签 HTML）；
- **飞窗**：快捷设置 / 引擎面板 / 收藏夹 / 编辑气泡**共用一个叠加层视图与渲染进程**，常驻预热默认开；
- **标签**：拖拽排序动画与落点分区、拖动期跟随窗口、单标签整窗拖动、撤销关闭、崩溃后重建；
- **引擎**：两阶段切换（候选先挂载，点档位即关面板），失败保留原引擎与原视图；
- **生命周期**：活动租约驱动的后台休眠（游戏连续性优先）、崩溃恢复气泡、单实例运行；
- **DevTools**：F12 / `Ctrl+Shift+I`，停靠侧与语言按分区记忆，右侧停靠与白边由内核补丁解决；
- **能力底座（A1）**：外壳 10 类标签动作全部经统一能力入口，带代际校验与结构化调用记录。

**还没做**：历史、下载、标签分组与搜索、i18n、缓存/设置清理档、签名与发布门禁。逐项见
[M2 剩余范围](docs/kickoff/m2-beta.md#3-剩余范围)。

## 许可与分发

- 本项目**不随公开发布包分发 Adobe Flash Player**（再分发受 Adobe 许可限制）。插件按
  [BYOP 顺序解析](app/README.md#flash-插件byop用户自备并自动发现本机已有的那份)，
  自动发现只读、不复制、不提供下载。
- Chromium / Electron / Ruffle 的许可与已知缺口见 [app/NOTICE.md](app/NOTICE.md) 与 [app/licenses/](app/licenses)。
- 内部验证包（带插件）**默认拒绝签名、不得对外分发**；对外用 `npm run pack:win:public`。

## 历史

本仓库是 [BaoFlashBrowser](https://github.com/Sutanm/BaoFlashBrowser)（Electron 11 / Chromium 87）的
**独立 `next` 分支重写**，不搬运旧代码。旧内核基线的移植历程（138/140）已归档：
[docs/archive/](docs/archive/README.md)。
