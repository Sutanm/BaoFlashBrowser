# BaoFlashBrowser Next

面向通用浏览和 Agent 自动化的 Windows 浏览器，支持原生 PPAPI Flash 和 Ruffle。

- **自编译内核**：当前运行时为 **Electron 45.6.1 / Chromium 156.0.8078.129**。见 [内核版本与验证记录](docs/kernel/README.md#0-当前运行时唯一权威数值)。
- **Flash 移植**：PPAPI Flash 补丁已抽为独立抽象层。后续跟进新版主要核对少量 API 与行为差异，按需调整适配并复跑回归。见 [移植记录](docs/reports/port/README.md)。
- **外壳**：Electron + Vue 3 + Pinia，无边框两行/三行 chrome，尺寸与视觉照抄 Chromium 142 的布局常量
- **双引擎**：每标签可选原生 PPAPI Flash（BYOP，自动发现本机已有插件）或 Ruffle 0.8.0
- **阶段**：M0 已通过 · M1 已验收 · **M2 本机功能验收完成，独立复建与依赖校验待完成** · **M3 进行中：A2 CDP Hub 与 Userscript（脚本）平台已验收；A3 Page Map 已接入主进程能力层，A3 待整体验收**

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
| 查 142 → 156 的迁移与验证 | [基线切换报告](docs/reports/2026-12-05-kernel-migration-156.md) · [移植系列索引](docs/reports/port/README.md) |
| 查某个结论是怎么定的 | [ADR 0001–0006](docs/adr) |
| 找历史文档 | [docs/archive/](docs/archive/README.md)（已失效但保留的） · [docs/reports/](docs/reports)（实测证据） |

## 最快跑起来

```powershell
git clone <repo>
cd BaoFlashBrowserNext\app
npm ci
npm run runtime:import -- '<自编译运行时 zip>'   # 或从旧机器拷贝 .runtime/win-x64
npm run runtime:check
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
npm run dev
```

内核运行时通过归档交付。开发和冒烟所用的自编译内核与 npm 锁定的 Electron 依赖是不同来源，获取方式和版本差异见 [开发环境搭建](docs/kickoff/dev-environment.md)。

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
    │   └── port/            142→156 / v45 移植、构建与验证记录
    ├── api/                 上游 Electron API 原文快照（不改正文）
    ├── discussions/ specs/  讨论稿与技术评估（过程存档）
    ├── design/ evidence/    设计稿与实测截图
    ├── scripts/             文档校验：断链、跨仓库镜像一致性
    └── archive/             ← 已失效的历史文档
```

## 当前能跑成什么样（M2 增量）

外壳、标签、双引擎、输入、焦点、恢复已结项（M1）。M2 之后新增的是——

- **内部页**：`bao://settings` / `bao://newtab` / `bao://favorites` / `bao://history`，首帧由主进程注入主题与快照；
- **收藏夹**：树形存储（schema v3）、地址栏星标与编辑气泡、收藏夹横条、管理页（拖动排序 / 导入书签 HTML）；
- **历史记录**：访问记录持久化、查询与分页、按条与按时段清理；
- **下载**：Chromium 原生保存，飞窗可固定到工具栏。下载管理页支持搜索、筛选和清理记录，设置页可选择保存位置和完成提醒。公开直链可跨重启手动续传；
- **飞窗**：快捷设置 / 引擎面板 / 收藏夹 / 编辑气泡**共用一个叠加层视图与渲染进程**，常驻预热默认开；
- **标签**：拖拽排序动画与落点分区、拖动期跟随窗口、单标签整窗拖动、撤销关闭、崩溃后重建；
- **引擎**：两阶段切换（候选先挂载，点档位即关面板），失败保留原引擎与原视图；
- **生命周期**：活动租约驱动的后台休眠（游戏连续性优先）、崩溃恢复气泡、单实例运行；
- **DevTools**：F12 / `Ctrl+Shift+I`，停靠侧与语言按分区记忆，右侧停靠与白边由内核补丁解决；
- **能力底座（A1）**：外壳 10 类标签动作全部经统一能力入口，带代际校验与结构化调用记录。

- **多语言**：设置中的「语言」可切换简体中文和英文，界面即时更新，重启后保留选择。

**浏览数据清理**覆盖会话、历史、收藏夹、网页缓存和浏览器设置。兼容矩阵、签名公开包和独立复建的状态见
[M2 收尾记录](docs/kickoff/m2-beta.md#5-收尾记录)。

## 许可与分发

- 本项目**不随公开发布包分发 Adobe Flash Player**（再分发受 Adobe 许可限制）。插件按
  [BYOP 顺序解析](app/README.md#flash-插件byop用户自备并自动发现本机已有的那份)，
  自动发现只读、不复制、不提供下载。
- Chromium / Electron / Ruffle 的许可与已知缺口见 [app/NOTICE.md](app/NOTICE.md) 与 [app/licenses/](app/licenses)。
- 内部验证包（带插件）**默认拒绝签名，分发范围限内部**。公开发布候选需通过 `npm run gate:release`。

## 历史

本仓库是 [BaoFlashBrowser](https://github.com/Sutanm/BaoFlashBrowser)（Electron 11 / Chromium 87）的
**独立 `next` 分支重写**，不搬运旧代码。旧内核基线的移植历程（138/140）已归档：
[docs/archive/](docs/archive/README.md)。
