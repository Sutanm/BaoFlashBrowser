# 待提交：Electron issue 草稿

> **✅ 已提交：[#56086](https://github.com/electron/electron/issues/56086)**（gist: https://gist.github.com/Sutanm/c6374bb7a3d96e17961fc4ec8f818137）
> 三份文件：[`body.md`](body.md) 是英文正文（要提交的就是它）、[`repro.js`](repro.js) 是可执行复现、
> 本文件是给你的中文说明。

---

## 现状：自包含复现已攻克

早先版本依赖真实站点（4399），现在已经不需要了。**两个 `data:` URL，离线可跑，3/3 稳定复现。**

关键那一行是：

```js
el.focus()      // Blink 记住这个元素
el.blur()       // 但 activeElement 回到 <body>
window.scrollTo(0, 0)   // 顺手把基线拉干净
```

`blur()` 之后 `document.activeElement` 是 `<body>`，**但 Blink 内部仍保存着
`previouslyFocusedElement`**。这正是"真实站点被点过广告位"的状态。前面三版都失败在这一点上：

| 尝试 | 结果 | 原因 |
| --- | --- | --- |
| 宽元素 + `overflow-x:hidden` | 不复现 | 焦点不在页面里，隐藏 DevTools 时没有焦点可交还 |
| 同上 + 主动 `focus()` 元素 | 不复现 | 焦点**已在**页面里了，条件 1 反而被破坏 |
| 同上 + WCO 标题栏（像我们应用） | 不复现 | WCO 把 right 停靠强制改成 `undocked`（#35715），根本没停靠 |
| **`focus()` → `blur()` → `scrollTo(0,0)`** | **复现** | 页面记住了元素，但当前焦点在外壳 ✅ |

---

## 版本覆盖：45.5.0（当前 stable）也复现

按你的提醒试了最新版。40 系以上是另一套分支维护，担心"EOL 版本的问题不算数" —— 结果一致：

| Electron | Chrome | 结果 |
| --- | --- | --- |
| **45.5.0**（当前 stable） | 156.0.8078.109 | **`x: 430` REPRODUCED ×3** |
| 39.8.10（EOL，我们的基线） | 142.0.7444.265 | `x: 430` REPRODUCED ×3 |
| `main` 分支源码 | — | 三处相关代码**一模一样**，没有任何保护 |

`main` 分支逐行核过（`shell/browser/ui/inspectable_web_contents*.cc`）：

- `CloseDevTools()` 里 `if (!is_guest()) web_contents_->Focus();` **还在**；
- `SetIsDocked()` 仍是 `CloseDevTools(); ... ShowDevTools(activate);` 的 close-then-show；
- 全文搜不到 `SetFocusBehavior` / `in_dock_transition` 之类的焦点保护。

唯一差异：main 把那句布局调用从 `DeprecatedLayoutImmediately()` 换成了
`FlushPendingRootLayout(this)`（`InvalidateLayout()` + `LayoutRootViewIfNecessary()`），
但**语义没变**，页面照样会被按整窗宽摆一帧。`body.md` 的 diff 里两种写法都标注了。

所以这不是"老版本遗留问题"，而是**当前主线仍然存在**。

## 实测数据（可复核）

同一份 `repro.js`，只换二进制，各连跑 3 次：

```
# Electron 45.5.0（当前 stable，未修复）
before  { w: 1100, x: 0,   active: 'BODY#' }
docked  { w: 545,  x: 0,   active: 'BODY#' }
after   { w: 1100, x: 430, active: 'A#target' }     ← 期望 0
REPRODUCED    ×3

# Electron 39.8.10（我们的基线，未修复）
after   { w: 1100, x: 430, active: 'A#target' }     ← 数字完全一致
REPRODUCED    ×3

# 加上我们的 46 行补丁（0012，基于 39.8.10）
before  { w: 1100, x: 0, active: 'BODY#' }
docked  { w: 545,  x: 0, active: 'BODY#' }
after   { w: 1100, x: 0, active: 'BODY#' }          ← 正确
OK            ×3
```

`body.md` 里的代码块我用脚本抽出来单独跑过，和 `repro.js` 一致——正文里的代码是真能跑的。

一个很能说明问题的细节：未修时 `after` 的 `active` 是 `A#target`（**焦点被甩进了页面**），
修好后是 `BODY#`。这行日志本身就是根因的直接证据。

---

## 标题

```
Closing docked DevTools horizontally scrolls the inspected page (unrecoverable on sites with html{overflow-x:hidden})
```

---

# 怎么提交

## 方式 A：网页提交（第一次提 issue 建议用这个）

1. 打开 <https://github.com/electron/electron/issues/new/choose>
2. 选 **Bug Report**
3. 按表单填：

   | 字段 | 填什么 |
   | --- | --- |
   | Title | 上面那段英文标题 |
   | Electron version | `45.5.0` |
   | Operating system | `Windows 10.0.26300, x64` |
   | Last known working version | `not sure — never worked` |
   | Reproduction gist | 见下一步 |
   | Steps to reproduce / Expected / Actual / Additional Information | 从 `body.md` 分段复制 |

4. **Reproduction gist 是硬门槛**（没有大概率被 bot 关闭）：
   - 打开 <https://gist.github.com>
   - 文件名写 `repro.js`，内容粘贴本目录 `repro.js`
   - 点 **Create secret gist**
   - 把 gist 的 URL 填进表单

5. 提交前搜重复：<https://github.com/electron/electron/issues?q=devtools+dock+scroll>

## 方式 B：命令行

你这台机器的 `gh` 已登录（账号 `Sutanm`，有 `repo` scope）。确认正文后：

```powershell
cd D:\java_workspace\BaoFlashBrowserNext
gh issue create --repo electron/electron `
  --title "Closing docked DevTools horizontally scrolls the inspected page (unrecoverable on sites with html{overflow-x:hidden})" `
  --body-file docs\reports\electron-issue-dock-scroll\body.md
```

注意：`gh issue create` **不能**顺便建 gist，而 Electron 的 bot 会要复现链接。
两个办法：
- 先手动传 gist，再把链接补到 `body.md` 的 Reproduction 一节（推荐）；
- 或者发完 issue 立刻回一条评论，贴上 gist 链接和 `repro.js` 全文。

## 我能不能直接提？

**能**，`gh` 登录着、权限也够。但这是用**你的 GitHub 身份**公开发布，发出去撤不回（只能关闭），
而且上游追问得有人答。

**你说一句「提吧」，我就发。** 发之前我会先把 gist 传好、把链接补进正文。

## 发出去之后会怎样

- bot 自动要求确认「复现脚本能跑」+「版本号」——照着回；
- 常见的人工回复会问「42 主线还有吗」「能不能给 PR」——`body.md` 里已经写了我们愿意提 PR；
- 一周没动静可以在 issue 里补一次现状，别催太勤。

---

## 顺带：门禁已改成真负样本（2026-12-04 完成）

原先 `app/tests/smoke/devtools-dock-scroll.test.cjs` 的 fixture **在官方 Electron 上也通过**
（页面里没有"被 Blink 记住"的元素，焦点也不在外壳上），只证明"我们的补丁没引入回归"，
不能证明"upstream 有 bug"。

**已修**：把 `repro.js` 的三条前置搬进了 fixture + 用例：

1. 页面加 `#target`（`left:1150px`，落在窄视口 545 之外）；
2. 页面脚本 `el.focus(); el.blur(); scrollTo(0,0)` 让 Blink 记住它但不持有焦点；
3. 用例在按 F12 前先 `win.webContents.focus()` 把焦点移到外壳，并**断言焦点确实不在页面里**。

负样本验证（2026-12-04，同一份 fixture 抽出来单跑）：

| 内核 | 停靠后视口 | 关闭后 scrollX | 判定 |
|---|---|---|---|
| stock 45.5.0 | 1100 → 545 | **445** | NEGATIVE-OK |
| stock 156（`out/Testing`） | 1100 → 545 | **445** | NEGATIVE-OK |

⇒ 现在这条用例在**未打 0012 的内核上必红**，门禁名副其实。

## 后续更新记录

- **2026-11-29 00:12** — 补充停靠侧对照（`right` 4/4 必中、`bottom` 16 次里 1 次、`detach` 4/4 从不中），
  并加一句"改成 `detach` 就不复现"。这条能直接证明根因是**焦点转移**而不是绘制/宽度。
  用 `gh api -X PATCH repos/electron/electron/issues/56086 -f body=...` 直接改正文，无需关闭重开。

## 维护 issue 的几条经验（记下来）

1. **正文随时可改**：`gh api -X PATCH repos/electron/electron/issues/<n> -f body="$raw"`，
   或者网页上点 Edit。改完 bot 会重新检查模板（改坏了会被再次关闭，但补齐会自动重开）。
2. **标题也可改**：同一命令加 `-f title="..."`。
3. **已有回复后别大改正文**：评论者引用的内容会对不上。补充信息优先写成**评论**：
   `gh issue comment 56086 --body "..."`。这次正文还没有人工回复（只有那条已经过时的 bot 评论），
   所以直接改正文是合适的。
4. **bot 那条关闭评论删不掉也改不了**（是 bot 发的），留着即可 —— 现在 issue 是 open，
   任何人看时间线都能看到"被关→补齐→重开"。
5. 上传新文件：gist 可以 `gh gist edit <id> -a repro.js` 追加/替换文件。