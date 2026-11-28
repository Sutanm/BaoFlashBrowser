# ADR 0005：DevTools 右侧停靠改用内核补丁，不为它开 Modern 分支

- 状态：**已接受**（2026-11-28）
- 决策人：项目负责人
- 关系：**收口** [DevTools 持久化报告](../reports/2026-11-28-devtools-persistence.md) 的遗留项 1 与 §3.6；
  **被人为推迟**：[阶段索引中的 M3](../agent-automation-architecture.md#18-交付顺序) / 未来 "Modern" 分支
- 依据：`docs/kernel/0010-devtools-dock-right-wco.patch`、`docs/kernel/0012-devtools-dock-keeps-page-scroll.patch`、
  本机 Electron 源码比对（v39.8.10 / v42.0.0 / v47 nightly / **v45.5.0**）、
  应用侧 `app/src/main/devtools.ts` 与 `app/src/main/kernel-features.ts`、
  上游 [issue #56086](https://github.com/electron/electron/issues/56086)
- 后续补充：**2026-11-29** 新增「为什么不用浮窗（`detach`）」一节，并更正后果节里把白边判成"绘制层"的错误结论

## 背景

DevTools 的停靠侧有三个诉求叠在一起：

1. **要记住用户选的侧**（下 / 左 / 右），不能每次重开都回默认；
2. **要零弹窗**：右侧曾经变成独立窗口；
3. **不能有白边/内容丢失**：4399 窗口化时，关闭 DevTools 后页面右上整片白。

追下来三个都属于同一处：Electron 在 **WCO（窗口控件浮层）** 开启时——

```cpp
// shell/browser/ui/inspectable_web_contents.cc  LoadCompleted()
if (win && win->IsWindowControlsOverlayEnabled()) {
  if (IsAppRTL() && dock_state_ == "left") dock_state_ = "undocked";
  else if (dock_state_ == "right")     dock_state_ = "undocked";   // ← 我们命中
}
```

——把 `right` 强制改成 `undocked`。我们的主窗口是 `titleBarStyle:'hidden'` + `titleBarOverlay`（自绘标题栏 +
原生控制按钮），必然命中。

应用侧唯一的绕法是运行期调 `EUI.DockController…setDockSide('right')`，但 2026-11-28 实测这条路还有代价：

| 现象 | 实测 |
| --- | --- |
| 面板先左后右跳一下 | 有（视觉） |
| 页面顶部一块不再重绘（4399 窗口化，右半边白） | **必现**：只开关不改侧时内容边界 1060 CSS（正常），改侧后变 686 CSS，`capturePage()` 里也是白的 |

另外还有一次"没改侧也出现"的偶发（4 次里 1 次），说明白边不是单因子；但"改侧"是能稳定复现的那一条。

## 为什么不用浮窗（`detach`）—— 这个前置取舍

上面三个诉求还有一个更前置的问题：**为什么非要"停靠"？** 浮窗（`openDevTools({mode:'detach'})`）
能一次性绕开 WCO 保护和白边——独立窗口不改变页面视口宽度，"挤窄 → 恢复焦点 → 横滚"整条链不存在
（实测 4399 副本 @1100×760：`detach` 4/4 从不被横滚，`right` 4/4 必中，见
[handoff §3.4](../reports/2026-11-28-devtools-handoff.md)）。
老项目 `D:\java_workspace\BaoFlashBrowser` 从来没踩到，原因有两层：主入口 F12 走的是自研
`devtoolbox`（`BrowserView` 承载，自己布局），压根不走 Electron 的停靠实现；余下三处原生调用
**全部显式 `mode: 'detach'`**，全仓没有任何一处用 `bottom` / `left` / `right`。
所以它不是"规避"了白边，而是**从来没走进"停靠中的 DevTools"这个状态**。

仍然不用它，理由三条：

1. **产品上不想要浮窗。** `app/src/main/devtools.ts` 的 `DockSide` 只有 `bottom` / `left` / `right`，
   注释写明"本应用没有把面板浮起来的产品意图"。浮窗在单屏上容易被别的窗口盖住、关标签就没了，
   用户会以为"DevTools 打不开了"。
2. **WCO 会把 `right` 变成 `undocked`，一旦"尊重"这个状态就会卡死。** 用户选右侧 → 重开变浮窗 →
   下次继续浮窗 → 想回右侧又被 WCO 改成浮窗，**永远回不去**。这就是提交 `40a7829`
   "停靠后重开变弹窗"的成因。所以 `undocked` / `detach` 被显式排除在"可还原的停靠侧"之外
   （`devtools.ts` 的 `desiredSide()`）。
3. **这不只是绕 bug，是降级产品。** 2026-11-28 曾试过两个规避方案——"默认回头部停靠"和
   "默认 detach 保平安"——都因为牺牲功能被否掉。判断是：宁可自己填 Electron 的坑，
   也不拿功能换。

代价是明确的：**每升一次 Electron 就要 rebase 内核补丁**。这笔债换来的是不降级；
[上游 issue #56086](https://github.com/electron/electron/issues/56086) 一旦合入，白边补丁（0012）就能删掉。

## 决策

1. **打内核补丁**（Chromium 142 / E39.8.10 这棵树上）：`0010-devtools-dock-right-wco.patch` 给 WCO 保护加一个
   `--bao-devtools-dock-right` 开关，开着就跳过"`right` → `undocked`"。应用启动时无条件加这个开关
   （未打补丁的内核会忽略未知开关，不影响现有行为）。
2. **为它不开 Modern 分支**：Modern 分支目前不会开工，走内核补丁的路线是当前唯一务实选择；
   上游确认没有可挑的修复（同一段代码在 `v47.0.0-nightly.20261112` 里一字未改，issue #35715 自 2022 年起
   没有对应 PR），所以"等升级自动修好"不成立。
3. **在补丁落地之前，右侧不生效**：`app/src/main/kernel-features.ts` 的
   `KERNEL_DOCKS_DEVTOOLS_RIGHT = false` 让 `right` 偏好落回下部停靠，并 `console.info` 留痕。
   这样宁可少一个停靠侧，也不弹出白边或浮窗。补丁构建完成后**只改这一个常量**即可恢复右侧。
4. **应用侧不再运行期改停靠侧**：`setDockSide` 调用已删除——它是"跳一下 + 白边"的共同来源。

## 后果

- 右侧停靠重新可用时**没有任何运行时跳变**（打开时就按 `mode: 'right'` 停靠）。
- 内核维护多一条：换内核/重建时必须带上 0010，否则右侧静默退回下部（有 `console.info`，不会静默出错）。
- 上游若将来实现了 #35715（或删掉 WCO 保护），0010 可以直接丢掉，只保留 `kernel-features.ts` 常量置 `true` 的
  应用侧改动；`probe-devtools-eui.cjs` 与本文可用于复核。
- **白边已随内核补丁 0012 消失**（2026-11-28 深夜，收口）。这里**曾经写错过一个判断**，值得留档：
  当时看到"上区内容右边界 686 vs 正常 1060、应用侧五种强制重绘手段全无效、DOM 尺寸始终正常"，
  就判定成**绘制层**问题。**这个判断是错的** —— 真正的现象是页面被**横向滚走了**（`window.scrollX`
  从 0 变成 398），而当时测的 `innerWidth` / `clientWidth` / 元素 `getBoundingClientRect()` 全都正常，
  因为横滚不动这些值。所以"重绘手段全无效"不是绘制问题，而是**根本没在改那个量**。
  这也解释了三个自动判据为什么全是假阴性：它们都在量像素和 DOM 尺寸，没有量 `scrollX`。
  根因是内核里两条（停靠过渡把页面按整窗宽摆了一帧、隐藏 DevTools 视图时焦点被交给页面，
  Blink 遂恢复上次聚焦的元素并 `scrollIntoView`），修法见
  [`0012-devtools-dock-keeps-page-scroll.patch`](../kernel/0012-devtools-dock-keeps-page-scroll.patch)
  与 [handoff §3.3](../reports/2026-11-28-devtools-handoff.md)；判据改成 `scrollX` 后
  正负样本 0/0/0 vs 0/675/675。已开上游 [issue #56086](https://github.com/electron/electron/issues/56086)
  （45.5.0 与 39.8.10 均复现）。
- 应用侧保留"关闭后检测页面视口是否恢复、没恢复就整窗重排"的自愈逻辑（`browser-window.ts` 的
  `devtools-closed` 处理）；它只覆盖布局没恢复的情形，**覆盖不了"页面被横滚"** —— 那需要内核补丁，
  事后拉回 `scrollX` 会被随后一次滚动覆盖（实测无效）。
