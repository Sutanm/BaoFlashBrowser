# 标签拖出（tearoff）：跟随窗口膨胀、单标签整窗拖动、回挂后无法再拖出（2026-11-28）

> 现象（用户报告，真机鼠标）：① 一个标签页也能拖出；② **指针携带的窗口在不断扩大**（老项目也踩过）；
> ③ 与 Chromium 行为不一致；④ 按住不松手"拖出 → 指回标签栏变回标签 → 继续往下拖"第二次拖不出来；
> ⑤ 拖出时有概率渲染崩溃。
>
> 产品裁决（2026-11-28，用户）：**单标签不给拖出**；并且单标签的按住手势按 Chromium 的
> `TabStrip` 语义交给**整窗拖动** —— 窗口里只剩一个标签时，按住它拖的是整扇窗口，
> 标签本身不该有拖动动画。
>
> 结论：**四个独立缺陷叠在一起**，都不在"拖出"这个动作本身，而在它周围：
> 跟随窗口的几何记账（`setPosition` 在 150% 缩放下不幂等）、源窗口摘空后的收尾、
> 渲染层手势状态机（回挂即结束手势）、以及**指针事件挂错了目标**（离开标签栏就收不到事件）。
> 崩溃未能复现，但已消除最可能的两个诱因（尺寸暴涨引发的 resize 风暴、跨窗口状态泄漏），
> 并加了 `BAO_TEAROFF_TRACE` 诊断（含页面 `render-process-gone`）。

## 1. 根因与修复

| # | 现象 | 根因（实测） | 修复 |
| --- | --- | --- | --- |
| 1 | 指针携带的窗口不断扩大 | **`setPosition` 在非整数缩放下不幂等**。本机 150%：`setPosition` 按"当前位置 + 当前尺寸"重建 DIP 矩形再换物理像素，取整来回一圈每条边多 1 px；下次读回的尺寸已经变大，再涨 1 px。真机探针：一次拖动 1100×760 → **1517×1177 仍在涨**。噪声放大器：跟随窗口压在指针底下，窗口自己动一下就会收到一批"同一坐标"的 `pointermove`，每次都再涨 1–2 px | `moveTo` 改成 `setBounds` 并**把尺寸钉死在规范尺寸上**；同时**位置没变就不下发**（老项目三条经验里本来写了这条，代码里没实现） |
| 2 | 连续拖出时新窗口一次比一次大 | 新窗口尺寸取自源窗口的 `bounds()` **读数**，而这个读数本身就带 1–4 px 取整误差 → 每拖出一次大 2 px（连拖十次 1100 → 1113） | 每个窗口记一份**规范尺寸**（建窗请求值；只有用户真的改窗口大小时按 `getNormalBounds()` 更新），拖动跟手与跨窗口移交都用它 |
| 3 | 一个标签页也能拖出（源窗口留下空壳） | 两条拖出路径都没有"最后一个标签"的守卫；拖动期的跟随路径（`drag-follow`）摘空源窗口后还**没有收尾** | **单标签不给拖出**（产品裁决）：`isLastTab()` 时手势改走**整窗拖动**（`startWindowDrag`，见下条），主进程 `tearOffTab` / `drag-follow detach` 双守卫回稳定码 `tearoff-last-tab`。摘空收尾保留为**竞态**兜底（拖动期间另一个标签被关掉）——落定时若源窗口已空仍就地关闭，且**松手之前不关**，否则"拖出去又拖回来"没有原位可回 |
| 3b | 单标签按住拖动时标签还在做拖动动画（与 Chromium 不一致） | 手势没有"没有可拖对象"这一分支，一律按标签拖动走 | 单标签 = **整窗拖动**：`startWindowDrag` + 主进程 `bao:window-control` 的 `drag-start/drag-to/drag-end`（按下那一刻钉尺寸、坐标取整、位置没变不下发）。不设 `draggingId`，标签不进 `.dragging`、不带 transform |
| 4 | 回挂后不松手再往下拖，第二次拖不出来 | 渲染层在"指回标签栏"那一步直接 `tabDrag = undefined`，手势结束 | 手势状态机加 `reattaching`：回挂只改归属，**手势留着**，等 DOM 把标签补回来（`resumeAfterReattach`）再接着算落点 |
| 5 | 跟随窗口先出现在"摘出那一刻"的锚点，再被拽到指针上（慢机器/满载时明显） | 建窗（外壳文档加载，几百毫秒到数秒）期间渲染层仍在不停上报 `move`，这些 `move` 被当成"没有会话"丢掉 | 建窗期把**最后一次**指针位置攒着（`dragFollowPendingMove`），窗口一建好先落到"此刻的指针"再交给主循环 |
| 6 | 拖出**没有跟随窗口**（同一个手势第二次才生效，真机才暴露） | `pointermove/pointerup` 挂在 **`.tabs` 元素**上：指针一离开标签栏就没有事件（压在页面视图上时连壳层文档都没有命中，那是另一个 RenderWidget）。真机探针：越过阈值后只收到 **1 个** move，之后整段拖出收不到事件 | move / up / cancel 改挂 **document**（壳层整块区域都覆盖）；指针压到页面视图上那一段由 `setPointerCapture` 补（两者覆盖区间不重叠） |

顺带对齐 Chromium 的四条细节：

- 跟随窗口**原样锚在指针上**（`placeWindow` 原来会再往左上挪 120/16，"别盖住落点"那是给新窗口的，
  跟随窗口跳一下之后就永远差那么多）；
- 回挂的是后台标签时，**活动标签不变**（`adoptTab({ activate: false })`；原来回挂一律 `select`）；
- 源窗口已关闭时回挂**不再丢标签**（原实现在源窗口已死时 `discardDetachedTab`，等于替用户删页面）；
- `drag-*` 的返回值一律回**发起窗口**自己的投影（原来 detach/move 回的是跟随窗口的快照，
  外壳 `store.apply` 会把另一个窗口的标签表套进自己的标签栏 —— 两个窗口各有一份独立 `revision`）。

## 2. 实测证据（真机 OS 级输入，`SendInput`/`mouse_event`）

自动化合成指针事件跑不出这条链路（窗口不跟手、没有系统捕获），所以用 PowerShell + Win32
真实拖鼠标，同时从外部 `GetWindowRect` 采样窗口矩形：

```text
修复前（一次拖出，采样 24 步）：跟随窗口 1105×765 → 1115×775 → 1131×791 → … → 1315×975
                                 → 松手前 1513×1173 → 1517×1177（指针早已停住还在长）
修复后（同样 24 步）：           1101×761 → 1101×761 → … → 1101×761（十步不动）
修复后（单标签按住拖动）：     窗口按指针位移走（303,129 → 363,429，正好 +60/+300），尺寸 1101×761 不变；
                                全程 1 个窗口、无 `drag-follow` 日志（连"摘出"都没发生）
修复后（连拖十次，同一页面逐窗移交）：1100×760 → 1101×761 → 1101×761 → …（不再累积）
修复后（10 轮 "拖出 → 指回标签栏" 循环）：out=2 back=1 每轮一致，无残留窗口、无崩溃日志
```

窗口矩形读数在 150% 缩放下本身带 1 px 取整噪声（`1101×761` 就是 1650×1140 物理像素的读数），
判据看的是"是否随帧增长"，不是绝对值。

冒烟侧的回归（`tests/smoke/tabs.test.cjs`，两条新用例 + 一条扩写）：

| 用例 | 断言 | 变异验证 |
| --- | --- | --- |
| 跟随窗口跟手时尺寸不涨、落点锚在指针上 | 8 步拖动里宽高极差 ≤ 3 px；左上角 = 指针 − (160, 20)（±3） | 把 `moveTo` 改回 `setPosition` → **失败**：`1104,1104,1104,1106,…,1116` |
| 按住左键指回标签栏立即取消 tearoff，不等松手（扩写） | 回挂后活动标签仍是原来那个；**不松手再往下拖能再摘一次**，松手后留在新窗口 | 回挂那一步恢复成 `tabDrag = undefined` → 第二次拖动收不到 `drag-detach` |
| 单标签：按住拖动移动整扇窗口，不摘出也不动标签 | 窗口按指针位移移动（±3）、尺寸不变（±2）；`.tab.dragging` 为 0、标签无 transform；窗口数始终 1；命令通道回 `tearoff-last-tab` | 去掉 `startTabDrag` 里的 `isLastTab()` 分支 → **失败**：`窗口没跟着指针走：期望 (383,189)，实际 {x:303,y:129…}` |

## 3. 关于"有概率渲染崩溃"

**没有复现**（真机 10 轮回挂循环 + 10 轮逐窗移交 + 冒烟全量，无 `render-process-gone`、无外壳自愈日志）。
已消除两个最可能的诱因：① 尺寸暴涨带来的连续 resize / 合成器表面重分配；② 跨窗口状态泄漏。
为了下次出现时能定性，加了两条诊断（都只在环境变量打开时生效）：

- `BAO_TEAROFF_TRACE=1`：`detach / follow ready / finish(zone) / revert / page crashed / close empty source`
  逐相位写 stdout —— 能一眼对齐"崩溃发生在摘出前后、回挂前后还是落定之后"；
- 页面 `render-process-gone` 带上 `reason` / `exitCode`（原来只把标签标成"已停止响应"）。

## 4. 改动的文件

| 文件 | 改动 |
| --- | --- |
| [`app/src/main/browser-window.ts`](../../app/src/main/browser-window.ts) | `moveTo` 钉尺寸 + 位置判重；`canonicalSize` 与 `transferSize()`；`placeWindow` 的 `anchored`；`finishDragFollow` 空源窗口收尾；`revertDragFollow` 不再丢标签；`adoptTab({ activate })`；`drag-*` 回发起窗口快照；`BAO_TEAROFF_TRACE` |
| [`app/src/renderer/App.vue`](../../app/src/renderer/App.vue) | 手势状态机（`reattaching` + `beginReattach` / `resumeAfterReattach`）；move/up/cancel 改挂 document；`releaseDragCapture` |
| [`app/src/shared/browser.ts`](../../app/src/shared/browser.ts) | 新增稳定码 `tearoff-last-tab` + 文案；`WindowControlBridge`（整窗拖动的桥） |
| [`app/src/main/window-control.ts`](../../app/src/main/window-control.ts) | `drag-start / drag-to / drag-end`：整窗拖动（钉尺寸、取整、位置判重；最大化时不接管） |
| [`app/src/preload/index.ts`](../../app/src/preload/index.ts) · [`app/src/renderer/env.d.ts`](../../app/src/renderer/env.d.ts) | 同一座桥的类型与暴露 |
| [`app/tests/smoke/tabs.test.cjs`](../../app/tests/smoke/tabs.test.cjs) | 三条用例 + 一条扩写（见 §2 表） |
| [`app/tests/smoke/tearoff.test.cjs`](../../app/tests/smoke/tearoff.test.cjs) | 契约层跟上新裁决：单标签拖出断言稳定码；两处"源窗口被摘空"的现场改为"先补一个同伴标签，再显式关掉源窗口"（原语义不变） |

刻意**没有**做的事：

- **没有**引入系统级 move loop（Electron 没这个 API）。代价是跟随窗口由"渲染层报点 + `setBounds`"
  驱动，快速甩动时会比系统 move loop 落后一帧；收益是不依赖老项目那套定时器轮询，合成事件下行为确定；
- **没有**在拖动期给跟随窗口设 `showInactive()`：实测系统捕获在 `show()` 之后仍然把 `pointermove`
  送回源窗口，而 `showInactive` 会让"拖出窗口"看起来没有被激活（Chrome 拖出的窗口是激活态）；
- **没有**为了"尺寸绝对一致"去反推 Chromium 的物理像素取整：规范尺寸方案已经让链条稳定，
  再往下就是与内核取整规则耦合的脆弱代码。

## 5. 已知残留

- 跟随窗口建窗那一次读回的尺寸比请求值大 1–4 DIP（150% 缩放下构建/移动都要按物理像素取整），
  第一次跟手时会被钉回规范尺寸；"拖出后立刻松手"可能留下大 1–4 DIP 的窗口，不影响使用；
- 单标签拖出被拒时界面**没有**额外提示：手势路径在渲染层就改走整窗拖动，不发命令、不弹错误条；
  命令通道（自动化）才会拿到 `tearoff-last-tab`；
- 整窗拖动**在最大化窗口上不接管**（`setBounds` 对最大化窗口没有意义）：这时用标签栏右侧的
  空白处拖（`-webkit-app-region: drag`，系统会自己还原并跟手）；
- 整窗拖动由"渲染层逐帧报点 + `setBounds`"驱动，不是系统 move loop：快速甩动时指针可能跑到
  窗口外面、窗口要等指针回到窗口上才继续跟；Chromium 用系统 move loop 没有这个中间态；
- 拖动中回挂、再拖出时，回挂那一跳（跟随窗口收掉、标签回到原位）没有过渡动画：
  Chromium 用一个 move loop 视觉上连续，我们没有中间态可画；
- `session-restore.test.cjs` 在 4 路并发下出现过 1 次 30 s 加载超时（单跑 8/8 通过），
  与本次改动无关（该用例不碰拖动路径），属 `2026-11-25-smoke-flake.md` 记录过的并发负载抖动。
