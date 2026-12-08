# P1-c：密码填充

日期：2026-12-06 · 对应 [P 系列立项 §3.3–3.4](../kickoff/p-series-password.md#33-填充)

> **状态：填充能力已交付并通过验收（11/11，三次复跑一致）。**
> **未接入应用运行**——不是遗漏，原因见 §6。

## 1. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-fill.ts` | 纯逻辑：可用性五判据、提示文字识别、注册表单判定、反抢用户输入、调度常量 |
| `app/tests/unit/password-fill.test.ts` | **33 条单测**（全部通过） |
| `app/src/main/password-fill.ts` | 主进程：页面探针 + 写入脚本生成 + `attemptFill()` + `createFillScheduler()` |
| `app/scripts/probe-password-fill.cjs` | 验收探针（esbuild 现场打包产品源码，11 项全过） |

### 1.1 与老项目的结构差异

老项目把 `usable()` / `setNativeValue()` / `hintValue()` **全塞进一个 IIFE 字符串**，
决策和执行混在一起，只能靠真机回归发现"必须点一下输入框才填"这类问题。

这里拆开：

- **决策**（可用性、提示文字、注册表单、是否抢用户输入、账号框该不该写）
  → `shared/password-fill.ts`，纯函数，33 条单测覆盖；
- **执行**（原生 setter + `_valueTracker` + 派发 `input`/`change`）
  → `main/password-fill.ts` 的写入脚本。页面侧不持有任何策略。

## 2. 验收结果

```
普通表单：填成功                                  ✅  {"outcome":"filled","filledFields":2}
普通表单：用户名正确                               ✅  u="alice"
普通表单：密码正确                                ✅  p="S3cret!pass"
普通表单：派发了 input/change（框架可感知）           ✅  ["input:u","change:u","input:p","change:p"]
**绝不自动提交**                                 ✅  submits=0
用户已填别的账号：不覆盖                            ✅  u="bob" p=""
用户已填：结果标记为 user-input-present            ✅  user-input-present
提示文字算空：照常填                               ✅  outcome=filled u="alice"
注册/多密码框表单：不填                            ✅  outcome=unsupported-form
隐藏登录层：不填                                  ✅  outcome=no-form
清空后可再填（"动过手"不是持久状态）                  ✅  first=filled second=filled

结果：PASS  (11/11)
```

`input`/`change` 都派发、`submits=0` 这两条是硬要求：
前者决定 React/Vue 受控组件能不能感知到填充；
后者是「绝不自动提交」的实证。

## 3. 五条不变量（每条都有事故背景）

| 不变量 | 不做会怎样 |
| --- | --- |
| **五判据可用性**（disabled / readOnly / hidden / computed style / rect） | "先插入后显示"的登录层（7k7k `#union`）隐藏期被填入，用户看不见且会被站点 show() 覆盖 |
| **提示文字不算已填**（三条同时成立才认定） | 7k7k `#un_name value="用户名/邮箱/KK号"` 被当成"用户已填别的账号"，连带密码一起放弃 → 用户看到"必须点一下输入框才填" |
| **恰好一个可用密码框** | 注册/改密表单（密码 + 确认密码）只填一半，用户以为系统只记了一个 |
| **反抢用户输入**（判当前内容，不判"动过手"） | 想改登新账号被旧账号冲掉；或退出登录后要等好几秒才填 |
| **绝不自动提交** | 替用户做了不可撤销的事 |

## 4. 实现中修正的两个判据顺序问题

都不是"写错了逻辑"，而是**分类顺序**会让上层做出错误决策。记录如下。

### 4.1 注册表单被误报成 `no-form`

初版顺序是「先按可用性过滤 → 再查表单类型」。注册表单的两个密码框都带
`autocomplete="new-password"`，被 `rejectsAutocomplete` 整体排除，于是落到 `no-form`。

**后果**：`no-form` 是**可重试**的（`shouldRetryLater` 返回 true）。
一个明确的注册表单会被安排 8 档阶梯 + 2 次补偿，白等 30 秒。

修法：**先认表单类型（不可重试），再看可用性**。

### 4.2 隐藏登录层被误报成 `unsupported-form`

改完顺序后又反向错了：`hasExactlyOneUsablePassword` 的语义是"恰好一个可用"，
隐藏的框本来就不计入，但判据写成"可用数量 !== 1"时，
一个 `display:none` 的模板会走到"不是恰好一个"分支 → `unsupported-form`。

**后果**：`unsupported-form` **不重试**。而隐藏的登录层恰恰是**最该重试**的形态
（它几百毫秒后就会 `show()` 出来），这会让 7k7k 这类站点彻底失去自动填充。

修法：拆成两个函数，语义互补：

- `hasMultipleUsablePasswords` → "真多框"（`unsupported-form`，不重试）；
- 其余情况由 `usablePasswords.length === 0` 判 `no-form`（可重试）。

> **这两次修正的共同点**：行为（"没填"）一直是对的，错的是**原因分类**。
> 而这条流水线的重试策略完全由原因驱动——**分类错就会白等或永不重试**。
> 探针只断言"值没被填"是不够的，必须同时断言 `outcome`。

## 5. 调度阶梯

| 档 | 值 | 依据 |
| --- | --- | --- |
| 页面就绪阶梯 | `120/300/700/1500/3000/8000/20000/30000` ms | 老项目原来只有 `120/1s/3s`，实测"清空后要等 3 秒才填"（2026-11-10 真机） |
| `no-form` 补偿 | `200 / 600` ms，各一次 | 覆盖"登录层在阶梯间隙显示出来" |
| 表单信号去抖 | 100 ms | 避免 observer 高频上报打满 |

只有 `no-form` 会重试。`user-input-present` **明确不重试**——重试就变成跟用户抢输入。

## 6. 为什么没接进应用

P1-c 的交付物是**填充能力**。现在应用里**没有任何凭据来源**：

- 数据库没有 password 表（schema v12，只有 settings/meta/engine_rules/session/bookmarks/history）；
- 没有存储层，`resolveCredential()` 必然返回 `undefined`。

接进去的代码**一行都不会执行**，属于死接线。真正的接线点在 P2：

1. 保险库建表（密文条目）；
2. `resolveCredential` 按 `host` 查凭据并解密；
3. `index.ts` 把 `createFillScheduler` 注入窗口，页面就绪时 `scheduleFill`；
4. 补"用户点保存 → 写入 → 下次自动填"的端到端用例。

所以 P1-c 结束时，填充是一条**可调用但无人调用**的通路——
这与 P1-a 当时的状态同构（通道建好、消费者后到）。

## 7. 未做

- **接入应用运行**：见 §6，等 P2；
- **跨站 iframe 里的填充**：`PROBE_SCRIPT` 只在主框架执行 `document.querySelectorAll`，
  iframe 里的登录框填不到（老项目用 CDP 逐 execution context 解决）；
- **`Shadow DOM` 内的登录框**：同上，querySelector 穿不透 shadow root；
- **填充后的视觉反馈**（高亮/提示）：属 UI，P2 之后；
- **`WebInputElement::SetAutofillValue()` 原生填充路径**：立项 §3.3 列为"可选优化"，
  本轮用已验证的 JS 路径，没动内核。

## 8. 复核

```powershell
cd app
$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'

npx vitest run tests/unit/password-fill.test.ts   # 33 passed
node scripts/probe-password-fill.cjs              # PASS 11/11
```

探针用 esbuild 现场打包 `src/main/password-fill.ts`，验的是产品源码；
填充不需要真实手势（与捕获不同），所以裸 `BrowserWindow` 足够，不必上完整应用。

## 9. 2026-12-08 审计修复：写入前复核目标文档

**审计发现（P1）**：`attemptFill()` 先异步探测表单（逐个 frame），再挑凭据、解密，
最后对**同一个 frame** 执行写入。这段窗口里页面完全可能已经导航——凭据会写进一个
**没有经过探测**的新文档。

**修法（绑定文档身份）**：

1. 探测脚本在**当前文档**上定义一个随机命名的全局令牌（名字与值都由主进程用
   `randomBytes(16)` 生成，页面无法预先占位），并回传该文档的 `location.origin`；
2. 主进程记录探测前后 `frame.url` 一致 + 回传 origin 与浏览器 URL 的 origin 一致，
   不一致就不把这个 frame 当候选（探测期间已导航）；
3. 写入脚本第一件事是复核令牌与 origin：任一条不成立立即返回 `reason: 'stale'`，
   **一个值都不写**。导航会换掉文档，令牌随之消失；同文档内的 URL 变化（pushState）
   不影响令牌，不会误杀 SPA。
4. `executeJavaScript` 之前的 `contents.isDestroyed()` 与执行异常同样落到 `stale`，
   由调度器的 `shouldRetryLater` 决定是否重试。

**验收**：`npm run typecheck` 通过；`tests/unit/password-fill.test.ts` 的纯逻辑用例不受影响
（脚本生成仍在主进程，页面侧无策略）；端到端由 `probe-password-fill.cjs` 与 4399 真机回归覆盖。

