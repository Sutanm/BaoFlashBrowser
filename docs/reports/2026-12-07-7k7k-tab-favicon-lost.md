# 7k7k 标签页 favicon 丢失：根因与修复

2026-12-07 · 反馈：「7k7k 标签页 favicon 丢失，老项目也遇到过，新项目标签页多轮改动可能改坏了」。

**结论：不是"多轮改动改坏了"。** 缺陷从站点图标管道落地那天（`4276812`，2026-11-26）就在，
只是当时被"首次打开"这一条路径掩盖了。它与标签栏的多轮改动（压盖、固定标签、音量按钮、
搜索按钮、i18n）**没有任何关系**——那些都只动 CSS 与 DOM 结构。

## 1. 根因

两条各自合理的实现，叠在一起变成一个死结：

**① 外壳在文档提交时清空图标**（`browser-window.ts` 的 `did-navigate`）：

```ts
if (tab.favicon) tab.favicon = undefined
```

理由是对 2026-11-26 那个缺陷的修复：不清的话，从"有图标"的页面走到同站点"没有图标"的页面，
标签会一直挂着**上一个页面**的图标（Chrome 里"首页图标跟着你到处跑"的形态）。
当时的注释写着「清空后同站点的图标会在下一次 `page-favicon-updated` 里从缓存瞬间补上」。

**② 内核把这条事件去重了**（`electron_api_web_contents.cc:2993-3009`）：

```cpp
// Only emit if favicon URLs actually changed
if (unique_urls == last_favicon_urls_) return;
last_favicon_urls_ = unique_urls;
Emit("page-favicon-updated", unique_urls);
```

`last_favicon_urls_` 是 `WebContents` 的成员（`electron_api_web_contents.h:548`），
**不随文档重置**。于是同一 WebContents 内只要图标 URL 集合没变，事件永远不再发。

**合起来的后果**：外壳清空之后，② 不再补发 → 图标永久消失。刷新、同站点换页、前进/后退
全都命中，因为这些都不改图标 URL。7k7k 全站正是这种形态——它的 HTML 里**根本没有**
`<link rel=icon>`（实测只有 `alternate` / `canonical` / `stylesheet` 三种 rel），
图标全靠 Chromium 的默认值 `<origin>/favicon.ico`（`blink::IconURL::DefaultFavicon`，
`icon_url.cc:35-49`），所以全站图标 URL 永远是同一个。

这条去重是**上游行为**，Electron 39/Chromium 142 与 45/156 两棵树上逐字相同
（`D:\electron-build-142\...cc:2213-2216`、`D:\electron-build-156\...cc:3004-3007`），
所以"老项目也遇到过"是同一回事——老项目当时的绕法是给 7k7k **写死域名特例**
（`BaoFlashBrowser/src/main/modules/tabs.ts:117-121`、`:575-581`：

```ts
if (host === '7k7k.com' || host.endsWith('.7k7k.com')) return `${parsed.origin}/favicon.ico`
```

即"顺手给 7k7k 抓一次 `/favicon.ico`"，恰好绕过了这个死结，但只对 7k7k 生效）。

## 2. 实测证据

| 动作 | `page-favicon-updated` | 标签图标 |
| --- | --- | --- |
| 首次打开 | ✅ | ✅ |
| 刷新 | ❌（被去重） | ❌ 丢失且不再恢复 |
| 同站点换页（图标 URL 相同） | ❌ | ❌ |
| 同站点换页（**图标 URL 变了**） | ✅ | ✅ |

最后一行是关键判据：它把"origin 缓存、CSP、抓取失败、图标大小超限"等所有其它解释
一次性排除——同样是同站点换页，只是图标 URL 不同，事件就发了、图标就出来了。

真实 7k7k（`https://www.7k7k.com/`）三条路径全部复现：首次 ✅ → 刷新 ❌ →
点站内链接（`/flash/214076.htm`）❌ → 后退 ❌，且轨迹里始终只有**第一条**
`page-favicon-updated`。

## 3. 修法

在清空图标的同一个地方补一次兜底（`restoreAfterNavigate()`，`browser-window/favicons.ts`）：

- **只回退到 `<origin>/favicon.ico`**，与 Chromium 默认图标同源——复现的是内核本该发、
  却被去重吃掉的那一次上报；
- **只读新表 `originFallbacks`**，不读 `originFavicons`。后者存的是"这个站点某页用过的图标"
  （可能来自 `<link rel=icon>` 指的任意图床），读它会把 A 页的图标画到同站点 B 页上——
  那正是 2026-11-26 修掉的缺陷；
- **沿用既有的代际栅栏**：异步回来时校验 `binding + navigation`，文档换过就不投；
- **页面自己已上报图标就不覆盖**（页面声明比默认值权威）；
- 失败不记结论（`loadIcon` 既有约定），下一轮导航还会再试。

刻意没有做域名特例：老项目那种写法只救 7k7k，而"无 `<link rel=icon>` 的老站点"是
一整类（这个项目的主要目标站点群体）。

## 4. 验证

**回归用例**：`app/tests/smoke/favicon.test.cjs` 新增
「刷新/站内换页之后图标不会丢」。夹具刻意做成**没有 `<link rel=icon>`、只有
`/favicon.ico`**，与 7k7k 同形。

**反向验证（关键）**：把修复的那一行接线临时摘掉，用例在"刷新"这一步失败：

```
✖ 站点图标：刷新/站内换页之后图标不会丢 (32228.8442ms)
  Error: 刷新之后标签图标丢了，且没有恢复（内核把 page-favicon-updated 去重了）
[超时现场] shell={"ok":true,"tabs":1,"active":"http://127.0.0.1:11418/","title":"首页",...}
```

恢复接线后 4/4 通过。这说明这条用例真的锁住了缺陷，而不是"改完正好也绿"。

**回归范围**：`favicon`、`bookmark-bar`、`bookmarks`、`favorites`、`history`、`omnibox`、
`tabs` 共 7 个文件、0 失败（68.6 s）。其中 `favicon` 里 2026-11-26 的
`/with-icon` → `/no-icon` 用例仍然通过，确认没有把"上一页图标跟着跑"的缺陷放回来。

| 文件 | 结果 |
| --- | --- |
| `tests/smoke/favicon.test.cjs` | 4 pass / 0 fail |
| `tests/smoke/tabs.test.cjs` | 10 pass / 0 fail |
| `tests/smoke/favorites.test.cjs` | 7 pass / 0 fail |
| `tests/smoke/bookmark-bar.test.cjs` | 5 pass / 0 fail |
| `tests/smoke/history.test.cjs` | 5 pass / 0 fail |
| `tests/smoke/bookmarks.test.cjs` | 3 pass / 0 fail |
| `tests/smoke/omnibox.test.cjs` | 1 pass / 0 fail |

`vue-tsc --noEmit` 通过。

## 5. 没有改的：内核层

更彻底的修法是把那行去重改成"文档变更时重置 `last_favicon_urls_`"（或干脆去掉去重，
它本来是为 `setBounds` 触发的冗余事件加的，见 [electron#49464](https://github.com/electron/electron/pull/49464)）。
那需要再打一份内核补丁并整批回归（现有 5 份补丁已进二进制，见
[内核记录](../kernel/README.md)），成本远高于应用层兜底，且应用层兜底对**所有** Electron
版本都成立。若将来内核升级时上游把这条去重修得更细，这段兜底会自动退化成"多抓一次
`/favicon.ico`"的无害路径，不需要跟着改。
