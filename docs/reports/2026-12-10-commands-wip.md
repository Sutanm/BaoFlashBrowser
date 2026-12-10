# 0029-156：`chrome.commands` 交付报告（进行中）

日期：2026-12-10
前置：[0028 downloads 交付报告](2026-12-10-downloads-delivered.md)

内核补丁 [0029-156-extension-commands.patch](../kernel/0029-156-extension-commands.patch)，
正式运行时 `90F4C2D241C9220152270DCE9153400C67AFE34877FA4AABE1FF57E664116090`（279,401,472 B）。

> **状态：第 ② 项（命名空间）已完成并验收；第 ① 项（快捷键注册 + onCommand 派发）与
> 第 ③ 项（配置 UI）未做。** 因此 `commands` **仍在**清单适配白名单里——
> `onCommand` 目前永远不会触发，把它从白名单移除就是空壳。

---

## 一、成本表的核实结果

你给的三项里，**② 比估的小，① 比估的大**，而且有一个能省 50 KB 的关键发现。

| 件 | 你的估计 | 核实 |
| --- | --- | --- |
| ① CommandService + 全局快捷键 | 大（31 KB，依赖 `ui::Accelerator` / `GlobalAcceleratorListener`） | **实际更大**：`command_service.cc` 30.6 KB 的依赖不止这两个，还有 `extension_commands_global_registry`(12.6 KB) + `extension_keybinding_registry`(24.2 KB) + `accelerator_utils.h` + `prefs.h` + `profile.h`，**共 5 个 chrome 层文件、约 67 KB** |
| ② chrome.commands 命名空间 | 中 | **更小**：`commands.cc` 2.8 KB + `commands.json` 76 行 |
| ③ 应用快捷键 UI | 中 | 确认 |

### 省 50 KB 的关键发现

`ExtensionKeybindingRegistry`（24.2 KB）+ `ExtensionCommandsGlobalRegistry`（12.6 KB）这 37 KB
的存在意义是「把 accelerator 路由到 command，并接 UI 表面」。而 Electron 自己已经有一条
同构的路：

- `ui::GlobalAcceleratorListener`（`ui/base/accelerators/global_accelerator_listener`）**已在链接行**；
- Electron 的 `globalShortcut` API 就是 `RegisterAccelerator` + `OnKeyPressed` 的封装。

所以 ① 不需要移植那 37 KB，**用 `ui::GlobalAcceleratorListener::Observer` 直接接**
即可，新增代码约 15 KB。

### 另一个发现：数据模型免费

`extensions::Command`（`extensions/common/command.{h,cc}`，12 KB）**零 chrome 依赖**——
只有 base、extensions/common 和 ui/base/accelerators。而 `obj/ui/base/ui_base.lib`
已经在链接行里。

它没被链接的原因只是「Electron 里没人引用它」。建一个 source_set 把它编进来就行，
不用移植。

## 二、已交付：`chrome.commands` 命名空间（第 ② 项）

- `electron/shell/common/extensions/api/commands.json` —— 从 Chrome 复制，
  `implemented_in` 指向本地实现；
- `electron/shell/browser/extensions/api/commands/` —— source_set 同时编译
  `extensions/common/command.cc`（上游文件）与本地 `commands_api.{h,cc}`；
- `_api_features.json` 加 `commands`，依赖 **`manifest:commands`**（不是权限——
  `commands` 没有 APIPermissionID，`manifest:commands` 定义在
  `extensions/common/api/_manifest_features.json:127`，Electron 已依赖该 target）；
- 注册 `CommandsGetAllFunction`。

### 实测（`chrome.commands.getAll()`）

```json
[{"description":"","name":"_execute_action","shortcut":"Ctrl+Shift+U"},
 {"description":"Probe one","name":"probe-one","shortcut":"Ctrl+Shift+Y"},
 {"description":"No key","name":"probe-two"}]
```

`typeof chrome.commands` = `object`，`onCommand.addListener` 存在，
`getAll()` 按清单顺序返回且 `shortcut` 为 `ui::Accelerator::GetShortcutText()`
的平台文案。

一个已知小差异：`_execute_action` 的 `description` 是空串，Chrome 会合成
「Activate the extension」。不影响功能，后续补。

## 三、未完成：第 ① 项的设计

`onCommand` 必须真的被快捷键触发，否则 API 是空壳。设计如下：

```
CommandsRegistry : ui::GlobalAcceleratorListener::Observer,
                   extensions::ExtensionRegistryObserver,
                   base::SupportsUserData::Data
  OnExtensionLoaded  → 读清单 commands，对每个有 shortcut 的命令
                       GlobalAcceleratorListener::RegisterAccelerator(accel, this)
  OnExtensionUnloaded→ UnregisterAccelerator
  OnKeyPressed(accel)→ 反查到 (extension_id, command_name)
                       → 派发 commands.onCommand(command_name, tab)
```

关键点：

1. **快捷键冲突**：`RegisterAccelerator` 返回 false 表示已被占用。Chrome 的做法是
   保留清单默认、在 UI 里标红；我们至少要**不静默失败**。
2. **`_execute_action`**：Chrome 把它映射到 action 点击。本产品的 action 由
   `extension_action_api`（0021）处理，需要在 `OnKeyPressed` 里分流。
3. **用户覆盖**：Chrome 存在 `extensions.commands` prefs 里（`DictionaryPrefUpdate`）。
   第一版可以先只支持清单默认，把覆盖留给第 ③ 项。

## 四、仓库状态

- 内核树已提交 0029 第 ② 项；主仓库同步。
- 回归：单测 797/797、typecheck 0、downloads/contextMenus/权限验收通过、
  全量冒烟 43 文件 0 失败。
- `commands` 仍在 `unavailableExtensionPermissions` 里（第 ① 项做完才移除）。

## 五、剩余

`identity`（永不实现）。做完 ① ③ 之后本系列的权限补全就收尾了。
