# 标签页的两条浅紫色竖条：被裁掉一半的焦点环

2026-12-06 · 用户反馈（截图 449×78，一个选中标签 + `×` + `+`）。对应
[标签压盖](2026-12-06-tab-overlap.md)（同一片区域的上一次改动）。

## 0. 一句话

不是"多了两个元素"，是**一个焦点环被裁掉了大半**：鼠标点过标签后焦点留在了标签标题那颗
`<button>` 上，开关 DevTools 时外壳重新获得焦点、`:focus-visible` 因此变真，环就画出来了；
而环画在撑满标签高度的按钮上、又向外扩 1px，越过标签栏 `overflow-x: auto` 的上下边界，
左右两条竖边被裁掉，只剩贴内缘的两截 —— 用户看到的就是那两道浅紫竖条。

色值是判据：`--stroke-focus-ring` = `color-mix(in srgb, #5940ac 62%, transparent)` 压在白底上
= **`rgb(152,137,204)`**。截图里两条竖条逐像素都是这个值，柱宽 3px（150% 缩放下的 2px）。

## 1. 复现与量法

截图来自用户，先按像素定位：两条竖条分别在 x≈45–47 与 x≈339–341（CSS 30 / 226），
纵向 y=9..61（标签上沿到下沿），色值 `(152,137,204)`，柱宽 3 物理像素 = 2 CSS px。

- 30 CSS 正是 `.tab-title` 按钮的左缘（`.tab` 左缘 12 + `--tab-inset` 20 = 32，减去 offset 1
  与环宽 2 的外扩 = 29–31）；
- 226 CSS 是按钮的右缘（关闭按钮左缘 225.33）；
- **环的横向边（上下两条横边）一条都没有** → 被纵向裁掉了，不是没画。

再用真实应用复测，得到同款像素图（`capturePage` 截图逐像素比对一致），并确认触发链：

| 时刻 | `document.activeElement` | `.tab-title:focus-visible` | 环 |
| --- | --- | --- | --- |
| 鼠标点标签 | `BUTTON.tab-title` | false | 无 |
| 按 F12 打开 DevTools | `BUTTON.tab-title` | false | 无 |
| **关闭 DevTools（焦点交回外壳）** | `BUTTON.tab-title` | **true** | **两条竖条** |

时间线（外壳文档里挂 `focusin`/`focusout`/轮询，夹着真实 F12）：

```
① 鼠标点标签：pointerdown(trusted) → focusin tab-title, fv=false
② 真实 F12：外壳文档**收不到任何键盘事件**（按键在页面视图上被主进程处理），fv 仍 false
③ 再按 F12 关闭：7048ms focusout tab-title → 7049ms focusin tab-title → fv=true（环出现）
```

关键的一步是 ③：`focusout` 紧跟 `focusin` 是对"焦点被交出去又还回来"的标准表现
（`refreshPageSurface` 摘挂视图前后的还焦点、停靠切换都会产生），Blink 在这一对之后
把"最近交互"重算成键盘模态，所以 `:focus-visible` 变真。

## 2. 根因：我们的标签**接受鼠标聚焦**，Chromium 的不接受

`chrome/browser/ui/views/tabs/tab.cc:295`：

```cpp
SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);   // 只在无障碍模式下可聚焦
views::FocusRing::Install(this);                    // 环由 FocusRing 按标签轮廓画
```

`FocusBehavior::ACCESSIBLE_ONLY`（`ui/views/view.h`）的语义是"**只有**无障碍模式才可聚焦"。
也就是说 Chrome 的标签**从鼠标点击拿不到焦点**，焦点永远留在页面或地址栏——它根本没有
"点完标签、焦点在标签上"这个状态，所以永远不会有这个环。

我们是 DOM：标签标题是一颗真 `<button>`（为了键盘可达与 a11y），浏览器默认"按下即聚焦"。
这一步本身没错（键盘用户要能 Tab 到标签），错的是**鼠标**这条路也走了同一个默认。

## 3. 为什么环会被裁成竖条

```
.tabs      overflow-x: auto        标签栏是横向滚动口：上下边界 = 裁剪边界
.tab       height: 35px            标签盒正好等于滚动口高度（6..41）
.tab-title height: 100%            按钮撑满整个标签高度
button:focus-visible { outline: 2px solid …; outline-offset: 1px }   环画在按钮**外侧**
```

环的纵向范围是 `-1 .. 36`（相对按钮），而滚动口只有 `0 .. 35`；`overflow` 为 `auto` 时
**纵向也被裁**（`overflow-x: auto` 会把 `overflow-y` 的 `visible` 提升成 `auto`）。于是
上下两条横边消失，左右两条竖边也因为标签本身贴边保留了内侧那 2px —— 就是截图里的样子。

顺带解释"为什么只有左右两个"：左右方向没有越界（按钮的水平内距由 `.tab` 的 20 提供，
按钮不贴滚动口的左右沿）。

## 4. 修法

两条一起改，缺一条都能被复现：

| 位置 | 改动 | 理由 |
| --- | --- | --- |
| `App.vue` `startTabDrag()` → 新增 `keepFocusOffTabs()` | 左键按下标签时 `preventDefault()`（挡掉"按下即聚焦"），并把已经落在标签里的焦点 `blur()` 掉 | 对齐 `Tab::SetFocusBehavior(ACCESSIBLE_ONLY)`：**鼠标不给标签焦点**。不改 `disabled`/`tabindex`，键盘 Tab 照旧能到 |
| `App.vue` `.tab:has(.tab-title:focus-visible)` + `.tab-title:focus-visible { outline: none }` | 环改画在 `.tab` 上、`outline-offset: -2px`（向内） | 环完整落在标签盒内、也就落在滚动口内，不会再被裁；形状也跟选中态轮廓同一套 |

`preventDefault()` 只挡聚焦、**不挡 click**：实测点两个自造按钮（一个 preventDefault、
一个不）`clicks` 都是 `[0,1]`，切换标签不受影响；也让"点标签"顺手不再抢走地址栏焦点
（用户正在输入时点标签不再丢失草稿焦点）。

## 5. 负样本验证

新用例 `tabs.test.cjs` 的「标签焦点环：鼠标点标签不夺焦点，键盘聚焦时环完整不被裁切」：

| 版本 | 结果 |
| --- | --- |
| 不修（`keepFocusOffTabs` 与 `:has` 两条都撤掉） | **失败**：`鼠标点标签把焦点交给了标签按钮` |
| 修后 | 通过（3.4 s） |

用例刻意不写成"只要有环就红"：判据是「点完焦点不落在 `.tab` 里」+「键盘 Tab 到标签时
环存在且 `outline-offset ≤ 0`」。前一条防"环被触发"，后一条防"为了消环把 a11y 一起砍掉"。

## 6. 验证

| 项 | 结果 |
| --- | --- |
| `vue-tsc --noEmit` | 通过（构建链内置） |
| 新用例 | 1/1 通过；撤掉修法后 1/1 失败 |
| 真实 F12 开关 DevTools（`sendInputEvent` 投进页面视图的产品路径） | 开/关各一次，标签上 `outline: none`、无环；截图干净 |
| 键盘 Tab 到标签 | 环完整一圈（截图 `v3`/`z2`），纵向 `tab.top >= strip.top && tab.bottom <= strip.bottom` 成立 |
| 点标签切换 | 仍然生效（`selectedIndex` 0 → 1）；地址栏焦点不被抢走 |

## 7. 还没做

- **触屏/笔**：`pointerdown` 的 `button` 判定没覆盖 `pointerType === 'touch'`，触屏点标签
  仍会聚焦（无环，因为触屏也不算键盘模态）。等真机触屏需求再收。
- 环的颜色仍取全站 `--stroke-focus-ring`；Chrome 对标签用 `kColorTabFocusRingActive/Inactive`
  （选中/未选中各一色）。我们只有一个标签强调色，未做区分。
