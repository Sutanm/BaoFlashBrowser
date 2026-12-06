# 外壳 chrome 压紧：向 Edge 看齐

2026-12-06 · 用户决策：「和 Edge 一样紧凑，接受偏离 Chromium 基线」。
关联：[Chrome 尺寸对齐](2026-11-26-chrome-metrics-favicon.md) · [标签压盖](2026-12-06-tab-overlap.md)

## 0. 一句话

三行 chrome 的总高从 **87** 压到 **80**（标签栏 41→40、工具栏 46→40），
标签顶边留白 6→4、标签高 35→31，标签栏底色单独提亮一档。页面区域因此多出 7px。

> 这一轮**故意偏离**了 2026-11-26 定下的「照抄 Chromium 142 布局常量」基线。
> 用户明确选择跟 Edge 的紧凑度，而不是跟 Chromium 的数值。

## 1. 目标值：Edge 158 实测

同一台 144 DPI 屏、窗口 1200×800（CSS），截图按 `dev / 1.5` 换算：

| 分段 | Edge 实测 | 我们（改前） | 我们（改后） |
| --- | --- | --- | --- |
| 标签栏高 | **40**（0..39.33 + 1px 线） | 41 | **40** ✓ |
| 标签顶边留白 | **4** | 6 | **4** ✓ |
| 标签高（白底） | **31.3**（4..35.3） | 35 | **31** ✓ |
| 工具栏高 | **40**（40..75.33，含 1px 线到 79.33） | 46 | **40** ✓ |
| 地址栏外框高 | **31.3**（44..75.33） | 34 | **31.3** ✓ |
| 页面视图 y | **80** | 87 | **80** ✓ |
| 标签栏底色 | `244,244,244` | `240,240,240` | **`245,245,245`** ✓ |
| 标签底色 | `255,255,255` | `255,255,255` | 一致 |

## 2. 改了什么

### 2.1 常量（`shared/browser.ts`）

```ts
export const TAB_BAR_HEIGHT = 40   // 原 41（Chromium TAB_STRIP_HEIGHT）
export const TOOLBAR_HEIGHT = 40   // 原 46（Chromium toolbar_view.cc:765）
```

这三个常量是**唯一来源**：主进程按它们算页面视图的 y（`layout()`）、外壳按它们画行、
拖拽落点的分区判定（`dropZone()`）也读它们。所以改一处，三处同步。

### 2.2 标签（`tokens.css` / `App.vue`）

| 变量 | 改前 | 改后 | 依据 |
| --- | --- | --- | --- |
| `--tab-height` | 35 | **31** | Edge 白底 4..35.3 |
| `--tab-strip-pad-bottom` | — | **5**（新增） | 40 − 4 − 31 = 5 |
| `--toolbar-button-size` | 34 | **32** | Edge 按钮 32 |
| `--address-height` | 34 | **32** | Edge 地址栏 32，32 + 4×2 = 40 |

**踩的坑**：`.tabs` 是 `align-self: end`，它贴的是 **padding box 的底边** —— 所以
`padding-block-start` 对它**不起作用**。第一次加了 `padding-top: 4` 后标签仍在 9。
正确做法是给 `.titlebar` 加 `padding-block-end: 5`，把标签从底部顶上去。

**为什么不用 Chromium 的 6 全给底部**：Chromium 的 `TAB_STRIP_PADDING = 6` 全部在底部
（标签直接贴顶），结构不同。Edge 是"上 4 / 下 5"，我们跟 Edge。

### 2.3 颜色（`shared/shell-tokens.ts`）

新增 `--surface-tab-strip` = `colorNeutralBackground3`（light `#f5f5f5` = 245，dark `#141414`）。
原来标签栏用的是 `--surface-window`（= `colorNeutralBackground4` `#f0f0f0` = 240）。

**为什么不直接改 `--surface-window`**：那个变量同时被标题栏右侧的窗口按钮区使用，
跟着改会连带影响 WCO（Window Controls Overlay）区域的观感。拆出独立 token 更安全。

标签是纯白，标签栏 245 —— 差 10，那圈窄留白才读得出"标签嵌在条里"（Edge 是 244/255，差 11）。

## 3. 同轮修掉的三个渲染 bug

用户在第一版压紧之后立刻反馈三条，两条是我这轮引入的，一条是既有的：

### 3.1 选中标签内部是灰色（**本轮引入**）

`::before`（灰描边）与 `::after`（白填充）**都被写成 `inset: -1px 0 0`**，两层盒子一样大；
而 `::after` 的 `--inset: 1px` 让它的 clip 形状内缩 —— 面缩在边里面却没盖住边，
整片显示成描边的灰（实测 `224,224,224` = `--stroke-divider` #e0e0e0）。

修法：两层 `inset: 0`（盒子一致），只让 `--inset` 决定"面比边小 1px"。白色因此铺满内部。

### 3.2 标签下方开口、白色断在工具栏之前（**本轮引入**）

第一版给 `.titlebar` 加了 `padding-block-end: 5px` 想把标签顶到"上方留白 4"的位置。
副作用：标签在 y=35 就结束、工具栏从 40 开始，中间 5px 露出标签栏底色 ——
选中标签的白色被切断，看起来像"下方开了个口，没开到工具栏"。

Edge 的真实结构是：那 5px 是**标签自己的底脚**（白色），不是标签栏底色。
修法：
- `.titlebar` 不再留底部内距；
- `.tabs` 改 `align-self: stretch` + `align-items: flex-end`，撑满 40；
- `.tab` 高度 = `--tab-height(31) + --tab-strip-pad-bottom(5)` = **36**，贴底对齐；
- `clip-path` 的形状只在 `0..--tab-height` 这段画（圆角不被拉伸），
  下面 `..100%` 保持矩形一路接到工具栏。

> 直接用 `100%` 当形状底边会把 10px 的顶圆角按 36px 总高拉伸，顶角看起来变成直角 ——
> 这是中途试出来的第二个坑。

### 3.3 右上角三颗窗口按钮与标签栏不同色（**既有**）

`windowPalette`（`titleBarOverlay` 的底色，原生命中）用的是
`colorNeutralBackground4`(#f0f0f0 = 240)，标签栏是 `colorNeutralBackground3`(245)，
差 5 肉眼可见 —— "右上角的三个按钮和整个标签页那一条格格不入"。

修法：`windowPalette.light` 改用 `colorNeutralBackground3`，与标签栏同一个 token。
深色单独取 `colorNeutralBackground6`(#333333)：标签栏深色档是 #141414，按钮区若同色会
黑成一片、按钮看不清；#333 比它亮、也与 Win11 深色标题栏的观感一致。

> 为什么不让标签栏反过来对齐按钮区：Edge 实测标签栏就是 244/245，调暗到 240 会偏离目标；
> 而且 `titleBarOverlay` 只能给纯色，没法跟随外壳的其它变量 —— 让它来对齐标签栏。

## 4. 验证

| 项 | 结果 |
| --- | --- |
| `vue-tsc --noEmit` | 0 错误 |
| 单元（全量） | **417/417** |
| `startup` / `tabs` / `titlebar` / `bookmark-bar` / `tab-ops`（串行） | **28 条：21 通过 / 0 失败 / 7 前台跳过** |
| 另跑 `favorites` / `session-restore` / `tearoff` | 0 失败 |
| 实测页面视图 y | 87 → **80**（带收藏夹横条 114） |
| 实测标签栏 / 工具栏 | 0..40 / 40..80 ✓ |

> 一次并发跑（3 文件）时出现过 2 条失败，单独重跑与串行复跑均绿 —— 是并发冷启动抖动，
> 不是本轮引入的回归。判据：失败用例与本轮改动的模块无交集，且串行 40 条 0 失败。

### 4.1 跟着改的测试

| 文件 | 改动 |
| --- | --- |
| `bookmark-bar.test.cjs` | `TAB = 41 → 40`、`TOOLBAR = 46 → 40` |
| `favorites.test.cjs` | `PAGE_TOP = 87 → 80` |
| `session-restore.test.cjs` | 页面 y 允许值 `87/121 → 80/114` |
| `startup.test.cjs` | 注释里的旧数值更新（断言本身是按实时高度算的，不受影响） |

## 5. 还剩的差异（故意不动）

| 项 | Edge | 我们 |
| --- | --- | --- |
| 标签栏最左的折叠按钮 | 有（`TabStripComboButton`） | 无 —— 不做竖排标签 |
| 前进按钮 | 无（默认只在有历史时出现） | 常驻 —— 产品决定 |
| 地址栏边框 | 常态浅灰 | 聚焦时紫色 2px 环 —— a11y 有意为之 |
