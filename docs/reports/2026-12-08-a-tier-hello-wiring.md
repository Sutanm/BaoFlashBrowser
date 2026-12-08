# A 档接线：Windows Hello 成为查看密码的默认方式

日期：2026-12-08 · 承接 [打包](2026-12-08-native-view-gate-packaging.md)

> **状态：已交付并真机验证。** 用户实测：点「查看」弹出 Windows Hello，
> 输入 PIN 通过后看到明文——**不再需要另设一个查看密码**。

## 0. 回答最初那个问题

> 怎么查看密码还要设置密码？不是直接用 Windows 的 pin 吗？

现在就是直接用 Windows 的 PIN。

## 1. 产品语义

| 情况 | 验证方式 |
| --- | --- |
| Windows Hello 可用 | **hello**（PIN / 指纹 / 人脸）——默认，不需要任何额外设置 |
| Hello 不可用、设过查看密码 | **password**（C 档，PBKDF2） |
| 两者都没有 | `not-configured` |

**Hello 优先**（`preferredAuthMethod`）与 Chromium 一致：
`ChromePasswordManagerClient::IsReauthBeforeFillingRequired` 先走 `device_reauth`，
不可用才降级。

一处关键变化：`viewGateStage` 的 `not-configured` 判据从「没设查看密码」
改成「**两种方式都没有**」。机器开着 Hello 时，用户不该被要求再设一个口令。

## 2. 判定顺序仍然只有一套

A 档和 C 档**共用** `viewGateStage` 的顺序（库可解密 → 条目存在 → 锁定 → 验证）。

这不是省事：两套入口若各写一套顺序，"先弹验证框、再发现没有这条密码"那个坑
会在其中一条上重现。探针专门验了这条——Hello 场景下查不存在的条目，
**不会弹对话框**（`verifyWithHello` 在 `no-entry` 阶段就返回）。

## 3. Hello 失败**不进**我们的失败计数

`authCodeForHello`：

| Hello 结果 | 我们的码 | 计入失败？ |
| --- | --- | --- |
| `verified` | `ok` | — |
| `canceled` / `retries-exhausted` | `cancelled` | **否** |
| `device-not-present` / `disabled-by-policy` / `device-busy` / `not-configured` | `backend-unavailable` | **否** |

理由：`denied` 是"口令输错"的语义，也是**唯一**会计入连续失败次数的码
（`countsAsFailure`）。Hello 没有口令可输错：

- 取消/重试耗尽：**Windows 内部已经做了节流**，我们再记一笔等于双重惩罚；
- 设备/策略问题：不是用户的问题。

所以 Hello 走完后连续失败计数**不动**——锁定机制只服务 C 档。
单测里有一条结构性断言：**任何 Hello 结果都不会变成 `denied`**。

> 如果混在一起，用户会在"指纹没按好"之后被我们锁 30 分钟。

## 4. HWND 由主进程取，渲染层连这个参数都没有

`UserConsentVerifierInterop::RequestVerificationForWindowAsync` 需要 HWND
决定对话框附着哪个窗口（不传会跑到窗口后面，Chromium `authenticator_win.cc:311` 同款）。

我们的做法：

```ts
// password-ipc.ts
const window = BrowserWindow.fromWebContents(event.sender)
const hwnd = window.getNativeWindowHandle()
```

**不接受渲染层传来的 HWND**——那等于让页面指定"对话框弹到哪"，
是把主进程的一个系统级能力交给网页。`GateBridge.revealWithHello(id)` 就只有 id。

## 5. 渲染层

`PasswordsPanel.vue`：`gateStatus` 多了 `method` 字段，界面据此决定显示
「用 Windows Hello 验证」按钮还是查看密码输入框。

文案（`en-US.json` 同步）：

> 用 Windows 验证你的身份（PIN、指纹或人脸）。密码不会离开系统。

## 6. 验收

### 6.1 单元测试（754 条全过，新增 32 条）

`view-gate.test.ts`（36 条）：
- `preferredAuthMethod`：Hello 优先、降级、都没有；
- `viewGateStage`：只开 Hello 也能验；两种都没有才 `not-configured`；
- `authCodeForHello`：**任何结果都不产生 `denied`**。

`view-gate-service.test.ts`（32 条）：
- Hello 可用 + 没设密码 → `verify` / `hello`；
- 同时有时优先 Hello；
- 取消与重试耗尽**不消耗尝试次数**；
- 条目不存在时**不弹对话框**；
- 锁定期内 Hello 也被拒。

### 6.2 门禁探针（14/14）

```
未设查看密码时的阶段 = verify          ✅ {"stage":"verify","method":"hello",...}
门禁方式是 hello（A 档优先于查看密码）    ✅ hello
错误查看密码被拒                       ✅ {"code":"denied"}
连错 5 次触发锁定                      ✅ {"code":"locked"}
锁定期内正确密码也被拒                   ✅ {"code":"locked"}
锁定状态跨进程持久化                     ✅ {"stage":"locked"}

结果：PASS (14/14)
```

### 6.3 真机（用户手动）

`PROBE_HELLO=1` 时探针会真弹 Hello。用户实测：**弹窗出现 → 输入 PIN → 通过并拿到明文**。

所以探针里那条交互验证做成了开关（默认跳过）：自动化套件不该卡在等人的指纹上，
但完整验一次仍然是一条可复现的命令。

### 6.4 打包产物（6/6）

```
打包后的应用报了 Hello 可用性            ✅ "available"
**Hello 报告为 available**           ✅ available
```

## 7. 过程中修的三处自造缺陷

### 7.1 播种探针漏改（连带 10 项失败）

`probe-view-gate.cjs` 还在用「Ctrl+A + Backspace 清空」触发捕获。
2026-12-08 起清空**不再算提交**，于是播种失败，14 项里 10 项连带挂掉。

当时那项改动只同步到了 `probe-password-save` 与 `probe-password-autofill`，**漏了第三个**。

> 教训：改一条被多处复用的测试手法时，得**搜一遍全仓**，不能凭印象改。

### 7.2 断言写成了"只在本机为真"

原来那条「未设置查看密码时被拦（not-configured）」在 Hello 可用的机器上**必然假**。
改成按机器实际情况断言（`hello → verify`，否则 `not-configured`），
两种机器都为真。

> 这类断言的特点是"本机绿、换机红"，很容易被当成 flake 忽略。

### 7.3 交互验证不能进自动化

第一版直接跑 Hello 验证，会**卡在等人的指纹**上（探针里写了 4 秒窗口看着像超时）。
改成 `PROBE_HELLO=1` 才跑，默认跳过并打印一行说明。

## 8. 决定：**不做**二级降级（CredUI）

Chromium 的第二级是 `CredUIPromptForWindowsCredentials`（弹凭据框要 Windows 账户密码）。
我们**不实现**，理由：

1. **C 档已经堵住漏洞**：没 Hello 的用户能设查看密码，功能不会 brick。
   CredUI 只是让这类用户少记一个口令——**体验优化，不是功能缺口**。
2. **成本远超收益**：要走通需要 `CredUIPromptForWindowsCredentials` +
   `CredPackAuthenticationBuffer` + `LsaLogonUser` + SID 比对，还要处理空密码、
   域账户、智能卡。Chromium 那份 `password_manager_util_win.cc` 有 391 行，大半是这些边角；
   他们有全平台测试矩阵，我们没有。
3. **面对的群体比想象的窄**：CredUI 要的是**账户密码**。没设 Hello 的人里，
   相当一部分是 Microsoft 账户只记得 PIN、早忘了账户密码——这条对他们无用。
4. **少一步校验就是漏洞**：Chromium 在 `password_manager_util_win.cc:365-372`
   专门写明那个对话框**允许切换成别的账户**，所以必须校验凭据属于当前登录用户。
   省掉这步等于让人拿别人的账户密码通过门禁。

### 8.1 替代做法（更便宜）

在"两种验证方式都没有"时，界面多一行提示，引导用户去系统设置里开 Hello：

> 也可以在 Windows 设置 → 账户 → 登录选项 里开启 Hello（PIN、指纹或人脸），
> 之后查看密码就不用再记这个口令。

用户原本的抱怨就是"为什么还要再设一个密码"。告诉他系统里点一下就能免掉，
比我们自己再写一条 300 行的原生验证路径划算；而且 Hello 的体验本来就比凭据框好。

### 8.2 什么情况下会改主意

如果实际用户里 `not-configured`（既没 Hello 也没设口令）占比高到有人在抱怨，
那时再上 CredUI 也不迟。**现在没有这个证据。**

## 9. 仍未做

1. ~~**公开包签名是否覆盖 `.node`**~~ —— **已修（2026-12-08 审计 P2）**：
   `pack-win.cjs` 用同一份证书补签原生模块并把结果写进 `manifest.json` 的
   `nativeModules`，`release-gate.cjs` 对实物逐个重新验签、清单必须逐个登记为
   `verified === true`；公开包有未验证的原生模块直接拒绝产出。
   详见[打包报告 §8](2026-12-08-native-view-gate-packaging.md#8-仍未做)；
2. **`setPassword` 在 Hello 可用时的可达性**：已核实——`gateMethod === 'hello'`
   分支排在 `!gateConfigured` 之前，Hello 可用时用户**看不到**设置查看密码那一屏。
   所以不存在"我设了密码为什么不用"的困惑。

## 10. 复核

```powershell
cd app
npm run native:build     # 需要 VS 2022 + Windows SDK
npm run build

$env:ELECTRON_EXEC_PATH = '...\electron.exe'
node scripts/probe-view-gate.cjs                    # PASS 14/14

$env:PROBE_HELLO = '1'                              # 要人配合：会弹 Hello
node scripts/probe-view-gate.cjs
```
