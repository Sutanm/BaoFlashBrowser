# 内部页下拉框的箭头「紧贴右边框」

2026-12-07 · 反馈：「下载管理页面，所有状态的展开箭头紧贴右边框，不美观」。
关联：[标签栏悬停](2026-12-06-tab-strip-hover.md)（同一类「画了但看着不对」的像素问题）· [omnibox](2026-12-07-omnibox-suggestions.md)

## 0. 一句话

不是内距写小了：**原生 `<select>` 的箭头由内核画在离右边框 4 CSS px 处，`padding-right` 推不动它**
—— 实测同一颗 select 只改右内距 8 / 16 / 24 / 32，箭头墨迹到边框**恒为 4.0 px**，被推远的只有文字。
所以改成「自己画箭头」：`appearance: none` + 外壳的 `ShellIcon` chevron（右内距 10、图标 12、
`currentColor`），箭头墨迹离右边框 **4.0 → 12.7 px**。

下载管理页的状态筛选是反馈点，设置页的「界面语言」是同一颗原生箭头（同一处缺陷），一起改。

## 1. 根因（量的，不是推的）

第一反应是「把 `padding-right` 加大」，但内核不这么算。探针 `--native` 档往真实页面里插四颗
`appearance: auto` 的 select，只差右内距：

| `padding-right` | 8 | 16 | 24 | 32 |
| --- | --- | --- | --- | --- |
| 箭头墨迹 → 右边框（CSS px） | **4.0** | **4.0** | **4.0** | **4.0** |
| 盒宽（CSS px） | 101.3 | 117.3 | 133.3 | 149.3 |

四档恒等：内核把下拉箭头按**边框盒**的固定右内距绘制，`padding-inline-end` 只影响文字区。
换句话说，**这个缺陷在 CSS 里没有「只调内距」的解法**，要么接受 4 px，要么换掉箭头。

## 2. 修法

### 2.1 下载管理页（`DownloadsPanel.vue`）

```html
<label class="downloads-filter">
  <select v-model="filter" aria-label="…">…</select>
  <ShellIcon name="chevron" class="downloads-filter-chevron" />
</label>
```

```css
.downloads-filter { position: relative; display: flex; align-items: center; flex: none; }
.downloads-filter select { padding: 0 30px 0 10px; appearance: none; }
.downloads-filter-chevron {
  position: absolute; top: 50%; right: 10px; translate: 0 -50%;
  width: 12px; height: 12px; color: var(--text-secondary); pointer-events: none;
}
```

取值的口径来自设置页的 `.engine-trigger`（外壳里唯一一颗「按钮 + 下箭头」的现成范式）：
右内距 10、图标 12、与文字隔 8 = 30 − 12 − 10。用 `ShellIcon` 而不是 data-URI 背景图，
是因为图标吃 `currentColor`：浅色 `#616161`、深色 `#adadad`，不用为两套主题各写一份颜色。

`pointer-events: none` 让箭头不吃点击 —— 点在箭头上仍然命中 select（探针里有 `elementFromPoint` 断言）。

### 2.2 设置页（`SettingsPage.vue`）

同一套写法，包一层 `<span class="language-field">`（那行已有 `<h3>` 文字标签，不再套 `<label>`），
`.language-select` 的内距 `4px 8px → 4px 30px 4px 10px` 并加 `appearance: none`；
禁用时箭头跟着变淡（`:has(.language-select:disabled)` → `opacity: .6`，取设置页自己
`button:disabled` 的那一档，不另立一套）。

## 3. 量到的数字

| 项 | 修复前 | 修复后 |
| --- | --- | --- |
| 箭头墨迹 → 右边框 | **4.0 px** | **12.7 px** |
| 箭头盒 → 右边框 | —（内核绘制，CSS 管不到） | **10.0 px** |
| 箭头尺寸 / 颜色 | 由内核绘制（固定 4.0 px 右内距，色近正文 `#242424`） | 12 px / `--text-secondary`（浅 `#616161`、深 `#adadad`） |
| `appearance` | `auto` | `none` |
| 盒宽（下载筛选） | 107.3 px | 111.3 px |
| 文字左内距 | 8 px | 10 px（与搜索框对齐） |
| 切换筛选项时盒宽 | 按最长选项定宽 | 不变（仍按最长选项「失败和中断」定宽，实测 `all` 与 `attention` 都是 111.3 px） |

证据（放大 3 倍，上：修复前，下：修复后）：
[`downloads-filter-arrow-compare.png`](../evidence/screenshots/downloads-filter-arrow-compare.png) ·
深色主题：[`downloads-filter-arrow-dark.png`](../evidence/screenshots/downloads-filter-arrow-dark.png)
（箭头跟着 `currentColor` 变成 `#adadad`，没有为暗色另写一套颜色）·
设置页语言下拉：[`settings-language-select-arrow.png`](../evidence/screenshots/settings-language-select-arrow.png)

## 4. 怎么测的

探针：`app/scripts/probe-select-arrow.cjs`（真内核 + 真实内部页，量完即断言）。

```powershell
$env:ELECTRON_EXEC_PATH = (Resolve-Path '.runtime\win-x64\electron.exe').Path
node scripts/probe-select-arrow.cjs            # 两处都量：图标盒内距、墨迹内距、命中测试
node scripts/probe-select-arrow.cjs --native   # 顺带复现根因：原生箭头与 padding 无关
```

判据是**像素**，不是 `getComputedStyle`：`padding: 0 30px 0 10px` 只能证明 CSS 写对了，
证明不了箭头落在哪。做法是 `capturePage` 截控件那一小块，在**框右侧 60 CSS px 的带子里**按列
找最右侧的深色像素（亮度 < 190），再折回 CSS px。

三个坑：

1. **不能把文字算成墨迹**。一开始扫整行，量到的是「所有状态」最后一个字，箭头再贴边也读不出来。
   现在只扫框右侧 60 px，且上下各缩 4 px 躲开边框线。
2. **`capturePage` 可能拿到上一帧**。程序化改 `select.value` 再立刻截图，读到的是改之前的那一帧
   （实测：DOM 已经是「失败和中断」，图里还是「所有状态」）；页面刚挂载时也会拿到还没有控件的空白帧
   （第一版探针就是这么读出 `null` 的）。所以墨迹扫描找不到时等一帧重试，三次都找不到才判失败。
3. **根因实验要等页面挂载完再做**。`--native` 档第一版在 Vue 挂载前就往 `body` 里插了四颗 select，
   之后那 30 s 的 `.downloads-filters select` 查询一直空转（超时现场里页面明明已经加载完）。
   现在先等筛选区出现、实验做完再把注入的节点删掉。

## 5. 验证

| 项 | 结果 |
| --- | --- |
| `npm run typecheck`（`vue-tsc --noEmit`） | **0 错误** |
| 单元（全量） | **537/537** |
| 探针 `probe-select-arrow.cjs` | 两处全绿：下载筛选与语言下拉的图标右内距 10.0 px、墨迹 12.7 px、点击命中 select；`--native` 复现出「四档恒 4.0 px」。连跑 2 次结果一致 |
| 冒烟 `downloads` / `internal-page` / `theme` | **11 条，0 失败**（downloads 3 · internal-page 6 · theme 2） |
| 文档断链检查 `docs/scripts/check-links.ps1` | 1014 条相对链接，**0 断链** |

两处用到的选择器都还在原处（`.downloads-filters select`、`.language-select`），
所以既有用例的驱动方式不用改：`downloads` 用例用 `value + change` 切筛选、`internal-page`
用例用 `.language-select` 切语言，改完仍是同一批选择器。

## 6. 刻意没动的地方

- **`--text-secondary` 等 token 没动**：箭头颜色是「次要文字色」这一档，与 `.engine-trigger`、
  收藏夹行箭头一致；要更醒目得连同那几处一起调，是另一条。
- **设置页的 `.engine-select` 没动**：它本来就是自绘的按钮 + 菜单，不是原生 select。
- **没抽公共组件**：两处各十几行 CSS，先各自收口；真要复用，等出现第三处再说
  （现在抽出来反而要在 `overlay-panel.css` 里塞页面控件样式）。
- **没改原生下拉弹层**：`appearance: none` 只换掉框内那支箭头，弹出列表仍是内核的，
  键盘、`<option>`、无障碍语义都没变。
