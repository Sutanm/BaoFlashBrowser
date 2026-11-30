# Electron 层可行性验证 —— 新会话提示词

> **状态（2026-11-30 22:2x 更新）**：**Prompt 1 已答，Prompt 2/3 已并入结论。**
> 补丁面这一块**结了**，结果在 `docs/reports/2026-11-30-electron-layer-patch-surface.md`。
>
> 本文件剩下的价值是 **Prompt 4（构建前置）** 和 **Prompt 5（出结论）**，以及一条新增的
> **Prompt 2.5（0008 行为 A/B）**。Prompt 1/2/3 保留原文但**已被更正**，不要照着跑。
>
> **用途**：在新会话里把「Electron 层给 PPAPI 移植增加多少工期」这个数字钉死。
> 这是 PPAPI 移植结论（2–2.8 周）的**最后一个单点风险**。

---

## 一句话背景

项目 BaoFlashBrowser Next 是自编译 Electron 39.8.10 / Chromium 142 的 Flash 浏览器。
已完成一次 16 轮 spike：PPAPI 从 142 移植到 156/159 需 2–2.8 周，技术可行，**但不含 Electron 层**。
详见 `docs/reports/2026-11-30-ppapi-port-feasibility-verdict.md` §4。

---

## 已结案的部分（不要再查）

### 补丁面：9 份 electron 补丁，6 份免搬

| 补丁 | v45.3.2 | v47 | 处置 |
|---|---|---|---|
| 0003 hidden-view drag regions | 上游已有 | 上游已有（类改名 `WebContentsViewHost`） | 丢 |
| 0004 wrappable deferred destruction | **上游已有（逐字，含我们的注释）** | 上游已有 | 丢 |
| 0005 render-process-gone ordering | 上游已有 | 上游已有 | 丢 |
| 0006 detached view bounds | 上游已有（连注释逐字） | 上游已有 | 丢 |
| 0007 webcontents clone | 上游已有（含 spec 测试） | 上游已有 | 丢 |
| 0008 frameless resize DPI | 未应用，apply **干净** | 同 | **待 A/B** |
| 0010 / 0011 / 0012 DevTools | 未应用，需手工 rebase，**9 个 hunk** | 同 | 搬 |

→ 落到事先写好的判据：**「≥5 份 already applied 或 clean」⇒ Electron 层不是瓶颈。**
真正要动的只有 0010→0011→0012 一个有序序列，估 **0.5–1 天**。

### 两条会误导人的方法学（已踩过，别重踩）

1. **`git apply --check` 的退出码判不了"是否已应用"**。已应用时它报的和你真想问的冲突**完全一样**。
   可靠的对照：**正向 1 + 反向 0 ⇒ 已应用**（0004 实测正向 1、反向 0）。
   但**反向 1 不能反证未应用**——上游带注释/花括号差异时反向也会 1。
   最终判据只有一条：**在文件里 grep 到修复本体**。
2. **`--3way` 报 "cleanly" 也可能重复插入**。0007 对 v45 报 `.h cleanly`，结果
   `Clone` 声明/定义/`SetMethod` 各变 2 份（编译能过，链接期重复定义）。
   **cleanly 之后必须再 grep 一次该符号的出现次数。**

### 0008 的立论存疑（重要）

补丁注释说"高 DPI 下命中测试的点按设备像素到达"——**这句话是错的**。
`DesktopWindowTreeHostWin::GetNonClientComponent` 在 142/156/159 三版里都是先把点
`ClientToDIPPoint()` 转成 DIP，再到 `Widget::GetNonClientComponent` → `FramelessView`。
Electron 也没有覆盖这个函数。且实测带宽（150%：改前 4 px / 改后 7 px）**只有 DIP 模型预测的一半**。

→ 0008 的"干净"只证明文本对齐，**不证明它修的缺陷在 v45 上存在**。必须做行为 A/B。

### 构建前置：v45 与 v47 的差别只有 gn

| 组件 | 156（v45.3.2） | 159（v47） | 本地 |
|---|---|---|---|
| gn | `510ec799…` | `4df39f48…` = 2616 | v45 **缺** / 159 有 / 142 的 2265 都不能用 |
| clang | llvmorg-24 `init-7747` | llvmorg-24 `init-17044` | 本地 llvmorg-22 |
| rust | `1edd55dc…-2-llvmorg-24` | `96a18bf5…-4-llvmorg-24` | 本地 llvmorg-22 |

chromium 树：156 = 505,122 文件 / 4.01 GB；159 = 517,614 / 4.17 GB；我们的 142 = 472,355 / 3.75 GB。

### PPAPI 是我们自己加的，不是 142 自带

| 树 | `ppapi/` |
|---|---|
| tag `142.0.7444.265` | **0** |
| tag `156.0.8078.100` / `159.0.8154.0` | 0 / 0 |
| 我们的 `bao/142-265` HEAD | **1471** |

来自分支上的 `3d64140decd5f`（`142.0.7444.265..HEAD` 共 195 提交）。
所以 0001/0002/0009 的"落点不存在"**不是 Electron 层问题**，是 PPAPI 复活本身。

---

## Prompt 2.5 · 0008 行为 A/B（半天，先做这个）

```
在 v45.3.2 上判定 0008（frameless resize band DPI）是否必要。只做行为，不做文本。

## 背景
0008 声称「kResizeInsideBoundsSize 按 DIP 定义，但命中点按设备像素到达」。
我核了三版源码（142 / 156 / 159），命中点在 DesktopWindowTreeHostWin::GetNonClientComponent
里就被 ClientToDIPPoint() 转成 DIP 了，Electron 也没覆盖这个函数。所以这个立论站不住。
但我们的实测带宽（150%：改前 4 px、改后 7 px）又确实是 DIP 模型预测的一半 ——
说明中间还有一层没算清（WinFrameView / GetHTComponentForFrame / kResizeAreaCornerSize /
窗口矩形 vs 内容矩形偏移）。

## 要做的
在同一台机器、同一 DPI、同一窗口尺寸下，取样 WM_NCHITTEST：

A. stock v45.3.2（不带 0008）
B. 同树 + 0008（该补丁在 v45 上 apply 干净，2/2 hunk）

取样点：四边距边 1/3/5/8 px、四角 1/5/10 px，每点重复 3 次。
记录：HT* 返回码 + 窗口矩形 vs 内容矩形（同请求 400×300 时各是多少）。

## 判据（先写死，再看结果）
- A 的带宽已 ≥5 物理像素（150%）→ **0008 不需要，整个删掉**，Electron 层只剩 0010-0012 序列。
- A 明显窄于 B（差 ≥3 px）→ 0008 保留，但**注释必须重写**：不能说"点按设备像素到达"，
  要写清真正的机制，否则下一个人会照着一个错的前提改代码。
- A 与 B 无差异 → 0008 无效，删掉，并回头查我们 142 上那三档带宽数据是怎么测出来的。

## 约束
- 不改生产树 `D:\electron-build-142\cr\src`
- 需要一次 v45 构建才能测 —— 若工具链缺口（gn/clang/rust）还没补上，**报告缺口而不是绕过**
```

---

## Prompt 4 · 构建前置摸底（只查不建，半天）

```
不管 0008 结论如何，Electron 层的构建前置必须先摸清。**不要执行 e sync**。

## 已核（不要重复查）
v45.3.2 = chromium 156.0.8078.100，build/args 有 7 个（含 native_tests.gn），
v47 = 159.0.8154.0，只有 6 个。首次验证用 testing.gn 的形状，和我们现有 out\Rel\args.gn
只差 dcheck_always_on 一项。
gn 156 = 510ec7992c30f172205792f190e96111a896ba8f（本地没有）；
159 = 4df39f484f1f = 2616（本地 D:\gn-159-2616\gn.exe 有）。
clang/rust 两版都要 llvmorg-24，本地是 llvmorg-22。

## 要你补的
1. `e sync` 到底拉多少：
   - chromium 156 = 4.01 GB / 505,122 文件（已测，仅 chromium/src 自身）
   - 加上 v8/skia/angle/ffmpeg/webrtc/pdfium/devtools/node 之后是多少？参照 142 树：
     源码 16.3 GB + .git 14.9 GB + out\Rel 14.3 GB + out\Testing 16.7 GB
   - node v24.22.2（tree ≈0.60 GB）+ nan + squirrel.mac 的 Mantle/ReactiveObjC/Sparkle
   - electron hook：`yarn install --immutable`（v45 锁 yarn@4.18.0，本地 Berry cache 没有它）
2. **PGO profiles**：release.gn 依赖 build/pgo_profiles/ 下两个文件，
   由 script/pgo/download-profiles.py 从 dev-cdn-experimental.electronjs.org 下载。
   我们本地 build/pgo_profiles 是空的 ⇒ **release 构建需要网络**。这条要确认。
3. gn 510ec799 / clang 24 Win（49.4 MB + runtime 2.5 MB）/ rust 24 Win（397.3 MB）
   三件套能否离线拿到。`D:\depot_tools` 里没有 cipd.exe、没有 .cipd_bin，
   %LOCALAPPDATA%\cipd 也不存在 ⇒ **离线跑不了 CIPD 引导**。这条也要确认。
4. Electron 的 out/ 是复用 chromium 的还是独立的？

## 输出
一张表：依赖 | 是否需要 | 大小 | 本地有没有 | 能否离线
末尾：建一次 v45 electron 要多久，并标明这个数字是**估的还是测的**。

## 诚实要求
上一轮 Electron 层的补丁面结论是"6 份免搬、只要 0.5–1 天"。
如果构建前置（工具链 + PGO + yarn）需要 1 周以上，**工期结论要改**，别把补丁面的好消息当整体好消息。
```

---

## Prompt 5 · 出结论（半天）

```
写报告到 docs/reports/，文件名 2026-12-02-electron-layer-verdict.md。

## 必须包含
1. 0008 的 A/B 结论（保留 / 删除 / 重写注释），附取样表
2. 0010→0011→0012 在 v45 上人工 rebase 的实际工时（估 vs 实测分开写）
3. 构建前置清单：工具链三件套 + PGO + yarn，各要多少、能不能离线
4. **明确回答**：Electron 层给 PPAPI 移植的 9.6–14.1 天增加多少？
5. 会不会翻转结论（若 Electron 层 ≥2 周就翻转）
6. 版本建议：目标定 v45.3.2（stable）还是 159（nightly）

## 已知的版本选择依据（换掉了）
旧的依据"4 个回拣在 v45 能被反向 apply 证明已在上游"**不成立**（反向 apply 不是充分判据）。
现在的依据是三条：
- 补丁面：两棵树几乎一样（v47 多出的 DeprecatedWrappableBase / WeakRef 差异影响的正是可以丢的 0004/0005）
- PPAPI 缺口：两棵树都是 0 文件，成本相同
- 差异只在工具链：v45 缺 gn/clang/rust 三件，159 的 gn 现成且已有 3.48 GB out\Rel
但 **v45.3.2 是 stable、159 是 nightly**，产品资格这一条压过工具链便利。

## 诚实要求
"2–2.8 周"是**不含 Electron 层**的数字。补丁面已经证明它不是瓶颈，
但构建前置（llvmorg-24 三件套 + PGO 下载）可能才是真正的一次性成本。
如果那块很大，说出来。
```

---

## 给新会话的额外提醒

1. **生产树是 `D:\electron-build-142\cr\src`（chromium）**，electron 在其下 `electron/` 子目录，但是**独立 git 仓库**。所有实验用 `%TEMP%`，不要碰生产树。
2. **不要执行 `e sync`**（几十 GB，要用户批准）。
3. **不要改 `docs/kernel/*.patch`**（生产资产）。
4. 试验 electron 补丁必须在临时树里配 `objects/info/alternates` 指向 electron 仓的 `.git/objects`，否则 `--3way` 一律退化成 direct apply（报 "repository lacks the necessary blob"），结果不可信。
5. 完整证据链：`docs/reports/2026-11-30-ppapi-port-feasibility-verdict.md`（PPAPI 层）+ `docs/reports/2026-11-30-electron-layer-patch-surface.md`（Electron 补丁面）。**不要读那 14 份过程报告。**
