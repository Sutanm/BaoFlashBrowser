# 内核补丁方案的问题与解决方案

- 日期：2026-12-02
- 状态：**待决策**（P0 两项可立即执行，不需要编译）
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
| 3 | 0008 的机制解释是错的，但一直靠经验数字活着 | 中 | 能（P0，无需编译） |
| 4 | 补丁账目无法自证"这个 exe = 这 11 份补丁" | 中 | 能（P2） |
| 5 | 无 CI，运行时不在仓库，全靠人工 Runbook | 中 | 能（P2） |
| 6 | 全部锁死在 EOL 的 Electron 39.8.10 上 | **最高** | 需要战略决策（P3） |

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
| 0008 无边框缩放带 DPI | 立论存疑 | +16/−2 | **待 A/B** |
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

### P0-b 0008 行为 A/B（无需编译，半天）

用现成的 stock 45.5.0 二进制（`app\.cache\el-latest\el45\electron.exe`，已核对官方便捷），
在同一台 150% 缩放机器上沿四边/四角向内取样 `WM_NCHITTEST`，每点重复 3 次。

**判据（先写死）**：
- A 组边缘 ≥5 物理像素、四角在 5px 处能命中 → **0008 不必要，整个删**；
- A 组明显窄于我们 142 的读数 → **保留，但注释必须重写**（写清真正机制）；
- A 组与 B 组无差异 → 0008 无效，删掉并回头查 142 那三档数据怎么测的。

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

### P3 战略决策：要不要投 9.6–14.1 天移植 PPAPI

这是唯一需要你来定的。三个选项：

| 选项 | 代价 | 收益 |
|---|---|---|
| **不动**，继续 39.8.10 | 持续背 rebase + 安全债 | 当前功能全部保住 |
| **移植 PPAPI 到 156** | 9.6–14.1 天 + Electron 层约 1 天 | 拿到受支持的 stable 线，之后补丁面只剩 0010–0012 |
| **砍 Flash，走官方 Electron** | 产品定位改变 | **实测证伪**：仍要背 84 行自研补丁，不划算 |

> 第三个选项已在 ADR-0005 里被实测否决，不要再考虑。

---

## 4. 执行顺序与验收

| 步骤 | 动作 | 验收判据 | 是否需要编译 |
|---|---|---|---|
| 1 | 0008 A/B 取样 | 三档取样表写进报告，结论三选一 | **否** |
| 2 | 删 0004/0005/0006/0007 登记 | `npm run kernel:check` 通过；重建后 smoke 0 失败 | 是（一次） |
| 3 | 0003 二选一 | 崩溃恢复 / 加载失败 / 飞窗盖拖动区 用例全过 | 是 |
| 4 | 0010/0011 压缩重写 | rebase 后 `git diff --stat` ≤ 15 行；右侧停靠用例过 | 是 |
| 5 | provenance + CI | 故意改一份补丁，`runtime:check` 必须报错 | 否 |
| 6 | P3 决策 | 出 ADR | — |

**做第 2 步时最容易踩的坑**：删除补丁后 `runtime-manifest.json` 的 `patches`、
`docs/kernel/README.md` §0 的表格、以及 `kernel.patch` 构建标识三者必须同时改，
否则账目自检会拦下来（这条规则本身是对的，见 `kernel-manifest-check.cjs` 规则 1/4）。

---

## 5. 这份文档没有解决的问题

1. **0012 该不该继续背着**，取决于上游 [#56086](https://github.com/electron/electron/issues/56086) 的状态。
   该 issue 目前 `open`，但唯一评论是模板检查 bot 的自动关闭通知，**状态不稳定**。
   若被收掉，0012 可以删；目前只能背。
2. **自托管 DevTools（`setDevToolsWebContents`）这条路**能把 3 份补丁全删且不丢功能
   （Vieb 已生产验证，Orca 在 43+ 也在用），但代价是约 300 行自研布局 + 继承
   39.x 的 DevTools 弹出菜单回归（[electron#49753](https://github.com/electron/electron/issues/49753)，
   39–42.9 全在回归窗口内）。**本轮不推荐**，但若 0010/0011 连续两次升级都冲突，应重新评估。
3. **0008 的真实机制**仍是未知。A/B 只能回答"要不要留"，回答不了"为什么"。
   若留，注释必须改成"实测带宽 X px，机制未查明"，而不是编一个解释。
