# 内置 Violentmonkey 的权限声明与真实能力对齐

日期：2026-12-09
范围：`app/src/main/violentmonkey.ts`、`app/src/shared/extension-manifest.ts`、`app/tests/unit/extension-manifest.test.ts`

## 现象

用正式运行时（`app/.runtime/win-x64/electron.exe`）与临时用户配置启用内置官方
`Violentmonkey-mv3-v2.50.0.zip` 时，主进程发出：

```text
(node) ExtensionLoadWarning: Warnings loading extension at <配置目录>:
  Permission 'contextMenus' is unknown.
  Permission 'cookies' is unknown.
  Permission 'identity' is unknown.
  Permission 'downloads' is unknown.
```

扩展本身能启动、能导入并运行脚本、工具栏与管理页正常。这是**加载清单时**的警告，
与已修复的「更多 → 设置触发 `tabs.create` 报错」是两个独立问题（见 0025）。

复现命令：

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
node scripts/probe-extension-load-warnings.cjs
```

## 警告从哪里来

| 环节 | 位置 |
| --- | --- |
| 汇总 install warnings 并发出 `ExtensionLoadWarning` | `electron/shell/browser/extensions/electron_extension_loader.cc` 的 `LoadUnpacked()`；`electron/shell/browser/api/electron_api_extensions.cc` 的 `util::EmitWarning(..., "ExtensionLoadWarning")` |
| 逐条生成 `Permission '<name>' is unknown.` | `extensions/common/manifest_handlers/permissions_parser.cc` 的 `ParseHelper()`（MV3 分支遍历 `host_data`）；字符串常量 `manifest_errors::kPermissionUnknown` |
| 名字为什么落进 `host_data` | `extensions/common/permissions/api_permission_set.cc` 的 `CreateAPIPermission()`：**没注册**（`PermissionsInfo::GetByName()` 返回空）或**注册成内部权限**（`kFlagInternal` + 清单解析用 `kDisallowInternalPermissions`）都推进 unhandled |

关键结论（`scripts/probe-permission-matrix.cjs` 的实测矩阵逐项验证）：

- 把名字注册成**内部权限**（0023 对 `downloads` 的做法）**不会**消除警告。`downloads`
  今天仍在警告里出现，正是这条路径的活证据。`kFlagInternal` 只是让
  `chrome.permissions.contains()` 不报 “not a recognized permission”，改为安静地返回 `false`。
- 因此「权限声明与真实能力一致」只有一条路：**不声明内核不提供的能力**。

## Electron 里这四项的真实状态

内核只注册两批权限：`extensions/common/permissions/extensions_api_permissions.cc`（core，74 项）
与 `electron/shell/common/extensions/electron_extensions_api_provider.cc`（8 项）。
`contextMenus` / `cookies` / `identity` 只在 Chrome 层
`chrome/common/extensions/permissions/chrome_api_permissions.cc` 里，而 Electron 从不注册
`ChromeExtensionsBrowserAPIProvider`；`chrome/browser/extensions/api/**` 在本构建树里
**0 个 .obj、不在 `electron.exe` 链接行上**。

| 权限 | 内核是否实现 | `chrome.<ns>` in 扩展页 | `permissions.contains` | 暴力猴里承担的功能 |
| --- | --- | --- | --- | --- |
| `contextMenus` | **否** | `undefined` | 报 not a recognized permission | 网页右键菜单里的脚本命令（`useMenu` 设置 / 安装时的命令菜单） |
| `cookies` | **否** | `undefined` | 报 not a recognized permission | `GM_cookie` 的 list/set/delete，以及容器标签的 `cookieStoreId` 解析 |
| `identity` | **否** | `undefined` | 报 not a recognized permission | 同步服务里的 OAuth 授权按钮（Dropbox / OneDrive / Google Drive） |
| `downloads` | **否**（0023 只做名字识别） | `undefined` | **`false`**（不是报错） | `GM_download` 的「用浏览器下载 API」模式；默认关闭，走原生 XHR 路径 |

暴力猴对这四个命名空间全部是**惰性取用 + 有守卫**（`fi && …`、`?.`、RPC 层 try-catch），
svc worker 启动路径一个都不碰：去掉声明后不会抛错，只对应功能降级。

## 解决办法：安装时清单适配

`src/shared/extension-manifest.ts` 提供纯逻辑（含 11 条单测），`src/main/violentmonkey.ts` 在两处调用：

1. **首次安装**：校验内置 ZIP 的 SHA-256 → `tar.exe` 解包到暂存目录 → **就地适配清单** → `rename` 到安装目录。
   哈希校验的对象是内置官方 ZIP，适配发生在解包后的暂存目录，**官方原件与哈希都不受影响**。
2. **旧安装迁移**：`enable()` 在 `loadExtension()` 之前调用 `migrateInstalled()`，把已安装目录里的
   原始清单就地适配。迁移失败只记日志、继续加载（不让警告变成「扩展起不来」）。

适配只做一件事：从 `permissions` / `optional_permissions` 里删掉这四个名字。
`name`、`version`、`manifest_version`、`host_permissions`、`commands`、`background` 等原样保留。

### 为什么迁移不会丢数据

unpacked 扩展的 ID 由**安装路径**派生，不读清单内容。实测
（`scripts/probe-extension-id-stability.cjs`）：同一目录改写清单前后 ID 完全相同。
因此用户脚本、GM 数据（按扩展 ID 落在分区存储里）与启用标记 `violentmonkey-enabled` 都原样保留。

### 为什么不是「过滤日志」

- 没有改内核的 warning 过滤（`electron_extension_loader.cc` 未动，内核二进制与哈希不变）。
- 没有加空实现或虚假授权：四个命名空间在扩展页里**仍然 `undefined`**，
  `chrome.permissions.contains({permissions:['downloads']})` **仍然 `false`**（0023 的行为保留）。
- 删的是声明，不是能力——扩展自己就能看出这些能力不可用。

## 验收

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
node scripts/verify-extension-permissions.cjs          # 首次启用 + 旧安装迁移 + 重新加载
node scripts/verify-real-profile-migration.cjs <真实配置副本>   # 真实配置副本（不动原配置）
node scripts/probe-violentmonkey-settings.cjs          # 工具栏菜单与设置标签跳转
node scripts/verify-violentmonkey-platform.cjs         # 脚本导入/执行/GM 数据/启停
node scripts/probe-extension-downloads-permission.cjs  # 0023 行为未变
```

`verify-extension-permissions.cjs` 里带一个**对照组**：把同一份官方发行包解到别处（清单未适配），
用同样的监听器加载一次，必须先复现出那四条警告。这样「迁移后警告为空」才不是「监听器没挂上」。
（启动期警告不可从 Playwright 侧观测：`restoreViolentmonkey()` 在 `app.whenReady()` 里就跑完了，
早于能挂监听器的时刻；直接 spawn 内核时 stderr 也没有这条 Node 警告。）

验收结果见下表，全部为实测：

| 场景 | 结果 |
| --- | --- |
| 首次启用（全新临时配置） | 0 条 `ExtensionLoadWarning`；清单 = 11 项已实现权限；脚本导入并在本地页面执行，GM 计数 = 1 |
| 旧安装重启（已安装目录换回官方原始清单） | 就地迁移；扩展 ID 不变；脚本与 GM 计数（= 2）延续；启用状态保留 |
| 重新加载已安装的扩展 | 0 条警告 |
| 对照组（同一发行包，清单未适配） | 稳定复现 1 条含四项的 `ExtensionLoadWarning` |
| 真实用户配置副本 | 迁移成功，ID 不变，0 条警告；四个命名空间仍 `undefined`，`downloads` 仍 `false` |
| 未实现的权限 | 均未被授予：`contextMenus`/`cookies`/`identity` 报 not a recognized permission，`downloads` 返回 `false` |

> 真实配置副本的脚本清单为空，不是迁移丢了数据，而是**副本必然换 ID**：unpacked 扩展的 ID
> 由安装路径派生，复制到临时目录后 ID 就变了。原配置里的扩展 ID 是
> `ejgjfdbcacnpejbggnfppbohepogjemg`（见 `Partitions/bao-next-pages/Preferences` 的
> `extensions.settings`），它的 GM 数据确实在 `Local Extension Settings/ejgjfdbcacnpejbggnfppbohepogjemg`。
> 迁移只改写同一目录里的 `manifest.json`，路径不变 ⇒ ID 不变 ⇒ 数据仍在原位；
> 「脚本与 GM 数据随 ID 延续」这一点由临时配置的验收用**同一 ID 前后比对**证明（GM 计数 1 → 2）。

## 除这四项之外，还有别的未实现 API 吗？

**有，而且分三类。** 四条警告只覆盖「清单里的**权限名**认不出」这一种情况；
清单**键**（`commands`）、**方法级**缺口（`tabs.create`）和**空壳实现**（`chrome.action.*`）
都不进权限解析，因此**一条警告都不会有**。这是本次任务范围外、但值得单独记账的发现。

### A 类：命名空间缺失，且**没有警告** —— `chrome.commands`

暴力猴清单声明了 8 条命令（`_execute_action`、`toggleInjection`、`dashboard`、`settings`、
`newScript`、`SkipScripts`、`updateScripts`、`updateScriptsInTab`）。

`commands` 是**清单键**，由 core 层的 `CommandsHandler` 正常解析，所以不报错、也不产生警告；
但 `chrome.commands` **这个 API** 只在 Chrome 层（`chrome/common/extensions/api/_api_features.json:302`），
本内核里是 `undefined`（`probe-extension-api-audit.cjs` 实测）。Electron 也不处理
`_execute_action` 或任何快捷键（`electron/shell/browser/extensions/**` 里零命中）。

影响：**键盘快捷键与右键菜单里的命令项全部不可用**。降级是优雅的——
`Ve.commands?.onCommand.addListener(...)` 用了可选链，worker 不会因此报错。
注意这与 `contextMenus` 是**两条不同的缺口**：前者是快捷键通道，后者是右键菜单项，
都不产生警告的只有前者。

### B 类：空壳实现 —— `chrome.action.*`（13 个函数）

比缺失更隐蔽：调用**成功返回**，内核只写一条 `LOG(INFO)` 就 `RespondNow(NoArguments())`，
什么都不做（`electron/shell/browser/extensions/api/extension_action/extension_action_api.cc`，
全文 188 行里 18 处 `is not supported in Electron`）。

实测（`probe-extension-live-apis.cjs`）：

```text
chrome.action.setBadgeText({ text: 'ABC' })
chrome.action.getBadgeText({})    // → ""   ← 没有持久化
```

暴力猴用这三处：`Al.setBadgeText`（脚本计数徽标）、`Al.setBadgeBackgroundColor`（徽标配色）、
`Al.setIcon`（按标签切换图标，含"已禁用/已排除"态）。**三个都静默无效**——
工具栏图标永远停在清单里那张静态图，脚本计数不显示。

这一项不影响脚本注入与执行，所以既有验收全绿也没暴露它。

### C 类：能崩主进程 —— `chrome.runtime.getContexts()`

`RuntimeGetContextsFunction::Run()` 里 `CHECK(process_manager)`，
而 Electron **从不注册 `ProcessManagerFactory`**
（`electron/shell/browser/extensions/electron_browser_context_keyed_service_factories.cc`
只注册 `UpdateServiceFactory` 与 `ElectronExtensionSystemFactory`），
`ProcessManager::Get()` 返回 null → release 构建下 `CHECK` 直接终止进程。

**实测：调用一次 `chrome.runtime.getContexts({})`，整个浏览器主进程消失**
（Playwright 侧表现为 `Target page, context or browser has been closed`）。

暴力猴 v2.50.0 **没有**调用它（`sw.js` 里 0 处命中），所以当前不触发；
但这是内核里一个可被任意扩展触发的崩溃点。同一实现里 `RuntimeAPI` 构造函数还有
`process_manager_observation_.Observe(ProcessManager::Get(...))`，即 `Observe(nullptr)`。

### D 类：已确认可用（对照组，说明不是"全都没实现"）

`storage.local/session/sync`、`alarms`、`offscreen.createDocument`、`windows.getAll/getCurrent`、
`tabs.query/reload`、`notifications.create`、`userScripts.getScripts`、
`declarativeNetRequest.updateSessionRules/getSessionRules`、`extension.isAllowed*Access`、
`permissions.contains` —— 全部实测通过（同上探针）。

### E 类：刻意缺失 —— `tabs.create` / `tabs.remove`

由 0025 之前的应用侧设计决定：新标签由宿主 `host.openTab()` 路由，扩展不直接建标签。
调用会抛 `chrome.tabs.create is not a function`。这是**产品选择**而非遗漏，
但它同样不产生任何警告——尤其「更多 → 设置」那次 `tabs.create` 报错就源于此。
### 汇总

| 类别 | 项目 | 警告 | 暴力猴影响 | 本次是否处置 |
| --- | --- | --- | --- | --- |
| A | `commands` 命名空间 | 无 | 快捷键/命令不可用（优雅降级） | 未处置 |
| B | `action.*` 13 个空壳 | 无 | 徽标/图标/配色静默无效 | 未处置 |
| C | `runtime.getContexts` | 无 | 当前不调用 | 未处置（崩溃点） |
| E | `tabs.create/remove` | 无 | 已由宿主路由 | 既有设计 |
| — | 四项权限 | **有** | 见前文 | **本次处置** |

A/B/C/E 都**超出本次目标**（消除四条警告），本次不动它们。其中 **C 建议单独立项**：
它是崩溃而非降级；修法是在 Electron 侧也注册 `ProcessManagerFactory`
（或让 `getContexts` 在不支持时返回明确错误），属于内核改动，与清单适配无关。

## 四项权限的处置与交付范围

| 权限 | 本次处置 | 交付范围 |
| --- | --- | --- |
| `contextMenus` | **仅不再声明** | 网页右键菜单里的脚本命令不可用。要交付需要在内核里新建菜单项模型、持久化、观察者，并绑定 Electron 的 `Menu`/`context-menu` 事件——是三个里最大的一块（Chrome 的 `menu_manager.cc` 不能直接复用）。**与本次目标无关**：警告消除不依赖它。 |
| `cookies` | **仅不再声明** | `GM_cookie` 与容器标签定位不可用。实现需要 `network::mojom::CookieManager` + `StoragePartition` 上的 cookie 变更事件路由，约 1 对新文件 + 6 个函数，是三个里最可行的。**与本次目标无关。** |
| `identity` | **仅不再声明** | 同步服务的 OAuth 授权不可用。Electron 不带 `IdentityManager` / `AccountConsistencyModeManager` / Gaia 流程，**实际不可实现**。建议长期保持不声明。 |
| `downloads` | **仅不再声明**（0023 的内部权限注册保持不变） | `GM_download` 的浏览器下载 API 模式不可用，默认就关着，走原生 XHR。真要交付需要 `chrome.downloads` 全套（`downloads_api.cc` 94 KB）。**与本次目标无关**；保留 0023 是为了让 `permissions.contains` 返回 `false` 而不是抛错——那是暴力猴的启动路径。 |

四项都不在本次目标（消除四条警告）的必要范围内：警告在**不声明**时就消失，
扩不扩大范围只影响「能不能用上那些能力」，不影响本次结论。若将来要交付其中某一项，
正确顺序是：内核里注册非内部权限 + API schema + API feature + `ExtensionFunctionRegistry`
条目 + 浏览器侧实现，**再**把名字从清单适配的名单里去掉。

## 未改动的东西

- `app/vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip` 与其 SHA-256
  （`72F1DE5A…758B36C`）、`runtime-manifest.json` 里的登记、`icon48.png`、`LICENSE`：全部原样。
- 内核二进制、内核补丁账目（0017–0025）、M2 独立全量编译状态：未动。本次不需要任何内核改动。
- `src/main/violentmonkey.ts` 的启停、管理页/工具栏视图、IPC 校验：只在 `enable()` 前加了一次迁移调用。
