# DevTools 交接（2026-11-28 晚）

给新会话的最小事实集。**先读这份，别从头重查**。

## 0. 当前状态一句话

DevTools 的入口、关闭键、语言、停靠记忆、右侧停靠**都已修完并验证**，内核也已按 0011 重建
（RTL 下 left 保护不再被开关误跳过）。**白边这一条当前无法复现**（§3.2：4399 + 1100×760 + 左/右停靠 +
两条关闭路径，关闭后都是满幅；连摘挂自愈关掉也不复现）——判据与门禁用例留在原地当仲裁，
下次有人再报，按 §3.2 的命令一步就能验证。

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

## 3. 白边（**当前无法复现**；判据与门禁已就位）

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

### 3.2 2026-11-28 晚二次复核：**复现不出来**

像素门禁写实之后（`app/tests/smoke/devtools-white-edge.test.cjs`：预置分区停靠偏好、按真实加载判定就绪、
左右两侧、页面键与 DevTools 焦点两条关闭路径），在 4399 上连测：

| 停靠 | 关闭键落点 | 挤窄后 innerWidth | 关闭后 4 s 上区内容右边界 |
| --- | --- | --- | --- |
| right | 页面 | 546 | **1648 / 1652（满幅）** |
| right | DevTools 前端 | 546 | **1648 / 1652（满幅）** |
| left | 页面 | 546 | **1648 / 1652（满幅）** |
| left | DevTools 前端 | 546 | **1648 / 1652（满幅）** |

- 几何与文档一致（1100×760 @dpr 1.5 → 1652 设备像素，挤窄到 546 CSS）。
- **把摘挂自愈整条关掉**（`BAO_NO_DEVTOOLS_SURFACE_REFRESH=1`）之后仍然满幅 → 现在没有症状可挡，
  所以"这条自愈到底有没有用"这个问题**用这条路回答不了**：不能写成"修好了"。
- 结论：本机当前构建**复现不出来**。要么是区间内别的改动顺带修掉了，要么与环境有关
  （GPU/驱动、多显示器、DPI、窗口是否真被前台激活）。没有再猜——判据留着，它才是这条 bug 的仲裁。

**下次有人报白边时怎么查**：

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
$env:BAO_WHITE_EDGE = '1'                 # 去掉 skip
$env:BAO_WHITE_EDGE_URL = 'https://www.4399.com/'
# 可选：BAO_WHITE_EDGE_DOCK=left|right、BAO_WHITE_EDGE_FOCUS=devtools
node scripts/test.cjs smoke --only=devtools-white-edge --foreground --serial
```

红了就是抓到了，日志里直接有"内容右边界 / 位图宽度"两个数；绿就说明当次环境/构建没有这个症状。
需要报告者提供：**是否仍能看到**、**显示器/缩放**、**是否多显示器**、以及一张截图（白边位置比数字更直观）。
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
