# 同行调研裁决：我们的内核补丁是不是"实现方法太笨"

- 日期：2026-12-02
- 范围：本仓 `docs/kernel/*.patch` 12 份 + 应用侧 DevTools/WCO 实现；横向对比 5 个开源 Electron 浏览器
  + 业界 WCO 采用情况 + Electron 上游裁定
- 证据目录：[`docs/evidence/peer-survey/`](../evidence/peer-survey/)
  （[min](../evidence/peer-survey/min-browser.md) ·
  [wexond/others](../evidence/peer-survey/wexond-and-others.md) ·
  [WCO 现场调查](../evidence/peer-survey/wco-field-survey.md) ·
  [DevTools 自托管](../evidence/peer-survey/devtools-hosting.md)）
- 结论一句话：**补丁总方向没错，但 12 份里至少 4 份确实"笨"——它们修的是我们自己造成的状态，
  不是产品必需的缺陷；而 DevTools 那 3 份是产品定义决定的，不属于"笨"，但存在一条比现在更省的写法。**

---

## 0. 先回答"有没有可能我们太笨"

分三类，不要混在一起判：

| 类别 | 补丁 | 是否"笨" | 依据 |
|---|---|---|---|
| **A. 被我们的架构选择诱发的** | 0003（#51200 隐藏视图拖动区）· 0006（#53031 摘挂视图 bounds） | **是**（0003 另有一层原因，见 §3.1 修正） | 同类项目用"同一时刻只挂一个页面视图"从结构上避开，不需要任何补丁 |
| **B. 立论可疑/可能纯属多余** | 0008（无边框缩放带 DPI） | **很可能白做** | 补丁注释的机制是错的；`frameless_view.cc` 在 v45 已大改，上游可能本来就没这个缺陷 |
| **C. 产品定义决定的真补丁** | 0001/0002/0009（PPAPI） | **不是笨，是独有需求** | 全行业没人做 PPAPI 复活，没有可比对象 |
| **D. 产品定义决定，但写法可优化** | 0010/0011/0012（DevTools） | **不是笨** | 上游明确裁定该行为"是故意的"，同行要么不做 WCO、要么不做停靠；但有更省的改法 |
| **E. 上游已修，我们只是历史包袱** | 0004/0005/0006/0007 | **无需搬** | 见 [补丁面结案](port/2026-11-30-electron-layer-patch-surface.md)：v45 上已在上游 |

**所以答案是：整体不算笨，但确实有 2~3 份补丁是因为我们没参考同行而多写的。**

---

## 1. 最重要的发现：全行业没有一个"WCO + 停靠 DevTools"的组合

这是整轮调研的核心事实，四个方向独立得到同一结论：

| 项目 | 窗口 chrome | 内容容器 | DevTools |
|---|---|---|---|
| **min**（活跃，E45） | `titleBarStyle:'hidden'`，**无 `titleBarOverlay`**，自绘按钮 | `WebContentsView` | **默认停靠右侧**，无 `mode` |
| **Vieb**（活跃，E45） | `frame:false`，**无 WCO**，连按钮都不画 | `<webview>` | `setDevToolsWebContents` + 自绘分栏 |
| **Wexond/browser-base**（已弃） | `frame:false`，**无 WCO**，自绘按钮 | `BrowserView` | **全部 `detach`** |
| **electron-as-browser**（半弃） | 原生帧，**无 WCO** | `BrowserView` | 仅 `detach` |
| **GeekezBrowser**（活跃） | **唯一用 WCO** | 无容器（外部 puppeteer Chrome） | **完全没有 DevTools** |

**也就是说：没有任何一个同类项目同时做到了"WCO 原生按钮"和"停靠右侧 DevTools"。**
两件事在不同的项目里，各自牺牲了对方。这不是巧合，是 Electron 的硬约束。

---

## 2. 上游对这件事的最终态度（决定性证据）

调研把上游历史挖到底了，结论比我们 ADR-0005 里写的更硬：

1. **[#35715](https://github.com/electron/electron/issues/35715) 曾被修好过。**
   2022-09 由 [#35754](https://github.com/electron/electron/pull/35754) 修复——diff 只有 **9 行/−8 行**，
   把 `mode` 解析挪到 WCO 判断之后，让显式 `mode` 生效。

2. **这个修复后来被一次重构悄悄弄丢了。**
   WCO 覆写从 `OpenDevTools()` 搬到了 `InspectableWebContents::LoadCompleted()`（生命周期更晚），
   此处"用户有没有显式指定 mode"这个信息已经不存在。我们本地树复核一致：
   覆写块在 `inspectable_web_contents.cc:603-611`，是 `if (dock_state_.empty())` 那个 pref 恢复块的**兄弟节点**，
   不在它内部——所以永远会执行。

3. **维护者已明确裁定这是"故意设计"，不会修。**
   [#51159](https://github.com/electron/electron/issues/51159)（提的是 **v39.2.6**，正是我们的线），
   `codebytere` 2026-08-23 关闭为 `not_planned`：
   > "this is intentional: with window controls overlay enabled we force right/left-docked devtools
   > to undocked because the docked layout collides with the overlay ...
   > same conclusion as #48388, so closing."

4. **VS Code 是最大的 WCO 采用者，它选择了放弃停靠右键。**
   [#188793](https://github.com/microsoft/vscode/pull/188793) 移除了 WCO 开关，
   [#200794](https://github.com/microsoft/vscode/issues/200794) 拒绝恢复：
   > "the issue can be worked around … not in favor of bringing back the setting."

**这条事实的含义**：我们不是在等一个上游 bug 修复，而是在**逆着一个被明确声明为 intentional 的设计**做补丁。
这提高了 0010/0011 的长期维护成本估计——每次升级都要重新对抗同一段代码，且**永远等不到自动修好**。

**但反过来说**：既然上游说"停靠会与 overlay 相撞"，而我们的实际情况是——
**页面视图的 y 从 87 DIP 才开始**（`TAB_BAR_HEIGHT 41 + TOOLBAR_HEIGHT 46`，见
[`app/src/shared/browser.ts:19-20`](../../app/src/shared/browser.ts)），WCO 悬浮按钮带（高度 = `TAB_BAR_HEIGHT` = 41）
完全落在标签栏那一行，**与页面视图零重叠**。上游担心的是"页面占满整个窗口"的应用；我们不是。
这解释了两件事：为什么我们的补丁**至今没出过视觉问题**，也说明"相撞"这个理由对我们不成立——
**我们的补丁不是绕过缺陷，而是纠正一个对本产品不适用的前置判断。**

---

## 3. 逐条判定：哪几份确实"笨"

### 3.1 0006 可删；0003 需要先改造应用层（2026-12-02 修正）

这两份补丁修的东西，同类项目**从结构上就不会踩到**。

- **min**：`main/viewManager.js:278-293`，切标签 = `removeChildView` 掉所有其他视图，
  只保留一个，并且**在同一次 IPC 里立刻重设 bounds**（`:354-356`）。
  > 它自己的注释：`// changing views can cause flickering, so we only want to call it if the view is actually changing`

  因为是"摘挂"而不是"藏起来"，**根本不存在"隐藏视图仍然贡献 `-webkit-app-region` 拖动区"这个状态**（0003 修的就是它）。
- **browser-base**：同样 `removeBrowserView`/`addBrowserView`，一次只挂一个。
- **Vieb**：干脆用 `<webview>`，把非活动页 `z-index:-1` + `pointer-events:none` 压到后面，从不摘挂。

我们现在的做法（`browser-window.ts:2394-2401`）也已经是摘挂了：
```ts
if (previous && previous.view && window.contentView.children.includes(previous.view)) {
  window.contentView.removeChildView(previous.view)
}
...
window.contentView.addChildView(view)
```
**但历史上我们曾经用"堆叠 + setVisible"的方式，才逼出了 0003/0006 两份补丁。**

→ **行动（2026-12-02 复核后已修正，勿按旧结论直接删）**：
`select()` 的摘挂路径是对的，但**我们仍会进入"已挂载但隐藏"的状态**——
`browser-window.ts:1052` 与 `:1568` 都用 `setVisible(!tab.error)` 表达"页面出错"，
视图仍在树上、只是不可见，而这正是 0003 防护的状态。

所以准确说法是：**0003 之所以需要，是因为我们用 `setVisible(false)` 表达错误态**。
要删它必须先做应用层改造（出错即摘挂 + 外壳画错误页），不是删补丁。
逐条分析与改造判据见 [内核补丁方案的问题与解决方案](2026-12-02-kernel-patch-problems-and-fixes.md) §2.1。
**0006 则可以删**（两处"先 setBounds 后挂载"都会被随后的 `layout()` 补正）。

### 3.2 立论站不住：0008（缩放带 DPI）

补丁注释写的机制是"高 DPI 下命中点按设备像素到达"，但
[补丁面结案 §4](port/2026-11-30-electron-layer-patch-surface.md) 已证明**这句是错的**：
`DesktopWindowTreeHostWin::GetNonClientComponent` 在 142/156/159 三版都先 `ClientToDIPPoint()` 转 DIP。
而且实测带宽只有 DIP 模型预测的一半，说明中间还有一层没算清。

**关键新证据**：调研发现同类项目**没有一个**处理这个（`setResizable`/`scaleFactor`/`thickFrame` 全部零命中）。
min 的做法是纯 CSS 规避——把拖动区从边缘内缩 3px 让出缩放带（`css/windowControls.css:20-28`）：
```css
/* leave an empty space around the edges of the drag area so that the window can be resized */
top: 3px; left: 3px; width: calc(100% - 6px); height: 12px;
```
browser-base 则写过 `fixDragging()`（±1px nudge 强制重算命中区），但**所有调用点后来都被注释掉了**。

→ **行动**：按 [Prompt 2.5](port/2026-12-01-electron-layer-prompts.md) 做 stock v45 的 A/B。
大概率 0008 可整个删掉。

### 3.3 完全不需要搬：0004/0005/0006/0007

v45 上已全在上游，含我们自己的注释和 spec 测试。这是**唯一一类"我们确实白干了"的证据**——
其中 0004 `Wrappable` 延迟析构、0006 摘挂视图 bounds、0007 `clone()` 都是当年人肉回拣的，
上游后来都收了。**教训：回拣上游补丁前应先查上游是否已收**——这条现在写进流程了。

### 3.4 不是"笨"，是独有需求：0001/0002/0009（PPAPI）

全行业零可比对象。三份补丁合计改动很小（0001 只有 3 文件 20 行），
且修的是真问题（Windows 渲染进程沙箱下 `base::PathExists()` 对插件 DLL 返回 false）。
**这部分是护城河，不是技术债。**

---

## 4. 真正需要决策的：DevTools 这 3 份怎么办

调研给出了比我预期更清楚的选项表（[devtools-hosting.md Q5](../evidence/peer-survey/devtools-hosting.md)）：

| 方案 | 能删的补丁 | 失去什么 | 风险 | 工作量 |
|---|---|---|---|---|
| **(a) 改用浮窗 `detach`** | 全部 3 份 | **彻底失去并排停靠**；ADR-0005 已否决（产品不想要浮窗） | 低 | S |
| **(b) `setDevToolsWebContents` 自托管** | **全部 3 份** | 用户可见功能**不丢**；但要自己重写 `isDevToolsOpened()` 判定、`devtools-closed`、dock 侧持久化、逐帧布局、崩溃重建 | **中高** | **L（~300 行）** |
| **(c) 只保证运行期不改停靠侧** | **一份都删不掉** | 无 | 低 | S（但等于现状） |
| **(d) 现状** | — | 无 | 中（每次升级 rebase 61 行，且逆着 intentional 设计） | 已付 |

**两个必须说清的事实：**

1. **(b) 是真能删干净全部 3 份的**，因为 `setDevToolsWebContents` 会置 `external_devtools_web_contents_`，
   而所有 `InspectableWebContentsView` 的路径都以 `managed_devtools_web_contents_` 为门（本地复核：
   `inspectable_web_contents.cc:430` `if (!external_devtools_web_contents_)`、
   `view.cc` 的 `ShowDevTools`/`SetIsDocked`/`CloseDevTools` 全部被这个门挡住）。
   并且用 `mode:'detach'` 会在 `SetDockState` 里置 `can_dock_ = false`（`:396-403`），
   **WCO 那条 policy 根本不执行**。Vieb 已在生产上用这条路跑通，Orca 在 43+ 上也是。

2. **(b) 有一个具体的版本风险**：DevTools 弹出菜单在 **39.x 上已知损坏**
   （[electron#49753](https://github.com/electron/electron/issues/49753)，回归窗口覆盖 39–42.9，42.10/43.4.1 才修）。
   我们正躺在 39.8.10 上。这是 (b) 唯一没法从本地源码验证的坑。

3. **(c) 是个陷阱**：调研用一个我们已有的数据点排除了它——
   `bottom` 停靠 16 次里中 1 次、`right` 4/4 必中（[handoff:175-185](2026-11-28-devtools-handoff.md)）。
   说明横滚的触发不是"改停靠侧"，**关闭停靠的 DevTools 本身就会触发**。
   所以"保证运行期不改侧"并不能删掉 0012。

---

## 5. 一个此前没人提过的更省写法（建议优先评估）

调研在 [#35754](https://github.com/electron/electron/pull/35754) 里发现了历史真相：
**上游当年修这个问题只用了 9 行**——把 `mode` 解析挪到 WCO 判断之后。

而现在这 61 行里，很大一部分是在**从另一头补救**（`CloseDevTools()` 里夺回焦点、`Layout()` 里冻结页面矩形、
`in_dock_transition_` 标志位）。一个更接近上游原意的写法是：

```cpp
// 只在用户没有显式指定停靠侧时，才套用 WCO 的"强制取消停靠"策略
if (dock_state_.empty()) {
  ... pref 恢复 ...
  if (win && win->IsWindowControlsOverlayEnabled()) { ... undocked ... }
}
```

即**把 WCO 块挪回 `if (dock_state_.empty())` 内部**。这恢复的是 2022 年被文档化的行为，
且与上游"只在用户没表达意图时才自作主张"的原则一致——比现在的命令行开关更少争议点。

**注意**：这**不能**替代 0012（横滚是 `CloseDevTools()` 的焦点交接引起的，与停靠侧判断无关）。
但它可能让 0010/0011 合并成 ~10 行，显著降低 rebase 面。

---

## 6. 结论与建议

### 6.1 直接回答"我们是不是太笨"

- **架构层面不算笨**：容器选 `WebContentsView`、页面视图布局、摘挂式切标签，与 min/Vieb 主流一致。
- **但确实犯了两个可避免的错**：
  1. **0003/0006 是在用补丁补我们自己的历史架构缺陷**（堆叠式视图 + 用 `setVisible` 表达错误态），
     同类项目从结构上就不需要；
  2. **0004/0005/0006/0007 是回拣了上游已经收下的补丁**——动手前没查上游状态。
- **够不上"太笨"的**：PPAPI 三件套（独有需求）、DevTools 三件套（产品定义决定的真冲突）。

### 6.2 建议的处置顺序（按性价比）

| 优先级 | 动作 | 收益 | 成本 |
|---|---|---|---|
| **P0** | **0006 可直接删**；0003 需先做应用层改造（出错即摘挂）才能删 | −1 份（0006），0003 待改造 | 半天核对 |
| **P0** | 做 stock v45 的 0008 A/B（无需编译） | 大概率 −1 份 | 半天 |
| **P1** | 把 0010/0011 收敛成"WCO 块挪进 `dock_state_.empty()`"的 ~10 行写法 | rebase 面大幅下降 | 半天 + 重建 |
| **P2** | 认真评估 **(b) 自托管 DevTools**：先做一天 spike 验证 39.8.10 上弹出菜单是否真坏 | 一次删掉全部 3 份 | L（~300 行） |
| **不做** | (a) 浮窗 | 违背产品定义 | — |

### 6.3 需要贯彻的流程教训

1. **回拣上游补丁前，先查上游是否已收**（0004/0005/0006/0007 的教训）。
2. **遇到视图/窗口类问题，先查同类项目怎么组织架构，再决定要不要打补丁**——
   本轮 4 份调研报告证明，很多"内核缺陷"其实是"应用架构踩进了不该踩的状态"。
3. **补丁的立论必须能被独立复核**（0008 的教训：注释里的机制描述是错的，但没人验证过）。

---

## 7. 本轮调研的边界（诚实声明）

- 5 个同类项目均为 **shallow clone（depth 1）**，无历史/blame，只能说"现在长什么样"，不能说"为什么这样"。
- **Slack / Discord / Notion / Obsidian / Figma 全部未验证**（闭源，无反汇编、无官方陈述）。
  只有 VS Code 与 Hyper 有源码级证据。
- (b) 方案的 39.x 弹出菜单回归**未在本地验证**（需要真机跑），这是 P2 前必须补的一步。
- 本文所有"推断"均已在正文标注；引用上游时的原话均已给出 issue/PR 编号。
