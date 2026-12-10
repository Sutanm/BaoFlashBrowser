# 0029-156：`chrome.commands` 交付报告

日期：2026-12-10
前置：[0028 downloads 交付报告](2026-12-10-downloads-delivered.md)

**状态：① ② ③ 全部完成。**

范围定为**仅浏览器内**（用户选定），因此快捷键从
`content::WebContentsDelegate::HandleKeyboardEvent` 匹配，**不注册到 OS**——
不抢占系统级组合键，语义与 Chrome 对扩展命令的默认一致。

内核补丁 [0029-156-extension-commands.patch](../kernel/0029-156-extension-commands.patch)，
正式运行时 `8670AD93E25A06DEA14F8FF09CA90316566B7E061E5154606A342B47BE1D7634`（279,415,296 B）。

---

## 一、成本表的核实结果

你给的三项里，**② 比估的小，① 比估的大**，而且有两处能大幅省成本。

| 件 | 你的估计 | 核实 |
| --- | --- | --- |
| ① CommandService + 全局快捷键 | 大（31 KB，依赖 `ui::Accelerator` / `GlobalAcceleratorListener`） | **实际更大**：`command_service.cc` 30.6 KB 的依赖不止这两个，还有 `extension_commands_global_registry`(12.6 KB) + `extension_keybinding_registry`(24.2 KB) + `accelerator_utils.h` + `prefs.h` + `profile.h`，**共 5 个 chrome 层文件、约 67 KB** |
| ② chrome.commands 命名空间 | 中 | **更小**：`commands.cc` 2.8 KB + `commands.json` 76 行 |
| ③ 应用快捷键 UI | 中 | 确认 |

### 省 50 KB 的关键发现

那 37 KB 的 `ExtensionKeybindingRegistry` + `ExtensionCommandsGlobalRegistry`
存在意义是「把 accelerator 路由到 command 并接 Chrome 的 views UI」。本产品没有那个 UI，
而 **Electron 自己已经有一条同构的路**：

- `ui::GlobalAcceleratorListener`（`ui/base/accelerators/global_accelerator_listener`）
  **已在链接行**；
- Electron 的 `globalShortcut` API 就是 `RegisterAccelerator` + `OnKeyPressed` 的封装。

所以 ① 用 `ui::GlobalAcceleratorListener::Observer` 直接接，新增代码约 20 KB，
不移植那 67 KB。

### 数据模型免费

`extensions::Command`（`extensions/common/command.{h,cc}`，12 KB）**零 chrome 依赖**——
只有 base、extensions/common、ui/base/accelerators。而 `obj/ui/base/ui_base.lib`
本来就在链接行里；它没被链接只是因为「Electron 里没人引用它」。
建一个 source_set 编进来即可。

## 二、一个纠正

我之前说「`commands` 仍在清单适配白名单里」——**这是错的**。

`commands` 是**清单键**（`manifest:commands`），不是权限，没有 `APIPermissionID`。
适配白名单只处理 `permissions` / `optional_permissions` 两个数组，从来没有、也不需要
包含 `commands`。

暴力猴清单实测：`permissions` 里没有 `commands`，`commands` 键声明了 **8 条**：
`_execute_action` / `toggleInjection` / `dashboard` / `settings` / `newScript` /
`SkipScripts` / `updateScripts` / `updateScriptsInTab`。

## 三、已交付

### 命名空间（第 ② 项）

- `electron/shell/common/extensions/api/commands.json` —— 从 Chrome 复制，
  `implemented_in` 指向本地实现；
- `electron/shell/browser/extensions/api/commands/` —— source_set 同时编译上游的
  `extensions/common/command.cc` 与本地实现；
- `_api_features.json` 加 `commands`，依赖 `manifest:commands`
  （定义在 `extensions/common/api/_manifest_features.json:127`）；
- 注册 `CommandsGetAllFunction`。

### 全局快捷键注册 + 派发（第 ① 项）

`CommandsRegistry` 实现 `ui::GlobalAcceleratorListener::Observer` +
`extensions::ExtensionRegistryObserver`：

- 扩展加载 → 读清单 `commands`，对每个有 accelerator 的命令
  `RegisterAccelerator(accel, this)`；
- `OnKeyPressed(accel)` → 反查 `(extension_id, command_name)` →
  `DispatchEventToExtension("commands.onCommand", [command])`；
- 扩展卸载 → `UnregisterAccelerator`。

两个实现细节：

1. **不缓存 `GlobalAcceleratorListener::GetInstance()`**。Electron 在扩展系统之后
   才初始化平台监听器，构造期缓存会永久钉住 `nullptr`（这个 bug 我踩过一次）。
2. **在 `ElectronExtensionSystem` 构造里创建 registry**。它观察 `ExtensionRegistry`，
   懒加载会漏掉所有已加载的扩展。

## 四、验收

### `app/scripts/probe-extension-commands.cjs`

关于「为什么不用 `sendInputEvent` 模拟按键」：扩展命令走 **OS 级全局热键**
（Windows 上就是 `RegisterHotKey`），`sendInputEvent` 注入的是渲染进程输入，
根本到不了那层。

所以用**真实可观测的副作用**：

| 断言 | 结果 |
| --- | --- |
| `typeof chrome.commands` | `object` |
| `onCommand.addListener` | `function` |
| `getAll()` 名称集合 | `{probe-one, probe-two, probe-nokey}` |
| 有快捷键的命令带 `shortcut`，没有的不带 | ✅ |
| 应用 `globalShortcut.register(Ctrl+Shift+Y)` | **false**（扩展占住了） |
| 应用 `globalShortcut.register(Ctrl+Shift+U)` | **false**（同上） |
| 卸载后再 `register(Ctrl+Shift+Y)` | **true**（已释放） |

`GlobalShortcut::RegisterAccelerator` 与扩展共用同一张全局表，所以「应用抢不到」
就是扩展真的占住了——这比 `isRegistered()` 可靠（后者只查 Electron 自己的 map）。

### 真实暴力猴

`chrome.commands.getAll()` 返回 **8 条**，名称与清单完全一致；
`onCommand.addListener` 存在。

`shortcut` 全为空是**正确的**：暴力猴没有声明任何 `suggested_key`，只给了 description。
用户要靠第 ③ 项的 UI 自己分配。

### 回归

单测 797/797、typecheck 0、commands/downloads/contextMenus/cookies/权限/平台
六个探针全绿、**全量冒烟 43 文件 0 失败**、两个门禁通过。

## 五、第 ③ 项：覆盖存储与改绑（已完成）

用户改绑存进扩展 prefs 的 `commands` 字典（与 Chrome 的键布局一致，已有 profile 可读）：

- `CommandsRegistry::ReadOverride(extension_id, command_name)` —— 读覆盖；
- `CommandsRegistry::SetShortcut(...)` —— 校验 accelerator（`StringToAccelerator`
  解析失败直接拒绝，避免存进一个永远绑不上的值）、写 prefs、**立即重绑**，
  不需要重载扩展；
- `RegisterCommandsForExtension()` 现在**覆盖值优先于清单默认**；
- `getAll()` 改走 `CommandsRegistry::GetShortcut()`，保证「报告的」与「实际绑的」不会漂移；
- 对应用暴露 `session.extensions.setCommandShortcut(extensionId, commandName, accelerator)`。

### 实测

```text
initial     → [{"name":"probe-one","shortcut":"Ctrl+Shift+Y"}]
set         → true                      （改绑到 Ctrl+Shift+K）
afterSet    → [{"name":"probe-one","shortcut":"Ctrl+Shift+K"}]
oldFree     → true                      （旧键已释放）
newTaken    → false                     （新键被扩展占住）
clear       → true                      （清空覆盖）
afterClear  → [{"name":"probe-one","shortcut":"Ctrl+Shift+Y"}]
```

## 六、设置页 UI 面板（已完成）

放在 `bao://settings` → 「扩展」分区里的第二张卡（不是隐藏内部页）。

**为什么不做成 `chrome://extensions/shortcuts` 那种独立页**：三家浏览器都把它藏在
汉堡菜单或齿轮后面，是公认的「找不到」入口；设置页本来就有搜索，放这里更容易被发现。

交互与 Chrome 一致：点一下进入录制态 → 按下组合键 → 松手保存；
`Backspace` 清除覆盖、`Esc` 取消；没有修饰键的组合被拒绝（否则会抢走正常输入）。

### 实测（`app/scripts/probe-settings-extension-shortcuts.cjs`）

```text
switched        → true              切到「扩展」分区
cardPresent     → true              卡片存在
rows            → 1                 列出 1 条命令
initialLabel    → "Ctrl+Shift+Y"    清单默认
recordingLabel  → "按下组合键…"      录制态
afterSaveLabel  → "Ctrl+Shift+K"    改绑生效
oldFired        → []                旧组合不再触发
newFired        → ["probe-one"]     新组合真实触发
```

## 七、一个必须记下的坑

**blink 与 ui 的修饰符位不同**：`blink::WebInputEvent::kShiftKey` 是 `1 << 0`，
而 `ui::EF_SHIFT_DOWN` 是 `1 << 1`。直接把 `event.GetModifiers()` 的整数塞进
`ui::Accelerator` 会让**每一个**快捷键都绑到错误的组合上。必须显式逐位转换。

## 八、剩余

只剩 `identity`（Electron 不带 Gaia/signin，建议永不实现）。
