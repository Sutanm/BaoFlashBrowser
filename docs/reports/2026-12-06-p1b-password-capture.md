# P1-b：应用层密码捕获服务

日期：2026-12-06 · 对应 [P 系列立项 §8](../kickoff/p-series-password.md#8-开工顺序) 第 2 步

> **状态：已交付并通过两层验收（2026-12-06）。**
> 纯逻辑层 24 条单测；模块级探针 5/5；**真实应用集成探针 7/7**。均三次复跑一致。
> 去重提示 UI 与持久化属 P1-c / P2。

## 1. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password.ts` | 纯逻辑：事件归一化、Chrome 语义去重、会话状态机 |
| `app/tests/unit/password.test.ts` | **24 条单测**（全部通过） |
| `app/src/main/password-capture.ts` | 主进程捕获服务：按 `webContents.id` 维护会话、快照、候选判定 |
| `app/src/main/electron-augment.d.ts` | `autofill-event` 的 TS 类型扩展 |
| `app/scripts/probe-password-capture.cjs` | **模块级**验收：自宿主 + esbuild 打包产品源码（PASS） |
| `app/scripts/probe-password-capture-app.cjs` | **真实集成**验收：完整应用 + 真实 `WebContentsView`（PASS） |

接线：

- `browser-window.ts` 的 `createPageView()` 里 `options.passwordCapture?.attach(...)`
  ——挂在视图创建处，三个调用点（新建/恢复/引擎切换）一次覆盖；
- `index.ts` 构造进程级单例并注入 `BrowserWindowOptions`；
- 内部页走 `createInternalView()`，天然不进捕获路径。

## 2. 验收结果

分两层验，**两层都要过**：模块逻辑归模块，真实集成归集成。

### 2.1 模块级（`probe-password-capture.cjs`）

自宿主 + esbuild 现场打包 `src/main/password-capture.ts`，验产品源码而非复制品。

```
输入检查: TYPED {"v":"probepass123","active":"p"}

onCandidate 调用次数：1
  host=127.0.0.1 user="probeuser" pwLen=12 pwFields=1 userFields=1

捕获到候选                              ✅
host 归一化                             ✅
密码字段已登记                           ✅
用户名已取到                             ✅
**明文来自快照**（DOM 已空仍拿到）          ✅

结果：PASS   （复跑三次一致）
```

最后一条是关键：`readCredentials` 在探针里**故意返回 `undefined`**（模拟"提交时 DOM 已空"），
候选仍拿到 `pwLen=12`，证明**快照机制真的顶上了**。

### 2.2 真实集成（`probe-password-capture-app.cjs`）

**这一层是补的**：模块级探针把服务挂在裸 `BrowserWindow` 上，验不到真实应用的四件事——
`createPageView()` 的接线、`index.ts` 的单例注入、真实 `WebContentsView`、真实换视图流程。

```
外壳桥导航成功（内部页 → http 换视图）              ✅
页面视图已创建（WebContentsView）                ✅  wc=4
真实手势注入成功（输入进得去）                     ✅  {"u":"probeuser","v":"probepass123","active":"p"}
应用 onCandidate 被调用（host + 有无凭据）         ✅
host 正确                                     ✅
用户名已取到                                    ✅
密码已取到（快照生效）                            ✅

[password] 捕获候选 host=127.0.0.1 fields=1 user=yes pass=yes
结果：PASS   （复跑三次一致）
```

**手法上有个要点**：真实集成探针用 Playwright 的 `app.evaluate()` 在**主进程**里调
`webContents.sendInputEvent`，所以产品代码里**不需要任何测试分支**。

> 之前为了让探针能驱动，曾在 `password-capture.ts` 里加过
> `BAO_PASSWORD_PROBE_INPUT` 开关 + `driveProbeInput()`。那次 PASS 依赖产品代码里的
> 测试逻辑，为不污染产品代码已删除，**那个 PASS 也随之不可复现**——
> 这正是补真实集成探针的原因。

## 3. 核心设计：为什么必须有快照

`password-field-reset` 的语义**就是"密码框被清空"**。事件到达时读 DOM 只能读到空串。

老项目用 `_rawPass` 解决（`password-capture-script.ts:86` 在 `input` 事件里缓存）。
本实现对应的是 `captureSnapshot()`：

- 在**密码字段值变化事件**到达时读一次 DOM，存进 `state.snapshot`；
- 提交信号到达时优先用快照，没有再回 DOM 读；
- 快照只活在主进程内存、随导航/会话重建清空、**不落盘**；
- 空值不覆盖旧快照（脚本清空页面时不会把有效值冲掉）。

> P2 有了保险库之后，这层缓存会改成"渲染侧单次上行"，那时才需要权衡跨进程暴露面。

## 4. 验收方法论：两次假阴性，都是探针的错

这一轮最大的时间开销不是写代码，是**排掉两个假阴性**。记下来免得重踩。

> **先纠正一个容易传开的误解**：**捕获本身不需要焦点。**
>
> | | 需要焦点吗 | 依据 |
> | --- | --- | --- |
> | 捕获（`password-field-reset` / `text-field-cleared`） | **不需要** | `ChromeClientImpl::PasswordFieldReset`（`chrome_client_impl.cc:1561`）与 `DidClearValueInTextField`（`:1367`）**都没有 `IsFocused()` 判断**，只看 `AutofillClientFromFrame` |
> | 测试注入（模拟用户打字） | 需要 | 只有"造输入"这件事要焦点 |
>
> 焦点只出现在**探针造输入**那一步。`PasswordFieldReset` 的触发点在
> `html_input_element.cc:1442` 的 `SetValue` 路径里，**没有聚焦要求**——
> 实测用脚本 `p.value = ''` 就能触发，当时根本没聚焦。
>
> **对产品的含义**：真实用户打字时焦点天然存在（不聚焦怎么打字），所以产品代码
> **不需要任何焦点处理**。`password-capture.ts` 里确实没有 `focus()` 调用。
> 下面 §4.1/§4.2 讲的是**测试驱动**的前置条件，不是产品的前置条件。

### 4.1 假阴性一：CDP 注入的按键根本没进页面

用 CDP `Input.dispatchKeyEvent` 驱动应用的 `WebContentsView`，
事件流里**一次 `text-field-value-changed` 都没有**，看起来像"引擎这条路不通"。

实测诊断：

```json
{"vis":"visible","hasFocus":false}
TYPED {"u":"","p":"","active":""}
```

**真因**：`document.hasFocus()` 为 `false`，按键被整体丢弃，连 `activeElement` 都是空。
**页面里根本没发生输入**——所以不是"回调不触发"，是"没有事情可报"。

修法：改用**主进程** `webContents.sendInputEvent`，且必须**先鼠标点击**输入框
（只发 Tab 拿不到焦点）。

### 4.2 假阴性二：WebContentsView 不自动持有 OS 焦点

换成 `sendInputEvent` 后仍然全空。诊断发现还是 `hasFocus:false`。

**真因**：`WebContentsView` 本身不持有操作系统焦点——窗口没被提到前台时，
视图里的页面拿不到 focus，注入的按键同样被丢弃。

修法：驱动前 `win.show()` + `win.moveTop()` + `win.focus()`。加上之后：

```json
{"vis":"visible","hasFocus":true}
TYPED {"v":"probepass123","active":"p"}
```

### 4.3 结论

**两次 FAIL 都不是产品缺陷，而是"注入的输入没到达页面"。** 判断依据是"对照组"——
同一个 API 在 P1-a 的 BrowserWindow 宿主里有效，在应用的 WebContentsView 里无效，
差异只在窗口/视图的焦点状态。

如果当时直接下"引擎不支持"的结论，就会错误地转向 preload 方案（方案 B），
凭空引入一条**明文经渲染进程**的通道。

## 5. 方案 A vs B 的最终结论

[P1-b 初版报告](2026-12-06-p1b-password-capture.md) 里提出两条路，现在有答案：

| 方案 | 结论 |
| --- | --- |
| **A. 主进程注入 + 快照** | ✅ **采用**。真实手势下 `text-field-value-changed` 稳定触发（实测 13 次/次输入） |
| B. preload 缓存明文 | ❌ 不需要。避免明文经渲染进程 |

## 6. 单测覆盖（24 条）

| 组 | 条数 | 覆盖点 |
| --- | --- | --- |
| `normalizeAutofillEvent` | 4 | 枚举翻译、未知值兜底、越界丢弃、顺序与 mojom 一致 |
| `normalizeCaptureHost` / `captureKey` | 3 | `www.` 归一化、**不同子域不折叠**、同 host 不同账号 |
| `isSubmitSignal` | 2 | 三种提交信号；`javascript-set-value` 单独不算 |
| `dedupeCapture` | 7 | new / same-password / password-changed / key-unavailable / already-pending、归一化、子域 |
| `applyAutofillEvent` | 5 | 字段登记、脚本赋值不置 hadUserEdit、重复上报、fieldId=0 |
| `trimPending` | 3 | TTL、超限保留最新、不改入参 |

## 7. 未做

- **去重提示 UI**：`onCandidate` 目前只打一行**不含凭据**的日志；
- **持久化**：没有保存目标（属 P2）；
- **跨站 iframe 捕获**：未单独验证；
- **`readCredentials` 回读通道**：真实集成探针里走的是**快照**路径，
  所以"没有快照时回读 DOM"这条兜底分支在真实应用里还没被覆盖；
- **去重语义的端到端验证**：`dedupeCapture` 有 7 条单测，但真实应用里
  "同账号同密码第二次登录应静默"这条没有端到端用例（因为还没有存储层，
  没有"已保存条目"可比对）。

## 8. 复核

```powershell
cd app
$env:ELECTRON_EXEC_PATH = 'D:\electron-build-156\cr\src\out\Rel\electron.exe'

# 1) 纯逻辑：24 条单测
npx vitest run tests/unit/password.test.ts

# 2) 模块级：自宿主 + esbuild 打包产品源码
node scripts/probe-password-capture.cjs        # PASS，五项

# 3) 真实集成：完整应用 + 真实 WebContentsView
node scripts/probe-password-capture-app.cjs    # PASS，七项
```

三个探针的分工（别混用）：

| 探针 | 验什么 | 不验什么 |
| --- | --- | --- |
| 单测 | 去重/归一化/状态机的纯语义 | 任何 Electron 行为 |
| `probe-password-capture.cjs` | 捕获服务模块在**裸 BrowserWindow** 上能否跑通 | 应用接线、真实 View、换视图流程 |
| `probe-password-capture-app.cjs` | **真实应用**全链路 | 去重（还没有存储层） |
