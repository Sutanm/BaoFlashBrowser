# P2-UI Phase B：保存密码提示

日期：2026-12-07 · 承接 [P2-UI 设置分区](2026-12-07-p2ui-password-settings.md)

> **状态：已交付（单测 25 条 + 端到端探针 10/10 + 全量检 42 单测文件 / 41 smoke 文件）。**
> 这一步把捕获与保险库接成闭环：用户登录后**问一次**，答"保存"才落盘。

## 0. 补的是哪一段

Phase A 交付了"启用 + 管理"，但密码**进不去**——捕获到的凭据只打了一行日志就丢了。
本增量补上中间那一步：

```
登录提交 → 内核事件 → 捕获服务 → 保存提示 → 用户确认 → 保险库
```

## 1. 三个设计决定

### 1.1 提示走 `BrowserState`，明文不走

与崩溃恢复气泡同一套机制：**状态在，提示就在**。外壳重载、窗口缩放、叠加层视图重建之后，
提示会自己回来，不需要额外维护订阅生命周期。

而**明文留在主进程**（`main/password-save-prompt.ts` 的待确认槽）：
`BrowserState` 每次广播都会序列化发给外壳渲染进程，明文进去等于把密码
复制到另一个进程，外壳被 XSS 攻破就全泄了。

投影 `PasswordSavePrompt` 只有 `id / host / username / origin / title`。
单测断言了「整个投影序列化后不含密码」。

### 1.2 迟到回答必须**拒绝**

提示是"当前这一条"的。新候选到达时**替换**旧的（不排队——保留队列会让用户
在登录 A 站后还要回答 B 站几分钟前的提示）。

于是旧提示的按钮会变成"迟到回答"。若照做，会把**"用户以为在保存 A"变成"实际保存了 B"**。

所以回答必须带 `id`，主进程比对不上就返回 `stale-prompt`：

```ts
if (pending.id !== id) return false   // 迟到回答，直接丢弃
```

同时叠加层的回答事件也带 `id`——否则叠加层就在替主进程猜是哪一条。

### 1.3 保险库没启用时**不弹**

用户点了「保存」却存不进去，那是**骗人**。所以 `offer()` 在
`vault.snapshot().initialized === false` 时直接返回 false。

这与 Phase A 的"启用是唯一写密钥的入口"配套：先启用，才有提示。

## 2. 气泡载体：为什么复用崩溃恢复气泡

两者都是**需要用户决定的询问**，共用一个叠加层视图（`shell-overlays.ts`）：

- toast 是信息，会自动消失——保存密码自动消失等于替用户选了"不保存"；
- 气泡是警示对话框（失焦不关、必须回答一个决定），语义正好。

为了支持两种气泡，把 `overlay.ts` 的载荷改成了**判别联合**：

```ts
export type BubblePayload =
  | { kind: 'session'; tabs: number }
  | { kind: 'password'; id: string; host: string; username: string; action: 'save' | 'update' }
```

用联合而不是"全字段可选"，好处是**加新气泡时编译器会逼着补分支**，
不会静默渲染成空白（本轮改这一处的过程中，编译器确实把 8 处遗漏点全点出来了）。

## 3. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-prompt.ts` | 投影形状、`shouldPromptSave`、`promptActionFor`、账号标签 |
| `app/tests/unit/password-prompt.test.ts` | **11 条** |
| `app/src/main/password-save-prompt.ts` | 待确认槽（**明文只在这里**）、`offer/answer/clear` |
| `app/tests/unit/password-save-prompt.test.ts` | **14 条** |
| `app/src/shared/browser.ts` | `BrowserState.passwordPrompt` + `answer-password` 命令 + `no-prompt`/`stale-prompt` |
| `app/src/shared/overlay.ts` | `BubbleKind` / `BubblePayload` / `BubbleClosedEvent` 判别联合 |
| `app/src/main/shell-overlays.ts` | 两种气泡的载荷存取、`answerPasswordBubble` |
| `app/src/renderer/PasswordSaveBubble.vue` | 气泡组件（只有「保存」与 ×） |
| `app/src/renderer/OverlayHost.vue` | 按 `kind` 二选一渲染 |
| `app/src/main/browser-window.ts` | 状态投影 + 命令处理 + 回答回调 |
| `app/src/main/index.ts` | 捕获服务接提示服务、提示服务接广播 |
| `app/scripts/probe-password-save.cjs` | 端到端验收（**10/10**） |

## 4. 验收结果

```
（前置）保险库未启用时状态里没有 passwordPrompt       ✅
保险库已启用                                    ✅
真实手势注入成功（输入进得去、提交后密码框被清空）      ✅  {"u":"alice","v":""}
捕获后出现保存提示                               ✅  {"host":"127.0.0.1","user":"alice"}
**提示里没有明文**                              ✅
提示带站点 host                                 ✅  127.0.0.1
回答「保存」被接受                               ✅
**条目进了保险库**                              ✅  ["127.0.0.1/alice"]
提示已消失                                      ✅
**迟到回答被拒绝**（stale-prompt）                 ✅

结果：PASS  (10/10)
```

走的是**完整真实链路**：主进程 `sendInputEvent` 注入真实手势 → 内核
`WebAutofillClient` 事件 → 捕获服务 → 提示服务 → `BrowserState` 投影 →
叠加层气泡 → 回答 → 保险库写入。

## 5. 探针踩到的坑：回车**不触发**捕获

第一版探针用 `page.evaluate` 直接填值 + `requestSubmit()`，捕获**零日志**。
改成 `sendInputEvent` 送键、以回车提交，仍然**零日志**。

对照 P1-b 的验收探针才发现差别：**提交信号不是"提交表单"，是"密码框被清空"**。

```
内核信号：password-field-reset   ← 语义是"密码框被清空"
触发方式：Ctrl+A + Backspace
```

按回车走表单提交**不产生**这个信号。而捕获服务正是靠它判定"这是一次登录"。

> 这条在 P1-b 报告里写过（`password-field-reset` 的语义就是"被清空"），
> 但我在本轮写探针时没有把它用上——**读过文档不等于用过**。
> 探针的 `v:""` 这个断言是刻意的：它证明"提交后密码框确实空了"，
> 而这正是捕获的前提。

## 6. 一处刻意的绕路

`PasswordSaveBubble` 走的是**叠加层通道**（`baoOverlay.closePasswordBubble`），
不是外壳命令通道（`baoBrowser.run`）。

原因很实际：叠加层是独立文档，它**没有 `baoBrowser`**。
两条通道最终落在同一个函数（`passwordSavePrompt.answer`），不会出现第二套语义。

## 7. 未做

- **「此站点不再提示」**：Chromium 的保存提示正文里有这个链接。我们没有持久站点策略，
  不做半成品。
- **多密码框 / 注册表单的区分**：捕获侧已经排除注册表单，这一层不再判一次。
- **自动填充接线**：`resolveCredential()` 仍然是 `undefined`——填充要等
  "按 host 取凭据"这条路径接上（`password-fill.ts` 已经就绪，缺的是数据源）。
- **P3 查看门禁**：看明文前要再过一道验证。

## 8. 复核

```powershell
cd app
npx vitest run tests/unit/password-prompt.test.ts tests/unit/password-save-prompt.test.ts  # 25 passed

$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
node scripts/probe-password-save.cjs    # PASS 10/10
node scripts/probe-password-ui.cjs      # PASS 11/11（Phase A 未回归）
```
