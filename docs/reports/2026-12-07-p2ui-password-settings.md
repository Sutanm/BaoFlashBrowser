# P2-UI：密码设置分区

日期：2026-12-07 · 承接 [P2 保险库](2026-12-07-p2-password-vault.md)

> **状态：已交付（单测 15 条 + 端到端探针 11/11 + 全量检 40 单测文件 / 41 smoke 文件）。**
> 这是"保险库从可调用变成用户能用"的那一步：启用 = 显式同意。

## 0. 解决的是什么

P2 交付后保险库"可调用但无人调用"——**没有任何入口让用户同意保存密码**。
而隐式保存是不可接受的：那等于替用户决定把密码写进磁盘。

本增量给出那个入口，并顺带给出条目管理（列表 / 删除 / 清空）。

## 1. 一个刻意的克制：只做设置页，不做保存提示气泡

立项里 P2 的完整形态还包括"捕获后弹气泡问要不要保存"。本轮**没做**，原因是**并发冲突**，
不是设计取舍：

保存气泡要让主进程把"待确认的凭据"投影进 `BrowserState`，再让外壳渲染、
用户决定后回一条 `BrowserCommand`。这条链路必须改：

- `shared/browser.ts`（状态与命令的契约）
- `browser-window.ts`（状态投影 + 命令处理）

而 `browser-window.ts` 此刻正被另一条功能线（弹窗判据）改着——
两边同时改同一个文件，正是上一轮踩过的坑（对方 build 重写 `out/` 让我 5 个 smoke 假失败）。

所以本轮把**能独立成文件的都独立**，把冲突面压到最小：

| 需求 | 做法 | 是否碰共享文件 |
| --- | --- | --- |
| 密码 IPC | 新建 `main/password-ipc.ts`，从 `index.ts` 注册 | **不碰** `browser-window/ipc.ts` |
| 设置页分区 | 新建 `PasswordsPanel.vue`，`SettingsPage.vue` 只加 3 处小改动 | 小 |
| 桥 | `preload/internal.ts` 加 `baoPasswords` | 小 |

保存气泡留到 Phase B，等弹窗那条线落地后再做（见 §6）。

## 2. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-ui.ts` | 通道名、视图形状、`canEnableVault` / `statusTextFor` / `sortPasswordEntries` |
| `app/tests/unit/password-ui.test.ts` | **15 条单测** |
| `app/src/main/password-ipc.ts` | 5 个通道 + 发送者三条件校验 |
| `app/src/preload/internal.ts` | 暴露 `baoPasswords`（独立于 `baoSettings`） |
| `app/src/renderer/PasswordsPanel.vue` | 状态区 + 条目列表 + 删除/清空 |
| `app/src/renderer/SettingsPage.vue` | 导航项 + 分区块 + 组件引用（共 3 处） |
| `app/src/renderer/settings-env.d.ts` | `window.baoPasswords` 类型 |
| `app/src/shared/locales/en-US.json` | 20 条英文文案 |
| `app/scripts/probe-password-ui.cjs` | 端到端验收（**11/11**） |

## 3. 三条 UI 级的铁律约束

### 3.1 `blocked` 时**不给**「启用」按钮

`blocked` 意味着**旧密钥还在、只是解不开**。此时若允许新建库，会生成一把新密钥，
旧条目从此**永久孤立**——密文还在，但再也找不到能解开它的钥匙。

这是「读路径零破坏」在 UI 层的对应约束：界面不能提供一条会破坏数据的路。

`canEnableVault()` 因此有**三条禁止条件**，单测逐条钉死：

| 条件 | 理由 |
| --- | --- |
| 已启用（`ok`） | 不需要重复建库 |
| `retrying` | 已经建过库，再启用会覆盖密钥 |
| `blocked` / 有 `issue` | 旧密钥还在，建新库会把旧数据永久孤立 |

### 3.2 「清空全部密码」≠「重建保险库」

界面只提供前者（`clearEntries`：**只删条目、不动密钥**）。
重建要换新密钥、旧密文永久解不开，属于不可逆操作，应走独立的确认词流程（P3）。

### 3.3 密码桥与设置桥分开

`baoPasswords` 独立暴露，不混进 `baoSettings`。理由：密码有自己的密钥与鉴权边界，
混进去会让"设置页能做什么"变得不可枚举。**外壳（受信任 UI）也拿不到它**——
最小权限：外壳被 XSS 攻破时也读不到凭据。探针断言了这条。

## 4. 发送者校验：三条件，但不依赖窗口对象

`internalSender` 的做法是「本窗口亲自创建的设置页标签 + 主帧 + `bao://settings`」，
需要窗口的标签列表。本模块刻意不走那条路（那在 `browser-window.ts` 里），改用：

1. 发送者用**内部页会话**（`event.sender.session === getInternalSession()`）；
2. 是**主帧**；
3. 文档 URL 是 `bao://settings`。

与 `internalSender` 的**唯一差别**：不校验"这个设置页属于当前窗口"。
理由：保险库是**进程级单例**，任何窗口的设置页操作的都是同一份数据，
跨窗口访问不构成越权（而设置项是分窗口广播的，那边必须校验）。

> 这个差别是刻意的、有边界的，不是漏掉——写在这里以便将来审阅时能重新评估。

## 5. 验收结果

```
设置页左栏有「密码」分区                  ✅  外观 / 引擎 / 隐私…/ 启动 / 性能 / 下载 / 密码 / 语言 / 关于
未启用时显示「启用密码保险库」            ✅
未启用时不显示条目列表                    ✅
**未启用时不说"没有密钥服务"**            ✅  密码保险库尚未启用。启用后可保存并自动填充密码。
密钥文件已写到 userData 根（不在 db/ 下）  ✅
启用后「启用」按钮消失                    ✅
启用后显示空列表文案                      ✅
启用后状态文案变成可用                    ✅  密码保险库可用。
**外壳（受信任 UI）拿不到密码桥**          ✅
设置页能拿到密码桥                        ✅

结果：PASS  (11/11)
```

## 6. 探针抓到的一个真实 UX 缺陷

第一次跑探针，**未启用状态显示的是**：

> 这台机器没有可用的系统密钥服务，已停用密码保存。

而这台机器完全正常，只是用户还没点启用。

**原因**：`VaultKeyStatus` 里 `unavailable` 被两种语义共用：

| 实际状态 | `status` | `issue` |
| --- | --- | --- |
| 从没建过库（全新安装） | `unavailable` | 无 |
| 真没有可信密钥服务（Linux basic_text） | `unavailable` | `backend-untrusted` |

第一版直接取 `VAULT_STATUS_TEXT[status]`，于是全新安装的用户被告知"机器没有密钥服务"。

**这比不显示更糟**：它在毫无故障时告诉用户有故障，用户会以为功能坏了、不再去启用。

**修法**：加 `statusTextFor()`，按 `issue` 把两种情况分开，并把这条写成探针断言与单测：

```ts
if (!initialized && !issue && status === 'unavailable') return VAULT_NOT_ENABLED_TEXT
```

> 这类缺陷**纯逻辑单测抓不到**——它需要"真实应用里未启用时看到的文案"这个观察。
> 单测能测 `statusTextFor` 的分支，但发现不了"这里有两个语义被合并了"。

## 7. 顺带修的一处契约

`tests/smoke/internal-page.test.cjs` 有一条断言：

```js
assert.deepEqual(nav, ['外观', '引擎', '隐私、搜索和服务', '启动', '性能', '下载', '语言', '关于'],
  '导航项必须逐项有真实内容（不列空分区）')
```

这条的**语义**是"只列真有内容的"，不是"永不新增"。新分区有真实内容（保险库状态 + 条目列表），
所以更新期望值并补了注释说明这张表的语义。

## 8. 未做

- **捕获 → 保存确认气泡**：见 §1，需改 `browser-window.ts`，等弹窗那条线落地；
- **查看门禁**（A 档 Windows 凭据对话框 / C 档 PBKDF2）：P3；
- **重建保险库的确认词流程**：P3；
- **手动新增/编辑密码**：当前只能删，不能手工加。是否要做取决于"导入"需求。

## 9. 复核

```powershell
cd app
npx vitest run tests/unit/password-ui.test.ts     # 15 passed
npx vitest run tests/unit/i18n.test.ts            # 2 passed

$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
node scripts/probe-password-ui.cjs                # PASS 11/11
node scripts/test.cjs smoke --only=internal-page  # 6/6
```
