# 待提交：Electron issue 草稿

> **草稿，尚未提交。**
> 复现脚本：[`repro.js`](repro.js)。issue 正文：[`body.md`](body.md)。
> 提交方式与「要不要我代提」见文末。

---

## ⚠️ 先说一个诚实的限制

**这份复现脚本依赖一个真实站点（默认 `https://www.4399.com/`），自包含的合成页面我做了 3 版都没能复现。**

合成页面为什么失败，我记在这里，免得你或上游以为"随便写个页面就行"：

| 版本 | 结果 | 原因 |
| --- | --- | --- |
| 宽元素 + `overflow-x:hidden`，不给页面元素焦点 | 不复现 | 焦点本来就不在页面里，隐藏 DevTools 视图时没有焦点可"交还" |
| 同上 + 主动 `focus()` 页面内元素 | 不复现 | 此时 `document.activeElement` 已是那个元素，焦点已在页面内，不需要转移 |
| 同上 + WCO 标题栏（模仿我们的应用） | 不复现 | WCO 会把 `right` 停靠强制改成 `undocked`（[#35715](https://github.com/electron/electron/issues/35715)），根本没停靠 |

真实页面的差别在于：**停靠时 `document.activeElement` 是 `BODY`（页面内没有聚焦元素），
但 Blink 仍记着"上一次被点过的元素"**，在窗口重新获得焦点时把它恢复并 `scrollIntoView`。
这个状态我在合成页面里没能伪造出来。

**所以提交时我会明确写"repro 依赖该站点当前的 DOM"**，而不是假装有个干净的 30 行复现。
如果你觉得这样不够，我可以再花点时间攻合成复现（值得，因为维护者更愿意跑自包含脚本）。

---

## 实测输出（可复核）

同一个脚本 `repro.js`，只换内核：

```
# 官方 Electron 39.8.10（未修复），连跑 2 次一致
scrollXBefore=0  innerWidth=1100  docW=1483  active=BODY.
scrollXDocked=0  innerWidth=545               active=BODY.
scrollXAfter=398 innerWidth=1100              active=A.skinlk-r     ← 页面被横滚 398
REPRODUCED: page scrolled horizontally (docked=0, after=398)

# 加上我们那份 46 行补丁（0012）
scrollXBefore=0  innerWidth=1100  docW=1483  active=BODY.
scrollXDocked=0  innerWidth=545               active=BODY.
scrollXAfter=0   innerWidth=1100              active=BODY.skinbody  ← 停在原位
OK: page kept its scroll position
```

---

## 标题

```
Closing docked DevTools horizontally scrolls the inspected page (unrecoverable on sites with html{overflow-x:hidden})
```

## 正文

见 [`body.md`](body.md)（已按 Electron issue 模板的段落组织：版本 / 复现 / 期望 / 实际 / 根因 / 建议修法 / 验证）。

要点摘录：

- **现象**：`closeDevTools()` 之后页面 `window.scrollX` 从 0 变成 398，且不会还原。
- **用户可见后果**：站点写 `html{overflow-x:hidden}` 就没有横向滚动条，用户自己滚不回去 → "内容只剩左边一条，右边全白"，只能刷新。
- **根因 1**：`InspectableWebContents::CloseDevTools()` 在拆卸过程中无条件 `web_contents_->Focus()`，Blink 会恢复上次聚焦的元素并 `scrollIntoView`。
- **根因 2**：`InspectableWebContentsView::CloseDevTools()` 隐藏"持有焦点的 DevTools 视图"时，`views` 会把焦点移给页面视图 —— 第二条把焦点送给页面的路径。
- **为何 Chromium 没有**：Chrome 的 `DevToolsWindow::SetIsDocked()` 在状态未变时直接 return、不拆不重建，且页面布局是同步的；`InspectableWebContents` 是 Electron 独有的实现，页面矩形要靠 DevTools 前端异步上报（`SetInspectedPageBounds`），因此才有这个时间窗。
- **建议修法**：不要在拆卸中把焦点甩给页面；dock 过渡期间不让页面矩形跳回整窗宽。附 46 行 diff。

---

# 怎么提交

## 方式 A：网页提交（第一次提 issue 建议用这个）

1. 打开 <https://github.com/electron/electron/issues/new/choose>
2. 选 **Bug Report**
3. 按表单填：

   | 字段 | 填什么 |
   | --- | --- |
   | Title | 上面那段英文标题 |
   | Electron version | `39.8.10` |
   | Operating system | `Windows 10.0.26300, x64` |
   | Last known working version | `not sure — never worked` |
   | Reproduction gist | 见下 |
   | Steps to reproduce | `body.md` 里那一节 |
   | Expected / Actual | `body.md` 里那两节 |

4. **Reproduction gist 是硬门槛**（没有大概率被 bot 关掉）：
   - 打开 <https://gist.github.com>
   - 文件名 `repro.js`，内容粘贴本目录的 `repro.js`
   - 点 **Create secret gist**（secret 不等于私密，但不会出现在搜索结果里）
   - 把 gist 的 URL 填进表单

5. 提交前搜重复：<https://github.com/electron/electron/issues?q=devtools+dock+scroll>

## 方式 B：命令行

你这台机器的 `gh` 已登录（账号 `Sutanm`，有 `repo` scope）。确认 `body.md` 内容后：

```powershell
cd D:\java_workspace\BaoFlashBrowserNext
gh issue create --repo electron/electron `
  --title "Closing docked DevTools horizontally scrolls the inspected page (unrecoverable on sites with html{overflow-x:hidden})" `
  --body-file docs\reports\electron-issue-dock-scroll\body.md
```

## 我能不能直接提？

**能**，`gh` 已登录且权限够。但需要你明确点头，因为：

1. 这是用**你的 GitHub 身份**公开发布，发出后不能撤回（只能关闭）；
2. 上游会追问（"能不能给自包含复现"、"42 主线还有吗"），得有人答。

**你说一句「提吧」，我就用方式 B 发出去。** 或者你想自己走网页流程，也可以——
把 `body.md` 全选复制即可，gist 那步我说过了。

## 发出去之后会怎样

- bot 会自动要你确认「复现脚本能跑」和「版本号」，照着回即可；
- 常见的第一条人工回复会问：**能不能给自包含复现**（这正是上面那条限制）→
  诚实回答"依赖站点 DOM，合成页面未能复现"，并说明三个必要条件；
- 一周没动静可以在 issue 里补一次现状，别催太勤。

## 顺带要修的一处自查（我们自己这边）

我们的门禁 `app/tests/smoke/devtools-dock-scroll.test.cjs` 用的是**合成 fixture**，
它在**官方 Electron 上也通过** —— 也就是说它目前只能证明"我们的补丁没引入回归"，
**不能**证明"upstream 有 bug"。

之前那次"负样本验证"用的是 4399 本地副本 + `probe-white-edge.cjs`，那个才是真负样本。
如果要把门禁做成真负样本，就得让 fixture 具备上面三个必要条件 —— 与"攻下自包含复现"是同一件事。
