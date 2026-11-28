# DevTools 的三个"记不住"与 F12 关不掉：机制、修复与内核级例外（2026-11-28）

> 起因（用户报告，接在 [F12 入口补漏](2026-11-28-devtools-f12.md) 之后）：
> 1. DevTools 界面是英文，它到底怎么匹配浏览器语言？以后加 i18n 还跟得上吗？
> 2. F12 打开后**再按 F12 关不掉**，必须先点一下页面把焦点抢回来。
> 3. 没有持久化：换个标签页，DevTools 又是英文。
> 4. 首次打开在页面下部，改成右侧停靠后关掉重开，又回到下部。
> 5. 为什么只有页面的 DevTools？Electron 自己的 DevTools 呢？（**本轮不改**）
>
> 结论：前四条是同一类问题的不同切面——**Electron 的 DevTools 偏好是"按分区（Session）持久化"的，
> 而我们既没有读它、又一直在覆盖它**；第 2 条则是 Electron 不给 devtools 的 WebContents 发
> `before-input-event`。第 5 条登记为待办。

## 1. 机制：偏好存在哪里

Electron **没有** DevTools 偏好的公开 API（`electron.d.ts` 里没有 `setDevToolsPreference` 一类），
但它在内部把 DevTools 自己写的偏好落进**每个分区**的 `Preferences`：

```text
%APPDATA%\BaoFlashBrowser Next\Partitions\bao-next-pages\Preferences
{ "electron": { "devtools": { "preferences": {
    "currentDockState": "\"right\"", "language": "\"browserLanguage\"", ... } } } }
```

用户的真机 profile 正好是**两个分区分叉**（这也是"换个标签页又变英文"的直接原因）：

| 分区 | `language` | `currentDockState` | 表现 |
| --- | --- | --- | --- |
| `bao-next-internal`（`bao://` 内部页） | `"browserLanguage"` | `bottom` | 中文 DevTools |
| `bao-next-pages`（网页） | **没有** | `right`（用户选的，被我们覆盖） | 英文 DevTools + 一条中文提示条 |

而 DevTools 的 `language` 默认并不是"跟随系统"：Chromium 142 对中文用户**默认英文**，只弹一条
`DevTools is now available in Chinese` 的提示条让用户自己切。所以"它怎么匹配浏览器语言"的准确答案是：
**默认不匹配，靠这个分区级的 `language` 偏好；点过提示条才变成跟随（`browserLanguage`）**。

## 2. 根因与修法

| # | 现象 | 根因 | 修法 |
| --- | --- | --- | --- |
| 4 | 关掉重开又回下部 | 我们每次 `openDevTools({ mode: 'bottom' })`，把分区里的 `currentDockState` 覆盖掉 | **每次显式传 `mode`**，取值照抄分区记忆；首次给下部。见 §3.4 为什么不能"不传 mode 让 Electron 恢复" |
| 3 | 换标签页又变英文 | 语言偏好是分区级的，我们从不播种；网页分区永远是默认英文 | 分区从未处理过语言时，写入 `language = browserLanguage` + `disable-locale-info-bar`，并重载一次前端生效 |
| 2 | 焦点在 DevTools 里按 F12 不关 | 按键落在 DevTools 自己的 WebContents 上，Electron **不为其发** `before-input-event` | 在 DevTools 前端文档里装 keydown 捕获 → `console.log` 标记 → 主进程 `console-message` → 延后一拍关闭 |
| — | （埋点）上一条会静默失效 | `devtools-opened` 触发时 `devToolsWebContents` 还是 `null` | 轮询等它就绪再绑定（最多 1 s） |
| 6 | 停靠后重开变**弹窗** | 第一版改成"不传 mode 让 Electron 恢复"，实测会落到独立窗口；且偏好被缓存，`right` 分支根本没机会跑 | 显式 `mode` + 停靠偏好**每次现读**（不缓存） |
| 7 | 部分站点"裁剪"页面、关闭留白边 | **未定位**：本地满屏页面复现不出来，开关前后 `capturePage()` 尺寸始终与视图一致 | 保守补救：`devtools-closed` 后把视图矩形改 1px 再改回，逼一次重算/重绘（见 §3.6） |

三个细节，都是实测踩出来的：

1. **`before-input-event` 在 devtools 上不触发**。监听确实挂上了（`listenerCount === 1`），真实 F12 也进了
   前端 DOM（`domKeys: ["F12"]`），但回调一次没跑。改用前端 keydown 捕获后可行：DOM 能收到真实按键，
   `console-message` 也能到主进程（两条都单独验证过）。
2. **关闭必须延后一拍**。在 `console-message` 回调里直接 `closeDevTools()` 会销毁正在执行脚本的那个
   WebContents——实测主进程直接退出（退出码 `0xFFFF0003`）；改成 `setImmediate` 后干净关闭。
3. **语言播种必须重载一次**。DevTools 在启动时读 `language`，写偏好不即时生效（DevTools 自己切语言
   也是重载）。只在分区从未处理过语言时做，且**用户点过提示条就完全不插手**（`language` 或
   `disable-locale-info-bar` 任一存在都算已决定）。

为什么写 `browserLanguage` 而不是 `zh-CN`：它表示"跟随 Chromium 的界面语言"。将来应用做 i18n，
只要在 ready 之前按用户选择 `app.commandLine.appendSwitch('lang', …)`，DevTools 会自动跟上，
**不需要再改这里**；写死语言反而会把已经统一的选项拆成两套。这也是对问题 1 的正面回答。

## 3. 证据

### 3.1 停靠侧：`openDevTools({mode})` 在本内核的真实效果（1100×760，另有 1600×1000 复测）

| mode | 页面视口 | DevTools 公告 |
| --- | --- | --- |
| `left` | 545×673 | 已停靠至 left |
| `bottom` | 1100×373 | 已停靠至 bottom |
| `right` | 1100×673 | **已取消停靠** |
| `undocked` | 1100×673 | 已取消停靠 |
| 不带 mode | 1100×673 | 已取消停靠 |

再加一条：分区里预置 `currentDockState = left` 后**不带 mode**打开 → 恢复到左侧（545×673）。
即"不带 mode 在**进程启动时**能读到偏好"，但 **`right` 在本内核恒等于取消停靠**（加大窗口同样如此），
而用户在 DevTools 菜单里手动选右侧是能停靠的——这是 Electron/内核侧的问题，不是我们能绕的。
因此记忆是 `right` 时退回下部停靠（`console.info` 留痕），保证"面板始终是停靠的"而不是突然变成浮窗。

### 3.4 为什么最终改成"每次显式传 mode"

第一版实现用的是"有记忆就不传 mode，让 Electron 按记忆恢复"，用户随后报：**在真实页面设置好停靠，
再按 F12 打开的却是独立窗口**。复现（`probe-devtools-dock-popup.cjs`，预置语言、首开 `mode:'bottom'`）：

```text
打开后:      dockText=开发者工具已停靠至bottom   viewport=1100x373
关闭后:      dockText=null                      viewport=1100x673
再次打开:    dockText=已取消停靠开发者工具        viewport=1100x673   ← 弹窗
```

只要**不传 mode**，即使同一进程里刚刚才停靠过，也会落到独立窗口。加上偏好被缓存（首开时缓存的是
`bottom`，用户后来改成 `right` 也不重读），`right` 的降级分支根本没机会执行——两个缺陷叠在一起，
就是用户看到的弹窗。修法：**显式 `mode` + 每次现读偏好**。

### 3.4b 偏好文件是**异步落盘**的：不能当"当前状态"用

用户接着报："设置成右侧停靠，关闭再开又变成下侧；设置成别的停靠，又变成右侧"——**左右互相错位**。
根因是我们读的是 `Partitions/*/Preferences` 文件，而 Chromium 的偏好是异步写的：用户刚在 DevTools 里
点完"右侧"、立刻按 F12 关掉再开，文件里往往还是**上一个**值，于是我们恢复的是上上次的选择。

改法：**以本次运行实测到的侧为准**。关闭前用 DevTools 自己的无障碍播报读一次当前侧
（"已停靠至right" / "DevTools is docked to right"，中英都含 side 词），按分区记在内存里；
下次打开优先用它，其次才是偏好文件。（`EUI.DockController…getDockSide` 在本版本不存在，实测确认。）

### 3.4c 右侧改用"先左后右"起手，减少一次重排

右侧走 `setDockSide` 时有个起手选择：从 `bottom` 起手，页面要先变矮再变窄（两次重排，视觉上就是
"闪一下"，也更容易留下半张没重绘的页面）；从 `left` 起手，左右两侧占同样宽度，**页面视口只变一次**
（1100→545），只是面板从左边换到右边。现在用后者。

### 3.5 `right` 为什么永远变浮窗：Electron 的 WCO 保护（**真根因**）

之前把这条记成"内核/Electron 的怪癖"，是错的。源码就在本机 Electron 树里
（`D:\electron-build-142\cr\src\electron`），`shell/browser/ui/inspectable_web_contents.cc`
的 `ShowDevTools()` 里有一段：

```cpp
#if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
  auto* win = static_cast<NativeWindowViews*>(api_web_contents->owner_window());
  // When WCO is enabled, undock the devtools if the current dock position
  // overlaps with the position of window controls to avoid broken layout.
  if (win && win->IsWindowControlsOverlayEnabled()) {
    if (IsAppRTL() && dock_state_ == "left") {
      dock_state_ = "undocked";
    } else if (dock_state_ == "right") {
      dock_state_ = "undocked";     // ← 命中这里
    }
  }
#endif
```

我们的主窗口正是 `titleBarStyle: 'hidden'` + `titleBarOverlay`
（[`browser-window.ts:642`](../../app/src/main/browser-window.ts#L642)）→ **WCO 开启** →
Electron 打开 DevTools 时把 `right` 主动改成 `undocked`。所以：

- `left` / `bottom` 正常、**只有 `right` 变浮窗**——不对称的原因就在这两行；
- 用户在 DevTools 菜单里点"右侧"能停靠，因为那条路径不经过这个保护；
- 同一段代码在打开时还会 `EUI.DockController…setDockSide("right")` 注入前端——
  **我们可以在前端就绪后自己调这一句**，绕开保护、把面板挪到右侧。

实测（`probe-devtools-eui.cjs`，预置语言避免播种干扰）：

```text
基线: 1100x673
mode=right 打开: 1100x673  "已取消停靠开发者工具"        ← WCO 保护生效
EUI 存在: {"EUI":"object","dock":"object","inst":"function"}
调用 setDockSide("right"): ok
调用后: 545x673  "开发者工具已停靠至right"                ← 真的右侧停靠了
关闭后: 1100x673
```

因此最终实现是：**先按 `bottom` 停靠住（保证不弹窗），前端就绪后调用 `setDockSide(记忆值)`**；
`left`/`bottom` 直接按原值打开，没有多余动作。右侧记忆现在**真的能恢复**，重开也稳定
（`545x673` → 关闭 → `545x673`，公告两轮都是"已停靠至right"）。

浮窗（`undocked`/`detach`）**不还原**：本应用没有"把面板浮起来"的产品意图，而且上面那条保护会把
`right` 写成 `undocked`——上一版实现就在这里把用户的分区偏好写坏成 `undocked`，于是"永远弹窗"。
现在浮窗一律落回下部停靠，坏状态会自愈。

### 3.6 "裁剪页面 + 关闭留白边"：触发条件摸到一半（2026-11-28 晚）

用户报告 + 截图：`https://www.4399.com/`，窗口化（1100×760 DIP，dpr 1.5），对着右侧停靠的 DevTools
按 F12 关闭后，页面右上整片白、内容"丢失"。

先按 1600×1000 复现 **失败**（截图干净），换成默认窗口尺寸后**复现成功**。量化手段：对
`capturePage()` 出来的位图量"上区内容右边界"——正常 1060 CSS，异常 686 CSS。

| 场景 | 上区内容右边界 |
| --- | --- |
| 开 DevTools 之前 | 1060（正常） |
| 只开关 DevTools（`bottom`，不改侧） | 1060（正常） |
| 打开后**运行期改侧**（`setDockSide('right')`）再关 | **686（白边）** |
| 同一次运行里再开关（沿用坏状态） | 686 |

关键判据：`capturePage()` 也是白的 → 不是合成器残留，而是**页面自己的绘制**停在了旧尺寸；
而 DOM 侧 `innerWidth/clientWidth/skinRect` 全都正常（1085）——所以应用侧"读视口判断"的自愈
**抓不到它**（日志确实没输出，与用户反馈一致）。

结论分两层，说清楚哪层是确定的：

1. **确定**：运行期改停靠侧（`setDockSide`）会在默认窗口尺寸下必现白边。应用侧已删除这条路径
   （内核补丁落地前右侧落回下部，见 [ADR-0005](../adr/0005-devtools-right-dock-kernel-patch.md)），
   白边的主要来源随之消失。
2. **未闭环**：4 次里还有 1 次"没改侧也出现"。所以不能宣称根因已定位。应用侧保留"关闭后检测视口
   是否恢复、没恢复就整窗重排"的自愈（只改视图 `setBounds` 不触发重算，必须窗口级），并打日志；
   但**它只覆盖布局没恢复的情形**，覆盖不了纯绘制的情形。

下一步需要的是：换过补丁内核后按同一组条件（4399 / 1100×760 / 下、右两种停靠 / 两种关闭路径）
各跑 10 次，统计出现率；若仍有白边，就把 `capturePage()` 位图比对做成探针里的自动化判据
（本节的 686/1060 就是判据），而不是靠肉眼。

#### 3.6.1 打了内核补丁之后的复测（2026-11-28 晚）

内核换成了 `…+devtools-dock-right`（[0010](../kernel/0010-devtools-dock-right-wco.patch)），
右侧停靠走原生路径、应用侧不再运行期改侧。用同一判据重测（`capturePage()` 上区内容右边界）：

| 窗口 | 停靠侧 | 打开后视口 | 关闭后视口 | 上区内容右边界 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 1100×760 | right | 545×673 | 1100×673 | **686** | 仍有白边 |
| 1100×760 | left | 546×674 | 1101×674 | **688** | 仍有白边 |
| 1100×760 | bottom | 1101×374 | 1101×674 | 1060 | 正常 |
| 1600×1000 | right | 1046×914 | 1601×914 | 1561（该宽度下的满幅） | 正常 |

**所以"运行期改侧"不是唯一触发条件**：原生右侧停靠在 1100 宽下同样出现。
把范围收窄成：**侧停靠 + 页面被挤到很窄（此例 545 CSS，站点有横向溢出）+ 窗口本身不大**。
宽窗口（1600）侧停靠正常，下部停靠基本正常（**2026-11-28 深夜更正**：下部停靠不是完全免疫，4399 副本 @1100 实测 16 次里出现过 1 次 `scrollX=398`；根因是焦点转移，与停靠侧无关，下部只是不改变视口宽度、把触发概率压得很低。详见 handoff §3.4）。

应用侧能试的都试了，全部无效：窗口级 1px 抖动、视图隐藏/显示、`setZoomFactor` 微抖、
页面 `display:none` 一帧、`transform: translateZ(0)` 重建合成层——内容右边界始终 686。
而 DOM 侧 `innerWidth/clientWidth/skinRect` 一直是正常的（1085），
说明是**绘制层**的问题，不是布局。

这条要真正闭环只能往 Chromium 侧查（停靠 DevTools 时页面 WebContentsView 的绘制表面尺寸），
或直接给上游开 issue（复现：Electron + 自绘标题栏 + `WebContentsView` 页面 + 侧停靠 DevTools +
宽度 1100 的窗口 + 4399 这类有横向溢出的站点）。在当前内核上，**下部停靠是唯一没有白边的选择**。

#### 3.6.2 摘挂视图的修法与其副作用（2026-11-28 晚）

另一个会话按"DevTools 开/关时把页面视图摘下来再挂回去（`refreshPageSurface`）+ 派发一次 `resize`"
改了白边，代码在工作区（`browser-window.ts`）。它确实跑起来了（日志
`[devtools] opened/closed: reattached page surface 1100x639`），但**本机上右侧停靠在 1100×760
的场景仍未消除**：`capturePage()` 上区内容右边界依旧是 686（关后 1 s / 4 s / 7 s 都是 686）。
所以这条修法在当前树上的有效性**待确认**（可能是不同站点/尺寸下有效），登记在此避免重复验证。

它带来的副作用是确定的，并且已经被用户抓到：**摘挂视图会把焦点清空**，导致"F12 打开后按 F12 关不掉"。
详见 §3.7（已修）。

### 3.7 摘挂视图会**清空焦点**：F12 打开后按 F12 关不掉（2026-11-28 晚，已修）

§3.6.2 的修法把白边挡了一部分，但引入一个回归：**摘挂视图会把焦点清空**。

实测（`probe-f12-focus.cjs`，前台）：

```text
基线:               opened=false focus=1（外壳）
打开后 +400ms:      opened=true  frontId=4  focus=4        ← 正常
打开后 +900ms:      opened=true  frontId=4  focus=null     ← 150 ms 后摘挂视图，焦点没了
向焦点发 F12:       opened=true                            ← 没有落点，关不掉
```

用户看到的就是"F12 打开后，再按 F12 关不掉"。**而且旧用例是绿的**——因为
`webContents.sendInputEvent` 直接投递到 DevTools 前端的 DOM，焦点为空也照样触发我们的 keydown 钩子。
这是典型的"用例绿、真机红"。

修法（`browser-window.ts` 的 `refreshPageSurface`）：

1. 摘挂**之前**记下 `webContents.getFocusedWebContents()`，挂回去之后调它的 `focus()`；
   原来为空就退回页面本身。
2. 同一窗口内的连续触发**合并**（`devtools-opened` 在 Electron 里会连发两次，实测日志两行），
   避免连做两遍摘挂 + 两遍焦点恢复。

用例同步收紧：打开后**先等 700 ms**（跨过摘挂），再断言"焦点仍然在 DevTools 里"，然后才按 F12。
反证：把 `focusedBefore.focus()` 换成空操作 → 用例失败并指名
`摘挂视图后焦点没有留在 DevTools 里（F12 会因此没有落点）`。

真实按键复验（`SendKeys` 驱动真窗口，不是注入）：

```text
 25660 ms  OPEN    focus=null → 26175 ms focus=4   ← 真实 F12 打开，焦点落在 DevTools
 30217 ms  CLOSED  focus=4                          ← 真实 F12 再次按下，关掉了
```

### 3.2 真实按键时间线（`SendKeys` 驱动真窗口，非注入）

```text
 17956 ms  OPEN    focus=5 front=5              ← 真实 F12 #1：从页面打开
 24974 ms  CLOSED  focus=4 front=null           ← 真实 F12 #2：焦点在 DevTools 里，关掉了
```

修复前同一操作是 `STILL_OPEN`；中间还复现过 0xFFFF0003 崩溃（`setImmediate` 修掉）。

### 3.3 自动化

| 用例（`app/tests/smoke/tab-ops.test.cjs`） | 断言 |
| --- | --- |
| `DevTools：F12 与 Ctrl+Shift+I 都能开关…` | 两个入口各开、关两个方向 |
| `DevTools：焦点落进 DevTools 后，F12 仍然能把它关掉` | 先断言**焦点确实进了 DevTools**（否则用例退化），再连按 F12 直到关闭；关不掉即失败 |
| `DevTools：停靠侧沿用分区偏好，界面语言跟随应用语言` | 预置 `currentDockState=left` 的 profile 启动 → F12 后页面视口变窄；关掉重开仍变窄；DevTools 文案语言与应用 locale 一致 |

**反证**（四次，都是把代码改回"旧行为"再跑）：

1. `togglePageDevTools()` 改回"永远 `mode: 'bottom'`"、并关掉语言播种 →
   用例失败并指名 `停靠侧没有沿用分区偏好：页面宽度仍是 1100（期望小于 1100）`；
2. `right` 直接传 `mode: 'right'`（= 用户遇到弹窗的那条路径）→
   用例失败并指名 `偏好为 right 时没有右侧停靠（视口 1100×673…）`；
3. 把 `setDockSide` 的调用去掉（只有 WCO 保护生效）→ 同样失败；
4. 去掉"本次运行实测侧"的记忆、只读偏好文件 → 失败并指名
   `关掉重开没沿用刚切过去的右侧（视口 1100×373，基线 1100×673）`——
   正是用户报的"设成右侧、重开变下侧"。

也就是说这些断言咬的是"停靠侧确实对"和"不弹窗"本身，不是别的什么顺带通过。

前台串行 `--only=tab-ops --foreground --serial`：**4/4 通过**（含三次反证后恢复）。
隐藏全量 `node scripts/test.cjs smoke`：**36 个文件 / 0 失败**。
更早一轮隐藏全量出现过 2 条失败，都在与本次无关的既有 flake 上——
`tabs.test.cjs` 的 `Animation.finish()`（"Cannot finish Animation with an infinite target effect end"）
与 `engine-switch.test.cjs` 等 toast 超时；复跑即绿，符合 [`2026-11-25-smoke-flake.md`](2026-11-25-smoke-flake.md) 记录的既有 flake 面。

探针留档（都在 `app/scripts/`，按需手工跑）：

- `probe-devtools-behavior.cjs`：固定 profile，验证停靠偏好沿用 + 语言跟随 + 跨重启；
- `probe-devtools-modes.cjs`：`openDevTools({mode})` 各值的实际停靠结果（§3.1 的矩阵）；
- `probe-devtools-eui.cjs`：WCO 保护让 `right` 变浮窗、以及 `setDockSide("right")` 能救回来（§3.5）；
- `probe-devtools-dock-popup.cjs`：复现"停靠后重开变弹窗"，并量 `capturePage()` 与视图矩形（§3.4 / §3.6）；
- `probe-devtools-realkeys.cjs`：真实按键时间线，需要外部 `SendKeys` 配合（验证"焦点在 DevTools 里 F12 能关"）。

## 4. 刻意没做的事

- **没有**自己存一份"DevTools 停靠侧"设置。分区偏好已经是 Electron 自己的事实源，
  再存一份就会出现"我们记的和 Electron 记的不一致"。
- **没有**为此关掉 WCO（`titleBarOverlay`）：那是标题栏自绘的一部分，为了 DevTools 右侧停靠去改窗口
  形态是本末倒置；用 Electron 自己那句 `setDockSide` 绕开更小、更可控。
- **没有**用 `globalShortcut` 兜 F12：那是系统级热键，会在别的应用里也抢 F12。
- **没有**动外壳/主进程的 DevTools 入口（用户第 5 条，明确"暂时不用改"）。

## 5. 遗留

1. **右侧停靠是靠 DevTools 前端的内部 API 挪过去的**（`EUI.DockController…setDockSide`）。
   这句正是 Electron 自己在 `ShowDevTools()` 里注入的那一句，但要接受一个前提：
   DevTools 前端换名字/删掉这个 API 时，我们会退化成"下部停靠"（代码里已按失败降级处理）。
   升级 Electron 时请跑 `probe-devtools-eui.cjs` 复核。
2. **"部分站点打开 F12 是裁剪页面、关闭后留白边"未能定位**（§3.6）：只加了"改 1px 再改回"的补救。
   下一次复现请带上站点 URL、停靠侧、是否首次在该分区打开——有了这些再决定是查内核还是查页面侧。
3. **外壳与主进程的 DevTools 入口仍缺**（用户第 5 条）：目前只有页面视图能开。外壳/飞窗共用外壳渲染进程，
   主进程本身要走 `--inspect`，两者都需要单独设计入口与权限面。
4. **弹窗窗口（带 `features` 的 `window.open`）仍没有任何标签级快捷键**，F12 也一样，见上一份报告的遗留。
5. **语言播种的第一次打开会重载一次前端**（约 0.5–1 s）。只发生在一个分区第一次开 DevTools 时；
   要消掉它需要能"在前端加载前写偏好"的 API，Electron 目前没有。
6. **每次打开都读一次分区 `Preferences` 文件**（几 KB 的 JSON，同步读）。只在按 F12 时发生一次，
   比"缓存后拿到用户改过的旧值"划算；如果以后发现它落在关键路径上，再换成 watch。

## 6. 回填

- [`app/README.md`](../../app/README.md) 的快捷键条目补上"DevTools 语言跟随应用语言、停靠侧按分区记忆"；
- [`docs/README.md`](../README.md) reports 索引追加本文；
- 上一份报告（[F12 入口](2026-11-28-devtools-f12.md)）追加修正节指向本文。
