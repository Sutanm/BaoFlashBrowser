# 标签栏的悬停样式「画了但看不见」

2026-12-06 · 反馈：「新建标签页的 + 号，悬浮没有悬浮样式」。
关联：[向 Edge 看齐（标签栏底色）](2026-12-06-chrome-compact-edge.md) · [标签压盖](2026-12-06-tab-overlap.md) · [标签焦点环](2026-12-06-tab-focus-ring.md)

## 0. 一句话

不是没有 `:hover` 规则，是那条规则画的底色**与它身后的标签栏完全同色**：
`--surface-hover`（`Background1Hover`）浅色 `#f5f5f5`，标签栏底 `--surface-tab-strip`
（`Background3`）也是 `#f5f5f5`。同一个原因压住了三处：`+`、标签搜索按钮、未选中标签的悬停。

修法是给"落在标签栏上"这一族加专用 token `--surface-tab-strip-hover`
（`Background3Hover`：浅色 `#ebebeb`、深色 `#292929`），而不是直接改 `--surface-hover`。

## 1. 根因

`App.vue` 里通用图标按钮的悬停规则是：

```css
.icon-button:hover:not(:disabled) { color: inherit; background: var(--surface-hover); }
```

`var(--surface-hover)` 来自 `shared/shell-tokens.ts` → `colorNeutralBackground1Hover`。
`+` 所在的标签栏底是 `--surface-tab-strip` → `colorNeutralBackground3`。两档取值：

| 主题 | `--surface-hover`（Background1Hover） | `--surface-tab-strip`（Background3） | 结果 |
| --- | --- | --- | --- |
| light | `#f5f5f5` | `#f5f5f5` | **完全相同** —— 悬停不可见 |
| dark | `#3d3d3d` | `#141414` | 差 40 档 —— 正常可见 |

所以这是**浅色独有的**缺陷。这解释了为什么它一直没被发现：
深色模式一切正常，而浅色下 `getComputedStyle` 也会老老实实返回 `rgb(245, 245, 245)`
—— 从"有没有悬停样式"这个角度看，它**有**样式，只是样式和背景同色。

撞车的根源是 2026-12-06 那轮"向 Edge 看齐"把标签栏底色从 `Background4`(240) 提亮到
`Background3`(245)，而 `Background1Hover` 恰好也是 245 —— 两个原本不同的值在这一轮撞到了一起。

## 2. 受影响的三处（像素实测，不是推断）

| 位置 | 选择器 | 修复前浅色 | 修复后浅色 |
| --- | --- | --- | --- |
| `+` | `.add-tab:hover` | `#f5f5f5` → `#f5f5f5` ❌ | `#f5f5f5` → `#ebebeb` ✅ |
| 标签搜索 | `.tab-search-button:hover` | `#f5f5f5` → `#f5f5f5` ❌ | `#f5f5f5` → `#ebebeb` ✅ |
| 未选中标签 | `.tab:not(.selected):hover::after` | `#f5f5f5` → `#f5f5f5` ❌ | `#f5f5f5` → `#ebebeb` ✅ |
| 工具栏齿轮（对照） | `.gear-button:hover` | `#ffffff` → `#f5f5f5` ✅ | 不变 ✅ |

后两处是在查 `+` 时顺带发现的同源缺陷：用户只报了 `+`，但同一行代码让标签搜索按钮和
**未选中标签的悬停**也一起失效了。

## 3. 改了什么

### 3.1 新增 token（`shared/shell-tokens.ts`）

```ts
'--surface-tab-strip': theme.colorNeutralBackground3,
'--surface-tab-strip-hover': theme.colorNeutralBackground3Hover,
```

为什么是一个新 token、不是改 `--surface-hover` 本身：`--surface-hover` 同时是**工具栏按钮、
菜单行、列表行**的悬停面，那些地方坐在 `--surface-toolbar`（白）或卡片白底上，`#f5f5f5`
在那里对比是正确的。撞车的只是"落在标签栏上"这一族，所以按**底面**拆。

语义上也站得住：悬停面本来就该取**它所在底面那一族的** hover。

### 3.2 三条规则改指向新 token（`App.vue`）

```css
.add-tab:hover:not(:disabled),
.tab-search-button:hover:not(:disabled) { background: var(--surface-tab-strip-hover, var(--surface-hover)); }

.tab:not(.selected):hover::after { background: var(--surface-tab-strip-hover, var(--surface-hover)); }
```

**为什么只点这两颗按钮、不写 `.titlebar .icon-button`**：标签**里面**的 × 和音量按钮虽然也在
`.titlebar` 下，但它们坐在**标签自己**的面上（选中是白、未选中悬停是 `#ebebeb`），该用
`Background1Hover` 那一族。用后代选择器会把它们一起改错 —— 第一版就是那么写的，改成了显式列举。

## 4. 怎么测的（这一步比修法重要）

第一版判据用的是 `getComputedStyle(...).backgroundColor` —— **量不出这个 bug**：
修复前后它都返回 `#f5f5f5`，"有样式"是真的，只是与背景同色。

第二版判据用 `capturePage` 取像素、比**区域中心点**颜色 —— **也量不出来**，而且更危险：
`+` 的字形正压在中心，中心点量到的是**图标墨迹**。修复前 `--text-secondary` → `--text-primary`
的变化让中心点从 `#616161` 变成 `#242424`，于是报告"可见" —— **把 bug 判成了好**。

最终判据：取整块区域的**像素直方图**，比**出现次数最多的颜色（=底色）**。
图标墨迹只占 99/1665 个像素，不会成为主色。三条判据的差别：

| 判据 | 修复前 | 是否可靠 |
| --- | --- | --- |
| `getComputedStyle` 的 `background-color` | `#f5f5f5`（"有样式"） | ❌ 量不出同色 |
| 中心点像素 | `#616161` → `#242424`（"可见"） | ❌ 量到的是图标墨迹 |
| **区域主色** | `#f5f5f5` → `#f5f5f5`（"不可见"） | ✅ |

探针：`app/scripts/probe-chrome-hover-paint.cjs`（浅色/深色各跑一遍，四条采样点）。
修复后连跑 3 次全绿；把修法临时回退后，它准确报出 2 处（浅色 `+`、浅色标签搜索）。

证据截图（指针停在 `+` 上，只截标签栏）：
[`浅色`](../evidence/screenshots/probe-chrome-hover-paint-light.png) ·
[`深色`](../evidence/screenshots/probe-chrome-hover-paint-dark.png)
—— 两张都能看到 `+` 外面那圈比标签栏深一档的圆角底。

> 探针还有两个坑，注释里都写了：① 隐藏窗口下 `sendInputEvent({type:'mouseMove'})` 的悬停态
> 既滞后又不触发重绘，必须在**可见窗口**下跑；② Playwright 的 `hover()` 偶发不生效，
> 所以每次采样都回读 `matches(':hover')`，没进悬停态就重试、而不是当成"没有样式"。

## 5. 验证

| 项 | 结果 |
| --- | --- |
| `npm run typecheck` | 0 错误（随 build 一起跑） |
| 单元（全量） | **516/516** |
| 新增单元断言 | `brand-tokens.test.ts` 2 条：悬停面 ≠ 标签栏底色、且取的是 `Background3Hover` |
| 像素探针 | 浅色/深色 × 4 采样点 = **8/8 可见**，连跑 3 次稳定 |
| 冒烟 `tabs` / `tab-ops` / `titlebar` / `theme` | **17 条，0 失败** |
| 冒烟 `startup` / `bookmark-bar` / `quick-settings` / `bookmarks` / `favorites` / `favicon` / `newtab` / `internal-page` / `downloads` / `toolbar-pins` | **37 条，0 失败** |

**回归门禁**落在单元层而不是冒烟层，理由是那条不变量是**数值关系**（悬停面 ≠ 底色），
比像素更快、也不依赖 `:hover` 能不能被造出来：

```ts
for (const mode of ['light', 'dark'] as const) {
  expect(variables['--surface-tab-strip-hover']).not.toBe(variables['--surface-tab-strip'])
}
```

把 `Background3Hover` 改回 `Background1Hover` 实测两条断言都会红。

## 6. 刻意没动的地方

- **`--surface-hover` 本身没改**：工具栏按钮、菜单行、列表行都靠它，那些底面对比正确。
- **标签内的 × 与音量按钮没改**：它们坐在标签自己的面上，不是标签栏。
- **`--surface-pressed`**：`+` 按下时仍走通用 pressed 面。按压态有 120ms 过渡且是一次性动作，
  用户反馈只提悬停；如果要一起调，得连"按下"那一族一起设计（另开一条）。
