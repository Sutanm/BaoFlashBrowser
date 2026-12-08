# 可行性验证：Windows Hello 走 Node-API 原生插件

日期：2026-12-08 · 对应 [P3 查看门禁 §6](2026-12-07-p3-view-gate.md#6-未做a-档windows-系统凭据对话框)

> **结论：可行。** 自编译 Electron 运行时能加载 Node-API 插件，
> 并能成功调用 WinRT 的 Windows Hello —— `checkAvailability` 返回 `Available`。

## 0. 这一步只回答一个问题

P3 交付的是 **C 档**（用户自定义查看密码）。用户问：

> 怎么查看密码还要设置密码？不是直接用 Windows 的 pin 吗？

要回答这个问题，必须先确认**技术上走不走得通**：
自编译内核的 Electron 里能不能加载原生插件、能不能调到 Windows Hello。

不能的话，整个 A 档方案要换（比如退回 PowerShell 子进程——那正是
2026-09-20 事故的超时来源，不该再引回来）。

## 1. Edge / Chrome 实际怎么做的（源码实证）

不是查文档，是读本机检出的 Chromium 156 源码。

### 入口判定

`chrome/browser/password_manager/chrome_password_manager_client.cc:762`

```cpp
bool ChromePasswordManagerClient::IsReauthBeforeFillingRequired(
    device_reauth::DeviceAuthenticator* authenticator) {
  ...
  return GetPasswordFeatureManager()->IsBiometricAuthenticationBeforeFillingEnabled();
}
```

### 两级实现

`chrome/browser/device_reauth/win/authenticator_win.cc:362`

```cpp
if (base::win::GetVersion() >= base::win::Version::WIN11) {
  PerformInteropWindowsHelloAuthenticationAsync(...);   // 一级：Windows Hello
  return;
}
PerformWindowsHelloAuthenticationAsync(...);
```

**一级（Win11）** — `:320`，WinRT `UserConsentVerifier`：

```cpp
factory->RequestVerificationForWindowAsync(
    hwnd,
    HStringReference(message).Get(),
    __uuidof(IAsyncOperation<UserConsentVerificationResult>), &async_op);
```

传 **HWND**（`:311`）：否则对话框不附着窗口，会跑到后面去。
**PIN / 指纹 / 人脸由系统自己处理，应用拿不到任何凭据，只拿到结果枚举。**

**二级（Win10 或 Hello 不可用）** — `password_manager_util_win.cc:353`：

```cpp
err = CredUIPromptForWindowsCredentials(
    &cui, err, &auth_package, nullptr, 0, &cred_buffer, &cred_buffer_size,
    nullptr, CREDUIWIN_ENUMERATE_CURRENT_USER);
```

拿到凭据后**必须校验它属于当前登录用户**（`:365-372` 的注释说得很清楚：
那个对话框允许用户切到别的账户），具体用 `LsaLogonUser(..., Interactive, ...)`
（`:142`）验证，失败重试 3 次（`kMaxPasswordRetries = 3`）。

### 线程模型（这条最容易被做错）

`authenticator_win.cc:371-380` 的注释：

> Posting authentication using the new API on a background thread causes
> Windows Hello dialog not to attach to Chrome's UI and instead it is visible
> behind it. Running it on the default thread isn't that bad because the thread
> itself is not blocked...

即：**在 UI 线程发起，但不阻塞** —— 挂 Completed 回调。

## 2. 我此前说错的一件事

我说过：「A 档要引入原生模块，每次升级内核都要重编」。

**这个说法不对。** 用 **Node-API（N-API）** 时 ABI 稳定，**跨 Electron 版本不需要重编**
（本次实测的插件是按 Node 24.18.0 的头文件编的，在 Electron 45.6.1 / Node 24.23.0 里正常加载）。
只有用 V8 / NAN API 才需要每次重编。

维护成本比我之前估的低得多。

## 3. 实现（最小）

| 文件 | 作用 |
| --- | --- |
| `app/native/view-gate/binding.gyp` | node-gyp 配置（`/utf-8`、链接 `runtimeobject` + `windowsapp`） |
| `app/native/view-gate/src/view_gate_win.cc` | 约 280 行：`checkAvailability` / `verify` |
| `app/scripts/probe-view-gate-native.cjs` | 可行性探针（6/6） |
| `app/package.json` | `npm run native:build` |

设计要点（都来自 Chromium 的做法）：

1. **在调用线程发起**，用 `IAsyncOperationCompletedHandler` + `napi_threadsafe_function`
   把结果送回 JS —— 主线程不阻塞；
2. **传真实 HWND**，让对话框附着窗口；
3. WinRT 激活失败时**同步回一次错误**，不把 Promise 挂死。

## 4. 验收结果

```
运行时：electron=45.6.1  node=24.23.0  modules=150

插件能被 Electron 主进程 require        ✅  exports=checkAvailability,verify
导出 checkAvailability 与 verify      ✅
checkAvailability 有回调（不挂死）       ✅  {"error":null,"value":0,"hr":0}
checkAvailability 返回合法枚举值        ✅  Available (0)
verify 同步返回、不抛异常                ✅  sync=0ms
**发起验证后主线程未被阻塞**              ✅  定时器 51ms 内触发（50ms 预期）

结果：PASS (6/6)
```

`Available` 表示**这台机器支持 Windows Hello**。

## 5. 过程中修掉的两个自造缺陷

### 5.1 缓冲区越界写

```cpp
std::u16string message(message_length, u'\0');
napi_get_value_string_utf16(env, argv[1], message.data(), message_length + 1, ...);
//                                                              ^^^^^^^^^^^^^^^^ 越界 1 个 wchar_t
```

按 `length` 分配、按 `length+1` 写入。已改成先分配 `length + 1` 再 `resize`。

### 5.2 导出属性不可枚举

`napi_default` 没有 `napi_enumerable`，`Object.keys(mod)` 返回空——
探针一开始报「导出为空」，但函数其实能用。改成 `napi_default_jsproperty`。

> 第二条如果只靠"能调用"来验，会一直是绿的；是探针断言了 `Object.keys` 才暴露。

## 6. 环境要求（复现用）

| 项 | 本机实测值 |
| --- | --- |
| MSVC | VS 2022 Build Tools，`C:\BuildTools`，MSVC 14.44.35207 |
| Windows SDK | 10.0.26100.0（`UserConsentVerifierInterop.h` 在 `um/`） |
| Node 头 | node-gyp 缓存 `24.18.0`（离线可用） |
| 构建命令 | `npm run native:build` |

两个必踩的坑：

- **必须加 `/utf-8`**：源码里有中文注释，MSVC 无 BOM 时按 ANSI 解码会吃掉引号，
  报「常量中有换行符」；
- **`RuntimeClass_...` 是 `extern const WCHAR[]` 不是 `constexpr`**，
  只能取指针，不能用于常量表达式。

## 7. 下一步（尚未做）

1. 把 `view_gate_win.node` 接进 `main/view-gate.ts`，作为 **A 档**；
2. C 档保留为降级（Hello 不可用 / 非 Windows）；
3. 补 **第二级** `CredUIPromptForWindowsCredentials`（Win10 且 Hello 不可用）；
4. 打包：`pack-win` 要把 `.node` 拷进产物（当前它只在 `build/Release` 下）。

### 7.1 打包这条要先想清楚

`.node` 是**原生二进制**，进了产物就有签名与体积问题。至少要考虑：

- `asar` 里不能直接 `require` 原生模块（要 `asarUnpack`）；
- 用户机器可能没有 VC++ 运行时（本插件用 `/MD`，依赖 `vcruntime140.dll`）。

## 8. 复核

```powershell
cd app
npm run native:build                        # 编译插件

$env:ELECTRON_EXEC_PATH = '...\electron.exe'
node scripts/probe-view-gate-native.cjs     # PASS 6/6
```
