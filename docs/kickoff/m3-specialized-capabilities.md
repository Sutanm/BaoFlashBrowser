# M3 立项与验收：专项能力

**状态：M3 已立项。A2 CDP Hub 已验收（2026-12-08），Userscript（脚本）平台已验收（2026-12-10），A3 Page Map 与坐标已立项（2026-12-11）。A3 与 M3 待整体验收。**

M2 本机功能验收通过且 A1 达到退出条件后，可先立项 M3 的 A2。M2 剩余的独立复建与依赖校验须在 M3 整体验收前完成。可信签名、签名公开包验收和对外发布评审安排在项目开发完成后的正式发布阶段。历史范围包括后台出帧、视觉、脚本包、密码、扩展和下载增强。Agent/自动化的现行范围与依赖顺序见[权威架构 §18](../agent-automation-architecture.md#18-交付顺序)。

## A2 立项记录

| 项 | 内容 |
| --- | --- |
| 立项日期 | 2026-12-08 |
| 进入依据 | [M2 本机功能验收](m2-beta.md#5-收尾记录)和 [A1 退出核对](../reports/2026-11-26-a1-exit-review.md) |
| 初始验证基线 | 应用 `next` 提交 `132ba2e`，Windows x64 自编译 Electron 45.6.1 / Chromium 156.0.8078.129。验收时另行回填实际测试提交与运行时 SHA-256 |
| 本轮范围 | [架构 §8](../agent-automation-architecture.md#8-cdp-hub) 的 CDP Hub、一个确定性消费入口和一个验证探针 |
| 单独立项范围 | Userscript 平台、A3 Page Map 与坐标、A4 自动化运行时、A5 Agent Host、A6 工作流编译与视觉增强，以及其他专项能力 |

### A2 退出证据

| 验收项 | 所需证据 |
| --- | --- |
| 连接与 domain 所有权 | 同一个 `WebContents` 只有一个物理 debugger attachment。两个逻辑消费者并行时，响应与事件正确交付，共享 domain 在最后一个持有者释放后才关闭，有副作用的操作按约定仲裁 |
| 子 target | 在本地测试页验证 OOPIF 的自动附加、子会话路由和分离，并记录 worker 的发现及生命周期表现 |
| 失效与清理 | 在关闭、外部 detach、渲染进程崩溃、引擎切换和标签休眠场景中，旧会话及未完成请求可观察地失效，新绑定可建立新会话 |
| DevTools 共存 | 在目标自编译内核上记录 debugger、DevTools 和其他客户端的共存、抢占及恢复行为，给出 DOM 操作、截图、输入各自的 CDP 或原生接口选路依据 |
| 回归与回退 | 记录探针、定向回归命令及输出。日志仅记录状态和指标。接线出现回归时撤回 A2 的生产接线，以 A1 作为回退基线，复核既有浏览器功能 |

A2 按上表独立验收。A2 的 OOPIF、detach 与生命周期探针为 A3 提供基础证据。A3 在 Userscript 平台验收后按实测结果确定范围。M3 整体验收还须核对 M2 独立复建和依赖校验的回填证据。

### A2 首轮验证

2026-12-08 在自编译 Electron 45.6.1 / Chromium 156.0.8078.129 上验证了主进程 Hub 的只读帧树查询和 Page 事件订阅。两个逻辑会话共享一个物理连接。真实探针覆盖跨站 iframe、dedicated worker、外部 detach 后重新连接和引擎切换后的旧绑定失效。DevTools 右侧停靠时可与 Hub 共存，关闭后可重新连接。

主进程帧树读取入口通过 TabRegistry 和窗口控制器解析已提交的页面视图。浏览器内部页及无视图的标签无法打开会话。读取结果附带绑定和导航代际，查询期间切换文档会返回 `navigation-stale`。真实探针还覆盖后台休眠、唤醒、渲染进程退出、重新加载和关闭标签。休眠或崩溃使旧会话失效，重建后从新绑定读取原页面。

- `npm run typecheck` 通过，`npm run test:unit` 通过 783 条。CDP Hub 单测覆盖 Page domain 引用计数、子会话隔离、挂起请求失效、乱序响应配对和导航代际校验。
- `npm run smoke:file -- --only=cdp-hub --foreground` 通过三条。[冒烟用例](../../app/tests/smoke/cdp-hub.test.cjs)

### A2 接口选路

| 操作 | 接口与验证依据 |
| --- | --- |
| 帧树与跨站子帧 | 使用 Hub 的 `Page.getFrameTree` 与子会话路由，并以 TabRegistry 的绑定和导航代际校验结果。跨站 iframe 的帧树已在目标内核实测。本地输入探针里的固定 DOM 读写使用页面视图的原生 `executeJavaScript`。 |
| 页面视口截图 | 使用 Electron 的 `webContents.capturePage()`，通过窗口控制器解析已提交页面。真实探针验证图片尺寸、绑定代际和独立于 debugger attachment 的捕获。 |
| 普通键盘与原生 Flash 输入 | 使用 `webContents.sendInputEvent`。真实探针覆盖页面 ASCII 和中文输入、以及 PPAPI 插件内的键盘回环。 |
| IME 组合输入 | 使用 Hub 的 `commitIme` 在同一个独占操作内完成组合和提交。并发调用收到 `busy`，取消时待原生命令返回后清理未提交的组合态，导航变化后拒绝继续提交。 |
| Ruffle 画布焦点 | 保留本地测试探针对 CDP 指针事件的验证，键盘仍由原生接口发送。画布指针进入正式调用路径时需要单独定义权限和操作仲裁。 |

Hub 的操作仲裁覆盖接入 Hub 的逻辑会话。用户的原生输入和 DevTools 有各自的入口。

### A2 验收结论

2026-12-08，按 A2 立项范围验收通过。验证对象为应用 `132ba2e` 加本次 A2 工作区改动。测试使用 Windows x64 自编译 Electron 45.6.1 / Chromium 156.0.8078.129，内核 SHA-256 为 `611C619F24012C6C36E36F82A482593346BEFA136BD3C3A63311F69B43F6C139`。

- `npm run check` 通过类型、内核与运行时校验，786 条单测和 11 条存储测试通过，默认冒烟调度 43 个文件，0 失败。
- `npm run smoke:file -- --only=cdp-hub,input,plugin-input,ruffle-input --foreground` 通过 7 条，覆盖真实 OOPIF、worker、DevTools 共存、生命周期、视口截图、IME 仲裁和双引擎输入。
- A2 已满足 A3 的内核基础条件。按现行顺序，先完成 Userscript 平台专项，再立项 A3。M2 独立复建和依赖校验仍须在 M3 整体验收前完成。

## Userscript 平台准备

**状态：Userscript 最小交付已纳入正式 Windows x64 运行时，专项验收通过。** A3 按本专项的实测边界单独确定范围。

2026-12-08 在自编译 Electron 45.6.1 / Chromium 156.0.8078.129 的页面分区加载临时 MV3 扩展。扩展的 service worker 可响应消息。静态内容脚本在主帧和独立进程的跨站 iframe 中均于文档加载阶段运行，脚本的全局变量在页面主世界不可见。移除扩展并重新加载后，两个帧均没有再次执行内容脚本。此次探针的扩展页面与 service worker 均未暴露 `chrome.userScripts`，动态注册路径需要进一步验证。

复核方式是在 `app/` 下用自编译运行时执行 `node scripts/probe-userscript-platform.cjs`。探针使用临时配置和回环测试页。[探针源码](../../app/scripts/probe-userscript-platform.cjs)

### 实现路线评估

**优先验证 Violentmonkey MV3 与 Chromium 原生 `userScripts` 的接入。** 本地 156 源码包含 `UserScriptManager` 和动态脚本存储，Chromium 按扩展保存用户授权，默认关闭。当前探针中的 `userScripts` 为 `undefined`，需要先厘清 Electron 的授权入口与 API 暴露，再验证方法和消息通道。Chrome 138 起使用每扩展的用户脚本开关，关闭后 API 操作受限。[Chrome API 与授权说明](https://developer.chrome.com/docs/extensions/reference/api/userScripts) · [Electron 扩展支持](https://www.electronjs.org/docs/latest/api/extensions)

| 路线 | 评估依据与取舍 |
| --- | --- |
| Violentmonkey MV3 + 内核原生 `userScripts` | 优先跑通。让扩展负责脚本管理和 GM API，浏览器负责安装、分区、逐扩展授权与撤销。需要在 156 上证明动态注册、`USER_SCRIPT` 隔离、`onUserScriptMessage` 和重启恢复。候选固定为官方 `Violentmonkey-mv3-v2.50.0.zip`，记录版本和 SHA-256，正式集成前核对权限与随包许可。[候选发布资产](https://github.com/violentmonkey/violentmonkey/releases/expanded_assets/v2.50.0) |
| 自管平台 + Chromium 内容脚本 | 备选。现有探针已验证 `chrome.scripting.registerContentScripts` 可动态注册扩展随包的固定脚本文件，在主帧和跨站 iframe 的 `document_start` 执行，卸载后重载不再注入。这为自管调度提供依据。用户导入的脚本文本、GM 接口和授权持久化仍需各自设计与验证。 |
| 迁移旧版自研运行时 | 先用旧版元数据解析、规则匹配和样例作为对照。若走自管路线，再评估复用相应纯逻辑。旧运行时的 preload、权限 IPC 和沙箱依赖旧 WebView 与标签模型，在 Next 的 WebContentsView 下需要重新验收。 |

首轮只验证已固定来源的 MV3 候选和本地脚本。原生路线的通过条件是显式授权后可注册、更新、注销脚本，在主帧及跨站 iframe 按规则执行，脚本世界消息能到达对应 worker，重启后按配置恢复，撤销后停止后续注入。先用受控样例覆盖 `@match`、`@run-at`、`@noframes`、`GM_getValue` 与 `GM_setValue`。保留页面 sandbox、context isolation 和站点授权校验。扩展商店、Native Messaging 和高权限 GM 能力按实际兼容需求另行评估。

候选已通过本机 7890 代理下载到 `app/.tmp/Violentmonkey-mv3-v2.50.0.zip`。SHA-256 与发布页登记的 `72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c` 一致，压缩包完整性检查通过。Manifest 确认版本为 2.50.0、MV3，声明了 `userScripts` 和 `<all_urls>`，后台入口为 `sw.js`。v2.50.0 发布记录还包含 MCP 功能，首轮只验证用户脚本功能。[v2.50.0 发布说明](https://github.com/violentmonkey/violentmonkey/releases/tag/v2.50.0)

### Violentmonkey 实包验证

2026-12-08 使用 Electron 45.6.1 / Chromium 156.0.8078.129 两次加载未修改的官方 MV3 压缩包。临时页面配置只允许本地测试流量，探针通过扩展后台使用的 `GetData` 和 `ParseScript` 消息查询状态并尝试导入固定的本地脚本。[实包探针](../../app/scripts/probe-violentmonkey.cjs)

| 检查 | 结果 |
| --- | --- |
| 扩展加载与扩展页面 | 2.50.0 加载成功，扩展选项页打开，标题为 Violentmonkey。两次临时解包路径产生不同扩展 ID，正式集成需确保配置与授权使用稳定身份。 |
| 扩展 worker | Electron 列出 `sw.js`，脚本初始化抛出 `chrome.extension.isAllowedIncognitoAccess is not a function`。管理数据查询与脚本导入消息均超时。 |
| 其他 API 观察 | 选项页上 `chrome.userScripts` 与 `chrome.webNavigation.onCommitted` 均未暴露，`chrome.offscreen.createDocument` 可见。实包代码引用前两项，实际调用表现待验证。 |
| 本地执行 | 固定脚本的页面标记未出现，安装到执行的闭环未通过。 |

复核时使用 `ELECTRON_EXEC_PATH` 指向登记的自编译内核。以下三个模式均使用独立临时配置。诊断变体只改解包后的 worker 副本，保留压缩包哈希校验和本地测试流量限制。

| 复核命令 | 实测结果 |
| --- | --- |
| `node scripts/probe-violentmonkey.cjs official` | 官方原包在 `chrome.extension.isAllowedIncognitoAccess` 处中止。 |
| `node scripts/probe-violentmonkey.cjs regular-profile` | 临时副本在普通配置中将缺失的隐私模式访问查询处理为拒绝，worker 继续执行后停在 `chrome.windows.getAll`。 |
| `node scripts/probe-violentmonkey.cjs startup-check` | 临时副本还将平台识别时的可选窗口样本处理为空列表。随后出现 `chrome.notifications.onClicked`、`chrome.extension.isAllowedFileSchemeAccess` 和 `chrome.windows.onCreated` 缺口。导入仍超时，本地脚本标记未出现。 |

实包的启动适配涉及窗口、通知和文件访问查询。单独验证原生 `userScripts` 的授权、动态注册和跨帧执行，才能判断兼容层的实际范围。保留已验证的 `chrome.scripting` 自管路线，供比较最小脚本闭环的改动与维护成本。

### 原生 userScripts 授权对照

在同一临时配置中使用同一个本地 MV3 扩展 ID，对照默认、授权、重启和撤销四个阶段。探针只在浏览器退出后写入临时扩展的 Chromium 授权字段 `user_scripts_enabled`，并在每次运行后读回。样例目标为回环主帧和独立进程的跨站 iframe。[授权探针](../../app/scripts/probe-native-userscripts.cjs)

| 阶段 | 偏好回读 | Worker 中的 `chrome.userScripts` | 样例注入 |
| --- | --- | --- | --- |
| 默认 | 未设置 | `undefined` | 主帧、子帧均无标记 |
| 授权 | `true` | `undefined` | 未执行注册，主帧、子帧均无标记 |
| 重启 | `true` | `undefined` | 主帧、子帧均无标记 |
| 撤销 | `false` | `undefined` | 主帧、子帧均无标记 |

本机构建树的生成注册表包含原生 UserScripts 方法。Chromium 的 `userScripts` feature 还要求宿主登记委托可用性检查，由该检查读取当前扩展的授权状态。源码中可见 Chrome 登记了这项检查，应用登记的 Electron 基线未登记，符合授权已保存而 API 仍未暴露的实测结果。

复核方式是在 `app/` 用当前自编译运行时执行 `node scripts/probe-native-userscripts.cjs`。

### 0017 候选内核验证

0017 在 Electron 客户端登记 Chromium 自带的授权检查。Ninja 增量执行两个任务，编译 `electron_extensions_client.cc` 并链接 `electron.exe`。候选运行时保存在 `app/.tmp/userscript-0017-runtime/`，候选 EXE 的 SHA-256 为 `9B8845BD1DD7F6AE08D938222D4A8BA5C2DB5D523C6BEE0A7B769FFF70C8ABED`。[0017 补丁](../kernel/0017-156-userscript-authorization-check.patch)

| 阶段 | 候选结果 |
| --- | --- |
| 默认 | `chrome.userScripts` 为 `undefined`，主帧和跨站子帧均无注入。 |
| 授权 | 可注册脚本。主帧和独立进程的跨站 iframe 均在文档加载阶段执行。页面主世界不可见隔离世界的变量，两帧都收到 worker 回信。 |
| 重启 | 同一个扩展 ID 恢复此前注册的脚本，两个帧继续执行。 |
| 撤销 | `chrome.userScripts` 恢复为 `undefined`，重启后两帧均无注入。 |

候选通过 `node scripts/probe-native-userscripts.cjs --expect-native`。MV3 静态及动态内容脚本、卸载后的停止注入复核通过，`cdp-hub,flash` 前台定向冒烟 7 条通过。授权与撤销均通过关停后的临时配置验证。用户授权入口、运行时即时撤销及 Violentmonkey 实包的其他启动兼容问题仍待验证。0017 保留在应用运行时清单的待纳入列表中。

### 0018 运行中授权与撤销

0018 在 Electron 主进程的 `session.extensions` 提供 `setUserScriptsAllowed(extensionId, allowed)`，由 Chromium 的 `UserScriptManager` 保存逐扩展授权并通知当前渲染环境。未知扩展、组件扩展和临时分区被拒绝。授予权限要求扩展已具备 `userScripts` API 权限。浏览器仍按脚本声明和站点权限判断注入范围。[0018 补丁](../kernel/0018-156-userscript-session-consent.patch)

- 默认拒绝。向未知 ID、未声明权限的扩展或临时分区授权均返回 `false`。
- 同一浏览器进程内授权后，主帧和跨站 iframe 能注册、注入并收到 worker 的隔离世界消息。
- 同一进程内撤销后，既有 worker 仍可看到已绑定的 API 对象，但调用 `getScripts()` 被拒绝。随后访问的新文档中，主帧和跨站 iframe 均没有注入。已执行脚本在旧文档产生的修改仍由该文档生命周期管理。

候选增量编译两个 C++ 文件并链接一次。运行时位于 `app/.tmp/userscript-0018-runtime/`，EXE SHA-256 为 `9D7F4577ECD163D8CF270FC4364295D055BE018F895F5D70CF932164F063E80F`。运行中授权探针、0017 的四阶段重启探针以及静态和动态内容脚本探针均通过。启动、内部页和 CDP Hub 的后台定向回归共 11 条通过。候选未纳入应用运行时。[运行中授权探针](../../app/scripts/probe-live-userscript-consent.cjs)

### 应用中的扩展开关与工具栏入口

浏览器设置页新增「扩展」分区，首次启用时选择官方 Violentmonkey MV3 2.50.0 压缩包，由主进程校验 SHA-256 并安装到配置目录的固定路径。启用状态按配置记忆，停用会撤销脚本授权、卸载当前实例并关闭管理窗口。

启用后，工具栏显示发行包自带的 Violentmonkey 图标。点击后打开扩展自己的管理页，使用页面会话和沙箱。脚本管理与扩展设置由原始界面承载。设置分区仅提供启停。

0018 候选已验证同尺寸的错误压缩包会被拒绝，正确包可启用、显示图标、打开扩展管理页，再停用卸载。扩展管理页未暴露浏览器设置桥。应用登记的内核会显示扩展不可启用。Violentmonkey worker 的窗口、通知和文件访问查询兼容性仍待解决，因此管理页入口通过与脚本执行验收分开记录。[设置与工具栏探针](../../app/scripts/probe-violentmonkey-settings.cjs)

### 0019 扩展访问查询

0019 补齐 `chrome.extension.isAllowedIncognitoAccess()` 和 `isAllowedFileSchemeAccess()`。隐私模式查询由 Electron 的现有策略决定，文件查询读取 `loadExtension` 设置的当前扩展创建标志。两个方法只返回状态，保留加载时的权限和匹配规则。[0019 补丁](../kernel/0019-156-extension-access-queries.patch)

- 最小 MV3 扩展实测默认返回隐私模式 `false`、文件访问 `false`。仅在加载测试扩展时显式传入 `allowFileAccess: true`，文件访问查询返回 `true`。Promise 与回调两种调用方式都有覆盖。[访问查询探针](../../app/scripts/probe-extension-access-queries.cjs)
- 未修改的 Violentmonkey MV3 原包在两个查询上均得到 `false`。worker 越过此前的隐私模式错误，下一处阻塞为缺少 `chrome.windows.getAll`。管理数据查询和脚本导入仍超时。
- 运行中授权、工具栏图标、扩展管理页和停用卸载探针通过。

候选运行时位于 `app/.tmp/userscript-0019-runtime/`，EXE SHA-256 为 `5FEF5F10CCE88F3A4296F4760530402EA1467EE2B20C3846C4E1F3660D14A5F4`。应用登记的运行时继续使用原基线。

### 0020 浏览器窗口查询与创建事件

Next 在主窗口完成加载后，通过主进程登记它所属的页面会话。0020 的 `chrome.windows.getAll` 返回同一会话已登记的窗口及实际 ID、大小、位置、焦点和显示状态。首次登记会发送 `chrome.windows.onCreated`。扩展自己的管理窗口及未登记的内部窗口没有进入查询列表。首轮支持普通窗口查询，`populate: true` 会返回明确的未支持错误。[0020 补丁](../kernel/0020-156-extension-browser-windows.patch)

- 实测窗口 ID 与主进程一致，重复登记只产生一次事件，关闭后就从查询中移除。Promise 和回调调用均通过。[窗口查询探针](../../app/scripts/probe-extension-browser-windows.cjs)
- 未修改的 Violentmonkey 从 `chrome.windows.getAll` 继续走到了缺失的 `chrome.notifications.onClicked`。管理页数据查询与脚本导入仍超时。
- 运行中授权、设置启停、工具栏图标及扩展管理页探针复跑通过。

候选运行时位于 `app/.tmp/userscript-0020-runtime/`，EXE SHA-256 为 `E984B6918CF2E23667C6B41BCE541A634E644A5914774949B0321A3099D65455`。候选仍待纳入应用运行时。

### 0021 扩展原生通知

0021 注册了 MV3 的 `notifications` 权限。获得该权限的扩展可以通过 `chrome.notifications` 创建和清除 Windows 原生基础通知，并订阅点击和关闭事件。通知 ID 和事件按浏览器会话及扩展隔离，图标由扩展包内资源加载。[0021 补丁](../kernel/0021-156-extension-notifications.patch)

- 本机 WinRT 日志确认通知创建。探针通过了 Promise 和回调调用、同 ID 替换、自动生成 ID、清除事件、两个扩展之间的事件隔离和权限拒绝路径。本轮验证了 `onClicked` 的监听入口，尚未实点系统通知。[通知探针](../../app/scripts/probe-extension-notifications.cjs)
- 未修改的 Violentmonkey MV3 v2.50.0 已越过通知监听初始化。Worker 现在报 `webNavigation.onCommitted` 缺失及 `downloads` 权限未识别，管理页数据查询和脚本导入仍超时，本地页面未出现脚本标记。
- 浏览器窗口查询、扩展访问权限、运行中脚本授权，以及 Violentmonkey 启停、工具栏图标和管理页入口均通过回归。

候选运行时位于 `app/.tmp/userscript-0021-runtime/`，EXE SHA-256 为 `437816085EE695F6C38147E1F45515702B02B8FD172C5AAB5ACC7E9A7022150D`。候选仍待纳入应用运行时。

### 0022 扩展导航提交事件

0022 接入 `chrome.webNavigation.onCommitted`。扩展须具有导航 API 权限及目标 URL 的访问权限。事件覆盖普通会话内已提交的 HTTP、HTTPS 和文件文档导航，并使用 Chromium 的帧 ID、文档 ID 以及 URL 过滤器。[0022 补丁](../kernel/0022-156-extension-web-navigation.patch)

- 本机导航探针验证了主帧、子帧及文档关联，URL 过滤、同文档导航、会话隔离和权限限制均符合预期。0021 的通知探针通过回归。[导航探针](../../app/scripts/probe-extension-web-navigation.cjs)
- 官方 Violentmonkey MV3 v2.50.0 在授予用户脚本权限后越过导航监听初始化。其可选 `downloads` 权限查询被内核拒绝，管理页数据查询和脚本导入仍超时。
- 临时诊断副本仅将这次查询模拟为返回 `false`，管理页随即返回数据，脚本成功导入并在本地页面执行。样本记录的 `readyState` 为 `complete`，`document-start` 时机仍待验收。[实包与诊断探针](../../app/scripts/probe-violentmonkey.cjs)

候选运行时位于 `app/.tmp/userscript-0022-runtime/`，EXE SHA-256 为 `57DDAE6058020C402DAE9A5053A602D5448571256ABC1C8BFC231FCE771AABC2`。候选仍待纳入应用运行时。

### 0023 可选下载权限查询

0023 将 `downloads` 注册为内核可识别的内部权限名称。扩展查询该权限时会得到 `false`。必需和可选的清单声明均不会让它成为可授予权限，`chrome.downloads` 仍不可用。[0023 补丁](../kernel/0023-156-unsupported-downloads-permission-query.patch)

- 本机探针验证了必需和可选声明、混合权限查询和未识别权限的报错行为。设置启停、工具栏管理页、导航事件和运行中用户脚本授权均通过回归。[权限探针](../../app/scripts/probe-extension-downloads-permission.cjs)
- 未修改的 Violentmonkey MV3 v2.50.0 已能读取管理页数据、导入脚本并在本地页面执行。首次打开和刷新时，样本都在 `readyState=complete` 时执行，页面首段内联脚本均未看到样本标记。原生用户脚本探针在主帧和跨进程子帧均记录为 `loading`，接下来需要定位 Violentmonkey 的注入时机差异。[实包探针](../../app/scripts/probe-violentmonkey.cjs)

候选运行时位于 `app/.tmp/userscript-0023-runtime/`，EXE SHA-256 为 `52C46F20FD590259380B5A636D9444B557AB278D3BF7A837E1F6C86F3D1ACA59`。候选仍待纳入应用运行时。

### 0024 页面会话 Referer 与脚本注入时机

Electron 在页面会话存在应用级 `webRequest` 监听时会跳过扩展的请求代理。Ruffle broker 的全会话 Referer 监听因此也屏蔽了 Violentmonkey 备用注入依赖的请求事件。0024 为 `net.request` 接入单次请求的 `referrer` 选项。应用在支持该选项的内核上按跳裁剪并传入 Referer，在旧内核上沿用令牌校验和会话监听。[0024 补丁](../kernel/0024-156-net-request-referrer.patch)

- 官方 Violentmonkey MV3 v2.50.0 开启其备用注入选项后，本地样本在首次打开和刷新时均以 `loading` 状态运行，首段页面内联脚本已读到用户脚本标记。扩展默认注入设置下，样本仍在 `complete` 时执行。测试从扩展设置接口启用备用注入，应用安装时沿用扩展默认设置。[时机探针](../../app/scripts/probe-violentmonkey.cjs)
- 新旧路径的 Ruffle broker 冒烟测试均通过。跨源 SWF 请求只携带发起方 origin，私有 Referer 标记未到达资源服务器。候选内核还通过跨源子帧和页面 CORS 回归。[broker 冒烟测试](../../app/tests/smoke/engine-broker.test.cjs)

0024 的候选产物位于 `app/.tmp/userscript-0024-runtime/`，同一二进制随后纳入正式运行时。

### Userscript 专项验收（2026-12-09）

采用官方 Violentmonkey MV3 v2.50.0 与 Chromium 原生 `userScripts`。正式路径为 `app/.runtime/win-x64/electron.exe`，SHA-256 为 `F25B0E19DF35256F48371595E3AE0DCB3041D9466DED905D8421AAE189CA6D8C`。0017–0024 已登记为应用补丁。[运行时清单](../../app/scripts/runtime-manifest.json)

- 用户在「设置 → 扩展」选择本地官方 ZIP，经版本与哈希校验后启用。工具栏进入 Violentmonkey 自带管理页。测试通过真实设置开关安装和撤销扩展，并验证先拦截错误压缩包、浏览器重启恢复扩展、停用移除工具栏和管理页。[设置与工具栏验收](../../app/scripts/probe-violentmonkey-settings.cjs)
- 正式运行时通过脚本导入、单脚本启停、`@match`、`@noframes`、匹配子帧与排除子帧、跨进程 iframe、脚本世界隔离及 `GM_getValue`／`GM_setValue` 持久化验证。主动停止 Worker 后确认为已退出，唤醒后 GM 计数继续递增。完整退出浏览器再启动后计数仍可继续，撤销扩展后主帧与子帧均停止后续注入。[专项验收探针](../../app/scripts/verify-violentmonkey-platform.cjs)
- 需要在页面首段内联脚本前执行的样本使用 Violentmonkey 自带的备用注入模式。普通导航和刷新已验证该顺序。Worker 冷启动时存在回退到稍晚执行的可能，正式路径复验在主动停止 Worker 后观察到一次 `interactive` 才注入。应用保留扩展默认设置。
- 正式运行时的清单、补丁账目、类型检查、导航与通知、可选权限和原生逐扩展用户脚本授权回归通过。完整后台冒烟覆盖 43 个测试文件，144 个用例通过，0 个失败。此次结论覆盖 Userscript 专项，A3 仍单独立项，M2 独立复建与依赖校验仍按 M3 整体验收要求处理。

### 内置扩展

官方 Violentmonkey MV3 v2.50.0 原始 ZIP、设置卡片图标和上游 MIT 许可位于 `app/vendor/violentmonkey/`，随应用资源打包。首次打开设置开关时，主进程校验内置 ZIP 的 SHA-256 并安装到用户配置目录。相同版本的既有安装继续复用。[官方发布资产](https://github.com/violentmonkey/violentmonkey/releases/tag/v2.50.0) · [许可](../../app/vendor/violentmonkey/LICENSE)

复核命令为 `node app/scripts/verify-violentmonkey-platform.cjs`。探针默认使用正式运行时和内置 ZIP，在临时配置下运行。

### 清单适配：只声明内核真实提供的能力（2026-12-09）

官方清单声明了 `contextMenus`、`cookies`、`identity` 与可选的 `downloads`，而内核里这四项都没有实现
（Electron 不注册 Chrome 层的权限表与 API 提供者，`chrome/browser/extensions/api/**` 不在
`electron.exe` 的链接行上）。清单解析因此对每条各报一次 `Permission '<name>' is unknown.`，
`LoadExtension()` 汇总成一条 `ExtensionLoadWarning`。

0023 把 `downloads` 注册成**内部权限**只能让 `permissions.contains()` 安静返回 `false`，**不能**消除警告——
内部权限在清单解析里同样落进 unhandled。所以处置是**不声明**：安装时把官方 ZIP 校验后解包到暂存目录，
就地删掉这四个名字再落到配置目录；已安装的目录在 `loadExtension()` 前做同样的就地迁移。

官方 ZIP 与其 SHA-256 不受影响（适配发生在解包后的暂存目录）。unpacked 扩展的 ID 由安装路径派生，
因此迁移保留扩展 ID、用户脚本、GM 数据与启用状态。扩展页里四个命名空间仍是 `undefined`，
`downloads` 仍返回 `false`，未实现的权限不会被授予。详细账目与四份实测验收见
[权限声明与真实能力对齐报告](../reports/2026-12-09-violentmonkey-permission-warnings.md)。

本次不需要任何内核改动。若要真正交付其中某一项能力，前提是内核侧补齐「非内部权限注册 + API schema +
API feature + 函数注册 + 浏览器侧实现」，再把名字从适配名单里去掉；`identity` 依赖 Gaia/signin，
建议长期保持不声明。

### 0026：`chrome.cookies`

0026 实现 `chrome.cookies`：6 个函数（`get` / `getAll` / `set` / `remove` /
`getAllCookieStores` / `getPartitionKey`）加 `onChanged` 事件，走标准
`CookieManager`（与 Electron 自己的 `session.cookies` 同一底层）。
`cookies` 因此从清单适配白名单里移除，暴力猴重新声明并使用它——`GM_cookie` 由此真正可用。

实现过程中确认了两个必须记住的坑：

1. **异步扩展 API 必须自己 `AddRef` 保活**。`RespondLater()` 之后 dispatcher 持有的
   `scoped_refptr` 归零，`ExtensionFunction` 立即析构，回调即使被 mojo 调用也会因
   `weak_factory_` 失效而被跳过，表现为「调用永久挂起」，连
   `WrapCallbackWithDefaultInvokeIfNotRun` 的兜底都不触发。
2. **`GetCookieList` 要设 inclusive 的 SameSite 上下文**，否则 CookieMonster 按跨站
   不可见过滤掉全部结果。

行为级验收 `app/scripts/probe-extension-cookies.cjs` 断言真实副作用（写→读→删、httpOnly
不进 `document.cookie`），不是「命名空间存在」。全量冒烟 43 文件 0 失败。
详见 [0026 交付报告](../reports/2026-12-10-cookies-delivered.md)。

复核命令为 `node app/scripts/verify-extension-permissions.cjs`（含「未适配 → 必须先预警」的对照组）
与 `node app/scripts/verify-real-profile-migration.cjs <配置副本>`（在真实配置的副本上验证，不动原配置）。

同时确认：**四条警告只覆盖「权限名认不出」这一种缺口**。另有三类「无警告但不可用」，
均不在本次范围内，单独记账待立项：

| 类别 | 项目 | 现状 | 暴力猴影响 |
| --- | --- | --- | --- |
| 命名空间缺失 | `chrome.commands` | 清单键由 core 的 `CommandsHandler` 正常解析（**不报警告**），但 API 只在 Chrome 层 | 8 条命令与快捷键全部不可用；`commands?.onCommand` 用可选链，优雅降级 |
| 空壳实现 | `chrome.action.*`（13 个函数） | 调用**成功返回**，内核只 `LOG(INFO)` 后 `RespondNow()`，什么都不做 | 脚本计数徽标、徽标配色、按标签换图标全部静默无效 |
| 崩溃点 | `chrome.runtime.getContexts()` | `CHECK(process_manager)`，而 Electron 从不注册 `ProcessManagerFactory` → **调用即崩主进程** | v2.50.0 未调用；但任意扩展都能触发 |

审计探针：`app/scripts/probe-extension-api-audit.cjs`（清单键与命名空间缺口）、
`app/scripts/probe-extension-live-apis.cjs`（逐 API 行为级验证，含 15 项可用对照）。
其中崩溃点建议单独立项——修法是内核侧注册 `ProcessManagerFactory`，或让该函数在不支持时返回明确错误。


### 工具栏面板和设置标签页

工具栏按钮加载 Violentmonkey 自带的 action popup，并通过子视图贴靠在按钮下方。齿轮打开同一浏览器窗口中的设置标签。面板和设置标签使用浏览器设置的界面语言及扩展自带的翻译。关闭宿主窗口时释放面板视图，并使用创建时取得的 WebContents 引用清理监听器。[交互探针](../../app/scripts/probe-violentmonkey-settings.cjs)

0025 将当前选中的应用标签同步给扩展查询，使焦点位于外壳或面板时仍能读取正确的网页标签，并接入扩展在内部页使用的 `windows.getCurrent`。[0025 补丁](../kernel/0025-156-extension-active-tab.patch)

工具栏面板的尺寸跟随扩展配置的宽度和可见内容。面板设置替换当前页的状态提示，关闭设置时恢复提示。加号通过宿主打开脚本编辑标签，页脚官网链接进入普通网页标签。正式运行时和 Windows 测试包均复验了这些交互，并覆盖了宿主窗口关闭时的清理。[交互探针](../../app/scripts/probe-violentmonkey-settings.cjs)

扩展管理页和脚本编辑器的外链使用扩展视图自身的新标签路由。从 OpenUserJS 安装、从 GreasyFork 安装和「使用其他编辑器？」的链接均在当前浏览器窗口打开目标网页，保留原扩展标签。

| 准备顺序 | 工作与退出证据 |
| --- | --- |
| 1. 确认执行方案 | 在当前内核验证 Violentmonkey 所需的动态注册与消息通道，明确兼容层及维护成本。旧版平台的元数据解析、匹配和沙箱资产可作为对照。 |
| 2. 交付最小脚本闭环 | 用本地脚本验证安装、启用、禁用、站点及帧匹配、执行时机、脚本世界隔离和 GM 值存储。覆盖页面重载、扩展 worker 重启与撤销后的行为。 |
| 3. 用脚本结果确定 A3 | 用普通表单、跨站 iframe、Shadow DOM 和 Canvas／Flash 样例记录脚本实际可读取的信息、导航前后的引用失效，以及需要浏览器提供的坐标转换。按结果冻结 A3 的页面地图粒度、引用语义和坐标范围。 |

## 候选工作流

| 顺序 | 工作流 | 立项前提 |
| --- | --- | --- |
| A2 | CDP Hub | [M2 本机功能验收通过](m2-beta.md#5-收尾记录)，A1 达到退出条件 |
| 独立专项 | Userscript 平台 | A2 验收后的优先工作，完成实现与专项验收后再立项 A3 |
| A3 | Page Map、TargetRef、Coordinate Plane | A2 的 OOPIF、detach 和生命周期探针通过，Userscript 平台已验收并提供样例验证结果 |
| A4 | 确定性 Automation Runtime 与 Workflow IR | A1–A3 可用，Userscript 平台已交付并验收 |
| A5 | Agent Host、权限审批、Adapter 和停止入口 | A4 真实任务闭环及安全评审通过 |
| A6 | 工作流编译、Surface Recipe、OCR/模板/视觉断言 | A4/A5 基础闭环通过 |

这些工作流不是一次性交付包。M3 立项时必须明确本轮纳入哪些工作流、各自退出证据和未纳入项；不得因为“M3 开始”就默认 Agent 或自动化全部完成。

Userscript 平台单独确定交付范围和验收证据。现有的 [Violentmonkey 优先方案](../discussions/2026-11-22-bfb-next-architecture.md#4-数据和基础模块)提供调研起点，在当前自编译内核上验证后再确定实现范围。

## 立项规则

- A2–A6 每项独立立项、独立探针、独立退出；
- 密码、扩展、下载增强继续按专项安全和兼容性评审推进；
- 旧 F0–F10、F8/F9 和旧边界文档只作历史依据，不再是实现合同；
- M3 整体验收须完成立项时冻结的交付清单，并确认 M2 独立复建与依赖校验通过、证据已回填至 M2 收尾记录。

## 回填位

| 项 | 内容 |
| --- | --- |
| 验收日期 | **未整体验收**。已验收工作流：A2 CDP Hub（2026-12-08）、Userscript 平台（2026-12-10） |
| 立项范围 | 已立项：A2 CDP Hub、Userscript 平台（独立专项）、A3 Page Map 与坐标。A4、A5、A6 及其他专项待立项。 |
| 构建/提交标识 | 应用 `60611d2`（扩展 API 系列 0026–0033 收尾）；运行时 `A2666889004BF8CFEC0E2941448C3ECA65622CB2CF62E51011E3822D6D006087` / 279,448,064 B |
| 验收结果 | A2 CDP Hub 与 Userscript 平台已验收。A3 已交付观察链路与短引用，待整体验收。见[扩展 API 系列验收结论](../reports/2026-12-10-extension-apis-acceptance.md)及[A3 观察链路验收记录](../reports/2026-12-12-a3-acceptance.md)。 |
| 证据链接 | [A2 验收结论](#a2-验收结论) · [扩展 API 系列验收结论](../reports/2026-12-10-extension-apis-acceptance.md) · [脚本平台探针](../../app/scripts/verify-violentmonkey-platform.cjs) |
| 遗留事项 | ①**A3 Page Map 与坐标已于 2026-12-11 立项**（见 [A3 立项文档](a3-page-map.md)，实测依据见 [技术评估报告](../reports/2026-12-11-a3-page-map-assessment.md)），未验收；②M2 独立复建与依赖校验须在 M3 整体验收前完成并回填 [M2 收尾记录](m2-beta.md#5-收尾记录)；③`identity` 真实账号验证待具备云服务时补做；④授权窗口的静态内容脚本隔离属独立内核项 |

> 规则：验收完成前不写入任何“M3 已通过”表述；单个工作流通过不自动等于 M3 整体验收。
