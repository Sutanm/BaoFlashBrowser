# 开工与阶段归档

此目录用于存放 BaoFlashBrowser Next 各阶段的立项、实施与验收记录。M0–M3 是唯一项目里程碑；Agent/自动化工作流的阶段映射见[现行权威架构 §18](../agent-automation-architecture.md#18-交付顺序)。旧架构第 6 节仅保留为 M0/M1 的历史立项依据。

> 文档在哪、哪份算数：先看[文档地图与单一事实源](../README.md)。已失效的历史文档在 [`docs/archive/`](../archive/README.md)。

## 阶段文件

| 阶段 | 文件 | 状态 |
| --- | --- | --- |
| M0 · 可复现的运行时 | [`m0-reproducible-runtime.md`](m0-reproducible-runtime.md) | 已通过（无独立建档，依据见该文件） |
| M1 · 浏览器薄切片 | [`m1-browser-slice.md`](m1-browser-slice.md) | **已验收**（2026-11-23） |
| M2 · 测试版 | [`m2-beta.md`](m2-beta.md) | **本机功能验收完成，内部工程验收待独立复建与依赖校验** |
| M3 · 专项能力 | [`m3-specialized-capabilities.md`](m3-specialized-capabilities.md) | **A2 CDP Hub 已验收（2026-12-08），Userscript（脚本）平台已验收（2026-12-10），A3 Page Map 已立项（2026-12-11）。A3 与 M3 待整体验收。** |

各阶段以验收记录中的范围、提交标识和证据为准。M2 本机功能验收通过且 A1 达到退出条件后，可先立项 M3 的 A2。M2 剩余的独立复建与依赖校验须在 M3 整体验收前完成。可信签名、签名公开包验收和对外发布评审归入项目开发完成后的正式发布阶段。

## Agent/自动化工作流映射

| 项目阶段 | 架构工作流 |
| --- | --- |
| M2 | A0 已完成；A1 浏览器能力底座已达成并于 2026-11-29 复核 |
| M3 | A2 CDP Hub → Userscript 平台 → A3 Page Map → A4 确定性自动化 → A5 Agent Host → A6 工作流编译与视觉增强 |

A0–A6 不是新的里程碑编号，不能用“A1 完成”替代“M2 验收”。

A3 Page Map 与坐标已立项，`page.observe` 已接入主进程能力层。整体验收状态与范围见 [A3 观察链路验收记录](../reports/2026-12-12-a3-acceptance.md)；合同见 [A3 Page Map](a3-page-map.md)，实测与演示见 [技术评估报告](../reports/2026-12-11-a3-page-map-assessment.md)。

## 与环境相关的文档

| 文档 | 内容 |
| --- | --- |
| [`dev-environment.md`](dev-environment.md) | 新机器 / 新成员搭建开发环境：自编译内核运行时的获取与校验、重建内核的慢路径、已知坑与就绪清单 |
