# 0027-156：实现 `chrome.contextMenus`

日期：2026-12-10
前置：[0026 cookies 交付报告](2026-12-10-cookies-delivered.md) ·
[四项权限的补全评估](2026-12-09-extension-permission-completion-assessment.md)

**状态：已完成。** 内核补丁
[0027-156-extension-context-menus.patch](../kernel/0027-156-extension-context-menus.patch)，
正式运行时 `7384E1B258210053885740120C0E3E96A4456C2DBBF7BFC863258B24A98237A1`（279,325,184 B）。
`contextMenus` 已从清单适配白名单移除，`chrome.contextMenus` 对扩展真实可用。

## 交付了什么

把 Chrome 的 `chrome/browser/extensions/` 两个文件（`menu_manager.{h,cc}` 共约 1,500 行、
`context_menu_helpers.{h,cc}`）移植到 electron 层，替换掉 chrome 专有依赖：

| 原依赖 | 替换为 |
| --- | --- |
| `Profile*` / `ProfileObserver` / OTR 观测 | `content::BrowserContext*`，去掉 incognito 分支 |
| `MenuManagerFactory`（keyed service） | `base::SupportsUserData::Data`，挂在 BrowserContext 上 |
| `ExtensionMenuIconLoader` / `MenuIconLoader` | 移除（第一版不支持自定义图标） |
| `ExtensionTabUtil::CreateTabObject` | 本地最小 `tabs.Tab` 字典（id / url / title） |
| `ExtensionTabUtil::GetTabId` | 新增 `GetElectronTabId(content::WebContents*)` |
| `guest_view` / `web_view` 分支 | 条件编译整段删除（本产品无 webview 菜单） |
| `chrome/common/extensions/api/context_menus.h` | 本地 `context_menus.json` 生成的类型 |

新增：`electron/shell/common/extensions/api/context_menus.json`（ItemType / ContextType /
OnClickData / CreateProperties + create/update/remove/removeAll + onClicked），
注册为**非内部权限** `kContextMenus`，函数注册 4 个。

## 三个非显然的坑（都记进代码注释了）

### ① 生成器拒绝 `generatedId` 键，会把渲染进程杀掉

`contextMenus.create` 在 Chromium 里由 `context_menus_custom_bindings.js` 接管，
它会往参数字典里**注入一个 `generatedId` 整数**。而 `json_schema_compiler` 生成的
`CreateProperties::Populate()` 遇到这个未声明的键会返回 false。

后果不是「报错」，而是：`Params::Create()` 返回 nullopt →
`EXTENSION_FUNCTION_VALIDATE` → `BadMessage()` → 渲染进程以
`RESULT_CODE_KILLED_BAD_MESSAGE`（exit code 3）被杀。

定位过程：一开始表现为「create 之后渲染进程消失」，`LOG(INFO)` 在 release 下被剥掉、
`LOG(ERROR)` 也不进 stderr，最后靠**写文件的探针**才拿到 `Run()` 的实际执行位置。

修法：**不用生成的 `Populate`**，在 `ParseCreateProperties()` 里手工逐字段解析
（未知键直接忽略），但继续复用生成的 `CreateProperties` 类型，这样
`contextMenuHelpers::CreateMenuItem` 模板不用改。同一处也顺手把
`GetParentId` 里的 `NOTREACHED()` 改成返回 nullptr——否则一个畸形调用就能崩掉浏览器主进程。

### ② 错误通过 `runtime.lastError` 而不是异常

`create` 成功时**同步返回 id**（Chrome 的 legacy 语义），失败时走 `runtime.lastError`。
所以 `try/catch` 抓不到校验失败，必须用回调 + `lastError`。探针最初因此误判成
「重复 id 被接受了」。

### ③ `kInstanceIDNone` 恰好是 0

去掉 `guest_view` 依赖后把 `kInstanceIDNone` 换成 `0` 是安全的——实测
`components/guest_view/common/guest_view_constants.cc` 里它就是 0。

## 验收（`app/scripts/probe-extension-context-menus.cjs`）

| 断言 | 结果 |
| --- | --- |
| 命名空间与方法 | `create` / `update` / `remove` / `removeAll` / `onClicked` 齐全 |
| `create` 同步返回 id | `"baoRoot"` |
| 子项 + separator | 均成功（`"baoChild"` / `"baoSep"`） |
| 重复 id | 拒绝：`Cannot create item with duplicate id baoRoot` |
| 非 normal 项作父项 | 拒绝：`Parent items must have type "normal"` |
| 无标题的 normal 项 | 拒绝：`All menu items except for separators must have a title` |
| `update` | 成功 |
| `remove` → 同名 `create` | 成功（证明真的删掉了） |
| `onClicked` | `function` |

回归：cookies 鉴别、权限/警告验收、平台验收、**单测 797/797**、
**全量冒烟 43 文件 0 失败** 全部通过。

## 菜单展示接线

内核侧两个 helper 已暴露给 JS：

- `GetContextMenuItemsForPage(context, webContents, params)` —— 按 contexts /
  documentUrlPatterns / targetUrlPatterns 过滤，返回带父子关系的扁平列表
- `ExecuteContextMenuCommand(context, webContents, renderFrameHost, params, id)` ——
  执行点击并派发 `contextMenus.onClicked`

**参数怎么过 JS 边界**：`content::ContextMenuParams` 不适合逐字段搬运。改为在
`api::WebContents::HandleContextMenu()` 里把权威的 `ContextMenuParams` 与
`RenderFrameHost` 的 GlobalId 缓存下来，JS 只按 WebContents id 询问——
既不用翻译结构体，也不会拿到渲染进程伪造的参数。

接线：

1. `electron_api_web_contents.{h,cc}`：缓存 `last_context_menu_params_` /
   `last_context_menu_frame_id_`，提供 `last_context_menu_frame()`；
2. `electron_api_extensions.{h,cc}`：新增 `getContextMenuItems(webContentsId)` 与
   `executeContextMenuCommand(webContentsId, itemId)`；
3. `browser-window.ts` 的 `context-menu` 处理器：把内核返回的扁平列表按 `parentId`
   还原成树，转成 `MenuItemConstructorOptions`（含 checkbox/radio/separator 与
   嵌套 `submenu`），接在内置项之后；点击回调内核；
4. 扩展项为空且没有内置项时不弹菜单（保持原行为）。

### 端到端验收（`app/scripts/probe-extension-context-menus-e2e.cjs`）

```text
createRoot / createChild            → ACCEPTED
右键之前 getContextMenuItems       → 0        （contexts/URL 过滤必须生效）
sendInputEvent 真实右键            → context-menu 触发
右键之后 getContextMenuItems       → [e2eRoot, e2eChild(parentId=e2eRoot)]
executeContextMenuCommand('e2eChild') → onClicked 收到 { menuItemId: "e2eChild" }
```

## 清单适配

`unavailableExtensionPermissions` 现在只剩 `identity` 与 `downloads`。
`verify-extension-permissions.cjs` 的对照组期望、命名空间探针与
`tests/unit/extension-manifest.test.ts` 同步更新（官方清单里未识别的权限从 4 项降到 2 项）。

## 剩余两项

`downloads`（27 处 `//chrome` 硬依赖，等于重写下载管理器）与 `identity`
（Electron 不带 Gaia/signin，建议永不实现）。`chrome.commands` 是**另一条**独立缺口
（清单键能解析、无警告、但 API 在 chrome 层），不在本系列范围内。
