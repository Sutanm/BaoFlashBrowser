# P 系列立项：密码自动捕获与自动填充

**状态：立项待批（2026-12-06 起草）。** M2 已本机功能验收（`b6aa3c3` / 2026-12-06），
本文提交前所有前置探针已完成。

> 本系列**不属于** M2 退出条件，也不属于 M3 的 A2–A6。
> 它独立编号，理由见 §1.3。裁决记录：[密码捕获路线调研 §11](../discussions/2026-12-06-password-capture-route.md#11-待裁决)。

---

## 1. 定位

### 1.1 为什么单独立项

| 若放进…… | 问题 |
| --- | --- |
| M2 | M2 已验收，退出条件里没有密码；回填会破坏已封板的验收口径 |
| M3 · A2–A6 | 那几条是 Agent/自动化工作流，密码不是自动化能力 |
| 不立项 | 用户已明确「自动捕获自动填充必须有」 |

### 1.2 与 CDP Hub 解耦（关键技术前提）

老项目把捕获建在 CDP 上，照搬就会让密码功能**硬依赖 M3 的 A2（CDP Hub）**。

2026-12-06 的内核探针证明这条路可以绕开：Blink 的 `WebAutofillClient`
已经由 Electron 挂在**每一个 RenderFrame** 上（`renderer_client_base.cc:364`），
六个密码回调**全部实测可触发**（[探针报告](../reports/2026-12-06-autofill-signal-probe.md)）。

**结论：P 系列不占用 `webContents.debugger`，与 A2 完全解耦。**

### 1.3 与 M3 的关系

不冲突。M3 该做 A2–A6 就做；P 系列并行推进，两者只在「Activity Lease 的 owner 集合」
上有交集（P 需要新增 `password` owner，见 §4.3）。

---

## 2. 三个增量

| 增量 | 交付物 | 依赖 | 可独立验收 |
| --- | --- | --- | --- |
| **P1** 捕获与填充 | 内核正式补丁 + 应用层捕获/填充服务 | 无（探针已证路） | ✅ |
| **P2** 保险库 | SQLite 密文条目 + safeStorage 密钥 | P1 | ✅ |
| **P3** 查看门禁与管理页 | OS 验证 / 查看密码 + 管理 UI | P2 | ✅ |

**P1 不含持久化**：先证明「能捕获、能填对」，用开发态临时存储。这样能最早拿到价值，
也把最难的内核改动单独隔离出来验收。

---

## 3. P1：捕获与填充

### 3.1 内核补丁（0013 正式版）

基于已验证的探针补丁（`docs/evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch`），
但**不是**简单改名——探针与产品实现有三处实质差异：

| 项 | 探针做法 | 产品必须改成 |
| --- | --- | --- |
| 上报通道 | `AddMessageToConsole` 打日志 | **mojom 上行**到浏览器进程（新增 `ElectronAutofillDriver.NotifyAutofillEvent`） |
| `TextFieldValueChanged` | 刻意不碰 | **在原实现里追加**，不能 override——它被 datalist 用着（`electron_autofill_agent.cc:65`），顶掉会坏下拉 |
| 明文 | 完全不读 value | 事件不带值；用户点保存时才由渲染进程单次读取上行（策略 (a)，见路线调研 §8.4） |

**改动面**（4 处，与路线调研 §8.2 一致）：

1. `shell/common/api/api.mojom`：`ElectronAutofillDriver` 增 `NotifyAutofillEvent(AutofillEvent)`；
2. `shell/renderer/electron_autofill_agent.{h,cc}`：六回调组装事件 + 上行；
3. `shell/browser/electron_autofill_driver.{h,cc}`：接住并转成 `webContents` 事件；
4. 应用层 `app/src/main/password-capture.ts`（新建）：消费事件、去重、调度填充。

**方向别搞反**：`ElectronAutofillAgent` 是浏览器→渲染（现有 `AcceptDataListSuggestion` 就是），
`ElectronAutofillDriver` 才是渲染→浏览器（`electron_autofill_agent.cc:240` 已证）。

### 3.2 引擎覆盖不到的部分：JSONP（必须保留）

**用户裁决 2026-12-06：必须支持老站点（7k7k）。**

7k7k 的登录是 `<script src="...Post_pay.php?username=&password=">`，没有表单控件、
没有值变化，**引擎拿不到**。这块必须保留 preload 通道：

- 走 `contextBridge.executeInMainWorld`（Next 的 Ruffle 已在用，`app/src/preload/page.ts:90`）；
- 保留 `script.src` / `img.src` / `fetch` / `XHR` / `sendBeacon` 的 URL 与 body 解析；
- **不需要 CDP**。

> **代价必须写在这里**：这是唯一改写页面主世界的部分。站点 SDK、完整性检查、
> 自己的防爬脚本都可能被影响。老项目接受了这个代价，因为它同时也换了「能捕获 JSONP」。

### 3.3 填充

复用老项目已验证的不变量（`buildPasswordFillExpression`）：

- `usable()` 五判据（disabled / readOnly / hidden / computed style / rect 尺寸）；
- `setNativeValue()`：原生 setter + `_valueTracker` 回滚 + 派发 `input`/`change`；
- `hintValue()`：**提示文字不算已填**（7k7k `#un_name` 的坑）；
- 拒绝 `autocomplete=new-password` / `one-time-code`、拒绝注册表单；
- **绝不自动提交**；
- 不抢用户输入：判据是「此刻表单里有没有用户内容」，不是「用户动过手就再也不填」。

**未来可优化**：内核侧 `WebInputElement::SetAutofillValue()` 是原生填充路径
（Electron 的 `AcceptDataListSuggestion` 已在用），比手工派发事件更可靠。
但它是同步 C++ 调用，P1 先用已验证的 JS 路径，把这条列入 P1 的「可选优化」。

### 3.4 调度

沿用老项目实测有效的三层：

| 层 | 参数 | 来源 |
| --- | --- | --- |
| 页面就绪阶梯 | `120/300/700/1500/3000/8000/20000/30000 ms` | 2026-11-10 真机反馈（清空后 3 s 才填太慢） |
| `no-form` 补偿 | 200 / 600 ms 两次，有上限 | 同上 |
| 表单信号 debounce | 100 ms | 老项目 `notifyPasswordFormDetected` |

### 3.5 必交用例（从老项目 15 个测试里挑，别重新发明）

| 用例 | 守什么 |
| --- | --- |
| `password-capture-lifecycle` | 捕获挂载/拆卸时机 |
| `password-autofill-rearm` | 「先插入后显示」登录层的重武装 |
| `password-autofill-must-not-fight-user` | 打字后连点 6 次不被覆盖；清空后 ≤1.5 s 填回 |
| `password-form-observer` | 只发 presence 信号、不读 value |
| `password-fill-policy` | 站点/URL 选择与去重 |
| `automation-password-cdp-isolation` | 未来与自动化互斥（P1 阶段可跳） |

**探针已证明的回归点**（新增，老项目没有）：

- 跨站 iframe（OOPIF）里登录能捕获——老项目**长期做不到**；
- 加载期捕获（不等 `did-stop-loading`）——老项目 7k7k 被拖 30 s 的根因。

---

## 4. P2：保险库

### 4.1 关键结论：自研 keyring 整套退役

**实测（2026-12-06，交付运行时 Electron 45.6.1 / Windows 11）**：

```
isAsyncEncryptionAvailable  true
encryptStringAsync          可用，往返正确（含中文）
decryptStringAsync          { result, shouldReEncrypt }
shouldReEncrypt             false（正常路径）
垃圾密文                     抛 Error，消息固定
同步 API                    仍可用（未移除）
deterministicCipher         false  ← 同一明文两次加密密文不同
```

**推论**：老项目 87 线的 `keyring-win-dpapi.ts`（PowerShell 子进程 + .NET `ProtectedData`）
可以**整套退役**——而那个子进程正是 2026-09-20「启动风暴中超时 → 判定后端失配 →
销毁唯一 wrap key → 三个功能同时失效」的根因。无子进程 = 无超时误判面。

### 4.2 必须保留的三条铁律（老项目用事故换来的）

1. **读路径零破坏**：`wrap key` / 密文只在 `initVault` / `resetAll` 写；
   读失败**只保留、不修改、不轮换**；
2. **失败二分**：transient（超时/后端不可用）→ 退避重试，状态 `retrying`；
   deterministic（解不开/密文损坏）→ 保留数据、状态 `blocked`、等用户决策；
3. **唯一销毁路径**：`password:rebuild-vault` + 确认词 `REBUILD`。

> `shouldReEncrypt` 正好对应「密钥轮换/安全级别变化」，可以直接映射老的 transient 语义。

### 4.3 数据落位

| 数据 | 位置 | 理由 |
| --- | --- | --- |
| 密文条目（`password_value` BLOB） | **业务 SQLite**（新表） | 与收藏/历史同库、统一备份；同 Chrome `Login Data` 形态 |
| wrap key | **独立文件** | 与密文分离是主流做法（Chrome `Local State` 同理） |
| view-guard 失败计数 | **独立存储** | 不随 `resetAll` 清除（否则可用「重置」绕过锁定） |

`deterministicCipher=false` 意味着**不能拿密文做去重键**——去重用 `host + username`。

### 4.4 需要新增的租约 owner

`ActivityLeaseOwner` 当前是 `['user','session-restore','download','devtools','system']`
（`app/src/main/activity-lease.ts:27`）。P1 起要新增 **`password`**：填充过程中的标签
不应被休眠判定掳走。按该文件既有纪律：新增枚举值必须**同时**交付生产者、holder 身份与定向清理。

---

## 5. P3：查看门禁

沿用 87 线已验证的语义（无新设计）：

- **A 档**：Windows `CredUIPromptForWindowsCredentials` + `LogonUserW` + SID 比对，
  明文不进入本应用进程；
- **C 档**：用户自定义查看密码，PBKDF2-HMAC-SHA256（250k 次）；
- **每次验证，无会话豁免**；连续失败 5 次锁 30 分钟；
- 判定顺序固定：**库可解密 → 条目存在 → 验证**（反过来会误导或白弹一次验证框）；
- 取消对话框 / 账户锁定 / 通道不可用 **不计入**失败。

### 5.1 与 Agent 的硬边界（结构，非配置）

按 [SSOT §15](../agent-automation-architecture.md)：

- **`password.reveal` 永不进入 `CapabilityAction`** ——「能力不存在」才是最好的防御；
- Agent 只能触发受控 autofill，拿不到明文；
- 密码、认证 URL、CDP 载荷不进入普通日志。

---

## 6. 验收条件

P 系列整体通过需同时满足：

1. P1/P2/P3 各自增量验收通过；
2. 内核补丁进 `kernel/README.md` §0 的「已进入二进制的补丁」清单，
   且 `runtime-manifest.json` 的 `patches` 与二进制一致（`npm run kernel:check` 绿）；
3. 老站点（7k7k JSONP）与标准表单（4399 类）**两类都要真机通过**；
4. 跨站 iframe 捕获有回归用例（这是相对老项目的净增能力）；
5. 保险库失败路径有异常退出证据（对 2026-09-20 事故的直接防护）；
6. `npm run check` 全绿。

---

## 7. 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 内核补丁从 12 → 13 个 | 升级 45.6→46 时多一处对账 | 已有 `kernel/electron-layer/` A/B 流程 |
| `#if defined(TOOLKIT_VIEWS)` 门控 | headless 形态不可用 | Windows 无影响；做 headless 时重评 |
| preload 改写页面主世界 | 影响站点 SDK / 完整性检查 | 用户已裁决支持老站点，代价显式记录（§3.2） |
| `TextFieldValueChanged` 与 datalist 冲突 | 顶掉会让下拉失效 | 只能「追加」不能 override（§3.1），并加 datalist 回归 |
| 明文内存驻留 | 老项目有 5 分钟 TTL 的全局 Map | 走策略 (a)：平时零明文，确认时才取 |

---

## 8. 开工顺序

1. ~~**P1-a**：内核 mojom + agent 上行 + driver 转发（不含应用层）~~ —— **已交付（2026-12-06）**，
   通道验收 PASS、datalist 回归 PASS，见[报告](../reports/2026-12-06-p1a-autofill-uplink.md)；
2. ~~**P1-b**：应用层捕获服务 + 三重去重~~ —— **已交付（2026-12-06）**，
   单测 24 + 模块探针 5/5 + **真实应用集成 7/7**，见[报告](../reports/2026-12-06-p1b-password-capture.md)；
3. ~~**P1-c**：填充 + 调度阶梯 + 反抢输入~~ —— **已交付（2026-12-06）**，单测 33 + 验收 11/11；
   同日的 [iframe/Shadow DOM 补漏](../reports/2026-12-06-p1c-iframe-shadow.md) 8/8；
4. ~~**P1-d**：preload JSONP 通道~~ —— **已交付（2026-12-07）**，单测 24 + 验收 5/5；
   Ruffle 视图也已覆盖（靠自包含 preload 模块绕开共享 chunk），见[报告](../reports/2026-12-06-p1d-password-jsonp.md)；
5. ~~验收 P1 → 进 P2~~ —— P1 四步全部交付；
6. ~~**P2**：保险库~~ —— **已交付（2026-12-07）**，单测 58 + 真 safeStorage 探针 14/14，
   见[报告](../reports/2026-12-07-p2-password-vault.md)；
7. **P2-UI**：捕获 → 保存的用户确认 UI（保险库目前"可调用但无人调用"）；
8. ~~**P3**：查看门禁~~ —— **C 档已交付（2026-12-07）**，单测 48 + 探针 13/13，
   见[报告](../reports/2026-12-07-p3-view-gate.md)；
   ~~**A 档**~~ —— **已交付（2026-12-08）**：不走 PowerShell 子进程（那正是 09-20 事故的来源），
   改用 **Node-API 原生插件**直接调 WinRT `UserConsentVerifier`，
   用户用 Windows Hello（PIN / 指纹 / 人脸）验证，界面里**不再需要另设查看密码**。
   单测 +32、门禁探针 14/14、成品 6/6，见[可行性](../reports/2026-12-08-native-view-gate-feasibility.md) ·
   [打包](../reports/2026-12-08-native-view-gate-packaging.md) ·
   [接线](../reports/2026-12-08-a-tier-hello-wiring.md)；
   **二级降级（CredUI）决定不做**，理由见接线报告 §8（核心：C 档已覆盖、成本远超收益）；
9. ~~**P2-UI**：捕获 → 保存的用户确认 UI~~ —— **已交付（2026-12-07）**，探针 10/10，
   见[报告](../reports/2026-12-07-p2ui-save-prompt.md)；
10. ~~**自动填充接线**~~ —— **已交付（2026-12-07）**，探针 5/5，见[报告](../reports/2026-12-07-p2ui-autofill-wiring.md)。

每步独立提交、独立证据，按 [kickoff 规范](README.md) 写增量记录。

> **P1-a 已闭环（2026-12-06 晚）**：内核补丁 0013 已导出进交付运行时
> （`app/.runtime/win-x64`，tag 追加 `+autofill-event-uplink`，exe 哈希
> `1529ED…549E464`），归档已重导出、往返门禁通过。P1-b 可以直接在真实运行时上开发。

---

## 9. 未决项

| # | 问题 | 影响 |
| --- | --- | --- |
| 1 | 密码本要不要支持从旧项目（BaoFlashBrowser 1.1.2）导入？ | 用户基数从零时代价≈0；跨机器场景 wrap key 绑旧设备，导出只能跑在旧环境 |
| 2 | 多 profile 支持？ | 现有 `DEFAULT_PROFILE_ID = 'shared'`，密码通常按 profile 隔离 |
| 3 | 要不要做「泄露检测」类联网能力？ | 涉及外部传输，需独立安全评审 |
