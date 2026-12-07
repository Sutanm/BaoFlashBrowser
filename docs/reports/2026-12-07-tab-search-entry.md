# 标签搜索：把标签栏右端那颗按钮拿掉

2026-12-07 · 用户要求：「先把标签栏的搜索按钮去掉」
关联：[地址栏下拉（omnibox）](2026-12-07-omnibox-suggestions.md)（新的鼠标入口）·
[标签栏悬停面](2026-12-06-tab-strip-hover.md)（这颗按钮曾是被修的那一处）

## 0. 一句话

**已交付（2026-12-07）**：`#tabSearchRoot` 那颗 32px 的搜索按钮从标签栏移除；
标签搜索本身**没有删**，入口改成 `Ctrl+Shift+A`（Chrome 同款），飞窗锚点改挂标签栏右端的
`+` 槽；鼠标用户走地址栏下拉底栏的「标签页」筛选。

这也顺带回答了上一轮提的方案：标签栏是唯一"每多开一个标签就变挤"的一行，
`+`（28）与搜索（32）一起吃掉右端约 60px，最多相当于 0.36 个最小宽度标签（88）。

## 1. 改了什么

| 位置 | 变化 |
| --- | --- |
| `App.vue` 模板 | 删掉 `.tab-search-button`（含 `ref="tabSearchRoot"`、`aria-expanded`） |
| `App.vue` 样式 | 删掉 `.tab-search-button` 那三条规则；`.add-tab:hover` 单独保留悬停面 |
| `App.vue` 锚点 | `quickAnchorFor('tab-search')` 改返回 `addTabSlot`（`+` 那个槽），不再依赖那颗按钮 |
| `App.vue` 焦点归还 | `focusQuickAnchor()` 特判 `tab-search`：把焦点还给槽里的 `+` |
| `App.vue` 点击外部 | `onShellPointerDown` 的锚点白名单去掉 `tabSearchRoot` |
| 主进程 | `handleShortcut` 加 `Ctrl+Shift+A` → `overlays.requestTabSearch()` |
| 叠加层 | 新增事件 `tab-search-requested` + 导出 `requestTabSearch()`（与 `requestBookmarks()` 同一套） |
| 外壳 | 收到 `tab-search-requested` → `toggleQuick('tab-search')` |

`+` 的位置**没有变**：它本来就压进最后一个标签的右底脚 6px（`margin-inline-start:
calc(-1 * var(--tab-foot) / 2)`，见 `docs/reports/2026-12-06-tab-overlap.md`）；
去掉搜索按钮后它不再被 `margin-inline-start: auto` 推到窗口右端，实测仍是 −6。

## 2. 为什么不是"直接删"

删掉按钮等于删掉**唯一的鼠标入口**。两种补法：

1. **`Ctrl+Shift+A`**（已做）：Chrome 同款，`before-input-event` 里处理，焦点在网页里也有效；
2. **鼠标路径**：地址栏下拉底栏的「标签页」chip（上一轮刚交付）——点地址栏 → 点「标签页」→
   列表就是所有标签，回车/点击即切换。这条路径比原来那颗按钮**多一次点击**，但它顺手解决了
   "标签多到看不见标题时怎么找"这件事，而且没有常驻占位。

如果之后发现鼠标用户确实找不到，最省事的加回方式是「标签栏右键菜单里加一条『搜索标签页』」，
而不是把按钮塞回标签栏。

## 3. 门禁

- `vue-tsc --noEmit`、`vitest run`（537 条）全绿；
- 冒烟用例里三处依赖那颗按钮的断言，改成**新入口**而不是删掉断言：
  - `tab-ops`（折叠组内定位）：改用 `Ctrl+Shift+A` 打开搜索飞窗；
  - `internal-page`（实时切语言）：改用工具栏「Quick settings / 快捷设置」的 label 验外壳语言，
    标签搜索文案改用 `Ctrl+Shift+A` 打开后验 placeholder；
  - `packaged`（成品切语言）：同上改「Quick settings」；
- 实测（探针）：外壳里 `[aria-label="搜索标签页"]` 命中 **0** 个；`+` 偏移仍是 **−6**；
  `Ctrl+Shift+A` 后叠加层可见、搜索框拿到焦点且 placeholder 是「输入标题或网址」；
- `smoke --only=tab-ops,internal-page,titlebar` 全绿；随后**全量冒烟 41 个文件**见本轮结论。

## 4. 附带清理

- `shell-tokens.ts` 与 `brand-tokens.test.ts` 里"标签搜索按钮也曾被同一悬停面缺陷压住"的注释
  就地注明该按钮已移除，避免下次读注释的人去代码里找一个不存在的东西；
- `App.vue` 里 `.tab-search-button { margin-inline-start: auto }` 删掉后，`+` 回到"紧跟最后
  一个标签"，标签栏右端不再有一条被它撑开的空档。
