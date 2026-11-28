# DevTools 交接（2026-11-28 晚）

给新会话的最小事实集。**先读这份，别从头重查**。

## 0. 当前状态一句话

DevTools 的入口、关闭键、语言、停靠记忆、右侧停靠**都已修完并验证**；内核按 0011（RTL left 保护）
与 **0012（白边根因）** 重建，两者都已装进运行时并纳入门禁。

**白边已修**：根因是内核里的两条 —— 停靠过渡把页面按整窗宽摆了一帧、隐藏 DevTools 视图时焦点被交给页面
（Blink 恢复上次聚焦元素并横滚）。修法在 `SetIsDocked` / `CloseDevTools` / `Layout` 三处挡住；
实测 `scrollX` 停靠前后与关闭后均为 0，关闭后与基线像素差 74.9% → 0.3%。
回归门禁 `devtools-dock-scroll.test.cjs`（已做负样本验证）。详见 §3.3。

## 1. 已经解决的（都带用例，别再动）

| 能力 | 现在怎么做的 | 关键位置 |
| --- | --- | --- |
| F12 / Ctrl+Shift+I 开关 | `handleShortcut()` 在修饰键早退**之前**处理单键 F12 | `app/src/main/browser-window.ts` |
| 焦点在 DevTools 里按 F12 也能关 | DevTools 前端文档里装 keydown 捕获 → `console.log` 标记 → 主进程 `console-message` → `setImmediate` 调 `togglePageDevTools`（**直接 `closeDevTools()` 会把主进程带下去，退出码 `0xFFFF0003`**） | `app/src/main/devtools.ts` |
| 界面语言 | 分区 `Preferences` 里没有 `language`/`disable-locale-info-bar` 时播种 `language=browserLanguage` 并 reload 一次；用户点过提示条就不插手 | 同上 |
| 停靠侧记忆 | **本次运行实测到的侧**（读 DevTools 无障碍播报"已停靠至right"）→ 分区偏好文件 → 下部；`undocked`/`detach` 不还原 | 同上 |
| 右侧停靠 | 内核补丁 0010 跳过 WCO 的 `right→undocked`；`KERNEL_DOCKS_DEVTOOLS_RIGHT=true` | `docs/kernel/0010-*.patch`、`app/src/main/kernel-features.ts` |
| 打开/关闭不再跳变 | 运行期**不再调** `setDockSide`，只在打开时按记忆侧传 `mode` | `app/src/main/devtools.ts` |

用例：`app/tests/smoke/tab-ops.test.cjs` 里 4 条 DevTools 用例（含"偏好 right 必须真的右侧停靠"）。
验证：前台 `--only=tab-ops --foreground --serial` 连跑 3 轮 12/12；隐藏全量 **36 文件 / 0 失败**。

## 2. 内核状态（已构建并安装）

- 树：`D:\electron-build-142\cr\src`，补丁：`docs/kernel/0010-devtools-dock-right-wco.patch`
  （`inspectable_web_contents.cc` 的 `LoadCompleted()` 里给 WCO 保护加 `--bao-devtools-dock-right` 开关）
  + [`0011-devtools-dock-right-rtl-left.patch`](../kernel/0011-devtools-dock-right-rtl-left.patch)
  （把放行范围收窄到 `right` 分支，保住 RTL 下 `left` 的保护）。
- 产物：`out/Rel/electron.exe`，232,042,496 B，SHA-256 `572EB72FD74DAED6F8DA49613403078733B57DAA4A16AE5785E47A592E507CC3`
  （2026-11-28 18:21 重建，tag `…+devtools-dock-right+rtl-left`）。
- 已装进 `app/.runtime/win-x64/electron.exe`（上一版只含 0010 的备份在
  `app/.runtime/backup/electron.exe.before-0011`，`4644E874…`）；`.runtime/` 不进 git。
- `app/scripts/runtime-manifest.json`：tag、patches（10 项）、exe 哈希均已同步；
  `npm run kernel:check` 会检查补丁账目（`docs/kernel/*.patch` 必须登记在 patches/pendingPatches/unusedPatches 之一）。
- 构建方式（增量只要 2 步，几分钟）：
  ```powershell
  cd D:\electron-build-142\cr\src
  $env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:PATH="D:\depot_tools;D:\tools\sccache;$env:PATH"
  .\third_party\ninja\ninja.exe -C out\Rel electron
  ```
  注意：`electron.exe` 被占用时**不能覆盖**（"使用用户映射区域打开的文件"），要先 `Rename-Item` 旧文件再拷新的。

## 3. 白边（**已修：内核补丁 0012**）

**侧停靠（左/右）+ 窄窗口**下关闭 DevTools 后，页面顶部一块不再重绘（4399 实测右半边整片白）。
判据（可复现、可自动量）：`capturePage()` 位图的"上区内容右边界"。

| 窗口 | 停靠侧 | 上区内容右边界 | 结论 |
| --- | --- | --- | --- |
| 1100×760 | right | 686 CSS（正常 1060） | 白边 |
| 1100×760 | left | 688 CSS | 白边 |
| 1100×760 | bottom | 1060 CSS | 正常 |
| 1600×1000 | right | 1561 CSS（该宽度满幅） | 正常 |

- 触发条件收窄为：**侧停靠 + 页面被挤很窄（545 CSS，站点有横向溢出）+ 窗口本身不大**。
- **已经排除**（别再试）：窗口级 1px 抖动、视图 `setVisible` 隐/显、`setZoomFactor` 微抖、页面 `display:none` 一帧、
  `transform: translateZ(0)` 重建合成层——五种都无效。
- DOM 侧 `innerWidth/clientWidth/skinRect` **始终正常**（1085）→ 不是布局，是**绘制层**。
  `capturePage()` 里也是白的 → 不是"合成器残留"。
- 同一现象也出现在"运行期 `setDockSide` 改侧"时（已从代码中删除），所以那条不是唯一诱因。

### 3.1 2026-11-28 晚的补充

- 另一个会话加了 `refreshPageSurface`（DevTools 开/关时摘下页面视图再挂回去 + 派发 `resize`），
  日志能看到 `[devtools] opened/closed: reattached page surface …`；
  但当时用同一判据复测 **4399 / 1100×760 / 右侧停靠**：关闭后 1 s / 4 s / 7 s 都是 **686**（白边仍在）→
  这条修法在该场景下的有效性待确认（见报告 §3.6.2）。
- 该修法引入过一个回归：**摘挂视图会清空焦点** → "F12 打开后按 F12 关不掉"。已修（报告 §3.7）：
  摘挂前记 `getFocusedWebContents()`，挂回后 `focus()` 还原；用例先等 700 ms 再断言焦点仍在 DevTools。

### 3.2 2026-11-28 晚二次复核：**确认存在**，但自动判据三版全错

第一次复核得出"复现不出来"，是**判据错了**：当时用"上区最右边一个非白像素"，而 4399 页面右侧
有一条**固定侧栏**（x≈1600）和纹理背景，于是永远报满幅。改成落盘 PNG 用肉眼比对后，症状一目了然：

| 图 | 内容列右边界（设备像素 / CSS） |
| --- | --- |
| `1-baseline.png`（开 DevTools 前） | ~1548 / **1032**（绿色导航条与行内容铺到右侧） |
| `3-closed.png`（关闭后 4 s） | ~952 / **635** ← 内容列停在旧宽度，右侧只剩背景与侧栏 |

证据图（已入库）：

| 开 DevTools 前（正常） | 关闭后（内容列停在旧宽度） |
| --- | --- |
| ![baseline](../evidence/screenshots/2026-11-28-white-edge-baseline.png) | ![closed](../evidence/screenshots/2026-11-28-white-edge-closed.png) |

**OS 级截图**（`capture_window`，绕开 Electron，`docs/evidence/screenshots/2026-11-28-white-edge-os.png`）
与 `capturePage()` 一致 → 不是截图假象，屏幕上就是这样。

这三套自动判据都被 4399 骗过，写进来免得下次再走一遍：

| 判据 | 被什么骗 |
| --- | --- |
| A「上区最右边非白像素」 | 右侧**固定侧栏** |
| B「最宽的实心同色横向带」 | 页面**背景色带/背景图**，且会随内容切换对象而漂 |
| C「每列颜色丰富度」 | 4399 的**纹理背景**本身颜色就丰富 |

**同时否掉了几个此前没试过的补救动作**（都在同一轮里测量）：

| 动作 | 结果 |
| --- | --- |
| `webContents.invalidate()`（整块重画） | 无效 |
| 页面滚动微扰（`scrollBy(0,2)` 再回来） | 无效 |
| **重新加载**（`contents.reload()`） | **无效** ← 与"刷新才恢复"的旧结论冲突 |
| 视图级 1px 缩→放（`view.setBounds`） | 无效 |

**性质判定（有数据）**：关闭后 DOM 完全正确 —— `innerWidth` 1101、`body` 主列宽度与基线逐项相同
（`[1086, 978, ...]`），所以**不是布局**；而 `invalidate`/滚动/重载/视图微扰全部无效，说明卡的既不是
"脏区域没重画"也不是页面自身的栅格，而是**嵌入表面本身停在旧宽度**。这条结论把范围收窄到了
`WebContentsView` 的 SurfaceEmbed / 合成器一层。

**为什么本地 fixture 复现不出来**（试了三版：横向溢出 / 仿 4399 结构 / 再加跨源广告 iframe）：
三版在基线-关闭之间所有判据都完全一致。所以触发条件里还有 4399 特有的东西没被复制出来
（候选：真实广告 iframe 的跨进程 surface、`<video>`/Flash 层、图片解码层）——**没有继续猜**。

### 3.3 根因与修复（0012，已完成）

**根因是内核里的两条，不是应用层：**

1. **停靠过渡里页面被按整窗宽摆了一帧。** 换停靠侧是 `close-then-show`：
   `SetIsDocked()` → `CloseDevTools()` → `DeprecatedLayoutImmediately()`。这一拍 DevTools 视图已经隐藏，
   `Layout()` 走"DevTools 未显示"分支，把页面设成**整个容器**；而此时前端还没上报页面矩形
   （`strategy_` 为空），`ApplyDevToolsContentsResizingStrategy()` 也回落成"整个容器"。
   实测时间线：`innerWidth` 545 → **1100** → 545，跨约 180 ms。
2. **隐藏带焦点的视图时焦点被交给页面。** `views` 框架把焦点移给"下一个可聚焦视图"（页面视图），
   Blink 于是恢复上次聚焦的元素并把它滚进视野。4399 那个元素是 `<a class="skinlk-r" style="width:450px">`
   （页面本身没有 `autofocus`），落在文档 x≈450 处 —— 视口只剩 531 宽，于是横滚 675。

两条叠起来，页面就停在横向滚动位置上；而站点普遍写 `html{overflow-x:hidden}`，
裁剪区固定从文档 x=0 起算，被横滚之后只剩左侧一条内容可见 —— 就是"右边一片白"。

**修复（[`0012-devtools-dock-keeps-page-scroll.patch`](../kernel/0012-devtools-dock-keeps-page-scroll.patch)）**：

| 位置 | 改动 |
| --- | --- |
| `InspectableWebContentsView::SetIsDocked()` | 进出过渡时置 `in_dock_transition_`，并把页面视图的 `FocusBehavior` 临时改成 `NEVER`（挡住上面第 2 条） |
| `InspectableWebContentsView::CloseDevTools()` | 隐藏 DevTools 视图前后同样挡住焦点转移（这条覆盖"正常关闭"路径） |
| `InspectableWebContentsView::Layout()` | 过渡期间不走"撑满容器"分支，页面矩形保持不变（挡住上面第 1 条） |
| `InspectableWebContents::CloseDevTools()` | 不再把焦点还给被检查页面 —— 后面紧接着就丢了，交给应用按"窗口是否在前台"决定 |

**验证（同一份本地副本，判据是 `window.scrollX`，免疫页面元素差异）**：

| 内核 | 停靠前 | 停靠后 | 关闭后 |
| --- | --- | --- | --- |
| 0010+0011（负样本） | 0 | **675** | **675** |
| 0010+0011+0012 | 0 | **0** | **0** |

像素判据同时转正：`3-closed.png` 与基线差异从 **74.9% → 0.3%**（0.3% 是页面轮播/动画噪声）。

回归门禁：[`app/tests/smoke/devtools-dock-scroll.test.cjs`](../../app/tests/smoke/devtools-dock-scroll.test.cjs)
（前台；断言三个时刻 `scrollX === 0`，并校验"停靠确实把视口挤窄"这个前置条件）。
**负样本已验证**：卸掉 0012 的内核下这条用例会红。
### 3.4 老项目为什么没踩到（2026-11-28 深夜补）

同一个用户、同一类站点，老项目 `D:\java_workspace\BaoFlashBrowser` 从来没报过白边。
查它的源码，答案是：**它根本不用停靠型 DevTools。**

| 位置 | 用法 |
| --- | --- |
| `src/main/modules/tabs.ts:728` | 右键「检查元素」→ `openDevTools({ mode: 'detach' })` |
| `src/main/modules/tabs.ts:979` | `openDevTools(tabId)` → 同上，`detach` |
| `src/main/modules/devtoolbox-snapshot.ts:85` | `win.webContents.openDevTools({ mode: 'detach' })` |

全仓**没有任何一处**用 `bottom` / `left` / `right`。F12 绑的是自研的 `devtoolbox`
（`BrowserView` 承载的独立 DevTools 前端，`devtoolbox-host.ts`），压根不走 Electron 的停靠实现。

实测印证（4399 本地副本 @1100×760，官方 39.8.10，每档多次）：

| `openDevTools({mode})` | 关闭后 `scrollX` |
| --- | --- |
| `right` | **398 每次都中**（4/4） |
| `bottom` | 0（16 次里只中了 1 次，见下） |
| `detach` | **0，4/4 从不中** |

`detach` 之所以免疫：独立窗口不改变页面视口宽度，那个"挤窄 → 恢复焦点 → 横滚"的链条整条不存在。
所以**老项目不是"规避"了，而是从来没走进这个分支**。

这也纠正了本文档早先的一句话「下部停靠是唯一没有白边的选择」（`persistence.md` §3.6.1、
ADR-0005 后果节）：下部停靠**不是**完全免疫 —— 16 次里出现过 1 次 `scrollX=398`。
它只是不改变视口宽度，把触发概率压得很低，而 `right` 是**必然**触发（视口 1100 → 545）。
根因（焦点转移）与停靠侧无关；停靠侧只决定"页面有多容易被挤进那个窗口"。

## 4. 已经踩过的坑（省时间用）

1. `devtools-opened` 触发时 `devToolsWebContents` 还是 **null**（约 500 ms 后才就绪）→ 必须轮询等。
2. DevTools 的 WebContents **不发** `before-input-event`（监听数 1、真实按键进 DOM、回调 0 次）。
3. 在 `console-message` 回调里直接 `closeDevTools()` → 主进程退出（`0xFFFF0003`）；必须 `setImmediate`。
4. 分区 `Preferences` 是**异步落盘**的，读文件会拿到上一个值（"设右侧重开变下侧"就是这么来的）。
5. Electron 的 WCO 保护（`titleBarStyle:'hidden'` + `titleBarOverlay` → `right → undocked`）**到 v47 nightly 都没改**，
   上游 [issue #35715](https://github.com/electron/electron/issues/35715) 自 2022 年没有 PR → 不能等升级。
6. 窗口化 1100×760（dpr 1.5 = 1650×1140 设备像素）才是用户的实际窗口；1600×1000 复现不出白边。

## 5. 待用户决定

**已选：继续查根因（有预算上限）**。2026-11-28 晚复核结论是"当前复现不出来"（§3.2），
所以这条现在不是"待选方向"，而是"等真实复现"。若再次出现且查不动，仍是这三个方向：
默认下部停靠 / 宽度阈值 / 开上游 issue（后者复现要素齐全，是唯一能真正闭环的路径）。

## 6. 相关文档

- 报告（全过程 + 证据）：`docs/reports/2026-11-28-devtools-f12.md`、`docs/reports/2026-11-28-devtools-persistence.md`（§3.5 根因、§3.6/§3.6.1 白边）
- 决策：`docs/adr/0005-devtools-right-dock-kernel-patch.md`
- 内核：`docs/kernel/README.md` 的"DevTools 右侧停靠（0010）"小节、`docs/kernel/patch-candidates.md` §10
- 探针：`app/scripts/probe-devtools-{behavior,modes,eui,realkeys,dock-popup}.cjs`、`probe-f12-devtools.cjs`
