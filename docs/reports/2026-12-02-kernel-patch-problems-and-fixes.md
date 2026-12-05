# 内核补丁方案的问题与解决方案

- 日期：2026-12-02（**2026-12-04 按 156 基线修订**）
- 状态：**待决策**（P0 两项可立即执行，不需要编译）
- **2026-12-04 修订说明**：PPAPI 已成功移植到 **Chromium 156 / Electron 45.5.0** 并进了游戏
  （[156 落地记录](port/2026-12-04-156-flash-ingame.md)）。原 P3「要不要投 9.6–14.1 天移植」
  **已完成**；P0/P1 的判定按 156 基线重算，见 [§5 156 基线修订](#5-156-基线修订2026-12-04)。
- **2026-12-04 二次修订（自我纠错）**：§5.2 第一版曾写「0012 的横滚在 156 上不复现」，**该结论是错的**，
  已用当初提 issue 的官方 `repro.js` 重测并改正为「**3/3 复现**」。错误成因与教训见 §5.2 的失败留档。
- 依据：[同行调研裁决](2026-12-02-peer-survey-verdict.md) ·
  [老项目架构对照](2026-12-02-legacy-architecture-comparison.md) ·
  [Electron 层补丁面](port/2026-11-30-electron-layer-patch-surface.md) ·
  源码复核（`D:\electron-build-142\cr\src\electron`、`app/src/main/`、`D:\java_workspace\BaoFlashBrowser`）
- 面向：项目负责人 + 后续接手内核/外壳的工程师

---

## 0. 一页结论

**方案本身成立，问题不在"功能对不对"，在"还能不能维护、能不能自证"。**

| # | 问题 | 严重度 | 能否消除 |
|---|---|---|---|
| 1 | 每升一次内核就要手动 rebase 61 行，且永远等不到上游修好 | 高 | **能压到 ~10 行**（P1） |
| 2 | 0003/0006 在补**老项目架构的遗产**（E11 没有 `setVisible`，只能把视图移出屏幕） | 中 | 部分（P0） |
| 3 | ~~0008 的机制解释是错的~~ | ~~中~~ | ✅ **已 A/B，结论：删**（[2026-12-04 报告](2026-12-04-patch-0008-resize-band-ab.md)） |
| 4 | 补丁账目无法自证"这个 exe = 这 11 份补丁" | 中 | 能（P2） |
| 5 | 无 CI，运行时不在仓库，全靠人工 Runbook | 中 | 能（P2） |
| 6 | ~~全部锁死在 EOL 的 Electron 39.8.10 上~~ | ~~最高~~ | ✅ **已完成**：已移植到 156 / Electron 45.5.0（2026-12-04） |

> **修订（2026-12-04）**：第 6 条已闭环。**但第 1 条不会因此消失**——见 §5.1：
> 156 上那段 WCO 覆写**一字未改**，补丁仍要重写一遍，只是这次从 stock 开始、没有历史包袱。

**必须先说清的一点**：第 6 条跟 Flash 无关。ADR-0005 已实测证明——把 Flash 摘掉，
那 4 份自研补丁在官方 Electron 45.5.0 上**一份都没少**。所以"等哪天不要 Flash 了就轻松了"
这个预期是错的。

---

## 1. 现状量化

```
12 份补丁：+366 / −59 行，32 个文件
扣掉上游已收的 4 份（0004/0005/0006/0007）：+235 / −46 行
落在 electron 仓、每次升级必 rebase：61 行 / 3 文件
构建成本：增量 2–4 小时；全新 7 小时 23 分；内核树 47.4 GB
```

| 补丁 | 定位 | 行数 | 判定 |
|---|---|---|---|
| 0001 PPAPI 渲染进程插件路径 | 独有需求 | +20/−6 | **保留** |
| 0002 Windows PPAPI 进程沙箱 | 独有需求 | +50/−26 | **保留** |
| 0003 隐藏视图拖动区（#51200） | 自造状态 | +7/−1 | **待核** |
| 0004 Wrappable 延迟析构（#50688） | 上游已收 | +34/−3 | **删** |
| 0005 render-process-gone 时序（#51900） | 上游已收 | +33/−2 | **删** |
| 0006 摘挂视图 bounds（#53031） | 自造状态 | +20/−3 | **删** |
| 0007 webContents.clone（#49959） | 上游已收 | +44/−1 | **删** |
| 0008 无边框缩放带 DPI | 立论存疑 | +16/−2 | **删**（A/B 已证 v45 不需要） |
| 0009 PPAPI 字体管线 | 独有需求 | +79/−3 | **保留** |
| 0010 DevTools 右侧停靠（WCO） | 产品定义 | +8/−1 | **压缩** |
| 0011 同上 RTL 收窄 | 产品定义 | +9/−2 | **压缩** |
| 0012 停靠不横滚页面 | 产品定义 | +46/−2 | **保留但降级** |

---

## 2. 问题逐条展开

### 问题 1：每次升级都还一笔还不完的债

**现象**：0010/0011/0012 共 61 行落在 Electron 仓。v39→v45 时这段代码被上游搬了家
（`LoadCompleted()` → `ShowDevTools(bool)`）并加了重入保护，导致**双向冲突**
（[补丁面 §5](port/2026-11-30-electron-layer-patch-surface.md) 已记录）。

**根因**：这些补丁在**逆着一个被上游声明为 intentional 的设计**打补丁。

- [#35715](https://github.com/electron/electron/issues/35715) 2022 年**修好过**，
  修复只有 9 行（[#35754](https://github.com/electron/electron/pull/35754)，把 `mode` 解析挪到 WCO 判断之后）。
- 后来一次重构把覆写从 `OpenDevTools()` 搬到了 `InspectableWebContents::LoadCompleted()`，
  此处"用户有没有显式指定 mode"这个信息已经不存在，**逃逸口失效**。
  本地复核：覆写块在 `inspectable_web_contents.cc:603-611`，是 `if (dock_state_.empty())`
  那个 pref 恢复块的**兄弟节点**，不在内部，所以永远执行。
- [#51159](https://github.com/electron/electron/issues/51159)（提的正是 v39.2.6 我们的线）
  被 `codebytere` 2026-08-23 以 `not_planned` 关闭：
  > "this is intentional: with window controls overlay enabled we force right/left-docked
  > devtools to undocked because the docked layout collides with the overlay"

**后果**：这不是"等 bug 修好就没事"，而是**每次升级都要重新对抗同一段代码，永远等不到自动消失**。

**但上游的理由对我们不成立**：我们的页面视图 y 从 87 DIP 才开始
（`TAB_BAR_HEIGHT 41 + TOOLBAR_HEIGHT 46`，[`app/src/shared/browser.ts:19-20`](../../app/src/shared/browser.ts)），
WCO 悬浮按钮带高度只有 41，完全落在标签栏那一行，**与页面视图零重叠**。
上游担心的是"页面占满整个窗口"的应用——我们不是。这解释了为什么我们的补丁至今没出过视觉问题。

---

### 问题 2：两份补丁在补"老项目架构的遗产"

> 老项目跑在 Electron 11.5.0，**没有 `View.setVisible()`**，想藏一个视图只能把它移出屏幕
> （`tabs.ts:79` 的 `HIDDEN_BOUNDS = {x:-9999, y:-9999, width:1, height:1}`，
> 且 `:523` 是"创建即 `addBrowserView`、之后永不摘除"）。
> 新项目换到 E39 后改成了摘挂式，**但错误态那条路径仍保留着老的隐藏语义**。
> 完整因果链与证据见 [老项目架构对照](2026-12-02-legacy-architecture-comparison.md) §2。

#### 2.1 0003（隐藏视图仍贡献拖动区）—— **待核，可能仍然有用**

同行 **min** 的做法（`main/viewManager.js:278-293`）：切标签时把所有其他视图
`removeChildView` 掉，一次只挂一个，并在同一次 IPC 里立刻重设 bounds。
因为从不"藏起来"，**根本不存在"隐藏视图还贡献 `-webkit-app-region`"这个状态**。

我们的 `select()`（`browser-window.ts:2394-2401`）也已经是摘挂式。**但**复核发现
我们**仍然会进入"已挂载但隐藏"的状态**：

| 位置 | 代码 | 状态 |
|---|---|---|
| `browser-window.ts:1052` | `active.view.setVisible(!active.error)` | 加载失败/崩溃时**视图还挂在树上，只是不可见** |
| `browser-window.ts:1568` | `view.setVisible(!tab.error)` | 同上（DevTools 重挂路径） |

这正是 0003 要防护的状态（`electron_api_web_contents_view.cc:90` `${GetVisible()} → HTNOWHERE`）。

> **结论修正**：我在[裁决报告](2026-12-02-peer-survey-verdict.md)里把 0003 写成"确实多余"，
> **不准确**。准确说法是：**0003 之所以需要，是因为我们用 `setVisible(false)` 表达"页面出错"。**
> 如果改成"出错时把视图摘掉、由外壳画错误页"，0003 就可以删。这是应用层重构，不是删补丁。
>
> **源头已查明（2026-12-02 补记）**：这条"隐藏语义"不是我们自己发明的，是**老项目架构的直系遗产**。
> 老项目跑在 Electron 11.5.0，没有 `View.setVisible()`，只能把视图移到屏幕外
> （`D:\java_workspace\BaoFlashBrowser\src\main\modules\tabs.ts:79` 的 `HIDDEN_BOUNDS`，
> 以及 `:523` 的"创建即 `addBrowserView`、永不摘除"）。
> 新项目换到 E39 后改成了摘挂式，但**错误态这条路径仍保留了老的隐藏语义**。
> 完整因果链见 [老项目对照](2026-12-02-legacy-architecture-comparison.md) §2。

#### 2.2 0006（摘挂视图 bounds）—— **可以删，但先确认调用顺序**

0006 修的是：视图不在 Widget 里时 `SetBoundsRect` 不会传播给 WebContents。

我们仍有"先 `setBounds` 后 `addChildView`"的顺序：

```
browser-window.ts:1566-1567   view.setBounds(bounds); window.contentView.addChildView(view)
browser-window.ts:2590-2592   attempt.view.setBounds(...); ...; addChildView(attempt.view)
```

但**这两处都是"先设一次、挂上后再由 `layout()` 补一次"**，所以即便没有 0006，
最终矩形也正确——0006 只影响"挂上之前那一瞬间 `innerWidth/innerHeight` 的读数"。
补丁记录里也写了这个缺口：*"`removeChildView` 后再 setBounds 仍 stale（E39 上不再触发 Layout，产品不依赖）"*。

**处置**：可随 0004/0005/0007 一起删，删后跑一次引擎切换 + 拖出/回挂冒烟确认无回归。

#### 2.3 0008（缩放带 DPI）—— **机制解释是错的**

补丁注释写"高 DPI 下命中点按设备像素到达"，但
[补丁面 §4](port/2026-11-30-electron-layer-patch-surface.md) 已证明这句是错的：
`DesktopWindowTreeHostWin::GetNonClientComponent` 在 142/156/159 三版都先 `ClientToDIPPoint()` 转 DIP。
而且实测带宽只有 DIP 模型预测的**一半**，说明中间还有一层没算清
（`WinFrameView`/`GetHTComponentForFrame` 的 `kResizeAreaCornerSize`，或窗口矩形与内容矩形的偏移）。

同行**没有一个**处理这个：min 是纯 CSS 规避——把拖动区从边缘内缩 3px 让出缩放带
（`css/windowControls.css:20-28`）。

> 这是最值得警惕的一类技术债：**注释里的机制是错的，但三档实测数据是真的**，
> 于是补丁一直靠"试出来的数字"活着，没人能判断它在新版本上还该不该存在。

---

### 问题 3：补丁账目无法自证

`kernel-manifest-check.cjs` 自己的注释写得很清楚：

> 它只读仓库，不碰内核树，也不判断「补丁内容对不对」——那需要重建才能回答。

所以现在能保证的只有四条：每份补丁都登记、三个清单不相交、路径存在、构建标识那条已应用。
**不能保证的是**：装机的 `electron.exe` 真的是由这 11 份补丁构成的。

SHA-256 只能证明"二进制没被换过"，不能证明"二进制 = 这 11 份补丁"。
一旦某次构建忘了带某份补丁、但重新算了 SHA 写进清单，账目依然"自洽"。

---

### 问题 4：没有 CI，运行时不在仓库

- 本仓**没有任何 CI**（`.github/workflows` 全部来自 `node_modules`）。
  所有内核验证都是本机手工命令。
- `app/.runtime/` 被 `.gitignore` 排除（`electron.exe` 单文件 221 MB）。
  README 明写：`ELECTRON_EXEC_PATH` **每个新 PowerShell 窗口都要重设**，不设则每条冒烟用例都红。

后果：新人无法自证环境正确，只能照 Runbook 人工做；
"补丁 → 二进制 → 测试"这条链中间是断的。

---

### 问题 5：锁死在 EOL 的 E39

- Electron 39 已停止支持，安全修复只能**单条回拣**（已归档 18 条候选）。
- 追新版的唯一路径是把 PPAPI 移植到 156/159，工期 **9.6–14.1 天**（不含 Electron 层）。
- 且 **Modern 分支（不自建内核）已被实测证伪后废弃**：摘掉 Flash，
  `0008`（resize band）仍缺、`0010/0011`（WCO 右停靠）仍被禁、`0012`（停靠横滚）仍复现，
  **一份都没被上游修掉，合计仍 84 行**。

---

## 3. 解决方案

### P0-a 删掉 4 份上游已收的补丁（零风险）

0004 / 0005 / 0006 / 0007 在 v45.3.2 上**已全部在上游**，含我们自己的注释和 spec 测试
（[补丁面 §1.1](port/2026-11-30-electron-layer-patch-surface.md)）。

处置：登记为 `unusedPatches` 或直接删除，重建时不带。
**注意**：删除后 `runtime-manifest.json` 与 `docs/kernel/README.md` §0 的"已进入二进制的补丁"
列表要同步改，否则 `npm run kernel:check` 会拦。

### P0-b 0008 行为 A/B —— ✅ **已完成（2026-12-04）：结论是删**

完整报告：[0008 A/B 结论](2026-12-04-patch-0008-resize-band-ab.md)。
stock 45.5.0 在 150%（DPI 144）下四边可抓带宽 **5–7 物理像素**（均值 6.2），
命中事先写死的判据第一条 "A 组边缘 ≥5 px ⇒ 不必要，整个删"。

| 边 | stock 45.5.0 | 我们 142（+0008） |
|---|---|---|
| 左 | 6 px | 7 px |
| 右 | 7 px | 8 px |
| 上 | **5 px** | 7 px |
| 下 | 7 px | 8 px |

**附带发现**：stock 45 的窗口比内容每边多出 7–8 px（请求 400×300 → 窗口 414×309），
正是 v45 `WinFrameView::ResizingBorderHitTest()` 的外部命中带路径（我们 142 上缺的 #50706）。
**v45 用"窗口向外扩一圈"拿到了更宽的命中带，不需要任何补丁。**

> 当年 142 上"实测 4 px → 7 px"的效果是真的，但补丁注释里的机制解释是错的
> （见 [补丁面 §4](port/2026-11-30-electron-layer-patch-surface.md)），而该缺陷在 v45 上已不存在。

### P0-c 决定 0003 的去留（应用层改造，非删补丁）

**为什么这不算"删补丁"**：0003 防护的是"视图挂在树上但不可见"这个状态。
这个状态本身就是老项目 `HIDDEN_BOUNDS` 的延续（E11 没有 `setVisible`，只能移出屏幕）。
新项目已经在切标签上改成了摘挂式，**只剩错误态这一条路径还在用老的隐藏语义**。

**二选一**：

| 方案 | 做法 | 代价 |
|---|---|---|
| **保留 0003** | 维持现状 | 继续背 7 行补丁 |
| **删 0003** | 页面加载失败/崩溃时**摘掉视图**（`removeChildView`），由外壳渲染错误页；不再用 `setVisible(false)` 表达错误态 | 改 `browser-window.ts:1052/1568` 两处 + 错误页绘制，需回归崩溃恢复气泡 |

**必须先处理的连带影响**：`shell-overlays.ts:259-263` 的 `forwardGutterMouse()` 依赖
`pageFrame()` 拿到页面视图的 `bounds`；出错态改成摘挂后，飞窗打开时 `pageFrame()` 会返回
`undefined`，投影边距里的鼠标将无法转发。改造时要么让外壳在错误态也提供等效矩形，
要么让该路径按"无页面"降级（本来也没有内容可转发）。

推荐先做 AB 验证：临时把 `layout()` 里的 `setVisible` 改成"出错即摘挂"，
跑一遍崩溃恢复与加载失败用例，确认错误页表现不退化，再决定。

### P1 把 0010/0011 从 61 行压到 ~10 行（半天 + 一次重建）

现在这 61 行里，很大一部分是在**从另一头补救**
（`CloseDevTools()` 夺回焦点、`Layout()` 冻结页面矩形、`in_dock_transition_` 标志位）。

更接近上游原意的写法是**把 WCO 块挪回 `if (dock_state_.empty())` 内部**——
即"只在用户没有显式指定停靠侧时，才套用强制取消停靠"。这恢复的正是 2022 年被文档化的行为
（#35754 的原意），且与上游"只在用户没表达意图时才自作主张"的原则一致，
比现在的命令行开关 `--bao-devtools-dock-right` 更少争议点。

```cpp
if (dock_state_.empty()) {
  ... pref 恢复 ...
  if (win && win->IsWindowControlsOverlayEnabled()) {   // ← 挪进这里
    if (IsAppRTL() && dock_state_ == "left") dock_state_ = "undocked";
    else if (dock_state_ == "right")         dock_state_ = "undocked";
  }
}
```

**边界要说清**：这**不能**替代 0012。横滚是 `CloseDevTools()` 的焦点交接引起的，
与停靠侧判断无关——我们自己的数据也证明了：`bottom` 停靠 16 次里中 1 次、
`right` 4/4 必中（[handoff:175-185](2026-11-28-devtools-handoff.md)），
说明**关闭停靠的 DevTools 本身就会触发**，不需要改停靠侧。

### P2 让账目可自证

目标：从"人守规矩"变成"工具能验"。最小可行做法：

1. **构建清单落盘**：`gn gen` 后把 `args.gn` + `git -C cr/src/electron rev-parse HEAD` +
   `git diff | sha256` 一起写成 `build-provenance.json`，随运行时一起打包。
2. **反查而非正查**：`runtime:check` 除了比 exe 哈希，再比 provenance 里的补丁集哈希——
   即"这份二进制对应的补丁集有没有变"。
3. **最小 CI**：哪怕只有一个 `workflow_dispatch`，跑 `npm run kernel:check` + `typecheck` + `unit`。
   完整的 smoke 需要内核，可以只跑不需要 `ELECTRON_EXEC_PATH` 的部分。

### P3 战略决策：要不要投 9.6–14.1 天移植 PPAPI —— ✅ **已完成（2026-12-04）**

**已执行**：PPAPI 已移植到 Chromium 156 / Electron 45.5.0，Flash 已进游戏。
记录见 [156 落地记录](port/2026-12-04-156-flash-ingame.md)。

现在的基线是 **stock 156 / Electron 45.5.0**（本地 `D:\electron-build-156\cr\src\electron`，
HEAD `432a0b2661`，`git status` 干净），**没有任何我们 142 时代的补丁**。
所以下面 §4 的每一条都要按"在 156 上从头搬"重新理解，而不是"在 142 上删"。

---

## 4. 执行顺序与验收

> **2026-12-04 修订**：步骤按 156 基线重排。原第 2 步（"删 0004/0005/0006/0007 登记"）
> 在 156 上退化为"**别搬它们**"——156 是从 stock 建的，本来就没有。

| 步骤 | 动作 | 验收判据 | 是否需要编译 |
|---|---|---|---|
| 1 | ~~0012 是否还复现~~ **已验：仍复现（3/3）**，见 §5.2 | — | **否（已完成）** |
| 2 | ~~0008 A/B 取样~~ **已验：v45 不需要，删**，见 [A/B 报告](2026-12-04-patch-0008-resize-band-ab.md) | stock 45.5.0 @150% 四边 5–7px，达判据 | **否（已完成）** |
| 3 | ~~在 156 上写 ~10 行的 WCO 改法~~ **已写好**：[0001-156](../kernel/0001-156-devtools-explicit-dock-side-wins.patch) | apply 正向/反向/叠加全过 | **否（已完成，待编译验证）** |
| 4 | ~~在 156 上重打 0012~~ **已写好**：[0002-156](../kernel/0002-156-devtools-dock-keeps-page-scroll.patch) | apply 正向/反向/叠加全过 | **否（已完成，待编译验证）** |
| 5 | 编译验证两个补丁 + 跑横滚/停靠用例 | `official repro.js` 出 `scrollX` 0/0/0；右侧真的停住 | **是** |
| 6 | ~~把 156 的补丁面写进 `runtime-manifest.json`~~ **已登记为 `pendingPatches`** | `kernel:check` 通过（11 应用 / 2 待构建 / 1 未采用） | **否（已完成）** |
| 7 | 编译通过后把两条从 `pendingPatches` 移到 `patches`，并把 0008 记为 `unusedPatches` | `kernel:check` 通过 + `runtime:check` 哈希匹配 | 否 |
| 8 | provenance + CI | 故意改一份补丁，`runtime:check` 必须报错 | 否 |
| 9 | **拆 `browser-window.ts`（5353 行）**，见 §5.4 | 每步 `typecheck + unit + smoke` 全绿，单文件 ≤ 800 行 | 否 |

**做第 5 步时最容易踩的坑**：`runtime-manifest.json` 现在仍指向 **142** 的 tag 和 11 份补丁。
156 一旦成为默认内核，这份清单会**直接骗人**。改的时候 `patches`、`docs/kernel/README.md` §0
的表格与 `kernel.patch` 构建标识三者必须同时改，否则账目自检会拦（规则见 `kernel-manifest-check.cjs`）。

---

## 5. 156 基线修订（2026-12-04）

### 5.1 结论一：WCO 覆写在 156 上**一字未改**，P1 依然成立

本地 45 树 `shell/browser/ui/inspectable_web_contents.cc:465-496`：

```cpp
if (can_dock_) {
  if (dock_state_.empty()) { ...pref 恢复... }        // 466-478
#if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
  auto* win = static_cast<NativeWindowViews*>(api_web_contents->owner_window());
  if (win && win->IsWindowControlsOverlayEnabled()) { // 487  ← 仍是兄弟节点
    if (IsAppRTL() && dock_state_ == "left") dock_state_ = "undocked";
    else if (dock_state_ == "right")         dock_state_ = "undocked";
  }
#endif
}
```

**实测确认**（stock 156 exe，`out/Testing`，45.5.0 / 156.0.8078.109）：

| 组 | 配置 | 打开 DevTools 后页面视口 | 结论 |
|---|---|---|---|
| A | `titleBarStyle:'hidden'` + `titleBarOverlay`（WCO 开） | 1100 → **1100** | **未停靠**（被改写为 undocked） |
| B | 不设 WCO（对照） | 1100 → **545** | 右侧停靠成功 |

⇒ **0010/0011 的病灶在 156 上完全存在**，必须重新打。但 v45 已经把这段收进 `if (can_dock_)`，
所以最优写法仍是把它再往里挪一层（进 `if (dock_state_.empty())`），≈10 行，**不需要命令行开关**。

### 5.2 结论二：0012 的横滚在 156 上**同样复现**（3/3）

用**当初提 issue 的那份官方 `repro.js`**（[`docs/reports/electron-issue-dock-scroll/repro.js`](electron-issue-dock-scroll/repro.js)）
在 stock 156 二进制上直跑：

```
scrollXBefore=0 innerWidth=1100 widest=1800 active=BODY#
scrollXDocked=0 innerWidth=545  active=BODY#
scrollXAfter=430 innerWidth=1100 active=A#target      ← 期望 0
REPRODUCED: page scrolled horizontally (docked=0, after=430)
```

连跑 3 次全部 `REPRODUCED`，`scrollX` 均为 **0 → 0 → 430**，
与 [issue #56086](https://github.com/electron/electron/issues/56086) 当初在 45.5.0 上记录的数字**完全一致**。

配合 45 的源码（病灶原样）：

- `inspectable_web_contents.cc:529` 仍然无条件 `if (!is_guest()) web_contents_->Focus();`
- `inspectable_web_contents_view.cc:206` 仍然 `devtools_web_view_->SetVisible(false);` 且无 `FocusBehavior::NEVER` 保护
- `SetIsDocked`（`:225`）仍是 close-then-show，没有 `in_dock_transition_`

⇒ **0012 在 156 上必须重打，和 142 一模一样。**

> **失败留档：我第一版探针得出"不复现"的结论是错的，原因已查明。**
>
> 第一版只做了 `el.focus()`，而正确条件必须同时满足三条（原文见 `repro.js` 头部注释）：
>
> 1. 停靠发生时**焦点必须在页面外**（外壳/工具栏上）；
> 2. 页面里要有一个"Blink 记得、但当前没有焦点"的元素 —— 靠 **`el.focus()` 之后再 `el.blur()`**；
> 3. 该元素要落在**被挤窄后的视口之外**，且页面声明 `html{overflow-x:hidden}`。
>
> 我只做了第 2 条的前半截（`focus()` 不 `blur()`），结果焦点**留在页面里**，第 1 条被破坏——
> 而 [issue 草稿](electron-issue-dock-scroll/ISSUE-DRAFT.md) §"现状" 里恰好把这种写法列为
> "不复现"的第 2 种尝试，我当时没照着核。
>
> 教训：**验证一个已归档的已知缺陷，必须用当初那份 repro，而不是自己重写一份**。
> 重写等于重新猜条件，而条件恰恰是这类缺陷最难的部分。

### 5.3 修订后的补丁面预期

| 补丁 | 142 上的判定 | **156 上的处置** |
|---|---|---|
| 0001/0002/0009（PPAPI） | 保留 | **已在 156 重新实现**（那是移植工作的主体） |
| 0003（#51200） | 需应用层改造才能删 | **不用搬**：`#51200` 修复本体在 v45 上游**逐字存在** |
| 0004/0005/0006/0007 | 删 | **不用搬**：本来就该在上游 |
| 0008 | **删** | **不用搬**：A/B 实测 stock 45.5.0 在 150% 下四边 5–7px，已达标（[报告](2026-12-04-patch-0008-resize-band-ab.md)） |
| 0010/0011 | 压缩到 ~10 行 | **必须重打**，采用 §5.1 的"挪进 `dock_state_.empty()`"写法 |
| 0012 | 保留 | **必须重打**：官方 `repro.js` 在 156 上 3/3 复现（`scrollX` 0→430），见 §5.2 |

⇒ **156 上的 Electron 层补丁面 = 2 份补丁 / 3 个文件 / +69 −13 行**（0008 已 A/B 判删）：

| 新编号 | 替代 | 内容 | 状态 |
|---|---|---|---|
| [`0001-156-devtools-explicit-dock-side-wins`](../kernel/0001-156-devtools-explicit-dock-side-wins.patch) | 142 的 0010 + 0011 | 把 WCO 覆写挪进 `if (dock_state_.empty())`，显式 `mode` 胜出。**不再需要 `--bao-devtools-dock-right` 开关**，RTL `left` 保护自动只在推断分支生效 | 已写，apply 验证通过，待编译 |
| [`0002-156-devtools-dock-keeps-page-scroll`](../kernel/0002-156-devtools-dock-keeps-page-scroll.patch) | 142 的 0012 | 遮挡过渡期不动页面矩形 + 不让焦点移交给页面 + 去掉 `CloseDevTools()` 的无条件 `Focus()` | 已写，apply 验证通过，待编译 |

两者按顺序叠加 `git apply` 均为 exit 0（0001 后 0002），总改动 `3 files changed, 69 insertions(+), 13 deletions(-)`，
已登记为 `runtime-manifest.json` 的 `pendingPatches`（`kernel:check` 通过：11 应用 / 2 待构建 / 1 未采用）。
比 142 时代少的是 0003/0004/0005/0006/0007 那 5 份——它们要么上游已自带，要么不必再碰。

### 5.4 应用层债：`browser-window.ts` 5353 行（2026-12-04 新增）

这不是内核补丁问题，但**和补丁同源**：它也是"对着老项目 + Chromium 抄"留下的。
老项目把同样的职责拆在 `tabs.ts`(1268) / `window.ts`(342) / `view-gate*.ts`(1007) /
`browserview-*.ts`(1061) 等多个文件里；我们合并成了一个 5353 行的单文件。

**为什么现在提**：156 切换会带来大量外壳改动（`kernel-features.ts`、
`devtools.ts` 的 `DockSide` 归一、视图路径），在一个 5353 行文件里做这些改动，
每一次都要全局推理。

#### 现状度量（客观数据）

```
browser-window.ts   5353 行
  ├─ 顶层闭包函数           117 个
  ├─ 闭包状态变量           ≈45 个（tabs / active / overlays / engineSequence …）
  ├─ ipcMain 注册           27 处（文件尾部 5072–5302 连续 230 行）
  ├─ window.on                  9 处
  └─ webContents 事件      22 处
最大的几个函数：run(399) / debugState(133) / bind(126) / guardContents(113) /
                runFavorites(117) / prepareEngineCandidate(76) / adoptTab(71) /
                sweepDiscard(68) / bindDevToolsSurface(66) / handleShortcut(61) / navigateTab(61)
```

**关键约束**：这 117 个函数共享**同一份闭包状态**。所以这次拆分**不是"移文件"**，
而是要先决定"状态归谁"。**直接剪切粘贴会失败**——每一次跨文件访问都要重新设计接口。

#### 拆分顺序（按"依赖倒置程度"从易到难，每步都要能独立验收）

> **2026-12-04 更正**：本表第一版把「IPC 注册块」列为**最容易**的第 1 阶段，理由是
> "它只依赖 `controllers.get(senderId)` 这个路由表"。**该判断是错的**——实测那段 230 行
> 直接引用了约 **24 个闭包成员**：
>
> ```
> overlays, controllers, run, runFavorites, runNtp,
> internalSnapshot, favoritesSnapshot, ntpSnapshot,
> internalSender, favoritesSender, historySender, ntpSender,
> openFavoritesPage, openHistoryPage, openHistoryVisit,
> refreshAllWindows, refreshBookmarks, refreshProjection,
> heartbeatPong, heartbeatReady, clearHistoryData, setSetting …
> ```
>
> 抽出去要么传 24 个参数，要么先造一个依赖对象——**那已经是重构，不是"搬家"**。
> 按本文自己定的规则（"需要新增 5 个以上参数就说明边界选错了"），IPC 块应**后置**。
> 下面的顺序已按实测修正。

| 阶段 | 抽什么 | 目标文件 | 为什么它最容易 | 风险 |
|---|---|---|---|---|
| **1** | **纯投影/快照函数（无副作用）** | `browser-projection.ts` | `describe`(97) / `state`(18) / `internalSnapshot` / `favoritesSnapshot` / `expandedProjection` / `faviconProjection` 都是入参 → 返回值的纯函数，**不碰闭包状态** | **低** |
| **2** | 标签生命周期 | `tab-lifecycle.ts` | `discardTab` / `revive` / `sweepDiscard` / `discardVerdict` / `markBackground` 自成一族，且 `activity-lease.ts` / `flash-presence` 已经是独立模块 | **中**（要搬 `discardBlocked` / `sweepInFlight` 等 5 个状态） |
| **3** | 引擎切换状态机 | `engine-switch.ts` | `createEngineAttempt` / `prepareEngineCandidate` / `commitEngineAttempt` / `cancelEngineSwitch` / `syncAttemptMount` / `detachAttemptView` 是一个完整的状态机，`LoadWaiter`(44 行) 可以整块带走 | **中**（`engineSequence` / `engineSwitch` 要一起搬） |
| **4** | 收藏夹/历史/NTP 页面动作 | `internal-actions.ts` | `runFavorites`(117) / `runNtp`(36) / `ntpState`(21) / `openHistoryVisit` / `applyImportedHtml` | **中** |
| **5** | **IPC 注册块**（原第 1） | `ipc/register-browser-ipc.ts` | 等 1–4 把依赖抽薄之后再做。届时目标不是"搬 230 行"，而是"把 27 个 handler 分别委托给上面几个模块" | **中**（前置完成前是**高**） |
| **6** | 能力层入口 | `capability-run` | `run`(399) 是最大的函数，但它是**能力路由的 switch**，可以按域再切 | **高** |
| **7** | 窗口/视图/几何 | `window-surface.ts` | `layout` / `pageBounds` / `createPageView` / `select` / `swapView` / 拖拽跟随 | **最高**（飞窗、DevTools、拖拽全耦合在这里） |

**建议停在阶段 4**。1–4 完成后文件降到约 **2800 行**，收益已经很大；
5–7 的收益递减而风险陡增，且那时文件已经可读了。

> **额外前置**：拆分应排在 **156 切换完成之后**。156 会改 `kernel-features.ts`、
> `devtools.ts` 的 `DockSide` 归一、视图路径——先拆再改等于同一批代码改两遍。

#### 每步的验收（不能省）

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
npm run typecheck          # 必须 0 错误
node scripts/test.cjs unit # 必须全绿
node scripts/test.cjs smoke --foreground --serial   # 视图/焦点类改动必须跑前台
```

**额外一条**：阶段 3/4/7 触碰视图与焦点，**必须**跑
`devtools-dock-scroll` 与 `overlay-prewarm-hidden` 两条用例——
它们是这次所有改动的敏感区（`forwardGutterMouse()` 依赖 `pageFrame()`，见 §P0-c）。

#### 明确不做的事

- **不改成 class**。117 个闭包函数改成 class 方法会引入 `this` 与初始化顺序问题，
  收益只是"看起来整洁"。保持函数 + 显式传参。
- **不在同一提交里既拆分又改行为**。拆分提交必须 `git diff` 只有移动与 import 变化。
- **不为拆而拆**：如果某块抽出去需要新增 5 个以上参数，说明边界选错了，换一块先做。

---

## 6. 这份文档没有解决的问题

1. ~~0012 该不该继续背着~~ **2026-12-04 已量**：官方 `repro.js` 在 stock 156 上 **3/3 复现**（§5.2），
   `scrollX` 0→430，与 issue #56086 当初在 45.5.0 上的数字一致 ⇒ **0012 在 156 上必须重打**。
   上游 [#56086](https://github.com/electron/electron/issues/56086) 仍 `open`，但唯一评论是模板检查 bot
   的自动关闭通知，**状态不稳定**；从 `main` 分支源码看三处相关代码都没加保护，短期不要指望上游。
2. **自托管 DevTools（`setDevToolsWebContents`）这条路**能把 DevTools 相关补丁全删且不丢功能
   （Vieb 已生产验证，Orca 在 43+ 也在用），但代价是约 300 行自研布局 + 继承
   39.x 的 DevTools 弹出菜单回归（[electron#49753](https://github.com/electron/electron/issues/49753)，
   39–42.9 全在回归窗口内）。**本轮不推荐**；但若 §5.1 的 ~10 行写法在下次升级仍冲突，应重新评估。
   > 注意：156 = Electron 45.5.0，**已在 43.4.1 之后**，所以 39.x 那条弹出菜单回归对 156 不成立——
   > 这条路的成本比在 39 上评估时更低了，值得下次重新算。
3. **0008 的真实机制**仍是未知。A/B 只能回答"要不要留"，回答不了"为什么"。
   若留，注释必须改成"实测带宽 X px，机制未查明"，而不是编一个解释。
4. **156 的 dcheck 构建会影响判定**：本次探针用的是 `out/Testing`（`dcheck_always_on`）。
   时序敏感的缺陷在 dcheck 构建下更容易/更不容易暴露，都说不准。
   横滚那条建议在 `out/Rel` 上复核一次再下结论。

---

## 7. 本次修订的实测附录（可复跑）

### 7.1 横滚（0012）—— **用仓库里那份官方 repro，别自己重写**

```powershell
$exe   = 'D:\electron-build-156\cr\src\out\Testing\electron.exe'
$repro = 'D:\java_workspace\BaoFlashBrowserNext\docs\reports\electron-issue-dock-scroll\repro.js'

# 关键：必须清掉 ELECTRON_RUN_AS_NODE，否则 electron.exe 会以 node 模式跑脚本
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe; $psi.Arguments = "`"$repro`""
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
$psi.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE') | Out-Null
$p = [System.Diagnostics.Process]::Start($psi)
$null = $p.WaitForExit(90000)
($p.StandardOutput.ReadToEnd() -split "`n") | Where-Object { $_ -match 'scrollX|REPRODUCED|OK:' }
```

期望：未打 0012 时 `scrollXAfter=430` + `REPRODUCED`；打了之后 `scrollXAfter=0` + `OK`。

### 7.2 WCO 停靠改写（0010/0011）

探针 `app/.cache/probe-156-dock/main.js`（**临时探针，未入库**；`PROBE_WCO=0` 对照 / `1` 开 WCO）。
只想判"WCO 下 `right` 会不会被改写"的话，看视口宽度即可：1100→545 = 停住了，1100→1100 = 被改成 undocked。

```powershell
$exe = 'D:\electron-build-156\cr\src\out\Testing\electron.exe'
$dir = 'D:\java_workspace\BaoFlashBrowserNext\app\.cache\probe-156-dock'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe; $psi.Arguments = "`"$dir`""
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
$psi.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE') | Out-Null
$psi.EnvironmentVariables['PROBE_WCO'] = '0'
$p = [System.Diagnostics.Process]::Start($psi)
$null = $p.WaitForExit(90000)
($p.StandardOutput.ReadToEnd() -split "`n") | Where-Object { $_ -match '@@SUMMARY@@' }
```

### 7.3 踩过的坑（都是我自己踩的，记下来别重复）

1. **验证已知缺陷必须用当初那份 repro**。我为横滚自写了一版探针，只做了 `el.focus()` 没做 `el.blur()`，
   结果焦点留在页面里，破坏了"停靠时焦点必须在页面外"这个条件，得出"不复现"的错误结论。
   官方 `repro.js` 头部的三条前置条件写得清清楚楚，`ISSUE-DRAFT.md` 甚至把这种写法列为"不复现"的第 2 种尝试。
2. `out/Testing` 的 `electron.exe` 在本机会继承 `ELECTRON_RUN_AS_NODE=1`，
   此时 `require('electron')` 返回的是 node 的 `process`，`app` 是 `undefined`。
   必须显式从子进程环境里删掉这个变量。
3. 探针**不要**调 `app.commandLine.appendSwitch('disable-features','')`——空字符串会触发
   `Cannot read properties of undefined`，而这个报错会伪装成"Electron 没起来"。
