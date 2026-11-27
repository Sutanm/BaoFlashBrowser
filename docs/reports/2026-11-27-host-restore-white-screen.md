# 最小化 → 还原后白屏：根因、跨版本调研与修复（2026-11-27）

> 现象（用户报告）：窗口最小化后再打开，页面区域变成白屏、丢失渲染；**切换一次标签页才恢复**。
> 老项目（E11 / Chromium 87）修过同类症状，新项目（E39 / Chromium 142）复现。
>
> 结论：**这不是 Electron 的那三个后台渲染补丁**（#52844 / #54311 / #54090 都不回 39 线），
> 而是我们自己 `layout()` 的一个确定性缺陷：**最小化期间用 `getContentSize()` 的 `0×0`
> 重设了页面视图**，而**还原不会补发 `resize`**。修复只动应用层 3 处、10 余行。

## 1. 修复

| 文件 | 改动 |
| --- | --- |
| [`app/src/main/browser-window.ts`](../../app/src/main/browser-window.ts) `layout()` | 最小化期间整段跳过；内容区宽度或高度为 0 时也不套用（保留上一次有效矩形） |
| 同上，窗口事件接线 | 新增 `restore` / `maximize` / `show` → `layout()`（"又能看见了"的三种转换必须补一次） |
| [`app/tests/smoke/host-restore.test.cjs`](../../app/tests/smoke/host-restore.test.cjs) | 前台用例：最小化 → 页面后台导航 → 还原 → 断言视图矩形与最小化前一致、rAF 继续推进 |

刻意**没有**做的事：

- **没有**给页面视图设 `backgroundThrottling: false`。那是 #52844 / #42378 的**入场券**
  （隐藏期间关节流 → `WasShown()` 绕过视图 → 表面永不嵌入），39 线没有这条修复；
- **没有**搬老项目的"强制隐藏→可见"转换（老项目是为了绕 #52844 才需要，见 §3）；
- **没有**调用 `webContents.invalidate()`：E39 里它只在 OSR 下有效
  （`electron.d.ts:17412-17415`），非 OSR 是死代码；
- **没有**推进 `bindingId` / `navigationId`（[`tab-registry.ts:28-31`](../../app/src/main/tab-registry.ts)：
  代际只在页面身份变化时推进，纯重绘不得推进，否则自动化短引用会误判 `binding-stale`）。

## 2. 实测（E39.8.10 / Chromium 142，自编译内核）

判据不用 `capturePage`——它自己会强制出帧、把缺陷掩盖掉（老项目 `tabs.ts` 的注释实测过：
自动化每 20 次/秒截图时白屏不出现）。这里用页内 rAF 计数 + 视图矩形。

| 场景 | 最小化期间 | 还原后 | 自愈 |
| --- | --- | --- | --- |
| 独立 `WebContentsView`，基线（置顶 + 聚焦） | bounds 886×583 | 帧 233 → 1175，bounds 不变 | ✅ |
| 独立 `WebContentsView`，**最小化期间跑一次 `layout()`** | contentSize **0×0** → bounds **0×0** | contentSize 1100×760，**bounds 仍 0×0**，帧冻结 | ❌ 切标签才恢复 |
| 真应用 + HTML 页 | bounds 1100×673 | 帧 713 → 3178 | ✅ 本来没问题 |
| **真应用 + 页面后台导航**（本次修复的复现） | bounds 1100×**0** | bounds 1100×**0**，帧仍在涨 | ❌ 切标签才恢复 |

另外量到：E39 上 `isMinimized()` 在 `restore()` 后 **15–21 ms** 就转 false——老项目注释里的
"Windows 还原动画期间仍为 true（200–300 ms）"在 E39 不成立，所以那套 150 ms × 10 的轮询不需要。

复现命令（前台，会弹窗）：

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
node scripts\test.cjs smoke --only=host-restore --foreground
# 改回修复前：还原后页面视图仍是 0×0（layout 没有重新套用）
```

两个探针留在 [`app/scripts/probe-minimize-render.cjs`](../../app/scripts/probe-minimize-render.cjs)
（独立 `WebContentsView`，可切变量）与
[`app/scripts/probe-minimize-app.cjs`](../../app/scripts/probe-minimize-app.cjs)
（真应用，`BAO_PROBE_NAV_WHILE_MINIMIZED=1` 打开复现开关）。

## 3. 跨版本事实（为什么不能照搬老项目）

| PR | 修什么 | 落到 | 39 线 |
| --- | --- | --- | --- |
| [#52844](https://github.com/electron/electron/pull/52844)（回拣 #52865 / #52864） | `WebContents::SetBackgroundThrottling()` 在 RWH 隐藏时**直接** `WasShown()`，绕过 RWHV → 表面从不重新嵌入；改走 `ShowWithVisibility(kHiddenButPainting)` | 42 / 43 / 44 | ❌ |
| [#54311](https://github.com/electron/electron/pull/54341) | `setBackgroundThrottling(false)` 再 `true` 后隐藏页仍全速渲染 / `visibilityState` 假 visible | 43 / 44 / 45 | ❌ |
| [#54090](https://github.com/electron/electron/pull/54110) | `show:false` 窗口跨导航停帧 → `ready-to-show` 不触发 | 43 / 44 / 45 | ❌ |
| [#42378](https://github.com/electron/electron/issues/42378)（症状同族） | 最小化期间关节流 → 还原后 5–10 分钟变白 | 维护者关闭：**"Addressed via #52844，请在 42.x/43.x 复测"** | ❌ 明确无回拣 |

E39 现状（`electron/shell/browser/api/electron_api_web_contents.cc:2336-2361`）就是 #52844 修复前的形态：

```cpp
rwh_impl->disable_hidden_ = !background_throttling_;
web_contents()->GetRenderViewHost()->SetSchedulerThrottling(allowed);
if (rwh_impl->is_hidden()) {
  rwh_impl->WasShown({});   // ← #52844 说这条绕过视图
}
```

而**本项目的页面视图从不调用 `setBackgroundThrottling`**（只有叠加层 [`shell-overlays.ts`](../../app/src/main/shell-overlays.ts)
在创建时设了 `false`），所以这条代码路径对页面视图根本不被执行——**补丁齐全也治不了本次白屏**。
内核修复的是另一个真实隐患（叠加层预热 + 隐藏 + 关节流，即 #52863），见
[`patch-candidates.md`](../kernel/patch-candidates.md) §#52844。

## 4. 真机验收

**2026-11-27，用户手动验收通过**：真实应用里最小化 → 点击任务栏还原后，页面仍在正常渲染，
不再是白屏。

这条把 §5 里"PPAPI 插件表面丢失"的假设一并撤掉——探针里那个白页面是 **裸 SWF 文档本身不出画**
（最小化之前也白），不是还原路径的缺陷。也就是说本次白屏只有**一个**根因：最小化期间
`layout()` 套用了 `getContentSize()` 的 `0×0`。

## 5. 未决与诚实边界

1. **后台导航只是触发面之一**：任何最小化期间的 `layout()` 都会压扁视图（切标签、改设置、
   崩溃恢复气泡、收藏夹横条 `barHold` 释放）。本次修复在 `layout()` 内部收口，与触发面无关。
2. **#52844 值得单独立项回拣**（只动 `electron/shell/`、增量编译、不用重打 Chromium 补丁集；
   也是"关流挂机"B2-⑤ 的前置），但它**不是**本次白屏的修复，别混批。
3. 探针里的"独立 `WebContentsView` + 最小化期间 `layout()`"仍是最小复现，
   改视图挂载/隐藏策略时先跑它（`app/scripts/probe-minimize-render.cjs`）。
