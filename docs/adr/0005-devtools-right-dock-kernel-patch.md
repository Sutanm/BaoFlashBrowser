# ADR 0005：DevTools 右侧停靠改用内核补丁，不为它开 Modern 分支

- 状态：**已接受**（2026-11-28）
- 决策人：项目负责人
- 关系：**收口** [DevTools 持久化报告](../reports/2026-11-28-devtools-persistence.md) 的遗留项 1 与 §3.6；
  **被人为推迟**：[阶段索引中的 M3](../agent-automation-architecture.md#18-交付顺序) / 未来 "Modern" 分支
- 依据：`docs/kernel/0010-devtools-dock-right-wco.patch`、本机 Electron 源码比对（v39.8.10 / v42.0.0 / v47 nightly）、
  应用侧 `app/src/main/devtools.ts` 与 `app/src/main/kernel-features.ts`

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
- **白边没有随补丁消失**（2026-11-28 晚间复测）：原生右侧停靠在 1100×760 窗口下同样会让页面顶部一块
  不再重绘（上区内容右边界 686 vs 正常 1060），下部停靠正常，1600×1000 + 右侧正常。
  应用侧的五种强制重绘手段全无效，DOM 尺寸始终正常 → 判定为**绘制层**问题，需要 Chromium 侧查或开上游 issue。
  在它闭环之前，**下部停靠是风险最低的选择**（它不改变视口宽度；但**2026-11-28 深夜更正**：不是完全免疫，4399 副本实测 16 次中 1 次仍被横滚，根因见 handoff §3.4；最终由内核补丁 0012 闭环）。
- 应用侧保留"关闭后检测页面视口是否恢复、没恢复就整窗重排"的自愈逻辑（`browser-window.ts` 的
  `devtools-closed` 处理）；它只覆盖布局没恢复的情形，覆盖不了本节的绘制问题。
