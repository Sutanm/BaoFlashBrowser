# 老项目对照：现有补丁与飞窗方案的源头

- 日期：2026-12-02
- 对照对象：`D:\java_workspace\BaoFlashBrowser`（旧产品，Electron **11.5.0** / Chromium **87**）
- 目的：解释**为什么会有 0003/0006 这类补丁**，以及新项目哪些设计是"老架构遗产"、哪些是"新项目自己走对了"
- 方法：直接读老项目源码，与 `app/src/main/` 逐项对照；**本地只读，未改动任何文件**
- 上游结论见：[同行调研裁决](2026-12-02-peer-survey-verdict.md) ·
  [问题与解决方案](2026-12-02-kernel-patch-problems-and-fixes.md)

> **一句话**：老项目跑在 E11 上，它选的是"**所有视图常驻 + 移出屏幕隐藏 + 关节流**"。
> 这个选择在 E11 上是正确答案，但新项目跑在 E39 上，前提已经变了——
> 而我们照抄的是它的**症状修法**，不是它的**架构理由**。

---

## 1. 老项目的核心架构：视图常驻，靠移到屏幕外隐藏

### 1.1 证据

```ts
// D:\java_workspace\BaoFlashBrowser\src\main\modules\tabs.ts:79
const HIDDEN_BOUNDS: ContainerRect = Object.freeze({ x: -9999, y: -9999, width: 1, height: 1 });
```

```ts
// tabs.ts:520-523 —— 标签创建时立刻挂进窗口，之后永不摘除
tab.browserView = view
tab.crashed = false
win.addBrowserView(view)
view.setBounds(!this.viewHold && this.activeId === tab.id && this.rect.width > 0 ? this.rect : HIDDEN_BOUNDS)
```

切换标签时**不摘视图，只改矩形**：

```ts
// tabs.ts:760-765
if (this.activeId && this.activeId !== tabId) this.tabs.get(this.activeId)?.browserView?.setBounds(HIDDEN_BOUNDS)
else this.tabs.get(tabId)?.browserView?.setBounds(this.rect)
```

`removeBrowserView` 在整个文件里只出现在**销毁**与**跨窗口移交**两处：

- `tabs.ts:815`（`_disposeView`，销毁）
- `tabs.ts:1024`（`detachForTransfer`，移交给另一个窗口）

### 1.2 配套的第二个决定：关掉后台节流

```ts
// tabs.ts:511-517
// Flash games and automation must keep timers/compositing alive while
// the host window is minimized. The global Chromium switch is kept as
// a compatibility fallback, but Electron's per-view preference is the
// authoritative policy for BrowserView renderers.
backgroundThrottling: false,
```

### 1.3 为什么这在 E11 上是正确的

老项目跑在 **Electron 11.5.0 / Chromium 87**，那个版本的约束是：

| 约束 | E11.5.0（老项目） | E39.8.10（新项目） |
|---|---|---|
| 容器 API | 只有 `BrowserView` | `WebContentsView`（`View` 基类） |
| `View.setVisible()` | **没有** | 有 |
| 渲染进程沙箱 | **默认关闭** | 默认开启 |
| 后台渲染 bug（#52844 一族） | 存在且无修复 | 仍在，但可以绕开 |

**E11 上想"藏起一个页面视图"，唯一手段就是把它移出屏幕**——没有 `setVisible`。
而"Flash 游戏挂机不能停"这个产品需求，只能靠 `backgroundThrottling: false` 保住。

所以老项目的选择不是笨，是**当时唯一可行的组合**。

### 1.4 老项目还踩过两个"常驻隐藏"的坑（注释留档）

```ts
// tabs.ts —— Chromium 87 最小化会丢合成面
// Chromium 87 can lose a BrowserView's compositor surface while its host
// BrowserWindow is minimized. Re-submitting the same bounds is insufficient;
// force one hidden -> visible transition, just like a successful tab switch.
```

```ts
// tabs.ts —— 还原动画期间 isMinimized() 仍为 true（~200-300ms）
// bailed out when isMinimized() was still true at +50 ms — Windows keeps the
// minimized flag during its restore animation (~200-300 ms) — so the surface
// stayed lost and the game tab rendered white until the next tab switch.
```

这两条都是**"视图常驻但不可见"这一架构的必然产物**。
新项目 `browser-window.ts:1040-1049` 的"最小化期间不重算、保留上次有效矩形"正是同一类问题的**另一种解法**（因为新项目改成了摘挂式）。

---

## 2. 因果链：老项目架构 → 新项目的补丁

这条链是本次对照最重要的产出。**补丁 0003 与 0006 不是"Chromium 的缺陷"，是"老项目病理"的延续。**

| 老项目的做法 | 位置 | 在新项目留下的痕迹 | 对应补丁 |
|---|---|---|---|
| 视图常驻树上、靠 `HIDDEN_BOUNDS` 隐藏 | `tabs.ts:523` | 新项目早期同样用"堆叠 + `setVisible`"表达隐藏 | **0003**（#51200 隐藏视图仍贡献拖动区） |
| 隐藏时 `setBounds` 不传播给 WebContents | `tabs.ts` 同一机制 | 新项目仍有"先 `setBounds` 后 `addChildView`" | **0006**（#53031 摘挂视图 bounds） |
| `backgroundThrottling: false` | `tabs.ts:515` | 新项目**已明确禁止**用于页面视图（`browser-window.ts:1036-1038`） | 无（已改对） |
| `setAutoResize` 让原生侧跟随拉伸 | `tabs.ts:524-535` | 新项目改成渲染层测量 + IPC | 无 |

### 2.1 新项目已经改对了方向

新项目的 `select()` 已经是**摘挂式**（`browser-window.ts:2394-2401`）：

```ts
if (previous && previous.view && window.contentView.children.includes(previous.view)) {
  window.contentView.removeChildView(previous.view)
}
active = tab
window.contentView.addChildView(view)
```

这与同行 **min** 的做法一致（`viewManager.js:278-293`：切标签时 `removeChildView` 掉所有其他视图）。

### 2.2 但"遗产"还剩一处

新项目仍有一条路径进入"已挂载但隐藏"状态：

| 位置 | 代码 | 含义 |
|---|---|---|
| `browser-window.ts:1052` | `active.view.setVisible(!active.error)` | 加载失败/崩溃时视图仍在树上，只是不可见 |
| `browser-window.ts:1568` | `view.setVisible(!tab.error)` | DevTools 重挂路径，同上 |

**这就是老项目 `HIDDEN_BOUNDS` 的直系后代。** 0003 之所以至今仍有意义，正是因为这条路径还在。

> **定性修正**：0003 不是"Chromium 的 bug 我们被迫打补丁"，而是
> "**我们在 E39 上继续沿用 E11 的隐藏语义**"。要删它，得先把"用 `setVisible(false)` 表达错误态"
> 换成"出错即摘挂 + 外壳画错误页"。

### 2.3 一处需要注意但不违规的地方

`shell-overlays.ts:458` 也有 `backgroundThrottling: false`：

```ts
// 叠加层视图常驻且经常隐藏：关掉后台节流，隐藏时也保持可交互的帧状态。
backgroundThrottling: false
```

**这不违反**「页面视图禁止设 `backgroundThrottling:false`」那条硬规则——它管的是**叠加层**视图（外壳自己的同源文档），不是页面视图。
但要注意：#52844 一族的问题（隐藏期间关节流 → `WasShown()` 绕过视图 → 表面永不嵌入）**对叠加层同样可能生效**。
目前叠加层走的是"共享外壳进程 + 常驻预热"，`overlay-prewarm-hidden.test.cjs` 已经在守这条线。
若将来叠加层出现空白，**先查这里**。

---

## 3. 老项目里值得新项目借鉴的三点

老项目不是只有债。以下三处，新项目**没有**对应物或做得更弱：

### 3.1 全量快照自愈（最重要的一条）

```ts
// tabs.ts:1030-1040
/**
 * P7：本窗口标签的权威快照。
 *
 * 渲染层的标签列表是事件驱动的（`tab:created/updated/detached/adopted`），任何
 * 一条事件丢失都会留下幽灵标签或空壳窗口。tear-off / 跨窗移动之后由主进程推一份
 * 全量快照，渲染层以它为基线重建，这是唯一能自愈的路径。
 */
```

> **这是老项目对"事件驱动 UI 必然丢事件"这个问题的正面回答。**

新项目出现过同类症状：`browser-window.ts:1522` 记录"移交之后旧窗口的闭包会去 `addChildView`
一个已经属于新窗口的视图"。老项目这段注释**预先描述过这个场景**，并给出了答案（全量快照作为重建基线）。

**建议**：检查新项目的"跨窗口移交"是否已有等价的全量快照重建路径；若只有代际校验（`tabRegistry`）而没有全量快照，
则缺少了一个自愈层——代际校验能**阻止**错误操作，但不能**修复**已经丢失的状态。

### 3.2 多索引 O(1) 查找

老项目同时维护四张表（`tabs.ts:1113-1115`）：

```ts
const managers = new Map<number, TabManager>()   // windowId → manager
const tabIndex = new Map<string, TabManager>()   // tabId → manager
const wcIndex = new Map<number, TabManager>()    // webContentsId → manager
// 以及 TabManager 内部的 wcToId: Map<number, string>
```

新项目把这类职责收进了 `tab-registry.ts`（213 行），思路一致但更收敛——**这一条新项目更好**（单一权威优于四张表并行维护）。

### 3.3 显式闸门 `viewHold`

老项目用 `viewHold` 在拖拽/自动化/密码填充期间**禁止视图迁移**（`tabs.ts:201, 523`）。
新项目对应的是活动租约（`activity-lease.ts`），概念同源，但老项目的做法更"硬"——一个布尔量就能拦住所有迁移路径。

新项目不需要照搬，因为租约覆盖面更广；但这提醒一件事：**"什么时候允许动视图"必须有单一判据**，
否则又会长出 0003/0006 那样的补丁。

---

## 4. 结论

### 4.1 老项目不是"更笨"

它在 **E11.5.0 / C87** 上，用当时唯一可行的方式（`BrowserView` 常驻 + `HIDDEN_BOUNDS` + 关节流）
同时满足了"Flash 挂机不停"和"多标签切换"。**那是被版本逼出来的正确答案。**

### 4.2 新项目的问题不在抄，而在"抄了症状没抄理由"

| 抄对的 | 抄错的 |
|---|---|
| 窗口 chrome 布局常量（对齐 Chromium 142） | **隐藏语义**：E11 只能移出屏幕，E39 可以摘挂，我们两边都留着 |
| 标签生命周期（崩溃重建、休眠） | **后台节流策略**：已纠正（页面视图禁止），但叠加层仍有 `false` |
| 能力层/审计思路 | — |

### 4.3 落地建议（按性价比）

| 优先级 | 动作 | 依据 |
|---|---|---|
| **P0** | 把 `setVisible(!tab.error)` 改成"出错即摘挂 + 外壳错误页"，然后**删 0003** | §2.2；注意 `forwardGutterMouse()` 依赖 `pageFrame()`，需一并处理 |
| **P1** | 检查跨窗口移交是否有全量快照自愈；没有则补 | §3.1 |
| **P2** | 叠加层若出现空白，先查 `backgroundThrottling:false` | §2.3 |
| — | 0006 可随 0004/0005/0007 一起删 | [问题与解决方案](2026-12-02-kernel-patch-problems-and-fixes.md) |

---

## 5. 本次对照的边界

1. **老项目只读了源码，没有跑起来验证**。结论基于静态阅读与注释；注释本身可能滞后于代码。
2. **老项目当前状态未知**：它仍在开发（`git log` 有近期提交），
   本文描述的是其 `src/main/modules/tabs.ts` 当前形态，不代表历史版本。
3. **没有做性能对比**：两边架构不同（E11 `BrowserView` 常驻 vs E39 `WebContentsView` 摘挂），
   直接比数字没有意义，本文不提供此类对比。
