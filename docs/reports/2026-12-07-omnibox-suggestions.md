# 地址栏下拉（omnibox）：把「残缺的地址栏」补成 Edge 那样

2026-12-07 · 用户反馈（附 Edge 截图）：「edge 的地址栏平时除了展示搜索记录，下方有三个按钮，点击即可
切换搜索，我们的地址栏现在是残缺的，没有持久化搜索记录，该怎么像他一样点击出来个按钮选择？
在地址栏内部最左边加个按钮？」

关联：[历史记录](2026-11-29-history.md)（`typed_count` 的写入路径）·
[飞窗共享进程](../discussions/2026-11-25-overlay-shared-process-demo.md)（叠加层为什么只有一个视图）

## 0. 一句话

**已交付（2026-12-07）**：点地址栏 / 开始输入即弹出下拉（历史 + 收藏夹 + 标签页），
底栏是 Edge 同款「筛选搜索: 历史记录 / 收藏夹 / 标签页」三颗 chip，选择持久化到 `omnibox.scope`；
同时补上 `typed_count` 的写入 —— 用户自己敲过的地址从此参与排序。

**没有在地址栏左侧加常驻按钮**：Edge 的那三颗按钮不在地址栏里，在下拉的**底栏**，
只有下拉打开时才存在；地址栏左侧那颗位置在 Edge/Chromium 是"页面信息/安全"图标的地盘。

## 1. 原来的地址栏缺三样东西

| 缺什么 | 证据 |
| --- | --- |
| **建议查询通道** | 地址栏只有 `navigate` 一条命令（`shared/browser.ts`），输入过程中与主进程零通信 |
| **"输入过的"持久化** | `history_urls.typed_count` 列早在（schema v4），但 `recordHistoryVisitData()` 从没传过 `typed=true`，所以这个信号恒为 0 |
| **下拉本身** | 外壳 DOM 会被页面 `WebContentsView` 压住（`App.vue` 会话气泡那条注释），从地址栏往下伸的面板必须走叠加层视图 |

排序因此一直只有时间序：历史页也是。这是"像 Edge"之外的第二个动机 ——
`typed_count` 是 Chromium HQP 的核心信号（"我亲手打过这个地址"），没有它，"常去"和"点过一次"分不开。

## 2. 交互裁决

| 问题 | 裁决 | 理由 |
| --- | --- | --- |
| **下拉出现时机** | 点击地址栏 / 开始输入 / ↓ | 不在 `focus` 上开：新标签页会程序化把焦点送进地址栏，挂 `focus` 会让每个 NTP 都自动弹一层列表 |
| **按什么过滤** | 只有用户**改过**输入框才按文字过滤；点进来那一下按空输入取「常去/最近」 | 点地址栏时输入框里是当前页的完整地址，拿它当关键词等于"只建议当前这一页"——而用户点进来几乎总是想找别的页面（Edge 截图里那 8 行历史就是这个形态） |
| **当前标签** | 不进候选 | 你已经在那一页上了，给一行"切换到该标签页"只会让顶部多一条点不动的噪音（Chromium 同样排除当前标签） |
| 焦点在哪 | **留在地址栏** | 下拉是"被动展示的候选"，抢焦点会让下一次按键丢失。叠加层因此不调 `webContents.focus()` |
| 回车去哪 | 有高亮 → 那一行；**无高亮 → 按原文导航** | 我们不像 Chromium 那样把"你输入的内容"画成第一行，所以不能让"随手敲个网址回车"被历史里的同名条目劫走 |
| ↑ 能退到哪 | 退到"无高亮"（`selected = -1`） | 否则 ↑ 卡在第 0 行，回不到"按原文导航"那一档 |
| Esc | 收起 + 把地址栏还原成当前标签地址 | Chromium 的地址栏 Esc 语义 |
| 点外部 | 收起 + 还原地址 | 主进程的 `onPageMouse` / `window.blur` 与外壳的 `pointerdown` 三条路都收 |
| 点击下拉里的行 | 外壳失焦但**不清空地址栏** | 行在叠加层视图里，点它必然让外壳失焦；清空等于把用户刚打的字抹掉，而随后到达的 `omnibox-picked` 还要用它 |
| 三颗 chip | 点已选中的那颗 = 取消筛选（回到 `all`） | Edge 的手感；`all` 不画第四颗 |
| 档位存哪 | 设置项 `omnibox.scope`（`all/history/bookmarks/tabs`） | 它表达的是"我习惯从哪找"，属稳定偏好，不该每次会话重选 |

## 3. 分层

```
SQLite(history_urls) ─┐
收藏夹内存快照 ───────┼─→ main/suggestOmnibox() ─→ shared/rankOmnibox() ─→ IPC ─→ 外壳
本窗口 tabs ──────────┘                                                      │
                                                                     set-omnibox(bounds, state)
                                                                             ↓
                                                         叠加层文档（OmniboxPanel：只画）
                                                                             │
                                                    omnibox-pick / omnibox-scope（只回报点击）
                                                                             ↓
                                                          外壳：导航 / 切标签 / 写设置
```

| 层 | 文件 | 内容 |
| --- | --- | --- |
| 纯逻辑 | `shared/omnibox.ts` | 范围、`matchScore()`（标题前缀 > 词首 > host > 地址包含）、`rankOmnibox()`（评分 → 权重 → 去重 → 截断）、`omniboxUrlKey()` |
| 存储 | `main/db/store.ts` | `queryHistorySuggestions()`：直接读 `history_urls` 的聚合列（**不是**历史页那种「URL × 自然日」行），`typed_count DESC, visit_count DESC, last_visit_at DESC` 粗排 + LIKE 转义；`removeHistoryUrl()` 按网址删全部访问（下拉的 ✕） |
| 写入 | `main/storage.ts` · `main/browser-window.ts` | `recordHistoryVisitData(url, title, at, typed)`；`load(tab, url, typed)` 把标记带下去，`did-navigate` 提交时消费一次并清零 |
| 主进程 | `main/browser-window.ts` | `suggestOmnibox()`：三份候选凑齐 + 把"这个网址已经开着"翻译成 `tabId`；`omniboxSender()`：只认外壳主帧 |
| 通道 | `main/browser-window/ipc.ts` · `preload/index.ts` | `omnibox:suggest` / `omnibox:forget` / `omnibox:clear`（只读或只删建议数据、不进能力层审计，与 `drag-move` 同一理由） |
| 叠加层 | `main/shell-overlays.ts` · `shared/overlay.ts` | `quick.omnibox` 页 + `set-omnibox` / `omnibox-pick` / `omnibox-scope`；**打开时不抢焦点** |
| 外壳 | `renderer/App.vue` | 输入/键盘/点击外部/失焦、120 ms 防抖 + 序号丢弃过期结果、高度按行数算给视图 |
| 面板 | `renderer/OmniboxPanel.vue` | 只有列表与底栏 chip，没有输入框、不量高度 |

### 3.1 为什么高度由外壳算，而不是面板自量

其它飞窗是"渲染层量 `scrollHeight` → `resize-quick` → 主进程改高度"。下拉**每次按键都可能变高变矮**，
走这条链会变成每键一次的正反馈（这个仓库已经因为同样的回路把主进程拖到过单次延迟数百毫秒）。
行数是已知的，所以外壳按 `OMNIBOX_ROW_HEIGHT` / `OMNIBOX_FOOTER_HEIGHT` 直接算好，
一次 `set-omnibox` 把"内容 + 位置"下发。

### 3.2 去重不能吃掉"切换"

同一个网址可能同时在历史、收藏夹、某个标签里。排序后按 `omniboxUrlKey()` 收成一行，
但后来者身上的 `tabId` 要**补到已收的那一行**上——否则"切换到该标签页"的能力会因为
历史那条排序更靠前而消失。这一条有专门的用例（`omnibox.test.ts`）。

## 4. 门禁

- `tests/unit/omnibox.test.ts`（16 条）：匹配档位、空输入权重序、去重保留 `tabId`、范围过滤、limit 夹取、URL 键；
- `tests/unit/history-store.test.ts` 增 3 条：跨天聚合、`typed_count` 只统计敲的那几次、LIKE 通配符转义；
- `tests/unit/settings.test.ts`：`omnibox.scope` 的合法/非法取值 + 行映射；
- `tests/unit/overlay-geometry.test.ts`：`addressDropdownBounds()` 左右缘对齐地址栏、贴左缘时收到 0；
- `tests/unit/i18n.test.ts`：新增文案（`地址栏建议` / `筛选搜索:` / `没有匹配的记录` / `切换`）全部有英文；
- `tests/smoke/omnibox.test.cjs`（新，已登记进 `scripts/test.cjs` 与 `scripts/test-map.cjs`）：
  打开/行内容、**卡片左右缘与宽度对齐地址栏**（视图 bounds 与 `.address-bar` 比对）、
  `↓↓`+Enter 采纳、Esc 还原地址、点页面收起、chip 写设置且列表只剩该来源、再点取消、
  「切换」候选只切标签不新开；
- `vue-tsc --noEmit`、`vitest run`（537 条）、`smoke --only=omnibox,quick-settings` 全绿。

实测截图（叠加层文档截图，外壳 DOM 截不到它）：
[下拉](../evidence/screenshots/2026-12-07-omnibox-popup.png) ·
[筛选到收藏夹](../evidence/screenshots/2026-12-07-omnibox-popup-bookmarks.png) ·
[清除搜索记录的确认态](../evidence/screenshots/2026-12-07-omnibox-clear-confirm.png)。

## 4.1 逐条删除与「清除搜索记录」（2026-12-07 追加）

用户要求加一个"清除搜索记录"的按钮，并指出收藏夹搜索没有 favicon。先查了 Chromium/Edge 的做法：

| 问题 | Chromium / Edge 实际做法 | 我们的落法 |
| --- | --- | --- |
| 删一条建议 | 悬停出 ✕，或选中后 `Shift+Delete`；**只在悬停时出**（[CL 1869555](https://codereview.chromium.org/1869555)），否则会挤掉行尾的「切换到该标签页」 | 同款：`.omnibox-forget` 只在 hover/选中时可见，键盘 `Shift+Delete` 也支持 |
| 哪些建议可删 | 只有历史；**书签不可删**（源码注释：那只能靠删掉底层书签）；已开着的标签也不给 | `OmniboxSuggestion.deletable` 只对 `source === 'history'` 置真，去重时也不丢这个标记 |
| 批量清除 | **没有下拉里的按钮**，只有设置里的"清除浏览数据"对话框 | 底栏右侧加一颗「清除搜索记录」：第一次点进入确认态（按钮变红 + 出现「取消」），第二次才真的清 |
| 建议图标 | 优先级：已收藏 → 星标；否则 favicon；再否则 match-type 矢量图标（[omnibox_util.mm](https://chromium.googlesource.com/chromium/src/ios/+/b473e1ee26e4b7773067f0a2bd72e89563cdf07a/chrome/browser/ui/omnibox/omnibox_util.mm)） | 有 favicon 就画 favicon，没有才退回来源图形（历史/星/页） |

**收藏夹没有 favicon 的原因**：书签表里不存图标，而当时的建议构造只给历史行带了
`history_urls.favicon`。现在两边都走 `faviconForUrl(url)`（站点级缓存的唯一读取点，
`faviconProjection()` 的同一份数据）；历史行则在自身 favicon 缺失时同样回落到它。

**「清除搜索记录」清的是什么**：下拉的建议来源就是浏览历史（搜索结果页的地址也在里面），
所以它等价于历史页的「清除全部历史记录」——**不动收藏夹、不动已打开的标签**。
清完列表里可能仍有收藏/标签行，那是正确结果（Chromium 的"清除浏览数据"同样不删书签）。
`hasDeletable` 为假时按钮置灰，避免"点了没反应"。

**确认态为什么在外壳**：面板是纯渲染层，浮层视图重新挂载会丢组件内状态；实测第二次点击因此
变成了"重新进入确认态"，看起来像按钮失灵。现在 `confirmingClear` 与选中行、筛选档位一样
放在外壳的交互状态里，随 `set-omnibox` 一起下发。

## 4.1 开发期踩到的两个坑（都会表现为"下拉永远不出现"）

1. **响应式 Proxy 过不了结构化克隆**。`ipcRenderer.invoke` 的参数要经过 structured clone，
   Vue 的深响应式数组里每个元素都是 Proxy → 抛 `An object could not be cloned`，
   而外壳只会在 console 里看到一条错误、状态还停在自己认为"已打开"。修法：`shallowRef` +
   下发前摊成纯对象（`omniboxState()`）。
2. **距离太近的"点外面"判定**。下拉锚在地址栏正下方，`pointerdown` 与 `mousedown`
   落到地址栏区域时不能当"点外面"——但**其它飞窗**点地址栏必须收起（既有 `quick-settings`
   用例就压在这一条上）。所以豁免只给下拉，不给 `closeQuick()`。

## 5. 已知限制 / 后续

- **跨窗口的标签不出现在建议里**：只汇总本窗口的 `tabs`（`select` 命令的作用域也是本窗口）。
  要跨窗口得先给"按全局 id 选标签"补一条能力入口。
- **没有网络搜索联想**：只建议本地数据（历史/收藏/标签），不发请求——那是另一个产品决策（隐私 + 延迟）。
- **标签搜索的按钮已从标签栏移除（2026-12-07）**：入口是 `Ctrl+Shift+A`（飞窗锚在标签栏右端
  `+` 槽下方），鼠标路径是地址栏下拉底栏的「标签页」筛选。理由与取舍见
  [标签搜索入口报告](2026-12-07-tab-search-entry.md)。
- **Ctrl+L 还没接**：键盘用户目前要靠点击进地址栏（新标签页会自动聚焦）。加一条主进程
  → 外壳的"聚焦地址栏"事件即可，留作后续。
- **筛选只有三档**：Edge 底栏也是三颗；`all` 是"取消筛选"，不是第四颗 chip。

