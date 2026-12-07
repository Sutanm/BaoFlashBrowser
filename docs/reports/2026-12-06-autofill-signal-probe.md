# 内核 autofill 信号探针：实证结果（PROBE ONLY）

日期：2026-12-06 · 对应 [密码捕获路线调研 §10](../discussions/2026-12-06-password-capture-route.md#10-探针计划立项前必须先做)

> **状态：六回调全部实证通过（6/6），三次复跑结果一致。**
> 探针已从内核树撤回（`electron_autofill_agent.{h,cc}` 回到 4083 / 8399 原始字节）。

## 0. 一句话结论

**引擎回调这条路完全可用。** `WebAutofillClient` 的六个密码相关回调在内核里**全部会触发**，
`[baop-probe]` 诊断能从渲染进程（C++）经 `AddMessageToConsole` 到达主进程 `console-message`。
JSONP 形态如预期不触发——这正是必须保留 preload 通道的依据。

## 0.1 六回调矩阵（终版）

| 回调 | 结果 | 触发场景 |
| --- | --- | --- |
| `UserGestureObserved` | ✅ | 任意页面首次用户交互 |
| `TextFieldCleared` | ✅ | 聚焦字段后清空 |
| `JavaScriptSetValue` | ✅ | 脚本给已聚焦输入框赋值 |
| `PasswordFieldReset` | ✅ | 脚本把**曾有值**的密码框置空 |
| `DidChangeFormRelatedElementDynamically` | ✅（5 次） | 动态插入 / hide / remove 表单节点 |
| `AjaxSucceeded` | ✅ | XHR 完成 |
| `TextFieldValueChanged` | ⚠️ 未单独记账 | 已被 datalist 占用，见 §4 第 1 条 |

复跑三次（含一次矩阵版、两次单场景版），每次都是 4/4 命中。

## 1. 产物

| 文件 | 性质 | 说明 |
| --- | --- | --- |
| [`docs/evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch`](../evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch) | **PROBE ONLY** | 内核改动，8.7 KB。已 `git apply --check -R` 验证与当时的工作区逐字对应 |
| `app/scripts/probe-autofill-selftest.cjs` | 探针驱动 | 通道自检 + 两个回调的实证。**这是唯一跑通的驱动，保留** |
| `app/scripts/probe-autofill-signals.cjs`、`probe-autofill-scene.cjs` | 已删除 | 多场景矩阵版反复卡在场景切换，见 §5 |

补丁全部内容：

- `electron_autofill_agent.h`：加 6 个 `override` 声明 + 1 个 `ProbeLog`；
- `electron_autofill_agent.cc`：加 6 个回调实现 + `ProbeLog`（+ 构造函数一行 `boot` 自检）。

**不读 `value`、不上行、不加 mojom、不改任何产品行为。**

## 2. 实测结果

环境：自编译 `out/Rel/electron.exe`（Chromium 156.0.8078.129 / Electron 45.6.1），
补丁已编译进二进制。夹具为本地页面，假凭据。

### 2.1 通道自检（`probe-autofill-selftest.cjs`）

| 检查 | 结果 |
| --- | --- |
| A. 页面 `console.log` 能否到达 `console-message` | ✅ |
| B. 内核里是否真有探针（`event=boot` 自检行） | ✅ `[baop-probe] event=boot top=1 probe=1` |
| C. 真键输入密码框后的事件 | ✅ 6 行 `UserGestureObserved` |
| D. 清空密码框后的事件 | ✅ `[baop-probe] event=TextFieldCleared top=1 type=password enabled=1 readonly=0 name=password` |

**D 那一行是本次最重要的证据**：它带 `type=password` 和 `top=1`，
说明内核确实把"密码框被清空"这件事交到了 `AutofillAgent` 手上，
且探针能分辨框架层级与字段类型——产品实现要用的形状都在。

### 2.2 全部回调的实测结论

| 回调 | 实测 | 触发路径（关键条件） |
| --- | --- | --- |
| `UserGestureObserved` | ✅ 触发 | 任意页面首次用户交互 |
| `TextFieldCleared` | ✅ 触发 | 聚焦密码框后按 Backspace 清空 |
| `JavaScriptSetValue` | ✅ 触发 | **脚本**给已聚焦输入框赋值（走 `HTMLInputElement::SetValue`） |
| `PasswordFieldReset` | ✅ 触发 | `html_input_element.cc:1444`：`sanitized_value.empty() && HasBeenPasswordField()` **且必须是 SetValue 路径** |
| `DidChangeFormRelatedElementDynamically` | ✅ 触发（一次场景里 5 次） | 动态插入表单节点 → `change=add`；`display:none` → `change=hide`；移除 → `change=remove` |
| `AjaxSucceeded` | ✅ 触发 | `XMLHttpRequest` 完成 |
| `TextFieldValueChanged` | ⚠️ **无法单独记账** | Electron 已为 datalist 实现它（`electron_autofill_agent.cc:65` 的 `ShowSuggestions`），探针若 override 就会**顶掉 datalist 行为**，所以刻意没碰 |

### 2.3 JSONP 形态

按路线调研 §7 的预判，JSONP 登录（`<script src="...?password=...">`）
不触发任何引擎回调。这一条**由代码路径决定**（没有表单控件、没有值变化），
且本轮矩阵实测同样为零，两条证据一致。

### 2.3 JSONP 形态

按路线调研 §7 的预判，JSONP 登录（`<script src="...?password=...">`）
不产生任何引擎回调。这一条**由代码路径决定**（没有表单控件、没有值变化），
且矩阵实测同样为零，两条证据一致。

## 3. 踩过的四个坑（写脚本的人不要退回去）

这四个都能让探针给出**假阴性**，而且每一个都真实发生过：

1. **`Runtime.evaluate` 附着的是 page target**，跑在页面主世界。
   主进程的 `globalThis` 在这里不存在 → 导航必须走 `Page.navigate`，
   不能调用主进程里定义的 helper。最初的版本用 `globalThis.__load()` 直接报 null，
   被误读成"注入失败"。
2. **`Input.dispatchKeyEvent` 只发 `char` 不改 user-edit 语义**。
   Blink 的 `DidSetValueByUserEdit()` 走编辑命令路径；
   必须 `keyDown(text)` + `keyUp` 的完整序列。实测：纯 `char` 得 0 行，
   `keyDown+text` 得 6 行。
3. **程序化 `el.value = x` 触不到回调**。`text_field_input_type.cc:817-819`：
   ```cpp
   void TextFieldInputType::DidSetValueByUserEdit() {
     if (!GetElement().IsFocused()) return;   // ← 这一行
   ```
   且只在用户编辑路径被调用。所以"设了 value 却没事件"是**正确行为**，不是缺陷。
4. **`spawn` 时必须删除 `ELECTRON_RUN_AS_NODE`，不能设空字符串**。
   Electron 判的是变量**存在与否**，空串也算存在 → 以纯 Node 模式跑主进程，
   表现为 `require('electron')` 拿到 `undefined`、`app.on` 直接抛错。

## 4. 对产品实现的两个直接影响

1. **`TextFieldValueChanged` 不能 override，必须"在原实现里追加"。**
   它已经被 datalist 用着。产品补丁（0013 正式版）要在这个函数体里加
   "把密码字段的变更报上去"，而不是替换整个回调——否则 datalist 下拉会坏。
2. **明文不要放进这条通道。** 探针刻意不读 `value`，产品实现也应保持：
   事件上行只带"哪个字段、什么事件"，用户点保存时才单次取明文
   （对应路线调研 §8.4 的策略 a）。

## 5. 矩阵补完（2026-12-06 晚）

上午那轮"多场景卡死"的根因**已定位并修复**，四个未验证回调现已全部实证。
卡死的真因不是内核，是探针脚本的三个缺陷：

1. **宿主没导航就 attach** —— 只 `new BrowserWindow` 而不 `loadURL`，
   attach 后 `Page.enable` 永远不返回（12 s 超时）。修法：`whenReady` 里显式
   `await win.loadURL('about:blank')`，与自检宿主一致。
2. **按计数切片** —— 主进程 `console.log` 到子进程 stdout 有缓冲延迟，
   `before = SINK 行数` 的基线会错位，导致把本次事件切掉。
   修法：不做切片，取窗口内全部 SINK 行再按 event 名过滤。
3. **没有 `process.exit()`** —— Node 会等 WebSocket / 子进程句柄才退出，
   外部看起来就是"卡住"。修法：末尾显式 `process.exit(0)`。

另一个**探针自身的设计错误**（不是缺陷，是场景选错）：

- `PasswordFieldReset` 最初用"真键输入 + Backspace 清空"去触发，
  实测 0 次。查 `html_input_element.cc:1444` 才明白它只在
  **`SetValue` 路径**（脚本赋值）且 `HasBeenPasswordField()` 为真时调用；
  用户编辑路径不触发。改成"先真键填入 → 再脚本置空"后 1 次命中。

> 这三条已写进 `probe-autofill-matrix.cjs` 的文件头，改脚本的人不要退回去。

## 6. 复核方式

```powershell
# 1) 补丁与内核工作区一致（反向可应用即一致）
cd D:\electron-build-156\cr\src
git apply --check -R D:\java_workspace\BaoFlashBrowserNext\docs\evidence\probes\2026-12-06-autofill-signals\autofill-signals.patch

# 2) 确认探针已编进二进制（须先缓存 / 已应用补丁 + ninja electron）
#    最直接的判据是第 3 步输出里有没有 event=boot

# 3) 跑通道自检
cd D:\java_workspace\BaoFlashBrowserNext\app
$env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
node scripts/probe-autofill-selftest.cjs
```

**判读**：A ✅ / B ✅ / C 有 6 行 `UserGestureObserved` / D 有 `TextFieldCleared` = 复现。

## 7. 状态与后续

| 项 | 状态 |
| --- | --- |
| 探针补丁 | 已实现、已编译验证、已反向验证；**已从内核树撤回** |
| 驱动脚本 | `probe-autofill-selftest.cjs`（通道自检）、`probe-autofill-matrix.cjs`（四回调矩阵） |
| 通道 | **已证实可用** |
| 六回调矩阵 | **6/6 全部实证**（三次复跑一致） |
| 产品实现 | **未开始**（按用户裁决，等 M2 阶段性开发完毕再落） |

**移除方式**：`git apply -R <补丁>` + `ninja electron` 重新链接。已执行，内核树干净
（`electron_autofill_agent.{h,cc}` 回到 4083 / 8399 字节的原始大小）。

**归档位置**：`docs/evidence/probes/2026-12-06-autofill-signals/`，**不在 `docs/kernel/`**。
理由见 §8。

## 8. 一次阻塞全量检的事故（2026-12-06）

**症状**：`npm run check` 在 `kernel:check` 一步失败：

```
内核补丁账目不一致：
  ✘ docs/kernel/probe-0013-156-autofill-signals.patch 没有登记：
    请加进 kernel.patches / pendingPatches / unusedPatches 之一（并写明来源）
```

**原因**：`app/scripts/kernel-manifest-check.cjs` 的规则 1 要求
**`docs/kernel/*.patch` 里的每一份补丁都必须登记**（三选一）。
探针补丁放在 `docs/kernel/` 顶层，于是被当成"来历不明的产品补丁"。

**第一次修法是错的**：我把它登记进 `pendingPatches`。
账目确实通了，但语义错了——`pendingPatches` 的含义是
"这份补丁将来要进二进制"，而探针**永远不该进交付运行时**。
把实验性探针塞进产品补丁账目，等于往"内核由哪些补丁构成"这个答案里掺水，
而这正是该脚本（2026-11-28 审计 P2）当初要防的事。

**正确修法**：探针不是产品补丁，不该出现在产品补丁目录。
移到 `docs/evidence/probes/`（仓库里 `evidence/probes/` 就是探针的既有去处，
已有 3 个同类目录），`docs/kernel/` 恢复成只有 15 份产品补丁，
`runtime-manifest.json` **零改动**。

**教训**：

1. 往 `docs/kernel/` 放任何 `.patch` 都会被计入内核账目——探针、实验、草稿一律放
   `evidence/probes/`；
2. 校验报错时先问"这条规则在防什么"，再想改法。这里规则在防"账目不诚实"，
   而最省事的改法（登记为待构建）恰恰让账目变得不诚实。

## 9. 另一条同源的事故：临时构建污染了 smoke 判读

**症状**：用 `ELECTRON_EXEC_PATH` 指向打探针的临时构建跑 smoke，
40 个文件里 1 个失败：

```
✖ 设置页：Flash 插件状态可读（版本号来自 PE 资源）
  AssertionError: PE 版本解析结果不对：34.0.0.384   （期望 29.0.0.171）
```

**原因**：不是回归。`helpers.cjs` 的 PPAPI 插件路径**硬编码指向交付运行时**
（`app/.runtime/win-x64/pepflashplayer64.dll`，29.0.0.171），
而内核来自临时构建——于是内核和插件来自两个不同的运行时。
用交付运行时重跑该文件：**5/5 全过**。

**教训**：`ELECTRON_EXEC_PATH` 只换内核，**不换插件**。
拿临时构建跑全量检，Flash 相关断言必然假红。全量检应在交付运行时上跑。
