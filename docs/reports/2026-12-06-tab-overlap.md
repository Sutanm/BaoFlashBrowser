# 标签压盖（tab overlap）：256 是盒宽，238 才是步进

2026-12-06 · 对应 [Chrome 尺寸对齐](2026-11-26-chrome-metrics-favicon.md) 的后续修正。

## 0. 一句话

`2026-11-26` 那次对齐只抄了 `TabStyle::GetStandardWidth()` 的 **256**（盒宽），
漏了 `TabStyle::GetTabOverlap()` 的 **18**（压盖）。于是我们每个标签的**步进**是 256，
Chromium 是 `256 − 18 = 238` —— 每个标签多占 18 DIP（+7.6%），同样窗宽少放一个标签。

## 1. 事实：Chromium 两端分开给

`chrome/browser/ui/tabs/tab_style.cc`：

```cpp
constexpr int kTabWidth = 232;                              // L28 主体宽
int GetStandardWidth(...) { return kTabWidth + 2 * GetBottomCornerRadius(); }  // L45 → 232 + 24 = 256
int GetTabOverlap() const {                                 // L105
  float total_separator_width = GetSeparatorMargins().width() + GetSeparatorSize().width();  // 4 + 2 = 6
  return 2 * GetBottomCornerRadius() - total_separator_width;                                // 24 − 6 = 18
}
```

布局时每个标签的步进要减掉压盖（`tab_strip_layout.cc:155`）：

```cpp
next_x += tab_width - TabStyle::Get()->GetTabOverlap();
```

单元测试钉死了这组数（`tab_strip_layout_unittest.cc:62,154,155`）：

```cpp
constexpr int kStandardWidth = 256;  constexpr int kTabOverlap = 18;
EXPECT_EQ("256 256 256", TabWidthsAsString(bounds));
EXPECT_EQ("0 238 476",   TabXPositionsAsString(bounds));   // 步进 238
```

> 142 树（`D:\electron-build-142`）同样是 `kTabWidth = 232` / 底角 12 / 分隔线 2+2×2 —— 这条没变过。

## 2. 18 是怎么算出来的

标签不是直角矩形：主体 232 宽，左右各伸出一个 12 宽的**底脚**（底角半径）。

```
┌──────── 256（GetStandardWidth）────────┐
 ┌── 232（kTabWidth）──┐
 ╭──────────────────────╮      ← 顶角 10
 │                      │
 ╰──╮                ╭──╯      ← 底角 12，左右各伸 12
  12 ↑                12
```

两个底脚叠起来共 24，但中间要留 6 给分隔线（2 宽线 + 左右各 2 留白），
所以能叠的是 `24 − 6 = 18`；剩下 6 就是两脚咬合的缺口，分隔线画在里面。

**三个设计意图**：省空间（每标签 −18）；底边连成一条线（否则两段圆角相切会露双弧）；
脚是"软"的（hover/选中/active 的底色能盖住邻居那 6，轮廓看起来完整）。

## 3. 我们缺的不止步进：两个连带项

只加负外边距会立刻撞上一个回归和一个视觉失真，都要一起改。

### 3.1 内容内距必须 > 压盖，否则关闭按钮被盖住

Chromium 的内容内距是 `GetContentsInsets()` 的水平值 = 底角(12) + `TAB_HORIZONTAL_PADDING`(8) = **20**（`tab_style.cc:304`），
关闭按钮贴 `contents_rect.right()`（`tab.cc:536`）。**20 > 18** 是这个设计能成立的前提：
内容永远钻不进右邻身下，还留 2 的余量。

我们原来是 `padding-inline-end: var(--space-xs)` = **4**。只加压盖的话实测
`occludedBy = 13.33 px`（× 只剩一半）。所以 `--tab-inset: 20px` 是压盖的**配套项**，不是独立的"留白变宽"。

### 3.2 选中态轮廓不能画出盒子，否则盖住左邻

Chromium 的标签路径整体画在 view bounds **之内**（`horizontal_tab_style_views.cc:198-203`）：

```cpp
const float left = aligned_bounds.x();
const float extension = extension_corner_radius;   // = 底角 12
float tab_left  = left + extension;                 // 向内收
float tab_right = right - extension;                // 向内收
```

也就是说那两个 12 宽的底脚是**从盒宽里占的**，不是画到盒子外面。

我们的 `.tab.selected::after` 原来写的是 `inset: -1px calc(-1*(12px+1px)) 0`，
左右各**外扩 12**。压盖前只是"轮廓比盒子胖一圈"，压盖后就正好盖住左邻的关闭按钮
（实测第 3 个标签被盖 10.33 px）。改成 `inset: -1px 0 0`（只向上外扩描边）后归零。

### 3.3 分隔线的位置跟着压盖走

Chromium 的 leading separator 画在标签框内、x = 底角(12) − 右留白(2) − 线宽(2) = **8**
（`horizontal_tab_style_views.cc:492` 的 `GetSeparatorBounds`），刚好落在咬合缺口中央。

我们原来是 `left: -0.5px`（"两盒相切"时代的写法）。压盖之后它会跑到左邻身上去，
所以新增 `--tab-separator-inset: 8px`。

## 4. 落地

| 位置 | 改动 |
| --- | --- |
| `tokens.css` | 新增 `--tab-overlap: 18px`、`--tab-inset: 20px`、`--tab-separator-inset: 8px` |
| `App.vue` `.tab` | `padding-inline: var(--tab-inset)`（原 4 → 20） |
| `App.vue` `.tab + .tab` | `margin-inline-start: calc(-1 * var(--tab-overlap))` |
| `App.vue` `.tab-separator` | `left: var(--tab-separator-inset)`（原 `-0.5px`） |
| `App.vue` `.tab.selected::before/::after` | `inset: -1px 0 0`（原左右各外扩 12） |
| `App.vue` `.tab-title` | `padding: 0`（左右内距统一由 `.tab` 的 20 提供） |

**为什么不直接把 `--tab-width` 从 256 改成 238**：`--tab-width` 同时是**盒宽**，
画脚的 `--tab-foot`（12）与 `calc(100% - …)` 全按盒子算，改窄会让脚缩、顶部圆弧错位。
Chromium 自己也是分开的（`GetStandardWidth` 给盒宽、`GetTabOverlap` 给步进）。

## 5. 拖拽算法：候选位要按"摘掉被拖项后的布局"算

压盖一改，`tab-drag.ts` 的 `insertionIndex` 就错了 —— 它按 `width` 累加候选位。
压盖后步进变成 `width − overlap`，落点分界整体偏移。**`tabs.test.cjs` 的换位用例当场挂掉**
（`overlap=0` 时 9/9 通过，`overlap=18` 时 8/9，A/B 对照确认是本改动引入的）。

修法（对齐 `tab_strip.cc`）：

1. 新增 `layoutOverlap(metrics)` —— 从实测布局反推压盖（`宽 − 相邻左缘间距`），
   纯函数不读 DOM；无压盖的调用方自然得 0，老用例行为不变。
2. 候选位按 **"被拖项已从布局摘掉"** 算：排在被拖项右边的标签整体左移 `(被拖宽 − 压盖)`，
   候选左缘 = 第 `k−1` 个剩余标签的**新右缘** − 压盖。
   这正是 `CalculateIdealX` 里 `ideal_x -= dragged_bounds.width() - tab_overlap`（`tab_strip.cc:1094`）的语义。
3. 判据仍是"取离被拖矩形最近的候选槽"（`tab_strip.cc:976` `min_distance`），
   所以换位分界 = **相邻候选左缘的中点**。

三个标签、盒宽 256、压盖 18 时：

```
原布局：    tab0 @12    tab1 @250   tab2 @488     （步进 238）
摘掉 tab0： tab1 → 12   tab2 → 250
候选左缘：  k=0 → 12    k=1 → 250                中点 = 131
```

抓点在中心（被拖左缘 = 指针 − 128）→ 指针 259 平手取靠前、260 换位。

> `tabs.test.cjs` 原判据 `second.left ± 1` 直接绑定了旧几何（压盖前 `second.left = 268`，
> 正好是候选中点附近；压盖后是 250，已深入半分）。已改为按实测 `step` 算
> `boundary = first.left + step / 2`，不再写死几何。

## 6. 验证

| 项 | 结果 |
| --- | --- |
| `vue-tsc --noEmit` | 通过 |
| 单元（全量） | **417/417**（`tab-drag` 18 条，其中 7 条是新增的压盖用例） |
| `tabs.test.cjs` | **9/9**（含换位判据、+ 号区域、工具栏取消、拖出窗口） |
| `tearoff` / `tab-discard` / `tab-ops` / `session-restore` | **0 失败** |
| 实测步进 | 268 → **250**，即 238 ✓ |
| 实测 `occludedBy` | 13.33 → **0**（四个标签全部） |
| 实测分隔线 | 落在咬合缺口中央（x = 左缘 + 8，与 `GetSeparatorBounds` 一致） |

量法（临时探针放在 `app/.cache/`，已在 `.gitignore`）：起真实实例 → 点 + 号开 N 个标签 →
窗口拉到 1706 CSS px（保证跑在标准宽档，`.tab` 是 `flex: 0 1`，窗口窄了会先缩）→
读每个 `.tab` 的 `getBoundingClientRect()` 与关闭按钮矩形。

## 7. 还剩的偏差（已知，未改）

| 项 | Chromium | 我们 | 说明 |
| --- | --- | --- | --- |
| 缩小下限 | inactive **32** / active **56** | **88** | 我们横向滚动，收缩只作兜底；窄窗下先"挤不动"再滚 |
| 标签分组 | 有 header chip / 压盖调整 | 无 | 未实现分组，`GetChildOverlap` 的分支不适用 |
| split tab | 半宽 + 半压盖 | 无 | 未实现分屏标签 |
