# 自动填充接线

日期：2026-12-07 · 承接 [P2-UI Phase B](2026-12-07-p2ui-save-prompt.md)

> **状态：已交付（单测 18 条 + 端到端探针 5/5 + 全量检 43 单测文件 / 41 smoke 文件）。**
> P 系列的闭环到此完成：捕获 → 保存 → **填回去**。

## 0. 补的是最后一段

填充逻辑本身早在 P1-c 就验收过了（主框架 11/11、iframe/Shadow 8/8），
但 `resolveCredential()` 一直返回 `undefined`——没有数据源，所以从没真正填过。

本增量补的就是这条路径：**保险库里有凭据时，打开站点登录页会自动填入**。

## 1. 三道门禁

`resolveCredential()` 是整条链路的唯一数据源，它只做"解密"这一件有副作用的事，
判定全交给纯逻辑（`shared/password-credential.ts`）：

| 门禁 | 函数 | 作用 |
| --- | --- | --- |
| 协议 | `canAutofillOnUrl()` | 只允许 http(s)；`file:`/`about:blank`/自定义协议不填 |
| 归属 | `pickCredentialFor()` | **完整来源**（scheme + host + 端口）精确匹配；同一站点的父/子域可互相取（通用规则，不逐站登记），兄弟子域不互通（2026-12-08 审计 P1 修正，见下） |
| 可用性 | `isFillable()` | 解出来的密码非空 |

保险库没就绪时直接返回 `undefined`——不填，而不是填个空串进去。

> **2026-12-08 审计更正**：上面「归属」一行原先写的是「host 精确匹配」。
> host 相等但 scheme/端口不同（`https://example.com` → `http://example.com`、
> `https://example.com:8443`）也会命中，而"同可注册域"回退依赖精简公共后缀表，
> 共享托管后缀可能把不同租户算成同站。现在按保存时的**完整 origin** 精确匹配；
> 精确来源没有条目时，按**通用的父/子域规则**回退（`example.com` ↔
> `login.example.com`、`4399.com` ↔ `ptlogin.4399.com`），**不需要逐站登记**，
> 也不看公共后缀表；兄弟子域（`a.example.com` ↔ `b.example.com`）与
> scheme/端口不同的来源不匹配。明细见
> [4399 自动填充修复报告](2026-12-08-fix-4399-autofill.md#8-2026-12-08-审计更正按完整来源匹配)。

## 2. 我改过主意的一处：http 允许填

第一版把 http 也挡掉了，理由是"密码在不安全信道上"。写完之后立刻觉得不对：

1. **这个项目的目标站点大量是 http**（7k7k 等 Flash 时代站点）。
   挡掉 http 等于"自动填充在老站点上不存在"——而支持老站点是立项前提。
2. **安全上也没有收益**。http 站点的密码在用户提交那一刻就已经明文过网了。
   我们不填，攻击者照样能在提交时拿到；不填只是让用户体验变差。

Chromium / Edge 也是这么做的（http 上照填）。真要提示风险，正确的位置是**界面提示**，
而不是"悄悄不填"——后者会让用户以为功能坏了。

单测里把这条决策写成了带理由的用例，避免以后有人"顺手加固"又把它挡回去。

## 3. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-credential.ts` | `canAutofillOnUrl` / `vaultHostOf` / `vaultOriginOf` / `pickCredentialFor` / `isFillable` |
| `app/tests/unit/password-credential.test.ts` | **35 条**（2026-12-08 审计补协议/端口/父域与子域通用回退/兄弟子域隔离/缺失 origin 等边界） |
| `app/src/main/index.ts` | `createFillScheduler` + `resolveCredential` 接保险库 |
| `app/src/main/browser-window.ts` | 填充调度挂在**页面视图创建处**（与捕获同一处） |
| `app/src/main/browser-window/types.ts` | `passwordFill` 选项 |
| `app/scripts/probe-password-autofill.cjs` | 端到端验收（**5/5**） |

### 3.1 为什么挂在同一个地方

捕获与填充都挂在 `createPageView()` 的收尾处，理由完全一样：

> 三个页面视图创建点（新建标签、恢复会话、引擎切换）都要接，分散写必然漏一个。

填充额外监听 `did-navigate` / `did-frame-navigate` / `did-finish-load`：
单页应用换路由、iframe 内导航之后表单才出现，只监听一次会漏。
`scheduleFill()` 内部会取消上一轮，所以重复触发是安全的。

## 4. 验收结果

```
没有凭据时不填（页面保持原样）        ✅  {"u":"","p":"","submits":0}
已保存一条凭据（前置）              ✅  ["127.0.0.1/alice"]
**自动填入账号与密码**             ✅  {"u":"alice","p":"S3cret!pass","submits":0}
**绝不自动提交**                 ✅  submits=0
**不同 host 不填**              ✅  {"u":"","p":"","submits":0}

结果：PASS  (5/5)
```

走的都是真实应用：真实捕获 → 保存提示 → 确认 → 保险库 → **重新打开页面** → 自动填入。

`submits=0` 是硬不变量：填充只写值、不提交。这条从 P1-c 起就在守。

## 5. 未做

- **多账号选择器**：同 host 有多个账号时现在是"取最近更新的那个"，
  没有让用户选。Chromium 有下拉，那属于 UI 增量。
- **填充成功/失败的可视反馈**：目前只打诊断日志（不含凭据）。
- **P3 查看门禁**：看明文前要再过一道验证——这是 P 系列最后一块。

## 6. 复核

```powershell
cd app
npx vitest run tests/unit/password-credential.test.ts   # 18 passed

$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
node scripts/probe-password-autofill.cjs   # PASS 5/5
```
