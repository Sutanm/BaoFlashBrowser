# 审计复核与修复方案（2026-11-28）

**范围**：`0a533815..3f833ff8`（78 提交 / 214 文件 / +25,529 −1,650）。
**方法**：只读核对。逐条比对审计引用的 `文件:行号` 与实际代码，必要时追到调用方与测试；**本轮未改任何源码**。
**结论**：审计成立。审计正文与「已读取文件」里引用的每一处 `文件:行号`（含 `capability-service.md`、`docs/kernel/README.md`、`runtime-manifest.json`、`session-restore.test.cjs` 等文档与测试引用）都逐一核对过，**全部命中**，无一处错位或描述与代码不符。其中 1 条（favicon 缓存键）方向对但用户可见症状需要修正，1 条（原生菜单「不进能力层」）给出的理由本身就是错的。另外发现 **7 处审计未覆盖的缺陷**（见 §3），其中 1 处与 P1「实时拖出」同源、会放大其后果。

工作区状态：`git status` 干净，HEAD = `3f833ff`，与审计范围末端一致，因此以下结论对应审计时的代码。

---

## 1. 判定总表

| # | 审计项 | 判定 | 我的定级 | 一句话 |
| --- | --- | --- | --- | --- |
| P1-1 | 公开包带入旧内核备份 | **确认** | P1 | 机制确认且已被产物直接证明：`win-unpacked/README.md` 就是 `.runtime/win-x64/README.md` 被整目录搬进去的 |
| P1-2 | DevTools 延迟摘挂覆盖当前标签/窗口 | **确认** | P1 | 回调只查 `live()`，不查 active / owner / mounted / 前台；跨窗口移交后 `binding` 不变，`live()` 仍为真 |
| P1-3 | 实时拖出失败路径丢 detached tab | **确认** | P1 | 缺 `tearOffTab` 已有的三分支回滚；且「回滚」本身在部分成功时会产生僵尸标签（见 §3-A） |
| P1-4 | 全局 dragFollow 未绑定源窗口/手势 | **确认** | P1 | 模块级单例，move/drop/cancel 完全不校验 `source` 与 `id`；窗口关闭不清理 |
| P1-5 | 收藏编辑非事务 | **确认** | P1（最低） | 三条 SQL 各自提交，URL 类型不匹配时前两条已落盘 |
| P1-6 | 恢复气泡被普通 overlay 自动关闭 | **确认** | P1 | `showOverlay` 对任何非 bubble 都 `answerBubble(false)`，而 toast/notice 是 watcher 程序化触发的 |
| P2-1 | 休眠异步探测后复核不全 | **确认** | P2（建议并入 P1 波次） | 缺租约 / 固定 / 设置 / 引擎切换 / owner / 代际 六项 |
| P2-2 | favicon 三问题 | **确认（症状需修正）** | P2 | 大小检查在 `arrayBuffer()` 之后 ✓；只校验 origin 不校验代际 ✓；缓存键域不一致 ✓（但「首次不显示」的实际成因是占位符永久毒化，见 §2.8） |
| P2-3 | 书签 HTML 导入健壮性 | **确认** | P2 | 越界码点抛 `RangeError` 使**整批**导入失败；连续 `<H3>` 静默丢文件夹 |
| P2-4 | 单实例无 URL 语义 | **确认** | P2 | 默认参数在实参 `undefined` 时求值，二次启动复用首实例 `process.argv` |
| P2-5 | 原生 tab menu 绕过 capability | **确认** | P2 | 文档写「纯外壳交互，不改变浏览器状态」，但回调里有 reload/close/pin/mute/keep-awake |
| P2-6 | 往返门禁未绑定本次打包输入 | **确认** | P2 | 四项子问题全部成立；「覆盖已有归档」实为**删除**（更严重，见 §3-C） |
| P2-7 | 运行时 manifest 二次导出 | **确认** | P2 | 首次导入后 `RUNTIME-MANIFEST.json` 落到 runtime 目录，二次导出把它写进 `files` 再覆盖 → 下次导入必失败 |
| P2-8 | 内核/DevTools 发布验证不完整 | **确认** | P2 | EXE 哈希与 pin 一致（已实测）；manifest 缺 0009；0010 一并绕过 RTL-left；无白边像素门禁 |
| 补充 | 子 frame in-page 导航推进主文档代际 | **确认** | P2 | `did-navigate-in-page` 未读 `isMainFrame`；`did-start-navigation` 已经带了该判断，两者不一致 |

---

## 2. 逐条核对

### 2.1 P1-1 公开包带入旧内核备份

**机制确认（三层都成立）**

1. `electron-builder.config.cjs:31-36` 的 `electronDist()` 返回 `dirname(ELECTRON_EXEC_PATH)`；
2. electron-builder 把该目录**整份**作为内核 dist 复制进 `win-unpacked/`；
3. `runtime-export.cjs:37-54` 的 `walk()` 同样遍历整目录，`cpSync`（`:58-64`）也是整目录。

**产物级直接证据**（比重新打包更硬）：`app/dist/win-preview/win-unpacked/README.md`（2,980 B）与 `.runtime/win-x64/README.md` 大小完全相同——这是运行时目录里一个与内核无关的文档文件，被原样搬进了发行目录。同目录下所有 `*.dll` / `*.pak` / `*.dat` 与 `.runtime/win-x64` 一一对应。既然连 README 都进来了，今天打出来的包就一定会带入：

```
.runtime/win-x64/electron.exe.bak            232,041,472 B  0A7C92A9…
.runtime/win-x64/electron.exe.before-0010    232,042,496 B  D080B89E…
.runtime/win-x64/electron.exe                232,042,496 B  4644E874…  ← 清单 pin，实测一致
```

三者体积关系与审计描述一致（`before-0010` 与当前同体积、哈希不同）。备份件的存在本身是开发流程的正常产物（`docs/reports/2026-11-28-devtools-handoff.md:29` 记录了「exe 被占用不能覆盖，要先改名」），问题只在**打包与归档没有文件白名单**。

**目前所有门禁都看不见它**

| 门禁 | 查什么 | 为什么漏 |
| --- | --- | --- |
| `pack-win.cjs:58-103` `verifyProvenance()` | 清单里**声明过的** 5 个文件哈希 | 不枚举目录，多出来的文件天然不在清单里 |
| `pack-win.cjs:160-212` 产物自检 | EXE 体积 / 插件份数 / 许可文件 | 都是「点名检查」 |
| `runtime-check.cjs:18-62` | 同上 | 无「多余文件」断言 |

所以这是**结构性问题**，不是漏掉一个文件名：再加一条 `exclude: 'electron.exe.bak'` 只会把 `.before-0011` 留给下一轮。

**影响定级**：公开包多带 2 个约 221 MB 的内核二进制，其中 `.bak` 是**未打补丁的旧内核**（体积与当前差 1 KB，哈希完全不同）。它不构成 Adobe DLL 泄漏（`pack-win.cjs:185-202` 对 `pepflashplayer64.dll` 有删除 + 清零断言），但构成：(a) 许可/来源说明与包内容不符（`NOTICE.md`、`manifest.json` 都只声明了一个内核）；(b) 包体积翻倍；(c) 用户可运行的未审计二进制随包分发。

### 2.2 P1-2 DevTools 延迟摘挂

`browser-window.ts:1458-1489` 的 150 ms 回调里，守卫只有：

```ts
if (!live() || contents.isDestroyed() || window.isDestroyed()) return   // :1463
const bounds = pageBounds(tab)                                          // :1464
```

而 `live()`（`:1430`）= `tab.view === view && bindingOf(tab) === binding && !contents.isDestroyed()`。

实测缺口（全部确认）：

| 应该检查 | 现状 | 后果 |
| --- | --- | --- |
| `tab === active` | 无 | 150 ms 内切标签，旧视图被 `addChildView` 回本窗口（`:1475`）并 `setBounds` 成当前活动标签的矩形 |
| `tab.host === controller` | 无 | 跨窗口移交后 `migrate()`（`tab-registry.ts:189-198`）**不动 binding**，`live()` 仍为真 → 已迁移的页面被抢回旧窗口 |
| `window.contentView.children.includes(view)` | 只用于决定是否 `removeChildView`（`:1472`），`addChildView` 无条件执行 | 同一视图重复挂到错误层级 |
| `overlays.setActivePage(contents)`（`:1477`） | 无条件 | 旧窗口的浮层输入目标指向已被别的窗口持有的 WebContents |
| `window.isFocused()` | 无 | `:1478-1482` 无条件 `focus()`，违反 `:1989-1998` 的「后台窗口永不抢前台」合同 |
| 窗口 `closed` 时清 `refreshTimer` | 无 | 定时器持有闭包引用到最后才落空（无功能后果，见 §3-H） |

结论：页面 / 标签栏 / 输入路由的错配是可复现的，不是理论风险。审计的「切标签后 150 ms 内」确实只有一个 150 ms 的窗口，但**跨窗口移交那条不限时间窗**：`bind()` 的监听器挂在 WebContents 上、跟着标签走，而 `detachTab`/`adoptTab`（`:2983-3035`）**不会重新 bind**，所以移交之后这个标签的 `devtools-opened`/`devtools-closed` 仍然只有**旧窗口**的闭包在听。也就是说移交后的**任意时刻**打开/关闭 DevTools，都会把页面抢回旧窗口（只要旧窗口还活着——拖出最后一个标签时旧窗口会关掉，被 `window.isDestroyed()` 挡住）。

同一根因还有一个反向后果：移交给新窗口后，新窗口从未绑定过这个视图，所以「白边自愈」这段逻辑对拖出标签**永远不生效**。修 F2 的守卫之后这一点会变成显式的「不生效」，所以必须同时把这段逻辑跟着标签搬走（见 F2 末尾）。

### 2.3 P1-3 实时拖出失败路径

`browser-window.ts:4598-4606`：

```ts
} catch (error) {
  dragFollowStarting = false
  dragFollowPending = undefined
  dragFollowPendingMove = undefined
  // 建窗失败：标签已经摘下来了，必须还回去，否则直接丢。
  if (source.isAlive()) source.adoptTab(detached.tab, detached.index)   // ← 源窗口已死则整段跳过
  console.error('拖动期建跟随窗口失败，标签已退回原窗口。', error)
  return fail('tearoff-failed')
}
```

同一文件里 `tearOffTab`（`:4354-4380`）已经有正确的三分支：源窗口已死 → `discardDetachedTab()`；休眠态 → `wake:false` 回挂；页面已失效 → `discardDetachedTab()`。`runDragFollow` 只抄了「回挂」一支。

源窗口在建窗期间消失的现实路径：用户在几百毫秒内用任务栏/Alt+F4 关掉源窗口，或源窗口渲染进程崩溃连带窗口关闭。此时 `detached.tab` 只剩局部变量引用 → 标签、WebContents、租约（`activityLeases.releaseTab` 没跑）、账本条目（`tabRegistry.close` 没跑）全部泄漏，用户看到的是「拖出去，标签没了」。

这与审计的判断一致，且明确是 `07ae383` 引入实时拖出时的回归。

**（审计未提）** 这个 catch 还有第二个问题：`follow` 在 `:4561-4572` 创建，`:4574` `setTopmost` 与 `:4579` `moveTo` 都在 try 里。`moveTo` → `setBounds`，窗口若在毫秒级窗口期内被销毁会抛 `Object has been destroyed`。那时 `follow` 已经建好、标签**已经 adopt 到跟随窗口**，catch 却按「建窗失败」回挂 → 同一标签同时属于两个控制器。见 §3-A。

### 2.4 P1-4 全局 dragFollow

`browser-window.ts:4437-4455` 是模块级可变状态：

```ts
let dragFollow: DragFollowSession | undefined
let dragFollowStarting = false
let dragFollowPending: TabDropZone | 'cancel' | undefined
let dragFollowPendingMove: { screenX: number; screenY: number } | undefined
```

`DragFollowSession`（`:4404-4421`）里**有** `source` 与 `tabId`，但消费端 `runDragFollow`（`:4609-4635`）：

```ts
const session = dragFollow            // ← 不看入参 source
if (!session) { … pending … return reply() }
if (command.phase === 'move') {
  session.follow.moveTo(command.screenX - session.offsetX, command.screenY - session.offsetY)
  return reply()
}
finishDragFollow(command.phase === 'cancel' ? 'cancel' : undefined, command.zone)
```

既没比 `session.source === source`，也没比 `session.tabId === command.id`。所有窗口的 `run()` 都调同一个全局函数（`:3340`、`:3458`、`:3465`、`:3473`），所以：

- 窗口 B 的 `drag-move` 会移动窗口 A 的跟随窗口；
- 窗口 B 的 `drag-cancel` 会结束 A 的会话并把标签回挂到 **A**；
- 同一标签的第二次手势会被 `:4539` 的 `if (dragFollow || dragFollowStarting)` 直接拒绝，返回 `invalid-command`。

源窗口销毁时不清理（`window.on('closed')`，`:4085-4113`，只处理 `tabs` 与 `sessionWindows`），渲染端 `onBeforeUnmount`（`App.vue:1291-1296`）只 `removeEventListener`，不发 `drag-cancel`。于是：

1. 跟随窗口（`setTopmost(true)`，`:4574`）留在桌面上且**始终置顶**；
2. `dragFollow` 永久非空 → 之后所有合法拖出都被拒；
3. 其他窗口的事件仍能操作这个僵尸会话。

### 2.5 P1-5 收藏编辑非事务

`storage.ts:117-140`：

```ts
if (changes.parentId !== undefined) { moveBookmark(...); store.bookmarks = readBookmarks(...) }
if (changes.title !== undefined)    { store.bookmarks = renameBookmark(...) }
if (changes.url !== undefined)      { store.bookmarks = updateBookmarkUrl(...) }
```

`db/store.ts` 里只有 `moveBookmark`（`:622-634`）自带事务，`renameBookmark`（`:585-591`）与 `updateBookmarkUrl`（`:599-607`）都是单条 UPDATE 自动提交。`updateBookmarkUrl` 在 `:602-604` 会因 `kind !== 'url'` 抛 `BOOKMARK_URL`。

完整编辑器一次提交 `title + url + parentId`（`browser-window.ts:3561-3577` → `updateBookmarkData`），所以「把文件夹当网址改」这类操作会：移动成功 → 改名成功 → URL 失败 → catch 里 `readBookmarks` 回读 → 返回 `false` → 界面提示 `bookmark-save-failed`，**而库里的名字和位置已经改了**。

审计建议（先整体校验、再单事务）是对的。补充：错误码也需要区分，现在 `BOOKMARK_URL` / `BOOKMARK_PLACEMENT` / `BOOKMARK_TITLE` 全部塌缩成 `bookmark-save-failed`，用户拿不到「地址与节点类型不匹配」这类可行动信息。

### 2.6 P1-6 恢复气泡被普通浮层关闭

`shell-overlays.ts:488-507`：

```ts
// 气泡被别的浮层顶掉 = 用户明确去干别的了。
if (flyout?.kind === 'bubble' && kind !== 'bubble') answerBubble(false)   // :495
```

`answerBubble(false)` → `onBubbleAnswer(false)`（`:193`）→ `browser-window.ts:679`：

```ts
(restore) => { if (restore) restoreCrashSession(); else dismissCrashSession() }
```

`dismissCrashSession()`（`:1737-1745`）做三件事：丢弃 `crashSession`、`releaseSessionHold()`（解除写盘保护）、重绘。也就是**永久丢掉崩溃会话**。

而「非 bubble 浮层」里有两类是程序化触发的：

- `App.vue:652` `watch(message, …) → showToast()`（外壳消息）；
- `App.vue:654-659` `watch(() => active.value?.notice, …) → showToast()`（标签 notice，例如引擎切换降级、设置保存失败）。

它们与用户是否想回答恢复提示无关。给单视图叠加层设计（`flyout` 同时只存一个 kind），一条 toast 就能把气泡连带会话顶掉。

测试只覆盖了用户点齿轮那条路径（`session-restore.test.cjs:336-378`），确实不能证明自动 toast/notice 不触发清理。

### 2.7 P2-1 休眠异步探测

`browser-window.ts:2166-2169` 异步探测后的复核只有：

```ts
if (closing || tab.view?.webContents !== contents || tab === active) continue
if (contents.isDestroyed() || contents.isLoading()) continue
discardTab(tab)
```

探测前（`:2130-2158`）检查了：`tab.internal`、`tab.pinned`、`settings.tabDiscard !== 'never'`、`activityLeases.blocksDiscard`、`isCrashed`、`tab.engineSwitch`、`isLoading`、`isCurrentlyAudible`、`isWebAddress`、TTL。探测**后**这十项只剩三项被复核。

`flashContentOf` 是跨帧 `executeJavaScript`（`capabilityWorld` 的注释 `:3260-3263` 记录了它的延迟代价），等待期间足够发生：租约被授予（下载/播放）、用户固定标签、用户把 `tab.discard` 改成 never、发起引擎切换、标签被拖到别的窗口。这些都会让「探测前合格」在「探测后不合格」，而当前代码仍会 `discardTab()`。

对 Flash 浏览器来说，错误休眠 = 游戏进度丢失，`docs/adr/0004-*` 把这条列为最高优先级的硬门禁。定级 P2 可以接受（窗口窄），但**建议与 P1 同批修**，因为修法很便宜：把判据提成纯函数，提交前再跑一遍。

### 2.8 P2-2 favicon

**(a) 先读完再查大小** —— 确认。`browser-window.ts:1298-1301`：

```ts
const response = await pageSession.fetch(url, { signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS) })
if (!response.ok) return undefined
const bytes = Buffer.from(await response.arrayBuffer())     // ← 已经全量进内存
if (bytes.byteLength === 0 || bytes.byteLength > FAVICON_MAX_BYTES) return undefined   // 64 KiB
```

没有 `content-length` 预检，也没有流式截断。异常站点返回超大 `favicon.ico` 时会被完整读入（或直到 5 s 超时中断）才丢弃——上限 64 KiB 只约束了「接受」，没约束「读取」。

**(b) 异步结果只校验 origin** —— 确认。`:1349-1359`：await 之后只比较「当前 `getURL()` 的 origin」与请求时的 origin。同源但不同文档（`/game1` → `/game2`，SPA 或普通导航都算）时，旧文档的图标会写到新页面上。`did-navigate` 在 `:1574` 清 `tab.favicon` 了，但清完之后才到的 `applyFavicon` 会重新写回。

**(c) 缓存键域不一致** —— 方向确认，**但审计给的症状要修正**。

实际有两张表：`faviconCache`（key = 图标 URL，`:1332/1391`）与 `originFavicons`（key = origin，`:1348/1395`），渲染层只读后者（`App.vue:357`、`BookmarksPanel.vue:40`、`FavoritesPage.vue:82`、`BookmarkFolderMenu.vue:52`）。

审计说的「冷请求按 icon URL 缓存 → 首次不显示」并不准确：`ensureBookmarkFavicon` 在成功时**同时**写两张表（`:1394-1395`），所以首次是能显示的。真正会「首次不显示」的是这条路径：

```ts
if (!origin || origin === 'null' || originFavicons.has(origin)) return   // :1378
originFavicons.set(origin, undefined)                                    // :1381  占位
…
const dataUrl = await fetchFavicon(iconUrl)
if (!dataUrl) return                                                     // :1393  失败即返回
```

一次瞬时失败（超时/网络抖动）后，`originFavicons` 里留下的是**永久 `undefined` 占位**，`:1378` 的 `has()` 之后永远为真 → 该站点的图标再也不会重试，直到进程重启。`faviconCache` 同理（`:1343` 占位、`:1345` 失败直接 return）。这是「失败也缓存」设计（`:1319`）的实现缺陷：它把「确定没有图标」和「这次没抓到」混为一谈。

同一批还有一个次要问题：`applyFavicon` 命中在飞占位符时（`:1333-1339`）直接 return，不会在真正的请求完成后回填 `tab.favicon`。两个同站点标签里，后触发的那一个要等**下一次** `page-favicon-updated` 才可能拿到图标。

### 2.9 P2-3 书签导入

**(a) 码点越界** —— 确认。`shared/bookmark-import.ts:86-94`：

```ts
const code = Number.parseInt(entity.slice(2), 16)
return Number.isFinite(code) ? String.fromCodePoint(code) : whole
```

`&#x110000;` → `fromCodePoint(0x110000)` 抛 `RangeError`；`&#9999999;` 同理；`&#xD800;` 不抛但产出孤立代理项。调用方 `storage.importBookmarksData`（`:202-207`）捕获后返回 `unreadable`，所以**一条畸形实体让整批几百条收藏全部导入失败**。是批量失败/体验问题，不是 IPC 未处理异常——审计的定级是准确的。

**(b) 连续 `<H3>` 覆盖** —— 确认。`:193-199`：

```ts
if (folder) {
  pending = { node: {…}, toolbar: folder.toolbar }   // ← 不落地上一个 pending
  continue
}
```

`land pending` 只发生在遇到 `<DL>`（`:213-225`）或文件结束（`:241-247`）。`<H3>A</H3>` 紧跟 `<H3>B</H3>`（Chromium 导出里不会出现，但截断/手工编辑/别家导出器会出现）时，A 被静默覆盖——**丢文件夹且不计入 `skipped`**，用户没有任何提示。

### 2.10 P2-4 单实例无 URL

`index.ts:81-89`：

```ts
function initialAddress(argv: readonly string[] = process.argv): string | undefined { … }
async function openShellWindow(
  session?,
  address: string | undefined = initialAddress()      // ← 实参传 undefined 时仍会求值
): Promise<void> { … }
```

`index.ts:155-160`：

```ts
const address = initialAddress(argv)                  // 二次启动没有 URL → undefined
void started.then(() => openShellWindow(undefined, address))   // ← 落进默认参数
```

于是二次启动（无 URL）拿到的是**首实例**的 `process.argv` 地址，新窗口直接打开上次启动时带的网址，而不是空白新标签页。同一根因还影响 `bao-next:open-window`（`:179-181`）与 `activate`（`:183-187`）：它们无参调用，也会沿用首实例的地址。

### 2.11 P2-5 能力契约未覆盖原生菜单

`browser-window.ts:2683-2712` 的 `Menu.buildFromTemplate` 回调全是对闭包函数的直连：

```ts
{ label: '重新加载', click: () => reloadTab(tab) },
{ label: '复制标签页', click: () => duplicateTab(tab) },
{ label: tab.pinned ? '取消固定标签页' : '固定标签页', click: () => setPinned(tab, !tab.pinned) },
{ label: muted ? '取消静音' : '静音标签页', click: () => toggleMuted(tab) },
{ label: keptAwake(tab) ? … , click: () => setKeepAwake(tab, !keptAwake(tab)) },
{ label: '关闭标签页', click: () => closeTab(tab) },
```

同一个动作从外壳走 `runCapability`（`:3409-3429` 的 `duplicate`/`pin`/`mute`、`:3430-3439` 的 `keep-awake`、`:3398-3408` 的 `close`），从原生菜单则完全绕过 `validateCapabilityCall` 与 `capabilityCalls.append`。

`:3415` 的注释「右键菜单只是外壳交互（不改变浏览器状态），不进能力层」以及 `docs/reports/2026-11-26-capability-service.md:103` 的「不进能力层的两个：`tab-menu`（纯外壳交互）」是**事实错误**：`tab-menu` 只是「弹出菜单」这一下，菜单项回调改的是标签状态。所以「策略覆盖 + 审计日志只对部分用户路径有效」成立。

顺带：`reload` 在 `POLICIES` 里有（`capability-contract.ts:104` `'tab.reload'`），分发也有（`browser-window.ts:3317`），只是原生菜单没走。

### 2.12 P2-6 往返门禁未绑定输入

`pack-win.cjs:17-26` 在 `:54` 解析 `PROFILE` **之前**无条件跑 `runtime-roundtrip.cjs`，四项子问题逐一确认：

| 子问题 | 证据 |
| --- | --- |
| 不验证 `ELECTRON_EXEC_PATH` 的实际运行时 | `runtime-roundtrip.cjs:19-23` 硬编码 `.runtime/win-x64`；而 `pack-win.cjs:64-65` 的来源校验是认 env 的——两套输入不一致 |
| BYOP-only 环境提前失败 | `runtime-roundtrip.cjs:27` 默认跑 `['internal','byop']`；`internal` 要求 `pepflashplayer64.dll`（`runtime-export.cjs:24-28` 直接 exit 1） |
| 目录不存在时静默成功 | `runtime-roundtrip.cjs:20-23` → `process.exit(0)`，而 `pack-win.cjs:138-141` 稍后才因缺 EXE 失败——门禁本身**从未生效**过也不会报错 |
| 固定 tag 路径 | `runtime-roundtrip.cjs:38` `dist/runtime-win-x64-<tag>-<profile>.zip` |

第 4 项审计写的是「可能覆盖已有归档」。实际更严重：`runtime-roundtrip.cjs:61` 的 `finally` 里 `rmSync(zip, { force: true })` 会**删掉**开发者事先导出的同名归档；`runtime-export.cjs:83` 在写入前也 `rmSync` 一次。见 §3-C。

### 2.13 P2-7 manifest 二次导出

`runtime-export.cjs:39-54` 遍历整个 runtime 目录生成 `files`，`:78` 再写 `RUNTIME-MANIFEST.json`。首次导入把该文件装进 `.runtime/win-x64`（`runtime-import.cjs:129-144` 是整目录 `renameSync`），于是**第二次**导出：

1. `walk()` 把 `RUNTIME-MANIFEST.json` 按**旧内容**算出哈希写进 `files`；
2. `:78` 用新内容覆盖该文件；
3. 导入侧 `runtime-import.cjs:109` 把它从 `actualFiles` 里排除，但 `:119-121` 仍会拿 `declared` 的每一项去比 `actualSet`：

```ts
for (const rel of Object.keys(declared)) {
  if (!actualSet.has(rel)) problems.push(`包内清单声明了不存在的文件：${rel}`)
}
```

→ `RUNTIME-MANIFEST.json` 必然命中 → 「包内清单声明了不存在的文件」→ 装不回来。

现有往返测试只做 `export → import`（`runtime-roundtrip.cjs:43-45`），导出源始终是**没被导入污染**的目录，所以永远测不出来。审计覆盖度判断准确。

### 2.14 P2-8 内核 / DevTools 发布验证

**(a) 入口 EXE 哈希与 pin 一致** —— 实测确认：`.runtime/win-x64/electron.exe` = `4644E874A2E03E0A354A422A1A3E515E1ED2E2D0AC1BBAFD83F1373A0D387257`，与 `runtime-manifest.json:29`、`docs/kernel/README.md:113` 一致。

**(b) manifest 未完整记录 0009** —— 确认。`runtime-manifest.json:7-16` 的 `patches` 列了 0001/0002/0003/0004/0006/0007/0008/0010，缺 `0009-ppapi-flash-font-pipeline.patch`。而 `docs/reports/2026-11-27-flash-font-rendering.md:157-162` 明确写了 0009 是 `git apply` 到 `D:\electron-build-142\cr\src` 后增量编译的，0010 又是在**同一棵树**上增量编译（`docs/kernel/README.md:114`「只增量编译了 `inspectable_web_contents.obj` + 链接」）。所以交付的 `electron.exe` 极可能**包含 0009 但没有记录**——清单对二进制的哈希是诚实的，对「这个二进制由哪些补丁构成」不诚实。这直接破坏内核可复现性。

（顺带核对：`0005-51900-render-process-gone-ordering.patch` 不在 `patches` 里是**正确的**——`docs/kernel/README.md:172` 标注「未采用」。这条不要误改。）

**(c) 0010 绕过 RTL 左侧保护** —— 确认。patch 只加了一个开关，条件包住了整段：

```cc
- if (win && win->IsWindowControlsOverlayEnabled()) {
+ if (win && win->IsWindowControlsOverlayEnabled() && !allow_right_dock) {
    if (IsAppRTL() && dock_state_ == "left") { dock_state_ = "undocked"; }
    else if (dock_state_ == "right") { dock_state_ = "undocked"; }
```

开关在 `index.ts:46` 无条件追加，所以 RTL 下 `left` 的 `undocked` 保护也被跳过。`docs/kernel/README.md:117` 写「`left → undocked` 只在 RTL 下生效，行为不变」——前半句对，**后半句错**：行为变了，只是这个应用界面是 zh-CN（LTR）所以跑不出来。

**(d) 无白边像素门禁** —— 确认。`tab-ops.test.cjs` 里 4 条 DevTools 用例只断言「开着/关着」和「视口宽高变化」（`:344-346`、`:396-400`），没有任何 `capturePage()` 判据。白边的可量化判据（「上区内容右边界」）已经在 `docs/reports/2026-11-28-devtools-handoff.md:45-50` 定义好了，但只存在于探针脚本里，没进 CI 门禁。

### 2.15 补充项：子 frame in-page 导航推进主文档代际

`browser-window.ts:1580-1584`：

```ts
contents.on('did-navigate-in-page', () => {
  if (!live()) return
  advanceNavigation(tab)
  tab.host?.notify(tab)
})
```

对照 `:1547-1551` 的 `did-start-navigation`——那里**有** `details.isMainFrame` 判断，并且注释明确说明「任何主帧导航（含重定向、fragment、pushState）都推进版本」。两者不一致：`did-navigate-in-page` 的第 3 个参数 `isMainFrame` 被丢掉了。

后果确认路径：`switchEngine` 在 `:2288` 记 `navVersion`，`:2299-2300` 用 `navigationOf(tab) === navVersion` 判「旧页是否被用户改过」。准备期（最长 15 s，`:2290`）内任何 iframe 的 hash/anchor 导航都会让这个比较失败 → `:2301-2307` 取消切换并打印「准备期间旧页发生了导航」。广告位、播放器、第三方统计脚本在自己 frame 里做 `location.hash` / `history.pushState` 极其常见。

这是**失败安全**的方向（取消而不是覆盖用户页面），所以定 P2 合理；但它把「切换引擎偶发失败」变成了系统性噪声，且任何以 navigation generation 做异步栅栏的代码（favicon、将来的 A2/A3 短引用）都会同样误判。

补充一个审计没提的细节：主帧 in-page 导航会**推进两次**（`did-start-navigation` 一次 + `did-navigate-in-page` 一次）。不影响正确性，但让「代际差 1」不再等于「一次导航」，调试时容易误读。

---

## 3. 审计未覆盖的附加缺陷

只列已核实、且会影响修复方案设计的。

### A. 实时拖出「部分成功」会产生双属主僵尸标签（与 P1-3 同源）

`browser-window.ts:4560-4606` 的 try 里，`follow = await createBrowserWindow({adopt: detached.tab, …})` 一旦返回，标签就已经 `adoptTab` 到跟随窗口（`:4137`）。之后的 `follow.setTopmost(true)`（`:4574`）与 `follow.moveTo(...)`（`:4579`，→ `setBounds`，无 `isDestroyed` 守卫，`:3180-3183`）仍可能抛（跟随窗口在毫秒级窗口期内被用户关掉/销毁）。此时 catch 执行：

```ts
if (source.isAlive()) source.adoptTab(detached.tab, detached.index)
```

于是：跟随窗口的 `closed` 处理已经 `tabRegistry.close(tab.id)`、`tab.host = undefined`、`contents.close()`，源窗口又把同一个 `Tab` 塞回 `tabs` → 源窗口的标签栏出现一个「账本已注销、视图已关闭」的僵尸标签。

**修法要求**：catch 必须区分「建窗失败」与「建窗成功但收尾失败」，后者应 `stopDragFollow()` + 把 follow 当落点留下（或走 `discardDetachedTab`），绝不能回挂。

### B. `updateBookmarkData` 的 catch 自己会抛

`storage.ts:135-139`：

```ts
} catch (error) {
  console.error('[storage] 收藏更新失败。', error)
  store.bookmarks = readBookmarks(store.db)   // ← 这里再抛就逃出函数
  return false
}
```

`readBookmarks` 走 SQLite，库被关闭/损坏时会抛。异常会冒到 `runCapability` 之外的命令处理链，`run()` 没有 try/catch，最终变成 IPC 的未处理拒绝。修 P1-5 时顺手把回读也包进去。

### C. 往返门禁会删掉开发者已有的归档

`runtime-roundtrip.cjs:38` 把归档路径写死为 `dist/runtime-win-x64-<tag>-<profile>.zip`，`:61` 的 `finally` 再 `rmSync(zip, { force: true })`；`runtime-export.cjs:83` 在压缩前也 `rmSync` 一次。

所以只要 `.runtime/win-x64` 存在（正常开发机都有），跑一次 `npm run pack:win` 就会：先删掉开发者之前手工 `npm run runtime:export` 导出的**同名**归档 → 重新生成一份 → 在 `finally` 里再删掉。净效果是**原有归档消失**，而不是审计说的「被覆盖」。这是发布门禁的副作用破坏了开发者数据，定级仍然 P2，但修法必须是「用临时目录」，而不是「换个文件名」。

### D. favicon 占位符永久毒化站点

见 §2.8(c)。`originFavicons` / `faviconCache` 用 `undefined` 当「在飞」标记，失败后不清除 → 一次抖动永久生效。

### E. `runtime-check.cjs` 缺「多余文件」断言

这是 P1-1 本可以被挡住的地方：`runtime-check.cjs:37-62` 只遍历清单声明过的文件。加一条「runtime 目录里出现清单未声明的文件就报错」即可在开发机上当场发现 `.bak`。

### F. 窗口关闭不清 DevTools 刷新定时器

`refreshPageSurface` 的 `refreshTimer`（`:1458`）是 `bind()` 闭包内的局部变量，`window.on('closed')`（`:4085-4113`）没有清它。150 ms 后回调因 `window.isDestroyed()` 早退，无功能后果，但会让「closed 之后还在跑闭包」多一条噪声路径，修 P1-2 时一并清掉更干净。

### G. 主帧 in-page 导航双重推进代际

见 §2.15 末段。

---

## 4. 修复方案

按「先止血、再正确、最后门禁」分三波。每条给：根因 → 改法 → 落点 → 验证 → 风险。

### 波次 0：发布阻断项（P1，共 6 条 + 签名门禁）

#### F1. runtime / 打包改「干净 staging + 版本化白名单」（对应 P1-1）

**不要**继续加排除文件名。做一份**单一事实源**的白名单，让打包、归档、自检三条路共用。

1. 新增 `app/scripts/runtime-layout.json`（入库）：
   ```json
   {
     "comment": "自编译内核 dist 的文件白名单。只允许列在这里的文件进入产物/归档；新增内核文件必须显式加进来并说明来源。",
     "files": ["electron.exe", "ffmpeg.dll", "libEGL.dll", …],
     "dirs": ["locales", "resources", "angledata", "hyphen-data"],
     "profileExclude": { "public": ["pepflashplayer64.dll"] },
     "never": ["*.bak", "*.before-*", "RUNTIME-MANIFEST.json", "README.md"]
   }
   ```
2. 新增 `app/scripts/runtime-layout.cjs`：解析上面的 JSON，导出 `filesFor(profile)` / `assertClean(dir)` / `stageInto(srcDir, destDir, profile)`。`stageInto` 用 `cpSync` 逐项复制白名单文件（`dirs` 递归但同样过 `never` 过滤）。
3. `pack-win.cjs`：在调 electron-builder **之前**先 `stageInto(runtimeDir, stagingDir, PROFILE)`，把 `ELECTRON_EXEC_PATH` 指向 `stagingDir/electron.exe`。这样 electron-builder 复制的目录里物理上只有白名单文件，**产物不需要事后清理**。打包后追加断言：`win-unpacked` 里不存在 `.bak` / `.before-*` / `README.md`（用 `assertClean`）。
   > 顺序陷阱：`verifyProvenance()`（`:58-103`）是读 `process.env.ELECTRON_EXEC_PATH` 来决定校验哪个目录的。staging 路径只能通过 `spawnSync` 的 `env`（`:153`）传，**不要**写回 `process.env`，否则来源校验会去校验 staging 而不是真实输入。
4. `runtime-export.cjs`：`walk()` 改走 `filesFor(mode)`，并按 `scripts/runtime-manifest.json` 逐项校验哈希后才导出（备份件既不在白名单、也过不了哈希）。
5. `runtime-check.cjs`：加「多余文件」检查：`readdir` 出的文件集合减去白名单非空 → 报错并列出，提示「备份件请放到 `.runtime/backup/`」。
6. 开发流程上把备份移出内核目录：`.runtime/backup/electron.exe.before-<tag>`，更新 `docs/kernel/README.md:139-147` 的回退步骤。

**验证**：`npm run runtime:check`；`npm run pack:win:public` 后断言 `win-unpacked` 里没有 `*.bak` / `*.before-*` / 运行时 README，且 `electron.exe` 哈希 = 清单 pin。
**风险**：白名单漏项会让产物缺 DLL（首次同步时用一次「目录 diff」生成初始清单并人工 review）。建议加 `npm run runtime:layout:sync`（只生成不写盘，打印 diff）。

#### F2. DevTools 延迟回调加 active / owner / mounted / focus 守卫（对应 P1-2）

把回调拆成「表面重建」与「焦点恢复」两件事，前者要求归属仍在本窗口且仍是活动标签，后者额外要求窗口在前台。

```ts
const refreshPageSurface = (reason: string): void => {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    // 1) 身份：视图/代际/销毁（保留现有 live()）
    if (!live() || !tabs.includes(tab) || contents.isDestroyed() || window.isDestroyed()) return
    // 2) 归属：跨窗口移交后 tab.host 已指向新窗口
    if (tab.host !== controller) return
    // 3) 活动：切走之后 select() 会负责重新挂载，这里不能代劳
    if (tab !== active) return
    const bounds = pageBounds(tab)
    if (bounds.width <= 0 || bounds.height <= 0) return
    const focusedBefore = window.isFocused() ? webContents.getFocusedWebContents() : undefined
    if (window.contentView.children.includes(view)) window.contentView.removeChildView(view)
    view.setBounds(bounds)
    window.contentView.addChildView(view)
    view.setVisible(!tab.error)
    overlays.setActivePage(contents)
    // 4) 焦点：只在前台窗口内还，且不跨窗口
    if (focusedBefore && !focusedBefore.isDestroyed()) focusedBefore.focus()
    else focusContents(contents)          // 复用既有的「后台窗口不抢前台」闸门
    …
  }, 150)
}
```

并在 `window.on('closed')` 里 `clearTimeout(refreshTimer)`（§3-F）。

**同时必须把这段逻辑跟着标签搬走**（否则守卫一加，拖出标签就再也不会自愈）：把 `refreshPageSurface` 连同 `refreshTimer` 抽成 `bindDevToolsSurface(tab, view)`（或放进一个 WeakMap<WebContents, () => void>），在 `bind()`（`:1426`）与 `adoptTab()`（`:3009`）各调一次；旧闭包在新宿主接管后因 `tab.host !== controller` 自然失效，新闭包立刻接上。`adoptTab` 里加这一句也顺手把「拖出后白边自愈失效」这条既有缺陷一起修了。

**验证**（新增 3 条冒烟，前台）：
- F12 打开后 150 ms 内切标签 → 断言新标签的视图仍挂在窗口、`contentView.children` 里没有旧视图、旧标签切回后仍正常；
- DevTools 开着的标签被拖出到新窗口 → 断言页面留在**新**窗口（`webContents` 宿主 id 变化）、旧窗口 `children` 不含它，且随后在新窗口开关 DevTools **仍会**重挂表面（证明新闭包接上了）；
- 后台窗口（`showInactive`）触发 DevTools 开关 → 断言 `getFocusedWebContents()` 没有跳进该窗口。

**风险**：`tab !== active` 早退后，若某条路径不经过 `select()` 就直接显示视图，会漏一次重排。当前所有显示路径都走 `select()`（`:2182-2200`）或 `adoptTab`（`:3009-3035`），可控。

#### F3. 实时拖出失败路径补三分支 + 区分「部分成功」（对应 P1-3、§3-A）

```ts
let follow: WindowController | undefined
try {
  follow = await createBrowserWindow({ … })
  follow.setTopmost(true)
  …
} catch (error) {
  dragFollowStarting = false
  dragFollowPending = dragFollowPendingMove = undefined
  if (follow) {
    // 建窗成功但收尾失败：标签已经在跟随窗口里，就把它留在那儿（等价于落定）。
    stopDragFollow()
    traceDragFollow(`dispose after adopt tab=${detached.tab.id}`)
    return reply()
  }
  // 建窗失败：与 tearOffTab 同一套三分支
  if (!source.isAlive()) { discardDetachedTab(detached.tab); return fail('tearoff-source-closed') }
  if (detached.tab.discarded && !detached.tab.view) {
    source.adoptTab(detached.tab, detached.index, { wake: false }); return fail('tearoff-failed')
  }
  const contents = detached.tab.view?.webContents
  if (!contents || contents.isDestroyed()) { discardDetachedTab(detached.tab); return fail('tearoff-page-lost') }
  source.adoptTab(detached.tab, detached.index)
  return fail('tearoff-failed')
}
```

**验证**：用既有故障注入（`BAO_TEAROFF_INIT_FAIL`，`:4652-4655`）+ 新增 `BAO_TEAROFF_CLOSE_SOURCE=1`（在 `injectAdoptFault` 里关掉源窗口）覆盖「源窗口已死」分支，断言：`tabRegistry` 里没有该 tabId、`activityLeases` 已释放、跟随窗口不存在、返回 `tearoff-source-closed`。

**风险**：`discardDetachedTab` 会丢页面（与 `tearOffTab` 现状一致），需要在界面上有明确反馈——建议把 `tearoff-source-closed` 映射成一条 toast「源窗口已关闭，标签已关闭」。

#### F4. dragFollow 绑定 (source, tabId)，并补窗口销毁清理（对应 P1-4）

1. `DragFollowSession` 已有 `source`（控制器对象引用）与 `tabId`，直接拿来做身份即可——**不新增通道**。
   > 注意 `WindowController` **没有** `id` 字段（`browser-window.ts:176-215`）；窗口身份是 `shellContentsId`（`:657`），控制器本身按对象引用比较最省事。
   > 想再强一档可以加模块级 `gesture: number` 自增并让渲染层把这次手势的 `drag.id` 透传回来，但那要改 `BrowserCommand` 类型；在当前单指针语义下 `(source, tabId)` 已经足够区分，先用它。
2. `runDragFollow` 在 `move`/`drop`/`cancel` 三个相位统一校验：
   ```ts
   if (session && (session.source !== source || session.tabId !== command.id)) {
     traceDragFollow(`ignored ${command.phase} from foreign window tab=${command.id}`)
     return reply()          // 静默忽略：不改变任何状态
   }
   ```
3. `window.on('closed')` 里加：
   ```ts
   // 源窗口在拖动中消失：跟随窗口留下（Chromium 同语义），但必须摘掉置顶并清会话，
   // 否则一个永远置顶的孤儿窗口 + 永久拒绝后续拖出。
   if (dragFollow?.source === controller) stopDragFollow()
   // 建窗还在飞：记下"源已死"，建好后立刻收尾（会话不落到已销毁的源上）
   if (dragFollowStartingSource === controller) dragFollowAbort = true
   ```
   `stopDragFollow()`（`:4464-4470`）本身就会 `dragFollow = undefined` + `setTopmost(false)`。`dragFollowStartingSource` 在 `:4548` 置位、`:4590`/`:4599` 清空；`dragFollowAbort` 在 `:4581` 装会话处消费：若已置位，则 `stopDragFollow()` 并直接返回（跟随窗口保留标签）。
4. 渲染端 `onBeforeUnmount`（`App.vue:1291-1296`）补一次 `void run({ type: 'drag-cancel', id: drag.id })`（仅当 `drag` 非空）作为双保险——但不能只靠它，主进程侧必须自洽。

**验证**：新增冒烟「拖动中关闭源窗口」——断言跟随窗口仍在、`isAlwaysOnTop()` 为 false、随后第二次拖出能成功（证明会话已释放）。

**风险**：多窗口同时拖动（多指/多显示器）会被拒——当前产品语义就是单会话，可接受。

#### F5. 收藏多字段更新改「预校验 + 单事务」（对应 P1-5、§3-B）

1. `shared/bookmarks.ts` 新增纯函数：
   ```ts
   export function checkBookmarkUpdate(nodes, id, changes):
     { ok: true } | { ok: false; code: 'missing' | 'placement' | 'url-kind' | 'title-empty' }
   ```
   （已在 `checkPlacement` 之上组合，纯逻辑、可穷举测试。）
2. `db/store.ts` 新增 `updateBookmark(db, id, changes)`：
   ```ts
   const nodes = readBookmarks(db)
   const verdict = checkBookmarkUpdate(nodes, id, changes)   // 全部校验先做完
   if (!verdict.ok) throw new DatabaseError(…, CODE)
   db.transaction(() => {
     if (changes.parentId !== undefined) applyMove(db, nodes, id, changes.parentId, MAX)
     if (changes.title !== undefined)    db.run('UPDATE bookmarks SET title = ? WHERE id = ?', changes.title.trim(), id)
     if (changes.url !== undefined)      db.run('UPDATE bookmarks SET url = ? WHERE id = ?', changes.url.trim(), id)
   })
   return readBookmarks(db)
   ```
   把 `moveBookmark` 的体积拆出内部 `applyMove`，`moveBookmark` / `renameBookmark` / `updateBookmarkUrl` 保留为薄包装（现有调用点不动）。
3. `storage.updateBookmarkData` 改为调用 `updateBookmark`，返回带原因的联合 `'ok' | 'placement' | 'invalid-url' | 'invalid-title' | 'unavailable'`；catch 里的 `readBookmarks` 也包 try（§3-B）。
4. `browser-window.ts:3575` 按三态映射到 `browserFailureText`（新增 `bookmark-url-kind` 文案），不再一律 `bookmark-save-failed`。

**验证**：新增 data 测试——「文件夹 + title 改名 + url」一次提交后：名字**未变**、位置**未变**、返回 `invalid-url`；再测「合法三字段」全部生效且只有一次事务。

**风险**：`checkPlacement` 依赖 `nodes` 快照，事务内不重读；当前单进程单连接，没有并发写者，可接受（若将来多进程访问同一库，需要 `BEGIN IMMEDIATE`）。

#### F6. 恢复气泡只允许用户显式关闭（对应 P1-6）

关键区分「用户主动开浮层」与「程序化弹提示」，不是「bubble vs 非 bubble」。

1. `shell-overlays.ts` 的 `showOverlay(kind, bounds, quick, target, origin)` 增 `origin: 'user' | 'programmatic'`：
   - `set-panel`（`:557`）/ `set-quick`（`:567`）→ `'user'`；
   - `set-toast`（`:597`）→ `'programmatic'`（notice 也走这条路，见 `App.vue:652-659`；没有独立的 `set-notice` 命令）；
   - `resize-panel` / `resize-quick` / `resize-bubble` 只改定位、不改 kind，不触发该分支；
   - `set-bubble` 自身不触发该分支。
2. 替换 `:495`：
   ```ts
   if (flyout?.kind === 'bubble' && kind !== 'bubble') {
     if (origin === 'user') { if (answerBubble(false)) return false }   // 用户去干别的了 = 已回答（沿用 Chromium 口径）
     else { pendingToast = { kind, bounds, quick, target }; return false }  // 程序化提示排队，不回答
   }
   ```
   气泡被回答/隐藏后 flush `pendingToast`（只保留最后一条）。
3. 不要动 `close('bubble', false)`（`:642`、`:731`）：投影消失不算回答，这是对的。

**验证**：
- 新增冒烟「恢复气泡在 + 程序化 notice」→ 断言 `sessionPrompt` 仍在、`markSessionExit` 未写 `clean`、重启后仍提示；
- 保留现有「点齿轮 = 忽略」用例（用户主动路径语义不变）；
- 新增「气泡回答后排队的 toast 会显示」。

**风险**：排队期间丢一条错误提示。缓解：`pendingToast` 只保留最后一条并在气泡回答后立刻 flush；气泡超时？（当前没有超时，一直挂着——这也是有意的。）

#### F7. 公网产物签名门禁改为硬失败（发布判定的一部分）

`pack-win.cjs:280-288` 现在只把 `Authenticode=NotSigned` 写进 `releaseBlockers` 并打印。改为：`PROFILE === 'public' && !signature.verified && process.env.BAO_ALLOW_UNSIGNED_PUBLIC !== '1'` → `process.exit(1)`。内部预览包保留现有放行。

**验证**：无证书执行 `npm run pack:win:public` → 非零退出；`BAO_ALLOW_UNSIGNED_PUBLIC=1` → 成功且 `manifest.json.releaseBlockers` 里保留该条。

### 波次 1：正确性（P2，8 条）

#### F8. 休眠探测前后用同一个纯判据（对应 P2-1）

把 `:2130-2158` 的十项判据提成：

```ts
function discardVerdict(tab: Tab, now: number): { ok: boolean; reason?: string; fence?: { binding: number; nav: number } }
```

探测前取 `verdict`（顺便拿 `fence`），`await flashContentOf(...)` 之后**重跑** `discardVerdict`，并额外比对 `fence` 与当前代际。两次都 `ok` 才 `discardTab`。

**验证**：新增单元/集成用例（用 `BAO_DISCARD_TTL_MS=200` + `BAO_DISCARD_SWEEP_MS=100`）：探测期间授予租约 → 断言标签**未**休眠；探测期间固定标签 → 未休眠；探测期间把 `tab.discard` 改成 `never` → 未休眠。

#### F9. favicon：流式限流 + 代际校验 + 键域统一（对应 P2-2、§3-D）

1. `fetchFavicon`：
   ```ts
   const declared = Number(response.headers.get('content-length') ?? '')
   if (Number.isFinite(declared) && declared > FAVICON_MAX_BYTES) return undefined
   const reader = response.body?.getReader()
   // 累积到 MAX+1 即 abort，字节不超过 64 KiB 才进入 sniff
   ```
2. `applyFavicon` 在请求前记 `const nav = navigationOf(tab)`，await 后用 `navigationOf(tab) === nav && tab.host === controller` 替代当前只比 origin（origin 比较可以保留作为第二道）。
3. 缓存：拆成「值表 + 在飞表」：
   ```ts
   const originFavicons = new Map<string, string>()          // 只放成功值
   const originInflight = new Map<string, Promise<string | undefined>>()
   const iconByUrl = new Map<string, string>()
   const iconInflight = new Map<string, Promise<string | undefined>>()
   ```
   失败时只清在飞表、不写值表 → 瞬时失败可重试，且 `originFavicons.has()` 不再被占位符毒化。
4. `applyFavicon` 命中在飞 promise 时 `await` 它再回填 `tab.favicon`（修 §2.8 末段的并发丢图标）。

**验证**：新增冒烟——同源两页（`/a` 有图标、`/b` 无）快速切换 → 断言 `/b` 不显示 `/a` 的图标；站点返回 1 MB `favicon.ico` → 断言进程内存不涨、标签退回通用页形。

#### F10. 书签导入健壮性（对应 P2-3）

1. `decodeEntities`：
   ```ts
   if (!Number.isFinite(code) || code <= 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return whole
   ```
2. 解析器把「落地 pending」提成局部函数，`<H3>` 到来时先 `landPending()`：
   ```ts
   const landPending = (): void => { if (!pending) return; …; pending = undefined }
   ```
   注意 `<DL>` 分支要先检查 `pending` 再 `landPending`——保持「文件里 `<H3>` 紧接 `<DL>`」的正常语义。
3. 单测补：`&#x110000;`、`&#9999999;`、`&#xD800;`、连续 `<H3>A</H3><H3>B</H3><DL>`、`<H3>` 无 `</H3>`、文件在中途截断。

#### F11. 单实例地址语义拆开（对应 P2-4）

```ts
/** 首实例启动时的地址（只从 process.argv 读一次）。 */
function startupAddress(): string | undefined { return firstWebAddress(process.argv) }
/** 从任意 argv 里取第一个 http(s)。**不给默认参数**，避免 undefined 落回启动地址。 */
function firstWebAddress(argv: readonly string[]): string | undefined { … }
async function openShellWindow(session?, address?: string): Promise<void> { … }   // 无默认值
```

调用点：启动 → `openShellWindow(undefined, startupAddress())`（或把 `startupAddress()` 结果接到 `session?: {}` 里）；`second-instance` → `openShellWindow(undefined, firstWebAddress(argv))`；`bao-next:open-window` / `activate` → `openShellWindow()`（= 空白新标签页）。

**验证**：新增冒烟——首实例带 URL 启动 → 二次启动不带 URL → 断言新窗口是 `bao://newtab` 而不是那个 URL。

#### F12. 原生菜单改走 capability dispatch（对应 P2-5）

菜单回调改成不吞错误的异步分发：

```ts
const dispatch = (action: CapabilityActionName, value?: boolean): void => {
  void runCapability({ context: uiContext(), action: { name: action, ...(value === undefined ? {} : { value }) }, target: { tabId: tab.id } })
    .then((result) => { if (!result.ok) overlays.notifyFailure(browserFailureText[result.code] ?? browserFailureText['invalid-command']) })
}
```

`重新加载`/`复制`/`固定`/`静音`/`保持活跃`/`关闭` 全部换成 `dispatch('tab.reload' | 'tab.duplicate' | 'tab.pin' | 'tab.mute' | 'tab.keepAwake' | 'tab.close', …)`；`撤销关闭` 保持直连（不是 capability 动作，没有 target）。

同时修正两处文档措辞：`browser-window.ts:3415` 的注释、`docs/reports/2026-11-26-capability-service.md:103` 的「不进能力层的两个」——`tab-menu` 不进能力层的是**弹菜单**这个动作，菜单项要进。

**验证**：新增冒烟——通过原生菜单关闭/固定标签后，`CapabilityCallLog` 里有对应记录（给 `browser-window` 暴露一个测试用诊断通道即可，`describeState` 已有先例）。

#### F13. 往返门禁绑定实际输入 + 临时归档（对应 P2-6、§3-C）

1. `pack-win.cjs`：把 `:17-26` 挪到 `PROFILE` 解析（`:54`）与 `verifyProvenance()`（`:105`）**之后**，并传参：
   ```ts
   spawnSync(process.execPath, [join(__dirname, 'runtime-roundtrip.cjs'),
     `--profile=${PROFILE}`,
     `--runtime-root=${manifestSource.runtimeDir}`,
     `--require`], …)
   ```
2. `runtime-roundtrip.cjs`：接受上述参数；用 `mkdtempSync` 建临时输出目录，导出物与导入目标都放临时目录，`finally` 只删自己建的目录；`--require` 时目录缺失 `exit 1`（不再 `exit 0`）；`internal` profile 只在 `existsSync(plugin)` 时跑（BYOP-only 环境不该被 internal 卡住），但 `pack:win`（internal）必须跑 internal。
3. `runtime-export.cjs` / `runtime-import.cjs` 增 `--runtime-root=` / `--out=`，默认值保持现状（不影响手工用法）。

**验证**：故意把 `ELECTRON_EXEC_PATH` 指向另一个目录 → 断言门禁校验的是那个目录；删掉 `.runtime/win-x64` → `npm run pack:win` **失败**而不是跳过；确认 `dist/` 里事先放好的归档不被删除。

#### F14. manifest 二次导出（对应 P2-7）

1. `runtime-export.cjs` 的 `walk()` 与 `cpSync` 过滤掉 `RUNTIME-MANIFEST.json`（以及白名单 F1 里的 `never` 项）。
2. `runtime-import.cjs` 防御：若 `declared` 里出现 `RUNTIME-MANIFEST.json` → 直接报错「归档把清单写进了自己的哈希表」。
3. 往返测试加**二次**往返：`export → import(target A) → export(从 A) → import(target B)`，断言两次都通过。

#### F15. 常规门禁：内核 manifest 完整性与白边像素判据（对应 P2-8）

1. `runtime-manifest.json` 补 `docs/kernel/0009-ppapi-flash-font-pipeline.patch`，并新增 `appliedAt` / `treeDiff` 字段记录构建树状态（`git -C <electron tree> rev-parse HEAD` + `git diff --stat` 的摘要），让「这个二进制由哪些补丁构成」可复核。
2. 新增 `scripts/kernel-manifest-check.cjs`：把 `docs/kernel/*.patch`（排除 README 里标注「未采用」的 0005）与 manifest 的 `patches` 做双向差集，任一方向有差异即失败；挂进 `npm run check`。
3. `0010` 补丁拆成两个独立条件（保留 RTL-left 保护）：
   ```cc
   if (win && win->IsWindowControlsOverlayEnabled()) {
     if (IsAppRTL() && dock_state_ == "left" && !allow_left)  { dock_state_ = "undocked"; }
     else if (dock_state_ == "right" && !allow_right)         { dock_state_ = "undocked"; }
   }
   ```
   同时把 `docs/kernel/README.md:117` 的「行为不变」改准确。
4. 新增 `app/tests/smoke/devtools-white-edge.test.cjs`（前台、串行）：固定 1100×760、右侧停靠、一个带横向溢出的 fixture 站点，用 `capturePage()` 量「上区内容右边界」，关闭 DevTools 后 1 s / 4 s 各测一次，低于阈值即失败。在白边真正闭环前，这条用例先按 `skip: '已知未闭环，见 …handoff §3'` 挂起，避免它把 36 项冒烟拖红；但**必须存在**，否则修好了也没人知道。
5. 在白边闭环前，交付默认停靠侧按 `docs/reports/2026-11-28-devtools-handoff.md:78-83` 的方案 1（默认下部）或方案 2（宽度阈值），并写进 `kernel-features.ts` 的注释。

### 波次 2：正确性收尾与测试（对应 F16、F17、§3-G）

#### F16. 子 frame 不推进主文档代际（对应「补充发现」）

```ts
contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
  if (!live()) return
  if (isMainFrame) {
    advanceNavigation(tab)
    tab.host?.notify(tab)
  }
})
```

> 参数顺序核对过：Electron 的 `did-navigate-in-page` 是 `(event, url, isMainFrame, frameProcessId, frameRoutingId)`，第三个就是 `isMainFrame`；同一文件 `:1547` 的 `did-start-navigation` 已经在用 `details.isMainFrame`，两处判据应当一致。

关于「地址栏要不要响应子 frame」：不需要——子 frame 的 hash 变化不改变地址栏显示的文档地址。所以 `notify` 也放进 `isMainFrame` 分支。

可选的清理（单独提交、带回归）：主帧 in-page 已经在 `did-start-navigation` 推进过一次（`:1550`），`did-navigate-in-page` 的重推进是冗余的。删掉它可以让「代际差 1 = 一次导航」成立。**但**这改的是所有 generation 消费者的语义，必须先加一条「SPA pushState 后引擎切换仍能正确取消」的用例再动。

**验证**：新增冒烟——fixture 站点主文档里挂一个每秒 `location.hash` 变化的 iframe，发起引擎切换，断言切换**成功**（不再被误取消）；反向用例：主帧 `pushState` 期间切换 → 仍应取消。

#### F17. 修 `overlay.prewarm` 测试的环境覆盖冲突（审计「失败/风险」项）

`app/tests/smoke/overlay-prewarm-policy.test.cjs:114` 用 `env: { BAO_OVERLAY_PREWARM: 'always' }` 启动，然后在 `:133` 把**设置开关**关掉——而 `overlayPrewarmPolicy()`（`browser-window.ts:276-280`）里 env 优先级高于设置，所以文档永远不会释放。这是测试自相矛盾，不是产品回归，与审计判断一致。

改法（保持两条语义都被覆盖）：
- `:110` 那条用例：**不带** env 启动，先用 `togglePrewarmSwitch` 把设置打开（并用 IPC 读回确认 `overlay.prewarm === 'always'`），再走「关掉 → 释放 → 再打开 → 新文档」；
- 新增一条独立用例：`env: BAO_OVERLAY_PREWARM=always` + 设置保持 `never` → 断言仍然预热（证明强制值语义），并在注释里写明「强制值优先于设置，这是度量用的旁路」。

---

## 5. 发布判定

**同意「当前不建议对外发布」**，但要把阻断项写死成可执行的门禁，而不是清单文字：

| 门禁 | 现状 | 目标 |
| --- | --- | --- |
| 公开包文件白名单 | 无（会带 `.bak`） | `assertClean()` 失败即 `exit 1` |
| 公开包签名 | 只写进 `releaseBlockers` | `!signature.verified` → `exit 1`（可 `BAO_ALLOW_UNSIGNED_PUBLIC=1` 放行内部预览） |
| 运行时往返 | 可能静默跳过、输入可能与打包输入不同 | 绑定 `PROFILE` + 实际 `runtimeDir` + 临时目录，缺失即失败 |
| 二次 export→import | 未测（必失败） | 往返门禁里加第二遍 |
| 内核补丁清单一致性 | 缺 0009 | `kernel-manifest-check` 双向差集 |
| DevTools 白边 | 无像素判据 | 用例存在（可 skip 但不可缺） |
| 单元/数据/隐藏冒烟 | 391/391、data 通过、36 文件 0 失败 | 保持；新增用例进同一套 |

`Authenticode=NotSigned` 是结构性事实：没有证书就签不了。所以「功能 smoke 全绿」不能推出「可发布」。

---

## 6. 建议新增测试汇总

| 用例 | 类型 | 覆盖 |
| --- | --- | --- |
| 产物不含 `*.bak` / `*.before-*` / 运行时 README | 脚本断言（`pack-win` 内） | P1-1 |
| F12 后 150 ms 内切标签：视图不抢回 | 前台冒烟 | P1-2 |
| DevTools 期间拖出标签：页面留在新窗口 | 前台冒烟 | P1-2 |
| 后台窗口开关 DevTools：不抢焦点 | 后台冒烟（`showInactive`） | P1-2 |
| 拖动中关闭源窗口：跟随窗口去置顶、后续拖出可用 | 前台冒烟 + 故障注入 | P1-3 / P1-4 |
| 源窗口已死 + 建窗失败：账本/租约/窗口都干净 | 前台冒烟 + 新故障注入 | P1-3 |
| 收藏「文件夹 + 改名 + 改 URL」：库不变、返回 `invalid-url` | data 测试 | P1-5 |
| 气泡在 + 程序化 notice：会话不丢、重启仍提示 | 前台冒烟（跨重启） | P1-6 |
| 探测期间授予租约 / 固定 / 改设置：标签不休眠 | 冒烟（缩短 TTL） | P2-1 |
| 同源换页：旧图标不写到新页 | 冒烟 | P2-2 |
| 1 MB favicon：不占内存、退回通用页形 | 冒烟 | P2-2 |
| `&#x110000;` / `&#xD800;` / 连续 `<H3>` / 截断文件 | 单元 | P2-3 |
| 二次启动无 URL：新窗口是 `bao://newtab` | 冒烟（两个实例） | P2-4 |
| 原生菜单动作进入 `CapabilityCallLog` | 冒烟 | P2-5 |
| 往返门禁用 `ELECTRON_EXEC_PATH` 目录；缺失即失败 | 脚本测试 | P2-6 |
| `export → import → export → import` | 脚本测试 | P2-7 |
| iframe hash 变化不取消引擎切换 | 前台冒烟 | 补充项 |
| 白边像素判据（先 skip） | 前台冒烟 | P2-8 |

---

## 7. 反面清单（明确不要做）

1. **不要**继续往打包配置里加排除文件名。`.bak` 之后会有 `.before-0011`、`-old`、`copy`。只有白名单是收敛的。
2. **不要**用「产物事后删文件」替代干净 staging。现在 `pack-win.cjs:188` 就是这么剔 Flash 插件的，它让「产物里曾经有这份二进制」变成了不可审计的中间态。
3. **不要**在 DevTools 回调里只加 `tab === active`。跨窗口移交那条与 active 无关（`live()` 在 `migrate` 之后仍为真），必须同时校 `tab.host === controller`。
4. **不要**给 `did-navigate-in-page` 只加 `isMainFrame` 却保留 `notify`：那会让子 frame 的 hash 变化仍然触发一次全量投影广播。
5. **不要**把白边那条用例写成 `assert ok`——判据是「上区内容右边界」的**数值**，否则它只会退化成一条永远通过的空断言。
6. **不要**在 `updateBookmarkData` 里用「失败后回读」冒充回滚。回读只修内存快照，库里的部分提交是真实的。
7. **不要**把 `tab-menu` 整体排除在能力层外（那是当前文档的结论，也是错的）。排除的只能是「弹菜单」这一下。
8. **不要**动 `0005-51900-render-process-gone-ordering.patch` 在 manifest 里的缺失——它是**有意未采用**的（`docs/kernel/README.md:172`）。只有 0009 是漏记。

---

## 8. 复核用命令

```powershell
cd D:\java_workspace\BaoFlashBrowserNext\app

# 内核 pin 与备份件（本报告实测值）
(Get-FileHash .runtime\win-x64\electron.exe -Algorithm SHA256).Hash
Get-ChildItem .runtime\win-x64 -Filter *.exe*

# 打包产物确实是整目录复制（历史产物即可证明）
Get-ChildItem dist\win-preview\win-unpacked -File | Select-Object Name,Length

# 现有门禁
npm run runtime:check
node scripts/test.cjs unit
node scripts/test.cjs data
node scripts/test.cjs smoke            # 隐藏全量
node scripts/test.cjs smoke --only=overlay-prewarm-policy --foreground --serial   # 复现环境覆盖冲突
```

---

## 9. 实施记录（同一会话的后续轮次）

F1–F17 **全部实施**。本轮改了源码，与开头的"未改代码"不冲突——那一节是复核结论的时点。

### 9.1 逐项落点

| 项 | 落点 | 关键改动 |
| --- | --- | --- |
| F1 | `scripts/runtime-layout.{json,cjs}`（新）、`pack-win.cjs`、`runtime-export.cjs`、`runtime-check.cjs` | 白名单成为三条路共用的单一事实源；打包先造干净 staging（`electronDist` 只看得到它）；产物再断言黑名单；`runtime:check` 反向枚举多余文件并聚合成摘要 |
| F2 | `browser-window.ts` `bindDevToolsSurface()` | 守卫改为 `owns()`（view/归属/账本/活动标签/窗口）+ 前台才还焦点；`bind()` 与 `adoptTab()` 各绑一次，跨窗口移交跟着标签走；`closed` 清定时器；新增 `BAO_DEVTOOLS_REFRESH_MS` 测试旁路 |
| F3 | `browser-window.ts` `runDragFollow` | catch 区分「建窗失败」与「建窗成功但收尾失败」；建窗失败走 `tearOffTab` 同款三分支（含 `discardDetachedTab`） |
| F4 | `browser-window.ts` | `dragFollowStarting` 从布尔改为 `{source, tabId}`；move/drop/cancel 按 `(source, tabId)` 认领，串门事件静默忽略；`await` 后源窗口已死就地把标签留给跟随窗口；窗口 `closed` 清会话 + 复位置顶 |
| F5 | `shared/bookmarks.ts`、`db/store.ts`、`storage.ts`、`browser-window.ts` | 新增 `checkBookmarkUpdate()` + `updateBookmark()`（预校验 + 单事务）；`BookmarkUpdateResult` 四态；新增失败码 `bookmark-url-kind` |
| F6 | `shell-overlays.ts` | `showOverlay()` 增 `origin: 'user' / 'programmatic'`：用户开浮层仍算已回答；程序化 toast 排队，气泡收起后补显示（超 6 s 丢弃） |
| F7 | `pack-win.cjs` | 公开包未通过 Authenticode → 硬失败（`BAO_ALLOW_UNSIGNED_PUBLIC=1` 放行内部预览） |
| F8 | `browser-window.ts` `discardVerdict()` | 10 项判据提成纯函数，探测前后各跑一遍；冻结 `binding + navigation` 作栅栏 |
| F9 | `browser-window.ts` favicon | 流式读取 + `content-length` 预检（上限 64 KiB）；`applyFavicon` 用代际栅栏代替只比 origin；缓存拆成「值表 + 在飞表」，失败不再永久缓存；投影键改为**页面** origin |
| F10 | `shared/bookmark-import.ts` | 数字实体校验码点合法性（越界/代理项原样保留）；`landPending()` 在遇到新 `<H3>` 时先落地 |
| F11 | `index.ts` | 拆成 `firstWebAddress(argv)` / `startupAddress()`；`openShellWindow` 去掉默认参数，`undefined` 明确表示空白新标签页 |
| F12 | `browser-window.ts` `dispatchTabAction()` | 原生菜单 6 个动作全部经 `runCapability`；新增 `__baoLastTabMenu` 诊断；更正 `capability-service.md` 的说法 |
| F13 | `pack-win.cjs`、`runtime-roundtrip.cjs`、`runtime-export.cjs` | 门禁移到 profile/来源校验之后，传 `--profile` / `--runtime-root` / `--require`；归档全在临时目录，不再删 `dist/` |
| F14 | `runtime-export.cjs`、`runtime-roundtrip.cjs` | 导出只写白名单（清单天然被排除）；门禁加一遍 `export → import → export → import` |
| F15 | `runtime-manifest.json`、`scripts/kernel-manifest-check.cjs`（新）、`docs/kernel/0011-*.patch`（新）、`docs/kernel/README.md`、`tests/smoke/devtools-white-edge.test.cjs`（新） | 补记 0009；新增 `pendingPatches` / `unusedPatches` 与 `npm run kernel:check`；0011 修正 RTL-left（待构建）；白边像素用例（当前 skip） |
| F16 | `browser-window.ts` | `did-navigate-in-page` 只认 `isMainFrame`，`notify` 一并收进；`debugState()` 增 `navigation` |
| F17 | `overlay-prewarm-policy.test.cjs` | 开关用例去掉 `BAO_OVERLAY_PREWARM`（默认本来就是 always）；另加一条「强制值压过设置」用例 |

### 9.2 回归结果

| 检查 | 结果 |
| --- | --- |
| `npx vue-tsc --noEmit` | 通过 |
| `npm run kernel:check` | 通过（重建后：已应用 10 / 待构建 0 / 未采用 1） |
| 单元测试 | **399/399**（28 文件，比审计时 +8 条） |
| data 测试 | 11/11（2 文件） |
| 隐藏全量冒烟 | **37 文件 / 0 失败**（比审计时 +1：新增 `devtools-white-edge`，1 条 skip） |
| 定向前台冒烟 | tab-ops 7/7、tearoff 11/11、session-restore 7/7、tabs 9/9、startup+favicon+bookmarks 10/10、overlay-prewarm-policy 4/4 |
| 运行时白名单 | 27 个文件命中、445 个多余、0 缺失；`runtime:check` 从"绿"变成能报出这 445 个 |
| 归档往返 | byop 导出 26 文件 / 127 MB；一次 + 二次往返均通过 |
| 公开包 | `pack:win --public`（`BAO_ALLOW_UNSIGNED_PUBLIC=1`）：33 个文件，无 `*.bak`、无嵌套 `locales/locales`、无包根 README、无 Flash 插件；`licenses/README.md` 保留 |
| `smoke:packaged --public` | 1 通过 / 1 按设计跳过 |

**并行度与偶发**：默认 `--jobs=4` 时，若**机器上同时有别的重型进程**（本轮出现过另一个项目的 9 个 Electron 进程），
隐藏全量会偶发 1 条失败，且两次失败是**不同**用例（`engine-rules`、`tab-discard`），单独重跑都通过；
`--jobs=2` 与外部负载消失后的 `--jobs=4` 都是 37/0。所以这是**负载敏感**，不是回归——注意其中一次失败
发生**在内核重建之前**。机器忙时建议 `node scripts/test.cjs smoke --jobs=2`。

### 9.3 顺带清掉的现场

`.runtime/win-x64` 里原有的 `README.md`（Electron 39.0.0 时期的陈旧说明）、`electron.exe.bak`、
`electron.exe.before-0010`、`locales/locales/`（440 文件 / 108 MB）、`angledata/angledata/`、
`hyphen-data/hyphen-data/` 已**移出**到 `app/.runtime/quarantine-2026-11-28/`（不是删除，可原样搬回）。
搬完 `runtime:check` 通过、内核 `electron.exe` 哈希未变。

### 9.4 内核重建（0011 已落地）

授权后执行，全部在本机完成：

1. `git apply` 0011 到 `D:\electron-build-142\cr\src\electron`（在 0010 的工作树改动之上，`git apply --check` 先通过）；
2. 增量编译：`ninja -C out\Rel electron` → `[1/2] CXX obj/electron/electron_lib/inspectable_web_contents.obj` + `[2/2] LINK electron.exe`，退出码 0；
3. 新二进制 232,042,496 B、SHA-256 `572EB72FD74DAED6F8DA49613403078733B57DAA4A16AE5785E47A592E507CC3`；
4. 换装时撞上**用户映射区占用**（交接单 §2 记过的同一个坑）：直接覆盖报
   「请求的操作无法在使用用户映射区域打开的文件上执行」。解法就是那时记下的——先 `Move-Item` 把旧文件改名，
   再放新文件。旧内核（0010）存到 `app/.runtime/backup/electron.exe.before-0011`（`4644E874…`）；
5. `runtime-manifest.json`：tag 加 `+rtl-left`、`patch` 指向 0011、`patches` 10 项、删掉
   `pendingPatches`、`devtools.bypassesRtlLeftGuard: false`、exe 哈希换成新值。

**新内核实测**：

| 检查 | 结果 |
| --- | --- |
| `npm run runtime:check` | 通过（哈希匹配新 tag） |
| `npm run kernel:check` | 通过（已应用 10 / 待构建 0 / 未采用 1） |
| 原生 Flash（前台） | 插件注册 + JS 桥、设置页手动插件优先、两个 `<embed>` 双实例、键盘进入插件进程 —— 4/4 |
| DevTools 右侧停靠（前台） | 「停靠侧沿用分区偏好…」通过（其中含"偏好为 right 时必须真的右侧停靠"） |
| 隐藏全量冒烟 | 见 §9.2 复跑结果 |

> 说明：本机界面是 zh-CN（LTR），`IsAppRTL()` 恒假，所以 0011 的行为改进**在本机不可观测**——这既是它的
> 设计（只影响 RTL），也意味着本轮能证明的是"没有回归"，而不是"RTL 下确实修好了"。后者要 RTL 语言环境。

### 9.5 仍未闭环（需要单独决策）

1. **白边**：**确认存在**（4399 / 1100×760 / 侧停靠关闭后内容列停在约 635 CSS；OS 级截图与
   `capturePage()` 一致，DOM 完全正常）。**自动判据三版全被页面骗过**（固定侧栏 / 背景色带 / 纹理背景），
   已删除那个假门禁、改由 `scripts/probe-white-edge.cjs` 出图人眼判。
   `invalidate()`、滚动微扰、**重新加载**、视图级 1px 微扰四个补救动作均无效 → 范围收窄到嵌入表面一层。
   三个本地 fixture 都复现不出来，触发条件里还有 4399 特有的东西没被复制。详见交接单 §3。
2. **代码签名**：本机没有证书，`pack:win:public` 现在会**失败**（这是有意的）。要出对外产物必须提供 `WIN_CSC_LINK` / `CSC_LINK`。
3. **internal 包**未在 0011 之后重跑（只跑了 public）。internal 特有的断言只有"插件恰好一份且哈希一致"。
4. **RTL 验证**：0011 的收益需要**真的 RTL 语言环境**才能实测。本机已否掉两条捷径：`--lang=ar` 与`--force-ui-direction=rtl` 都不会让 `app.getLocale()`/`IsAppRTL()` 变真（实测左侧停靠照常生效），所以只能把 Windows 显示语言改成阿拉伯语/希伯来语（要重新登录）。探针：`scripts/probe-devtools-rtl.cjs`（切换 `ELECTRON_EXEC_PATH` 即可对新旧内核做 A/B，前提是真的 RTL 环境 + 把备份 exe 拷回运行时目录，裸 exe 不能独立启动）。