# DevTools 交接（2026-11-28 晚）

给新会话的最小事实集。**先读这份，别从头重查**。

## 0. 当前状态一句话

DevTools 的入口、关闭键、语言、停靠记忆、右侧停靠**都已修完并验证**，内核也已按 0011 重建
（RTL 下 left 保护不再被开关误跳过）。**白边根因已定位（2026-11-28 收尾）：不是绘制问题，是页面被横向滚走了** ——
4399 文档 1483 CSS、视口 1086，停靠时 Chromium 把 `scrollX` 从 0 推到 397，关闭后不还原；
把 `scrollX` 归零后与基线**逐像素 0.0% 差异**。两个修复方向都试过并失败（还原横滚会被再次覆盖；
打开侧不摘挂也没用，那个瞬态回到整窗宽是 Chromium 停靠过渡自身行为）。**临时手段：把横向滚动条拖回最左。**
详见 §3.3。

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

## 3. 白边（**确认存在、只剩 4399 这类页面能触发**；自动判据三版全错，靠图判）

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

### 3.3 根因：**不是绘制，是页面被横向滚走了**（2026-11-28 收尾定位）

之前所有版本（包括本文档 §3 的"判定为绘制层问题"）都是错的。真正的机制：

4399 的文档宽度 **1483 CSS**，而窗口 1100 的时间线实测是：

```
打开 DevTools 后    0 ms   scrollX=0    innerWidth=546     ← 已停靠，还没滚
                  50 ms   scrollX=397  innerWidth=1101     ← 视口瞬间回到整窗宽，横滚同时跳走
                 100 ms   scrollX=397  innerWidth=546      ← 挤回 546，横滚留在 397
关闭 DevTools 后          scrollX=397  innerWidth=1101     ← 视口恢复，横滚**不还原**
```

于是用户看到的是**文档 x∈[397,1498] 这一段**：左侧被切掉（截图里左边缘是"堂""仙堂"这种半截字），
右侧越过文档末尾只剩背景 —— 看上去就像"内容停在旧宽度、右边一片白"。

**决定性证据**：把 `scrollX` 归零后重新截图，与基线**逐像素 0.0% 差异**（三套判据 A/B/C 也全部回到基线值）。

这解释了此前所有"反常"观测：

| 观测 | 为什么会这样 |
| --- | --- |
| DOM 完全正常（innerWidth 1101、body 主列宽度与基线一致） | 布局确实没变，变的只是滚动位置 |
| `reload()` 无效 | **Chromium 重载会恢复滚动位置** |
| `invalidate()` / 视图微扰 / 窗口改尺寸无效 | 都不是滚动的事 |
| 我早先那次"滚动微扰"无效 | 我只动了**纵轴**（`scrollBy(0,2)`），而这里是横轴 |
| 旧结论"刷新才恢复" | 重新导航（而不是 reload）会把滚动重置到 0 |

**修复尝试（均失败，已撤回代码，不留死代码）**：

1. 关闭时把 `scrollX` 还原成停靠前的值 —— 会被随后的一次滚动重新覆盖；
2. 打开侧不做摘挂（怀疑是我们的 `reattached page surface 1101x674` 把视口撑回整窗宽）—— 关掉之后
   那个"瞬态 1101"依旧出现，说明它是 Chromium 停靠过渡自身的行为，不是应用能改的。

**临时手段**：把横向滚动条拖回最左即可恢复（无需刷新）。
### 3.4 完整因果链（2026-11-28 收尾，全部有数据）

用"把页面整份存到本地 + 逐条剥离 + 25 ms 时序采样"定位到下面这条链，**每一环都有实测**：

1. **停靠把视口挤窄**：1100 → 545 CSS（底部停靠不挤宽度，所以完全不出这个问题）。
2. **停靠过渡里页面 widget 有一帧被按整窗宽（1100）布局**，随后缩回 545：

   ```
   0–225 ms  w=1100  x=0    active=BODY
   250 ms    w=545   x=0    active=BODY      ← 挤窄
   350 ms    w=1100  x=398  active=A.skinlk-r ← 瞬态整窗宽；聚焦与横滚在同一次采样里发生
   375 ms+   w=545   x=398  active=A.skinlk-r
   ```

   关掉应用侧摘挂自愈后**同样出现**（`BAO_NO_DEVTOOLS_SURFACE_REFRESH=1` 复测一致），
   所以这一帧来自 Chromium 的停靠过渡，不是应用加的。
3. **被聚焦的是页面里的一个 450px 空白热区** `<a class="skinlk-r" style="width:450px">`（页面无 `autofocus`，
   停靠前 `activeElement` 是 `BODY`）。聚焦触发"滚进视野" → 横向滚动 398。
4. **站点 `html{overflow-x:hidden}`**：裁剪区固定从文档 x=0 起 545 宽，被横滚 398 后可见部分只剩
   视口左侧 ~147 CSS —— 就是用户看到的"左边一条内容、右边全白"。
5. 关闭 DevTools 后视口恢复 1100，**横滚不还原**，所以关闭后依旧错位。

**离线二分（本地保存的副本，可稳定复现）**：

| 变体 | 是否复现 |
| --- | --- |
| 原始副本 / 控制组 | 是（398） |
| 去掉全部 JS | **仍然复现** → 不是站点脚本 |
| 去掉全部 CSS | **不复现（0）** → 触发条件在 CSS |
| 只保留 `index_files/index20250612.css` | **复现** |
| 其余 6 个样式表逐个单独加载 | 都不复现 |
| 把 `overflow-x` 覆盖成 `visible` | 仍滚 398（但**白边消失**，因为不再有裁剪） |
| 去掉 body 背景图 | 仍复现 |

`index20250612.css` 里有 `width: 1872px`（L1739/L1766），与停靠期间测到的 `widestBand.w = 1872` 一致。
**本地 fixture 照着这条 CSS 抄（`overflow-x:hidden` + 定宽 + 1872px 元素）仍不复现** ——
说明还差"页面自身宽到能被滚 398"这个量级条件，fixture 的宽度分布不同。

**下一步（需要动内核）**：第 2 步那一帧"停靠期间按整窗宽布局"才是可下手的地方。计划在
`shell/browser/ui/native_window_views.cc` 的 `Layout()` 与 `inspectable_web_contents.cc` 的
停靠相关调用里加临时日志，重建后看这次 1100 宽是从哪条路径写下去的；确认后在源头禁止
"停靠期间把页面按整窗宽布局"，而不是事后还原滚动位置（后者试过，会被再次覆盖）。

**预防 vs 纠正**：用户明确要求"阻止错误发生"。事后还原 `scrollX` 已试过并失败（会被随后一次滚动覆盖），
方向应改为**不产生那一帧错误宽度**。
### 3.5 复现工具

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
node scripts/probe-white-edge.cjs                 # 4399；产物在 app\.cache\probe-white-edge\*.png
node scripts/probe-white-edge.cjs --dock=left
node scripts/probe-white-edge.cjs --fixture=1     # 本地 fixture（含跨源广告 iframe），当前不复现
node scripts/probe-white-edge.cjs --hold=45000    # 收尾后停住，供 OS 级截图
```

脚本会把「基线 / 挤窄 / 关闭后 / 滚动微扰 / 重载 / 视图微扰」六张 PNG 与 `metrics.json` 落盘。
**结论只看图**（`1-baseline.png` vs `3-closed.png`）；三套数字只作旁证，它们已知会被 4399 骗。

原先的自动门禁 `tests/smoke/devtools-white-edge.test.cjs` 已**删除**：它守的判据正是上面被证伪的 A。
宁可没有门禁，也不要一个永远绿的假门禁。

### 3.6 下一步

按"证据 → 代价"排序：

1. **产品规避**（零成本、零风险）：窄窗口默认下部停靠，右侧只留给宽窗口。症状直接消失。
2. **上游 issue**：现在有 OS 级截图 + DOM 对照 + 六个动作的排除表，比之前任何时候都完整。
3. **继续查嵌入层**：需要对 Chromium 合成器/`SurfaceEmbed` 做更强的手段（重新 attach 一个新
   `WebContentsView` 会丢页面状态，对 Flash 浏览器不可接受），成本最高。

**RTL 那条与白边无关，且已经实测完毕**。关键坑：RTL 需要对应的**语言包**（`locales/ar.pak`），
而运行时里只有 `en-US.pak` / `zh-CN.pak` —— 缺 pak 时 `--lang=ar` 会被**静默忽略**
（`getLocale()` 仍返回 zh-CN），看起来像"开关没生效"。补上 pak 后立刻变 `ar`，
**不需要改 Windows 显示语言**（`--force-ui-direction=rtl` 也验证过，无效，别再用）。

0011 的三条行为断言（`scripts/probe-devtools-rtl.cjs`，会自己临时补 pak 并在测完删除）：

| 场景 | 期望 | 实测 |
| --- | --- | --- |
| RTL + 偏好 left | 保护生效 → **不停靠** | `innerWidth 1101 → 1101` ✓ |
| RTL + 偏好 right | 0011 只为 right 开口子 → 停靠 | `1101 → 546` ✓ |
| LTR + 偏好 left | 对照：不受 RTL 保护影响 → 停靠 | `1101 → 546` ✓ |

同一探针对**旧内核**（`backup/electron.exe.before-0011` 拷回运行时目录）跑第一条得到 `1101 → 546`
（停靠了），即 0010 的行为 —— 这就是 0011 修掉的那条。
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
