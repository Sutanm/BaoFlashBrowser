# 文档地图与单一事实源

2026-12-12 更新。这里索引当前工程口径、决策和历史证据。

**当前项目状态：M0 已通过，M1 已验收，M2 本机功能验收完成、内部工程验收待独立复建与依赖校验。M3 已立项：A2 CDP Hub 已验收（2026-12-08）、Userscript（脚本）平台已验收（2026-12-10），A3 Page Map 与坐标已立项（2026-12-11），待整体验收。**（口径来源见 [kickoff/README](kickoff/README.md)）

## 1. 文档分类

| 类别 | 位置 | 性质 | 修改规则 |
| --- | --- | --- | --- |
| **现行合同** | [`agent-automation-architecture.md`](agent-automation-architecture.md)、[`2026-11-22-bfb-next-architecture.md`](discussions/2026-11-22-bfb-next-architecture.md) 未被替代部分 | Agent/自动化专项 SSOT + 浏览器工程合同 | 专项文档优先；改动须同步本页 |
| **现行记录** | [`kernel/`](kernel/README.md)、[`kickoff/`](kickoff/README.md)、[`adr/`](adr) | 已裁决的详细条款、验收记录与决策 | 追加式；结论回填 |
| **现行链** | [`reports/`](reports) 里带「已修复 / 已交付 / 已实施」状态的报告 | 某个缺陷或增量的**最终事实**（根因、修法、门禁） | 只增不改；修正写新报告或追加修正节 |
| **移植系列** | [`reports/port/`](reports/port/README.md)（34 篇） | 142→156 / Electron v45 的可行性、spike、构建前置、补丁面与落地记录；**一条工作线一个目录** | 只增不改；新增直接进该目录，索引在该目录 README |
| **过程存档** | [`discussions/`](discussions)、[`specs/`](specs)、[`evidence/`](evidence)、[`design/`](design)、[`blog/`](blog) | 决策过程、技术评估、实测输出与设计稿 | 只读；以标注的权威文档为准 |
| **上游原文** | [`api/`](api/README.md)、[`kernel/upstream/`](kernel/upstream/README.md) | 第三方文档与补丁原文快照（Electron `webContents`、上游 PR） | 只读；随上游整体替换，**不改正文** |
| **归档** | [`archive/`](archive/README.md) | **已失去现行效力**：内核基线过时、结论被推翻、前提消失、不再是入口 | 只读；不据以实施，见 [归档判据](archive/README.md#判据满足任一即归档) |

## 2. 单一事实源（SSOT）

| 主题 | 权威文档 | 状态 | 备注 |
| --- | --- | --- | --- |
| 产品定位、Agent 与自动化 | [Agent 与自动化架构](agent-automation-architecture.md) | **现行权威** | 覆盖旧 §1、§5、F0–F10 |
| 浏览器工程合同 | [11-22 提案](discussions/2026-11-22-bfb-next-architecture.md) | **部分现行** | §1、§5 及冲突的交付顺序已被专项文档替代 |
| 交付顺序与阶段验收 | [Agent/自动化架构 §18](agent-automation-architecture.md#18-交付顺序) + [`kickoff/`](kickoff/README.md) | **现行** | M0 已通过，M1 已验收，M2 本机功能验收完成。M3 的 A2 已验收（12-08），Userscript 平台已验收（12-10），A3 已立项（12-11）并待整体验收。 |
| 旧 Agent 架构 F0–F10 | [11-21 讨论稿 §F](discussions/2026-11-21-bfb-next-architecture.md) | **已归档（文内标注）** | 仅作历史依据，不再实施 |
| 反需求与放权边界 | [11-23 边界文档](discussions/2026-11-23-bfb-next-agent-boundary.md) | **已吸收的讨论记录** | 有效原则已并入 SSOT §15/§20 |
| 飞窗（叠加层）渲染进程与预热策略 | [overlay demo](discussions/2026-11-25-overlay-shared-process-demo.md) §5–§7 | **现行** | 共享外壳渲染进程（默认）+ `overlay.prewarm` 常驻预热；同主题的 review/question 两篇，question 已[归档](archive/2026-11-25-overlay-experience-question.md) |
| 标签休眠/回收的触发条件与优先级 | [ADR-0004](adr/0004-liveness-over-memory-reclaim.md) | **现行** | 游戏连续性 > 自动化可重复性 > 内存回收；**约束** [tab-discard 报告](reports/2026-11-24-tab-discard.md) 的守卫链 |
| DevTools 停靠（右侧、白边、F12、记忆） | [ADR-0005](adr/0005-devtools-right-dock-kernel-patch.md) · [内核补丁记录](kernel/README.md) §1–§2 | **现行** | Chromium 156 使用 0001-156（显式停靠侧）和 0002-156（关闭停靠时保持页面滚动位置） |
| 内核版本与补丁 | [`kernel/README.md`](kernel/README.md) §0 | **现行** | 「现在装的是哪个内核」只看 §0 与 `runtime-manifest.json`；只登记已验证补丁 |
| 弹窗判据（手势 + 站点开关） | [方案（已裁决）](discussions/2026-12-07-popup-policy-plan.md) · [0014 交接报告](reports/2026-12-07-popup-gesture-kernel.md) · [内核补丁 0014](kernel/README.md) | **已交付 B1/B3** | 「同站」判据已退役；手势来自内核 `details.userGesture`（跨站 iframe 同样有效），见 kernel §3.1。拦截队列 / 站点例外 / 弹窗地址条在 B2 |
| Stage3D 崩溃（页面已停止响应） | [7k7k 皮卡堂 SharedImage 引用计数报告](reports/2026-12-06-7k7k-stage3d-sharedimage-refcount.md) · [内核补丁 0003-156](kernel/0003-156-shared-image-refcount-on-layer-teardown.patch) | **已修复（2026-12-06）** | 156 的 `TransferableResource` 持有 `ClientSharedImage`，摘图层不清 `committed_texture_` → `CHECK(HasOneRef())` 崩；只在「3D 图层销毁后重建」时触发，单页跑到尾的游戏验收碰不到 |
| 标签栏几何（盒宽 / 步进 / 压盖） | [标签压盖报告](reports/2026-12-06-tab-overlap.md) · [Chrome 尺寸对齐](reports/2026-11-26-chrome-metrics-favicon.md) | **已修复（2026-12-06）** | 256 是**盒宽**（`GetStandardWidth`）；Chromium 还有 `GetTabOverlap()=18`，**步进 238**。连带 `--tab-inset: 20`（> 压盖，否则关闭按钮被盖）、选中态轮廓不出盒、分隔线内缩 8；`insertionIndex` 的候选位按"摘掉被拖项后的布局"算 |
| 外壳三行 chrome 的紧凑度 | [向 Edge 看齐报告](reports/2026-12-06-chrome-compact-edge.md) | **现行（2026-12-06 改口径）** | 用「照抄 Chromium 41/46」**改为跟 Edge 40/40**：标签顶边留白 4、标签高 31、地址栏 32，页面视图 y **87 → 80**。用户决策：接受偏离 Chromium 基线换取紧凑 |
| 标签的焦点环（"两条浅紫竖条"） | [标签焦点环报告](reports/2026-12-06-tab-focus-ring.md) | **已修复（2026-12-06）** | 不是多出元素，是**环被裁掉大半**：鼠标点标签会把焦点留在 `.tab-title` 上，开关 DevTools 时外壳重获焦点使 `:focus-visible` 变真，而环画在撑满标签高度的按钮上、向外扩 1px，被 `overflow-x: auto` 的标签栏裁掉上下横边。修法：`pointerdown` 不让标签抢焦点（对齐 `Tab::SetFocusBehavior(ACCESSIBLE_ONLY)`）+ 环改画在 `.tab` 上向内 2px |
| 标签右键菜单的开关项怎么写 | [菜单勾选项报告](reports/2026-12-06-tab-menu-checkbox.md) | **已修复（2026-12-06）** | 约定只有一条：**文案 = 状态名（恒定不翻转），对钩 = 该状态此刻开着**。修前「保持活跃」是唯一的勾选项、文案却翻成对偶动作（勾着写「允许自动休眠」），同一行同时表达"现在是什么"和"点下去会变成什么"，只能二选一猜。现在固定/静音/保持活跃三颗开关一律按这条画 |
| 标签栏上的悬停样式 | [标签栏悬停报告](reports/2026-12-06-tab-strip-hover.md) | **已修复（2026-12-06）** | 「`+` 悬浮没有悬浮样式」不是缺 `:hover`，是**悬停面与标签栏底色同值**：`--surface-hover`(Background1Hover) 与 `--surface-tab-strip`(Background3) 浅色都是 `#f5f5f5`，深色才分得开，所以是**浅色独有**。同源还压住了标签搜索与未选中标签的悬停。修法：新增 `--surface-tab-strip-hover`(Background3Hover)，三条规则改指向它；**`--surface-hover` 本身不动**（工具栏/菜单/列表行靠它）。判据必须是区域主色像素，`getComputedStyle` 与中心点像素都会误判成"有样式" |
| 地址栏下拉（omnibox）与 `typed_count` | [omnibox 报告](reports/2026-12-07-omnibox-suggestions.md) | **已交付（2026-12-07）** | 三颗 chip 在下拉**底栏**（不是地址栏左侧常驻按钮）；焦点留在地址栏、叠加层不抢；高度由外壳按行数算（面板不自量，避免每键一次的自激）；`typed_count` 只记 `human-ui` 的导航。**逐条删除**（悬停 ✕ / `Shift+Delete`）只对历史行开放，底栏「清除搜索记录」要点两次确认且不动收藏夹与已开标签；建议图标优先 favicon（**书签行也走站点缓存**，这是"收藏夹没有 favicon"的修法） |
| 标签搜索的入口 | [标签搜索入口报告](reports/2026-12-07-tab-search-entry.md) | **已交付（2026-12-07）** | 标签栏右端那颗常驻按钮已移除（标签栏是唯一"每开一个标签就变挤"的一行）；入口改为 `Ctrl+Shift+A`，飞窗锚在 `+` 槽下方，鼠标路径走地址栏下拉的「标签页」筛选 |
| 页面缩放（page zoom） | [页面缩放报告](reports/2026-12-08-page-zoom.md) | **已交付（2026-12-08；同日按审计 P2 修正默认档语义）** | `Ctrl+滚轮` / `Ctrl+±/0` + 地址栏百分比 chip（非默认档时出现、点击回默认）+ 设置页「默认缩放 / 恢复所有站点缩放」+ 弹窗窗口缩放。档位表照抄 Chromium（100/110/125/150…，不是 `level±1`），per-host 共享与持久化是内核既有能力；「恢复所有站点」由[内核补丁 0015](kernel/0015-156-session-clear-zoom-levels.patch) 的 `session.clearZoomLevels()` 实现。**默认档是会话级**（[0016](kernel/0016-156-session-default-zoom-level.patch) 的 `session.setDefaultZoomLevel()`）：改默认档、清除站点缩放都**不再**把默认档写回 per-host 表 |
| 内部页下拉框的箭头内距 | [下拉框箭头报告](reports/2026-12-07-select-arrow-inset.md) | **已修复（2026-12-07）** | 原生 `<select>` 的箭头由内核画在离右边框 **4 CSS px** 处，`padding-right` 推不动（实测 8/16/24/32 四档恒为 4.0，被推远的只有文字）；下载筛选与设置页语言改为 `appearance: none` + `ShellIcon` chevron（右内距 10、图标 12），墨迹 4.0 → 12.7 px。判据必须用**像素列扫描**，`getComputedStyle` 只能证明 CSS 写对了 |
| 固定标签的站点图标位置 | [固定标签 favicon 报告](reports/2026-12-07-pinned-tab-icon.md) | **已修复（2026-12-07）** | 不是图标画大了，是**它被摆在内容盒里**：固定标签盒宽 44、左右内距各 20（为标题/关闭按钮留的），内容盒只剩 2，16 宽的图标槽从 20.67 溢到 36.67 —— 中心比盒中心偏右 6.67、右缘越过可见主体（12..32）4.67。修法：固定标签 `padding-inline: 0` + `justify-content: center`，图标落 14..30；标题按钮压成 0 宽但**留在流里**（固定标签唯一的键盘焦点目标）；保持活跃圆点改挂图标右下角。判据是 `getBoundingClientRect` 的几何，冒烟 `tab-ops` 里也钉了一条 |
| 标签页 favicon 在刷新/站内换页后丢失（7k7k） | [7k7k 标签图标报告](reports/2026-12-07-7k7k-tab-favicon-lost.md) | **已修复（2026-12-07）** | 不是"多轮改动改坏了"：外壳在 `did-navigate` 清空图标以免"上一页图标跟着跑"，而内核把 `page-favicon-updated` 按 WebContents 上的 `last_favicon_urls_` **去重且不随文档重置**——同一标签里图标 URL 没变（刷新/同站点换页/前进后退）就再也不发，清掉永久补不回。7k7k 全站无 `<link rel=icon>`、只靠默认 `/favicon.ico`，因此必中。修法：清空处补一次 `<origin>/favicon.ico` 兜底（独立表 `originFallbacks`，不读站点级缓存）；反向验证过——摘掉接线后新用例必红 |
| 内核演进策略 | [ADR-0006](adr/0006-kernel-baseline-e45-156.md) · [移植系列](reports/port/README.md) | **现行** | PPAPI Flash 已抽为独立抽象层，跟进新版时按需适配 API 与行为差异。138 → 150 的[早期可行性评估](specs/2026-11-15-forward-version-feasibility.md)留作历史 |
| Electron 45.5 → 45.6 | [运行时与升级状态](kernel/README.md#0-当前运行时唯一权威数值) | **已切换** | 自编译运行时和应用的 npm Electron 依赖均已切换到 45.6.1 |
| 上游 API 原文 | [`api/web-contents.md`](api/README.md) | 参考 | Electron `webContents` 原文快照；判断「这个 API 在哪一版有、签名是什么」先查这里，再回代码核对 |
| 技术栈 | [ADR-0002](adr/0002-next-stack-baseline.md) + [ADR-0003](adr/0003-kernel-baseline-e39-142.md) + [**ADR-0006**](adr/0006-kernel-baseline-e45-156.md) + [技术栈讨论稿](discussions/2026-11-21-bfb-next-tech-stack.md) | **现行** | ADR-0002 §2 已由 ADR-0003 推翻；**ADR-0003 的内核基线又由 ADR-0006 取代**（E39/142 → E45/156） |
| 测试与跑法 | [app/README.md](../app/README.md#跑测试先设环境变量再选范围) | **现行** | 环境变量、选范围、新用例要登记的两处、失败先看什么 |
| 实测结果 | [`reports/`](reports) + [`evidence/`](evidence) | 证据 | 只增不改 |
| 补丁取舍 | [现行补丁与历史谱系](kernel/README.md) · [迁移报告 §4](reports/2026-12-05-kernel-migration-156.md#4-142-谱系补丁的处置) | **现行** | 已随上游提供、A/B 判定可去掉、改由 156 版替代及 PPAPI 重新移植的补丁，分别按迁移记录查证 |
| 文档规则 | 本文 | **现行** | — |

## 3. 冲突登记

冲突只登记、不在此页裁决；处置时机写在条目里。

| # | 冲突 | 当前口径 | 处置时机 |
| --- | --- | --- | --- |
| **C1** | 定位：Flash 浏览器 vs 通用 Agent-native 浏览器 | **已处置（2026-11-24）**：通用 Agent-native 浏览器 + 自动化增强；Flash 为差异能力 | 新 SSOT §2 |
| **C2** | Agent 边界：旧 §5 vs 旧 §F | **已处置（2026-11-24）**：两者均被新 SSOT 替代 | 新 SSOT §13–§15 |
| **C3** | SDK：裸 OpenAI-compatible 协议 vs `ai` SDK | Adapter 边界已定，具体首个实现仍按依赖审计裁决 | 实现 A5 前审计 |
| **C4** | 工具面四层 vs 第五层 | **已处置（2026-11-24）**：改为 Browser/Shell、Page、Perception、Automation、Workflow 五层能力面 | 新 SSOT §4 |
| **C5** | 旧 F9 通用最小集 vs M2 范围 | **已处置（2026-11-24）**：旧 F9 已归档；M2 范围以 kickoff M2 记录为准，A1 作为浏览器底座纳入 M2 | 新 SSOT §18 + M2 记录 |
| **C6** | 编号：边界文档曾提「F9 反需求清单」，但 F9 已被定位提案占用 | 反需求清单顺延 **F10**（F9 尾注已写明） | 已在 F9 注明，无需再裁决 |
| **C7** | ADR-0002 §2 内核基线（E37/138）已被实测推翻为 E39/142 | **已处置（2026-11-23）**：新增 [ADR-0003](adr/0003-kernel-baseline-e39-142.md) 收口；ADR-0002 正文按「不改旧文」原则保留 | 完成 |
| **C8** | DevTools 白边：曾判为「绘制层」问题（`docs/kernel/README.md` 旧文、`2026-11-28` 早先报告） vs 真因「页面被横向滚走」 | **已处置（2026-11-28）**：判据改成 `window.scrollX`，修法落成内核 0012；旧判断在 [ADR-0005 §后果](adr/0005-devtools-right-dock-kernel-patch.md) 与 [kernel/README §0010](kernel/README.md) 就地留档 | 完成 |
| **C9** | 白边回归门禁：按像素判的 `devtools-white-edge.test.cjs` vs 按 `scrollX` 判的 `devtools-dock-scroll.test.cjs` | **已处置（2026-11-28）**：前者已删除（像素判据在官方 Electron 上也误判），现行门禁是后者 | 完成 |
| **C10** | 版本可行性旧结论：specs/2026-11-15-forward-version-feasibility.md 判「144+ 不建议，2–3 个月」 vs 2026-11-30 spike 实测「移植 2–2.8 周，ppapi 源码 0 处需重写」 | **已处置（2026-11-30）**：旧结论基于**静态推断**（未见 ipc_sender.h/ipc_channel_handle.h 的真实存亡细节），新结论基于**实测**（编译 242 TU + 符号仲裁 + 链接）。旧文保留作历史；现行口径看 [移植可行性结论](reports/port/2026-11-30-ppapi-port-feasibility-verdict.md) | 已在旧文顶部加注
| **C11** | 判定「补丁是否已在上游」的方法：`git apply --check` / `-R --check` 的退出码 vs 在文件里 grep 修复本体 | **已处置（2026-11-30）**：退出码不可用。正向 1 + 反向 0 ⇒ 已应用（0004 实例）；但**反向 1 不能反证未应用**（0003 实例，上游带注释差异）。`--3way` 报 cleanly 也可能重复插入（0007 实例：`Clone` 变 2 份）。唯一充分判据 = grep 到修复本体 + cleanly 后复查符号出现次数 | 已写入 [Electron 层补丁面 §0/§3](reports/port/2026-11-30-electron-layer-patch-surface.md) |
| **C12** | 0008（无边框缩放带 DPI）是否需要移植 | **已处置**：stock Electron 45.5.0 在 150% 缩放下四边可抓 5–7 px，达到判据 | [A/B 报告](reports/2026-12-04-patch-0008-resize-band-ab.md) |
| **C13** | 内核口径：产品文档写「当前内核 E39.8.10 / Chromium 142.0.7444.265」，而 156 / Electron 45 已能进游戏 | **已处置（2026-12-05）：156 已成为默认内核**。非 DCHECK 性能验收已通过（`out/Rel` 比 dcheck 版快 3.56×，见 [156 构建配置](reports/2026-12-05-156-build-config.md)）；`kernel/README.md` §0、`runtime-manifest.json`、`app/.runtime/win-x64` 三处已同步切换，记录见 [内核迁移报告](reports/2026-12-05-kernel-migration-156.md)。**唯一权威数值看 kernel §0** | [ADR-0006](adr/0006-kernel-baseline-e45-156.md) 已接受；142 实测报告原位保留 |
| **C14** | 156 的四篇移植报告在 `port-archive` 与 `docs/reports/port/` **各存一份** | **已处置（2026-12-04）：两份都留，但关系可校验**。编辑源是 `port-archive`；镜像顶部有 `<!-- mirror-sync -->` 说明块，校验时被剥掉后正文必须逐字节相同（`docs/scripts/check-mirrors.ps1`，当前 5/5 OK）。理由见 [移植系列索引 §3](reports/port/README.md) | 完成 |

## 4. 状态词表

| 标记 | 含义 | 生效方式 |
| --- | --- | --- |
| 【已定】 | 已裁决，可据以实施 | 需新裁决才能改 |
| 【待审计】 | 提案已收、审计未过 | 审计后改 |
| 【冻结至 M3】 | 明确推迟 | M3 立项时处理 |
| 【待决】/【待定】 | 未裁决 | 进讨论 |
| 【事实】 | 有代码或实测依据 | 保留 |
| 【推断】 | AI 观点 | 需实测替换 |
| 【待核】 | 未核实 | 补证据 |

ADR 状态：**已接受** / **部分收口** / **提案**；被推翻时新增 ADR，不改旧正文。

## 5. 新增与编号规则

1. 新议题先进 `discussions/`，文件名用 `YYYY-MM-DD-` 前缀。
2. 裁决后回填权威文档；讨论稿只留过程，不再追加结论。
3. Agent/自动化新结论直接维护 [`agent-automation-architecture.md`](agent-automation-architecture.md)，不再向旧 F 区追加；ADR 三位数递增。
4. 任何「推翻既有结论」的改动：新增文档 + 在旧文档头部标注，**不删旧文**。**真的失效**时按 [归档规则](archive/README.md) 迁进 `archive/`（`git mv` + 修正相对链接 + 补归档表 + 改所有指向）。
5. 设计稿与截图进 `design/`、`evidence/`，Markdown 内用相对路径引用。
6. 修复类报告收尾时自己写清**状态词**（已修复 / 已交付 / 已实施 / 已归档），并挂上门禁用例路径；没有状态词的报告按「过程记录」处理。
7. **分类放**：移植/升级类报告进 `reports/port/`；产品功能与缺陷报告留 `reports/` 根目录。上游原文进 `api/`（文档）或 `kernel/upstream/`（补丁），正文不改。
8. **动过路径就校验**：任何移动/重命名/新增链接之后跑 `pwsh -File docs/scripts/check-links.ps1`，断链必须为 **0**（`docs/api/` 豁免，见 [说明](api/README.md)）。跨仓库镜像改动跑 `pwsh -File docs/scripts/check-mirrors.ps1`，必须 5/5 OK。
9. **镜像不要手改单侧**：`port-archive` 与本仓库重复的文档，先改 `port-archive` 原件再整段同步；两侧正文必须逐字节相同。

## 6. 文档层待办

- [x] **Agent/自动化 SSOT 收敛**（2026-11-24）：新增专项权威文档，归档旧 §1/§5/F0–F10。
- [x] **C2 旧分层**（2026-11-23，已被 2026-11-24 新 SSOT 取代）。
- [x] **C5 对齐**（2026-11-23）：F9 第七节加与提案 §6 M2 的对齐说明。
- [x] **C7 收口**（2026-11-23）：新增 [ADR-0003](adr/0003-kernel-baseline-e39-142.md)。
- [x] **阶段体系同步**（2026-11-24）：M0–M3 保持唯一里程碑；A0–A6 改为跨阶段工作流。
- [x] **Agent 交互形态与指代产出者**（2026-11-26）：SSOT §6.5 / §14.4 回填。
- [x] **根 `README.md` 指向本页**（2026-11-23）。
- [x] **C8/C9 DevTools 白边判据纠正**（2026-11-28）：判据改 `scrollX`，门禁换 `devtools-dock-scroll`。
- [x] **建立归档区（2026-11-29）**：新增 [`archive/`](archive/README.md) 与判据，迁出 7 篇严重过时文档（138/140 基线移植手册与实验、迁移前评估、浮层提问稿、字体过程稿）；全仓断链从 15 条修到 0。
- [x] **`kernel/README.md` 置顶「当前运行时」**（2026-11-29）：SHA/tag 只有一处权威数值，正文历史 SHA 保留追溯。
- [x] **移植系列收拢 + 上游基线入仓**（2026-12-04）：33 篇 142→156/v45 报告收进 [`reports/port/`](reports/port/README.md)；Electron 45.5.0 上游基线 9 个文件进 [`kernel/electron-layer/`](kernel/electron-layer/README.md)（原来是仓库根目录一个游离的 `shell/`）。
- [x] **文档校验脚本入仓**（2026-12-04）：[`check-links.ps1`](scripts/check-links.ps1)（841 条相对链接 0 断）+ [`check-mirrors.ps1`](scripts/check-mirrors.ps1)（5 对跨仓库镜像正文一致）。
- [x] **上游 API 快照入 `api/`**（2026-12-04）：`webContents` 原文 + 豁免规则说明。
- [x] **156 切换为默认内核**（2026-12-05）：§0 / `runtime-manifest.json` / `app/.runtime/win-x64` 三处已改，见 [迁移报告](reports/2026-12-05-kernel-migration-156.md)。
  - [x] **补齐迁移决策与入口**：ADR-0006 已入库，根 README、应用 README、开发指南和许可说明已对齐 156。
- [x] **扩展 API 系列与脚本平台结项回填**（2026-12-11）：根 README、本页、[`kickoff/README`](kickoff/README.md)、[M3 立项记录](kickoff/m3-specialized-capabilities.md)的状态行与回填位已从「正在准备 Userscript 平台」改为「A2 与脚本平台均已验收、A3 待立项」。
- [x] **运行时账目回填**（2026-12-11）：`0031-156` / `0032-156` 补进 `runtime-manifest.json` 的 `kernel.patches`（21 → 23，修掉 `kernel-manifest-check` 的红）；[`kernel/README.md` §0](kernel/README.md#0-当前运行时唯一权威数值)的大小改为实测 279,448,064 B、补丁范围改到 0032、tag 与清单逐字对齐；[验收报告](reports/2026-12-10-extension-apis-acceptance.md)按「只增不改」追加了修正节。
- [ ] **`app/README.md` 拆分**：它同时承担目录说明、测试规范、启动命令、增量范围、打包约定与 BYOP 六件事，已 230+ 行；等 M2 收尾后按主题拆成 `app/docs/`。

**结论类未决项不在本页处理。** 冲突登记中的待决项为 C3 的具体 Adapter 依赖选择，需在实现 A5 前完成依赖与许可审计。

## 7. 文件索引

### 7.1 现行合同与阶段

| 文件 | 用途 |
| --- | --- |
| [`agent-automation-architecture.md`](agent-automation-architecture.md) | **现行权威**：产品定位、Agent、自动化、CDP、感知、身份、权限与交付顺序 |
| [`kickoff/README.md`](kickoff/README.md) · [`m0`](kickoff/m0-reproducible-runtime.md) · [`m1`](kickoff/m1-browser-slice.md) · [`m2-beta.md`](kickoff/m2-beta.md) · [`m3`](kickoff/m3-specialized-capabilities.md) | 阶段索引与 M2 实施/验收记录 |
| [`kickoff/a3-page-map.md`](kickoff/a3-page-map.md) | **A3 立项文档（未验收）**：范围、十条硬规则、CDP 复用清单、Page Map v1 口径、坐标平面、执行与回执、验收、开工前待确认 |
| [`kickoff/a3-cdp-session-contract.md`](kickoff/a3-cdp-session-contract.md) | **A3 ↔ A2 hub 接口契约（提案）**：`acquireDomain` / `send` / `withVisualLock` 三个增量方法、域引用计数规则、7 组测试 |
| [`discussions/2026-12-12-automation-consumer-and-interop-gaps.md`](discussions/2026-12-12-automation-consumer-and-interop-gaps.md) | **自动化设计的两处缺口（讨论稿）**：A3 产物零动作消费者的事实与根因；用户脚本与自动化互通的实测隔阂、知识共享 vs 能力共享、provider 共享平台形态 |
| [`kickoff/a4-deterministic-automation.md`](kickoff/a4-deterministic-automation.md) | **A4 立项稿（待批）**：目的、范围、四刀实施顺序（每刀带端到端证据）、能力清单分层、六个生死点、退出条件（含"消费证据"条款） |
| [`reports/2026-12-11-a3-page-map-assessment.md`](reports/2026-12-11-a3-page-map-assessment.md) | **A3 技术评估与实测报告**：CDP 八项能力实证、T1/T2 成本数据、外部调研与六次自我推翻的留痕 |
| [`reports/2026-12-12-a3-acceptance.md`](reports/2026-12-12-a3-acceptance.md) | **A3 观察链路验收记录**：交付清单、验收证据（单元 971 / smoke 45 文件 0 失败）、明确未做项、8 次测量教训 |
| [`reports/2026-12-12-a3-remaining-exit-prompts.md`](reports/2026-12-12-a3-remaining-exit-prompts.md) | **A3 剩余退出条件交接提示词（7 项）**：地址重查、坐标域类型化、两空间往返、失效码矩阵、closed shadow root、Canvas/Flash、换内核回归；含共享前言与硬约束 |
| [`kickoff/p-series-password.md`](kickoff/p-series-password.md) | **P 系列立项（待批）**：密码自动捕获与填充。P1 捕获/填充 → P2 保险库 → P3 门禁；不占 CDP、不依赖 M3，老站点支持为硬需求 |
| [`kickoff/dev-environment.md`](kickoff/dev-environment.md) | 换机器 / 新成员：运行时获取与校验、重建内核的慢路径、已知坑 |

### 7.2 决策（ADR）

| 文件 | 结论 |
| --- | --- |
| [`adr/0001-next-branch-strategy.md`](adr/0001-next-branch-strategy.md) | 独立 `next` 分支策略（已接受） |
| [`adr/0002-next-stack-baseline.md`](adr/0002-next-stack-baseline.md) | 技术栈基线（部分收口，§2 已被推翻） |
| [`adr/0003-kernel-baseline-e39-142.md`](adr/0003-kernel-baseline-e39-142.md) | 内核基线更正为 E39 / Chromium 142（推翻 ADR-0002 §2）；**其基线部分已由 ADR-0006 取代** |
| [`adr/0006-kernel-baseline-e45-156.md`](adr/0006-kernel-baseline-e45-156.md) | **内核基线切换为 E45 / Chromium 156**（取代 ADR-0003 的基线部分；`dxil.dll` 移除理由） |
| [`adr/0004-liveness-over-memory-reclaim.md`](adr/0004-liveness-over-memory-reclaim.md) | 休眠/回收优先级：游戏连续性 > 自动化可重复性 > 内存回收 |
| [`adr/0005-devtools-right-dock-kernel-patch.md`](adr/0005-devtools-right-dock-kernel-patch.md) | DevTools 右侧停靠走内核补丁；为什么不用浮窗；白边误判的留档 |

### 7.3 内核

| 文件 | 用途 |
| --- | --- |
| [`kernel/README.md`](kernel/README.md) | **现行运行时数值（§0）** + 156 的两份 DevTools 补丁、构建与验证，以及 §9 的 142 谱系 |
| [`kernel/patch-candidates.md`](kernel/patch-candidates.md) | 未采用补丁登记册（含「何时再看」）；窗口/视图/生命周期问题先查这里 |
| [`kernel/2026-11-25-e39-backport-plan.md`](kernel/2026-11-25-e39-backport-plan.md) · [`kernel/upstream/`](kernel/upstream/README.md) | E39 回拣排期与上游原文归档（18 条） |
| [`kernel/electron-layer/`](kernel/electron-layer/README.md) | **Electron 层上游基线**（stock 45.5.0 的 9 个 shell 文件）：判「补丁是不是上游已有」的 A/B 素材 |

### 7.4 讨论与评估

| 文件 | 用途 |
| --- | --- |
| [`discussions/2026-11-22-bfb-next-architecture.md`](discussions/2026-11-22-bfb-next-architecture.md) | **部分现行**：内核与发布、外壳/标签/隔离、数据模块；§1/§5 已归档 |
| [`discussions/2026-11-22-bfb-next-architecture-audit.md`](discussions/2026-11-22-bfb-next-architecture-audit.md) | 对 11-21 讨论稿 A–F 议题的审计判定 |
| [`discussions/2026-11-21-bfb-next-architecture.md`](discussions/2026-11-21-bfb-next-architecture.md) | 议题讨论与裁决存档；§F0–§F10 已归档 |
| [`discussions/2026-11-21-bfb-next-tech-stack.md`](discussions/2026-11-21-bfb-next-tech-stack.md) | 第一轮技术栈选型讨论（§7.5/§7.6 已定） |
| [`discussions/2026-11-23-bfb-next-agent-boundary.md`](discussions/2026-11-23-bfb-next-agent-boundary.md) | 已吸收的反需求与放权边界历史记录 |
| [`discussions/2026-11-24-agent-automation-design-clarification.md`](discussions/2026-11-24-agent-automation-design-clarification.md) | 新 Agent/自动化架构的讨论与设计依据 |
| [`discussions/2026-11-24-agent-browser-community-research.md`](discussions/2026-11-24-agent-browser-community-research.md) | 社区项目与 CDP/Page Map 参考调研 |
| [`discussions/2026-11-25-agent-architecture-audit.md`](discussions/2026-11-25-agent-architecture-audit.md) | 对 SSOT 的审计（**已裁决并回填**） |
| [`discussions/2026-11-26-agent-interaction-deixis.md`](discussions/2026-11-26-agent-interaction-deixis.md) | 人机协作交互合同（**已裁决并回填**）：指代优先、锁定框、冻结帧 |
| [`discussions/2026-11-24-new-tab-page-alignment.md`](discussions/2026-11-24-new-tab-page-alignment.md) | 新标签页对齐 Chromium：源码依据、差距清单、行为合同（**已交付**） |
| [`discussions/2026-11-25-overlay-shared-process-demo.md`](discussions/2026-11-25-overlay-shared-process-demo.md) | **现行**：飞窗共用外壳渲染进程与预热策略的实测与结论 |
| [`discussions/2026-11-25-overlay-shared-process-review.md`](discussions/2026-11-25-overlay-shared-process-review.md) | 上述方案的外部评审（已落地） |
| [`discussions/2026-11-25-electron-patch-backport-audit.md`](discussions/2026-11-25-electron-patch-backport-audit.md) | 上游 Electron 修复回拣的 A/B/C/D 分级 |
| [`discussions/2026-11-25-hard-problems-solution-paths.md`](discussions/2026-11-25-hard-problems-solution-paths.md) | 七条难题对着 142 源码的逐条核对 |
| [`discussions/2026-11-26-next-to-legacy-design-feedback.md`](discussions/2026-11-26-next-to-legacy-design-feedback.md) | 反向移植：14 项可搬回老项目的设计 + 7 项不适用 |
| [`discussions/2026-12-06-password-capture-route.md`](discussions/2026-12-06-password-capture-route.md) | 密码自动捕获/填充的路线调研：老项目八条 JS 策略的成因、`WebAutofillClient` 在内核里空转的实测、三条路线对比（**改内核已裁决**，实现等 M2 收口） |
| [`specs/2026-11-15-forward-version-feasibility.md`](specs/2026-11-15-forward-version-feasibility.md) | 版本梯度可行性（138 → 150），§1.7 结论未变 |

### 7.5 报告（`reports/` 48 篇 + [`reports/port/`](reports/port/README.md) 34 篇）

`reports/` 根目录只放**产品功能与缺陷**报告；142→156 / v45 的移植与构建工作线整体在
[`reports/port/`](reports/port/README.md)，其内部再分「可行性 / spike / 构建前置 / 补丁面 / 落地」五组。

| 主题 | 报告 |
| --- | --- |
| 内核构建与出帧 | [140 构建打通](reports/2026-11-20-142-build-bringup.md) · [142 Flash 出帧](reports/2026-11-21-142-flash-runtime.md) |
| **移植系列（142→156 / v45，34 篇）** | **入口 →** [`reports/port/README.md`](reports/port/README.md)：可行性结论 · 159 spike 过程 16 篇 · 构建前置 9 篇 · Electron 层补丁面 3 篇 · **156 进游戏记录 4 篇** · 迁移后能力复核 1 篇 |
| M1 外壳 | [外壳、双标签与 PPAPI 样本](reports/2026-11-22-m1-shell-increment.md) |
| 设置与叠加层 | [设置存储](reports/2026-11-23-m2-settings-storage.md) · [设置页](reports/2026-11-23-m2-settings-page.md) · [齿轮快捷设置](reports/2026-11-23-m2-quick-settings.md) · [飞窗合并单视图](reports/2026-11-24-overlay-single-view.md) |
| 收藏夹 | [存储层 v3](reports/2026-11-26-bookmarks-store.md) · [横条](reports/2026-11-26-bookmark-bar.md) · [`bao://favorites` 管理页](reports/2026-11-27-favorites-page.md) · [尺寸对齐与 favicon](reports/2026-11-26-chrome-metrics-favicon.md) |
| 历史记录 | [schema v4/v5、Edge 风格飞窗与 `bao://history`](reports/2026-11-29-history.md) |
| 生命周期 | [后台标签休眠](reports/2026-11-24-tab-discard.md) · [活动租约](reports/2026-11-24-activity-lease.md) · [会话恢复](reports/2026-11-24-session-restore.md) · [崩溃恢复气泡](reports/2026-11-26-session-bubble.md) |
| 能力底座（A1） | [合同与纯校验层](reports/2026-11-26-capability-contract.md) · [标签身份账本](reports/2026-11-26-tab-registry-wiring.md) · [统一入口接线](reports/2026-11-26-capability-service.md) · [退出条件核对](reports/2026-11-26-a1-exit-review.md) · [窗口控制器判据纯化](reports/2026-11-26-window-extraction.md) |
| 内核回拣与影响面 | [batch1](reports/2026-11-25-e39-backport-batch1.md) · [batch2](reports/2026-11-25-e39-backport-batch2.md) · [batch3](reports/2026-11-25-e39-backport-batch3.md) · [batch4](reports/2026-11-25-e39-backport-batch4.md) · [影响面](reports/2026-11-25-backport-impact.md) |
| 缺陷修复（**已修复**） | [最小化还原白屏](reports/2026-11-27-host-restore-white-screen.md) · [引擎切换手感](reports/2026-11-27-engine-switch-feedback.md) · [拖出跟随窗口四缺陷](reports/2026-11-28-tearoff-follow-window.md) · [F12 唤不出 DevTools](reports/2026-11-28-devtools-f12.md) · [DevTools 持久化](reports/2026-11-28-devtools-persistence.md) · [标签关闭按钮常驻](reports/2026-11-28-tab-close-always.md) |
| DevTools 交接 | [交接单](reports/2026-11-28-devtools-handoff.md) · [上游 issue 草稿 #56086](reports/electron-issue-dock-scroll/ISSUE-DRAFT.md) |
| **同行调研（补丁合理性）** | [**裁决：我们是不是"实现方法太笨"**](reports/2026-12-02-peer-survey-verdict.md) · [**问题与解决方案**](reports/2026-12-02-kernel-patch-problems-and-fixes.md) · [**老项目架构对照（补丁的源头）**](reports/2026-12-02-legacy-architecture-comparison.md) · 证据 4 篇见 [`evidence/peer-survey/`](evidence/peer-survey)（[min](evidence/peer-survey/min-browser.md) · [wexond 等 4 个](evidence/peer-survey/wexond-and-others.md) · [WCO 现场](evidence/peer-survey/wco-field-survey.md) · [DevTools 自托管](evidence/peer-survey/devtools-hosting.md)） |
| Flash 与引擎 | [自动发现](reports/2026-11-24-flash-auto-discovery.md) · [中文文本渲染根因（142）](reports/2026-11-27-flash-font-rendering.md) · [**156 上是否随升级带过来**](reports/port/2026-12-06-156-flash-font-carryover.md) |
| 观测与测试 | [启动心跳](reports/2026-11-26-startup-heartbeat.md) · [冒烟 flake（第一轮）](reports/2026-11-25-smoke-flake.md) · [**全量并发抖动：根因与修复**](reports/2026-12-07-smoke-concurrency-flake.md)（**S1 已修复**：叠加层高度慢收敛→点击落空→面板被误关；**残余未治**：启动期抖动） · [前台冒烟](reports/2026-11-25-foreground-smoke.md) · [测试提速](reports/2026-11-24-test-runtime-optimization.md) |
| 审计 | [审计复核与修复](reports/2026-11-28-audit-verification.md) |
| 密码（探针） | [内核 autofill 信号探针的实证结果](reports/2026-12-06-autofill-signal-probe.md)（**PROBE ONLY**，六回调 6/6 全部实证；探针已从内核树撤回） |
| 密码（P1-a） | [内核 autofill 事件上行](reports/2026-12-06-p1a-autofill-uplink.md)（**已交付**：mojom 上行通道 + 通道验收 + datalist 回归；内核补丁 0013 已进交付运行时） |
| 密码（P1-b） | [应用层捕获服务](reports/2026-12-06-p1b-password-capture.md)（**已交付**：纯逻辑 24 单测 + 模块级探针 5/5 + **真实应用集成 7/7**；去重 UI 与持久化属 P1-c/P2） |
| 密码（P1-c） | [密码填充](reports/2026-12-06-p1c-password-fill.md)（**已交付**：33 单测 + 填充验收 **11/11**；暂不接应用运行——当前无凭据来源，接线在 P2） |
| 密码（P1-c 补漏） | [iframe 与 Shadow DOM 覆盖](reports/2026-12-06-p1c-iframe-shadow.md)（**已交付**：跨源 iframe 靠 `WebFrameMain` 逐帧执行 + Shadow DOM 深度穿透，**8/8**；主框架回归 11/11） |
| 密码（P1-d） | [JSONP / URL 形态捕获](reports/2026-12-06-p1d-password-jsonp.md)（**已交付**：老站点唯一通道，**5/5**；主通道用 `PerformanceObserver` 只读旁路，不劫持 `window.fetch`） |
| 密码（P2） | [密码保险库](reports/2026-12-07-p2-password-vault.md)（**已交付**：safeStorage + AES-GCM，schema v13；单测 58 + 真 safeStorage 探针 **14/14**；保存 UI 未做） |
| 密码（P2-UI） | [密码设置分区](reports/2026-12-07-p2ui-password-settings.md)（**已交付**：启用即显式同意 + 条目管理，单测 15 + 探针 **11/11**；保存气泡待弹窗线落地） |
| 密码（P2-UI 保存） | [保存密码提示](reports/2026-12-07-p2ui-save-prompt.md)（**已交付**：捕获→气泡→确认→入保险库闭环，单测 25 + 探针 **10/10**；明文不进 BrowserState） |
| 密码（P2-UI 填充） | [自动填充接线](reports/2026-12-07-p2ui-autofill-wiring.md)（**已交付**：保存后重新打开站点自动填入，单测 18 + 探针 **5/5**；绝不自动提交、不跨 host） |
| 密码（P3） | [查看门禁](reports/2026-12-07-p3-view-gate.md)（**已交付 C 档**：PBKDF2 250k + 5 次锁 30 分 + 无会话豁免，单测 48 + 探针 **13/13**；A 档未做，理由见报告 §6） |
| 密码（缺陷修复） | [真实登录捕获不到](reports/2026-12-07-fix-capture-submit-signal.md)（**已修复**：真实点击登录不产生内核提交信号，补页面侧三路观察，回归 **5/5**） |
| 密码（4399 填充） | [4399 自动填充不生效](reports/2026-12-08-fix-4399-autofill.md)（**已修复**：跨子域取凭据 + 账号框有值不再整体放弃；用户实测填充生效） |
| 密码（A 档验证） | [Windows Hello 原生插件可行性](reports/2026-12-08-native-view-gate-feasibility.md)（**已验可行**：Node-API 在自编译内核里可用，`checkAvailability` 返回 Available，**6/6**；接线与打包未做） |
| 密码（A 档打包） | [原生插件进产物](reports/2026-12-08-native-view-gate-packaging.md)（**已解决**：`asarUnpack` + 静态 CRT 零运行时依赖 + pack 守卫；成品验收 **6/6**） |
| 密码（A 档接线） | [Windows Hello 成为默认验证](reports/2026-12-08-a-tier-hello-wiring.md)（**已交付**：真机弹 Hello、输 PIN 通过；单测 +32、门禁探针 **14/14**、成品 **6/6**） |
| 其他 | [新标签页对齐](reports/2026-11-24-newtab-alignment.md) · [新窗口形态](reports/2026-11-24-popup-vs-newtab.md) · [聚焦环调研](reports/2026-11-24-focus-ring-research.md) |

### 7.6 上游原文与工具

| 位置 | 内容 |
| --- | --- |
| [`api/`](api/README.md) | 上游 Electron API 原文快照（当前：`webContents`）。正文不改，链接按上游文档树书写，断链检查整体豁免 |
| [`kernel/electron-layer/`](kernel/electron-layer/README.md) | **stock Electron 45.5.0 的 9 个 shell 源文件**——判定「这份补丁上游是不是已经有了」的 A/B 基线；与 v156 树的 3 处差异已列表 |
| [`scripts/check-links.ps1`](scripts/check-links.ps1) | 全仓相对链接校验（跳过围栏代码块，豁免 `api/`）。当前 841 条 / 0 断 |
| [`scripts/check-mirrors.ps1`](scripts/check-mirrors.ps1) | 5 对跨仓库镜像的正文一致性校验（4 篇 156 移植 + 1 篇反哺老项目；剥掉同步说明块后比 SHA-256）。当前 5/5 OK |

### 7.7 证据、设计与其他

| 位置 | 内容 |
| --- | --- |
| [`evidence/`](evidence)（73 件） | 双引擎对照图、crossdomain 调查、帧自检结果、白边三视图、上游探针记录、输入注入探针 |
| [`design/`](design)（45 件） | 设置页 / 引擎面板 / 主题切换 / 收藏夹设计稿与渲染图 |
| [`blog/assets/`](blog/assets) | 对外文章配图 |
| [`archive/`](archive/README.md)（7 篇 + 索引） | 138/140 基线移植手册与实验、迁移前评估、浮层提问稿、字体过程稿 |

> **不在仓库里的东西**：`D:\electron-build-142`、`D:\electron-build-156` 是构建树（各约 50 GB、
> 130 万文件、**非 git 仓库**），根目录散落的 `build-*.log` / `*.ps1` / `*.py` 是构建与排障现场，
> 不是文档，**刻意不入库、也不整理**（移动会影响正在运行的编译脚本）。
> 需要长期留存的内容一律写进本目录。

---

*本页是文档规则页，不是结论页。结论以第 2 节的权威文档为准；发现新的冲突或重复，追加到第 3 节。*
