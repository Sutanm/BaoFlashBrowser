# P1-c 补漏：iframe 与 Shadow DOM 里的登录框

日期：2026-12-06 · 承接 [P1-c 填充](2026-12-06-p1c-password-fill.md) §7「未做」

> **状态：两个覆盖缺口已补齐并通过验收（8/8，主框架回归 11/11 仍全过）。**

## 0. 补的是什么

初版 `PROBE_SCRIPT` 只在主框架跑 `document.querySelectorAll`，于是两类真实登录形态**填不到**：

| 形态 | 典型站点 | 初版行为 |
| --- | --- | --- |
| **跨站 iframe** | 7k7k 玩法页把游戏 HTML 放在 `web.7k7k.com` 那层 | 完全看不到 |
| **Shadow DOM** | Web Components 封装的登录组件 | 完全看不到 |

这两条不是"锦上添花"——目标用户玩的站点里，iframe 嵌登录是常态。

## 1. 两个缺口的解法不同

### 1.1 iframe：靠逐帧执行，不靠页面侧

`webContents.executeJavaScript` 只在主框架跑。跨源帧的内容走**另一条执行路径**：

```ts
contents.mainFrame.framesInSubtree        // 每个 WebFrameMain
  .filter(shouldProbeFrame)
  .forEach((frame) => frame.executeJavaScript(PROBE_SCRIPT))
```

`WebFrameMain.executeJavaScript` 在**该 frame 自己的文档**里执行，
因此**不受同源策略限制**——这是跨源 iframe 能被填充的关键。

> 老项目用 CDP 逐 execution context 注入解决同一件事；我们不需要 CDP
> （P1-a 已经把捕获从 CDP 解耦，填充同理）。

### 1.2 Shadow DOM：靠同一个文档内递归穿透

`document.querySelectorAll` 穿不透 shadow root，必须在页面侧递归：

```js
function deepQueryAll(selector) {
  // 收集 document + 所有 open shadowRoot，逐个 querySelectorAll 后去重
}
```

**只穿 `open` 的**：`closed` 的拿不到（`element.shadowRoot` 为 `null`），
这是规范行为。站点显式选 `closed` 就是在拒绝外部访问，**我们也不该绕**。

## 2. 验收结果

```
A. 同源 iframe：填成功                        ✅  filled
A. 同源 iframe：值落在子帧                     ✅
B. **跨源** iframe：填成功                   ✅  filled
B. 跨源 iframe：值落在子帧                     ✅  [[""], ["S3cret!pass"]]
C. Shadow DOM：填成功                       ✅  filled
C. Shadow DOM：值写进去了                    ✅  [["S3cret!pass"]]
D. 主框架+子帧都有登录框：不填                  ✅  unsupported-form
D. 歧义时两边都没被写                          ✅  [[""], [""]]

结果：PASS  (8/8)
```

各场景 frame 读数（`url / pw / user`）：

```
同源:   same.html  pw=[]            child.html pw=["S3cret!pass"] user=["alice"]
跨源:   cross.html pw=[]            localhost/child.html pw=["S3cret!pass"] user=["alice"]
Shadow: shadow.html pw=["S3cret!pass"] user=["alice"]     ← 同文档内穿透
歧义:   ambiguous.html pw=[""]      localhost/child.html pw=[""]   ← 两边都没写
```

**主框架回归：11/11 仍全过**（见 §4 的修正说明）。

## 3. 新增的一条安全策略：跨帧歧义不填

多个 frame 都有可填密码框时**不自动填**（`unsupported-form`）：

```
主框架有登录框 + 子帧有登录框  →  不填
```

理由：子帧里的密码框更可能是"用 XX 账号登录"的第三方组件。
拿本站在主框架保存的凭据去填它，**既填不对，也把"这个账号属于本站"的关系泄露出去了**。

真要支持第三方登录组件，得按该 frame 的 **origin** 单独取凭据，且默认应当不自动填。
那是 P2 的事，现在先按"歧义即不填"处理。

## 4. 补漏过程中暴露的三个缺陷

三个都是**行为看起来对、实则分类错**，而这条流水线的重试策略完全由 `outcome` 驱动。

### 4.1 `frameTreeNodeId` 不存在（用了不存在的 API）

最初用 `frame.frameTreeNodeId === mainFrameId` 判主框架。
**Electron 45 的 `WebFrameMain` 没有这个属性**，两边都是 `undefined`，
`undefined === undefined` 恒真 → **每个帧都被当成主框架**。

后果：跨帧歧义判断失效（永远只认一个"主框架"），且 `shouldProbeFrame` 的
`isMainFrame` 分支全错。

修法：改用**对象身份** `frame === contents.mainFrame`。

> 这个错误靠类型系统发现不了（`any` 兜住了），只能靠"主框架判定应该只有一个"这个
> 不变量去测。当前单测只覆盖纯函数，`probeFrames` 属于 I/O 层——**这类错误是覆盖盲区**。

### 4.2 注册表单再次被误报 `no-form`

引入逐帧探测后，注册表单（两个 `autocomplete=new-password` 密码框）又一次落到 `no-form`。

原因：`frameProbes` 的 `usablePasswordCount` 用了**可用性过滤**，
两个 `new-password` 被 `rejectsAutocomplete` 排除 → 计数 0 → `chooseFillTarget` 返回 undefined。

这和第 4.1 次修正（[P1-c 报告 §4.1](2026-12-06-p1c-password-fill.md#41-注册表单被误报成-no-form)）
**是同一个错误的第二次出现**：判据的顺序又被绕过了。

修法：`frameProbes` 用 `passwords.length`（**存在**），把"该不该填"留给后面的注册/多框判定。

### 4.3 教训

> **同一个 bug 出现两次，说明我修的是症状不是根因。**
>
> 第一次修的时候我改了 `attemptFill` 里的判断顺序；但没意识到
> "可用性过滤"在**逐帧统计**这一层又发生了一次。正确的做法是把
> "统计有多少密码框"和"这些框能不能填"彻底分开——
> 前者用存在性，后者才用五判据。现在的代码就是这样。

## 5. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-frame.ts` | 帧选择策略（`shouldProbeFrame` / `chooseFillTarget` / `hasAmbiguousFormAcrossFrames`）+ `DEEP_QUERY_SOURCE` |
| `app/tests/unit/password-frame.test.ts` | **16 条单测** |
| `app/src/main/password-fill.ts` | `probeFrames()` 逐帧探测；两个脚本改用 `deepQueryAll` |
| `app/scripts/probe-password-fill-frames.cjs` | 四场景验收探针（8/8） |

## 6. 仍未做

- **closed shadow root**：规范上就拿不到，不做；
- **`<object>` / `<embed>` 里的登录框**：Flash 时代的登录框在里面，读取需要插件侧配合，不做；
- **跨帧歧义时的 UI 选择器**：现在只是"不填"，给用户选要等 P2 的 UI；
- **`probeFrames` 的自动化覆盖**：它是 I/O 层，当前只有端到端探针覆盖；
  §4.1 那类错误（用了不存在的 API）单测抓不到。考虑给 `probeFrames` 抽一个
  可注入 frame 列表的纯函数版本，把主框架判定也纳入单测——记为 P2 前置。

## 7. 复核

```powershell
cd app
$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'

npx vitest run tests/unit/password-frame.test.ts   # 16 passed
node scripts/probe-password-fill-frames.cjs        # PASS 8/8（iframe + Shadow DOM）
node scripts/probe-password-fill.cjs               # PASS 11/11（主框架回归）
```
