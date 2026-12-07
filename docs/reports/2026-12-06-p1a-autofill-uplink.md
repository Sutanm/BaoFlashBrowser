# P1-a：内核 autofill 事件上行

日期：2026-12-06 · 对应 [P 系列立项 §3.1](../kickoff/p-series-password.md#31-内核补丁0013-正式版)

> **状态：已交付、已进交付运行时并通过通道验收（2026-12-06）。**
> 内核补丁 0013 已登记进 `kernel.patches`，tag 追加 `+autofill-event-uplink`，
> 归档已重导出。应用层 P1-b 未开始。

## 0. 一句话

把 Blink `WebAutofillClient` 的**七个**表单回调（六个密码相关 + `TextFieldValueChanged`）
从一个**打日志的探针**改造成**真正的 mojom 上行通道**，事件在 `webContents` 上以
`autofill-event` 交给应用层。**不占用 `webContents.debugger`**，因此与 M3 的 CDP Hub 解耦。

## 1. 产物

| 项 | 位置 |
| --- | --- |
| 内核补丁 | [`docs/kernel/0013-156-autofill-event-uplink.patch`](../kernel/0013-156-autofill-event-uplink.patch)（15 KB，5 个文件） |
| 通道验收探针 | `app/scripts/probe-autofill-channel.cjs` |
| datalist 回归探针 | `app/scripts/probe-datalist-regression.cjs` |
| 清单登记 | `runtime-manifest.json` 的 `kernel.patches` + tag + exe 哈希 |

## 2. 改了什么

| 文件 | 改动 |
| --- | --- |
| `shell/common/api/api.mojom` | 新增 `AutofillEventKind` / `AutofillFormChange` / `AutofillFieldKind` 三个枚举与 `AutofillEvent` 结构；`ElectronAutofillDriver` 增 `NotifyAutofillEvent` |
| `shell/renderer/electron_autofill_agent.{h,cc}` | override 六个密码回调；`TextFieldValueChanged` **追加**上行；新增 `NotifyAutofillEvent()` 组装事件 |
| `shell/browser/electron_autofill_driver.{h,cc}` | 收事件 → `webContents.emit('autofill-event', dict)` |

### 2.1 事件形状

```js
webContents.on('autofill-event', (e) => {
  e.kind          // 0..6，对应 AutofillEventKind
  e.fieldId       // DOM node id；0 = 该事件无具体字段
  e.fieldKind     // 0 unknown / 1 password / 2 username
  e.formChange    // 0..4，仅 kind=FormElementChanged 有意义
  e.wasAutofilled // 仅 kind=JavaScriptSetValue
  e.valueChanged  // 仅 kind=JavaScriptSetValue
  e.isMainFrame   // 跨站子帧里的事件为 false
})
```

`AutofillEventKind` 顺序：`UserGestureObserved, TextFieldCleared, PasswordFieldReset,`
`JavaScriptSetValue, FormElementChanged, AjaxSucceeded, TextFieldValueChanged`。

### 2.2 三条设计约束（写进代码注释，不要改回去）

1. **不携带任何输入值** —— 探针实测断言了这一条（`不携带输入值 ✅`）；
2. **字段身份用 DOM node id**，不用 CSS 选择器（选择器会被站点改写）；
3. **`TextFieldValueChanged` 只能追加，不能 override** —— 它被 datalist 用着。

## 3. 验收

### 3.1 通道验收（`probe-autofill-channel.cjs`）

```
收到 autofill-event：9 条
  JavaScriptSetValue     fieldId=3  field=password  wasAutofilled=false valueChanged=true main=true
  PasswordFieldReset     fieldId=3  field=password  main=true
  FormElementChanged     change=add   main=true
  FormElementChanged     change=hide  main=true
  FormElementChanged     change=remove main=true
  AjaxSucceeded          main=true

JavaScriptSetValue             ✅
PasswordFieldReset             ✅
FormElementChanged             ✅
AjaxSucceeded                  ✅
不携带输入值                    ✅
字段身份（DOM node id）         ✅ 3 条带 fieldId
isMainFrame 全部为主框架         ✅
结果：PASS
```

两次复跑结果一致（均 9 条事件）。

### 3.2 datalist 回归（`probe-datalist-regression.cjs`）

**对照实验**（这是本次最重要的一条方法论）：

| 运行时 | 输入 | 选中 | 结论 |
| --- | --- | --- | --- |
| 干净运行时（无 P1-a） | `lap` | `Eric Clapton` | ✅ PASS |
| P1-a 二进制 | `lap` | `Eric Clapton` | ✅ PASS |

两组**逐字相同**，证明"追加而非替换"的做法没有影响 datalist。

> **半路出过两次假 FAIL**，都记在这里免得后人重踩：
> 1. 用 `element.focus()` + 键名写 `ArrowDown` 驱动 → 干净运行时同样 FAIL。
>    真因是**弹窗需要真实用户手势**，JS focus 不建立 suggestion；
> 2. 改用 CDP `Input.dispatchKeyEvent` → 仍是 FAIL。
>    真因是 `sendInputEvent` 只能在**主进程**侧调用，CDP 在这里没有可 evaluate
>    主进程的 session（`Target.getTargets` 里没有 `browser` 类型）。
>
> 最终做法：**宿主自己驱动**（`webContents.sendInputEvent`，完全照 Electron 官方
> `spec/autofill.spec.ts` 的序列），探针只读结果。
> **没有对照组就会把这两次误判成产品回归。**

## 4. 账目口径（一个容易做错的地方，含一次自我纠正）

补丁**先登记在 `pendingPatches`，导出运行时后才移进 `patches`**。

原因：`patches` 的语义是"**在这个交付二进制里**"。刚写完补丁时，
`app/.runtime/win-x64/electron.exe` 还没换——哈希仍是 `03A731…`，`tag` 里也没有 0013。

一开始我把它直接登记进 `patches`，`kernel:check` 也通过了，但那是**不诚实的账目**：
清单会说这个二进制由 0013 构成，而实际不是。当时改回 `pendingPatches` 并写明待办。

**2026-12-06 晚已按计划走完导出**（见 §4.1），所以现在它是 `patches`。

> **`kernel:check` 通过不等于账目正确**——它只校验"每份补丁都有归属"，
> 不校验归属得对不对。这条教训两轮都在起作用。

### 4.1 导出运行时（2026-12-06）

| 项 | 旧 | 新 |
| --- | --- | --- |
| `electron.exe` SHA-256 | `03A731…` | `1529ED…549E464` |
| 体积 | 279,163,392 B | 279,168,000 B（+4.6 KB） |
| tag | `…+sharedimage-refcount` | `…+sharedimage-refcount+autofill-event-uplink` |
| 补丁归属 | 3 份 | 4 份（0013 加入） |

步骤与验证：

1. 停掉占用运行时的 electron 进程（否则 `Copy-Item` 报「无法在使用用户映射区域打开的文件上执行」）；
2. 拷入 `out/Rel/electron.exe` → 确认哈希与清单一致；
3. `npm run runtime:check` ✅（tag 已带 `+autofill-event-uplink`）；
4. **在交付运行时上重跑通道探针** → 9 条事件、PASS（证明 0013 真的在二进制里，不是只在临时构建）；
5. `npm run runtime:export` → `dist/runtime-win-x64-…-internal.zip`（464 文件 / 177 MB，
   ZIP SHA-256 `5DD62660…68CD230`）；
6. `npm run runtime:roundtrip` → **通过**（internal + byop 二次往返都过）；
7. `npm run check` → 全绿（`kernel:check` 4/0/12，smoke 40 文件 0 失败）。

## 5. 踩过的编译坑

| 症状 | 原因 | 修法 |
| --- | --- | --- |
| `incomplete type 'gin_helper::Dictionary'` | 只有前置声明 | `#include "shell/common/gin_helper/dictionary.h"` |
| `no viable conversion from AutofillEvent to AutofillEventPtr` | mojom 生成的是 `mojo::StructPtr` | 用 `mojom::AutofillEvent::New()` 再 `std::move` |

## 6. 未做

- **应用层消费（P1-b）**：`password-capture.ts` 还没写，现在事件到 `webContents` 就没人接；
- **跨站 iframe 未单独验证**：探针里所有事件 `isMainFrame=true`。子帧事件按设计应该
  带 `false`，但没有真正构造出跨源子帧里的用户编辑来验证；
- **`TextFieldValueChanged` 未计入验收矩阵**：它被 datalist 逻辑占用，探针只做了
  "不破坏"的回归，没有单独断言它能上报。

## 7. 复核

```powershell
$env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'
cd app
node scripts/probe-autofill-channel.cjs      # 期望 PASS，9 条事件
node scripts/probe-datalist-regression.cjs   # 期望 PASS，选中 Eric Clapton
```

补丁与内核树一致性：

```powershell
cd D:\electron-build-156\cr\src
git apply --check -R D:\java_workspace\BaoFlashBrowserNext\docs\kernel\0013-156-autofill-event-uplink.patch
```
