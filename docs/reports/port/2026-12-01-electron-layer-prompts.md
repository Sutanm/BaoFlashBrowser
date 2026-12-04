# Electron 层可行性验证 —— 新会话提示词

> **状态（2026-11-30 23:xx 更新）**：**Prompt 1 / 2 / 3 / 4 全部已答。**
>
> 剩两件：**Prompt 2.5（0008 行为 A/B）** 和 **Prompt 5（出结论）**。
>
> **⚠ 2026-12-01 更新：工具链已就位**（`D:\toolchain-156`，3.11 GB，四件套 sha256 全对）。
> 代理打通后实测 clang/rust 走 GCS 可下，**156 的树一行都不用改**。
> 之前"必须改树代偿"的结论已作废，见 [工具链就位](2026-12-01-toolchain-156-ready.md)。
>
> 关键结论：**补丁面和构建前置都已查明，两个都不是瓶颈。** 补丁面 6/9 免搬；工具链四件套已下载到位
> 且 156 的树无需任何改动。剩下的未知只有两件：0008 是否必要（可免编译实测）、0010-0012 的人工 rebase 工时。
> 详见 `docs/reports/2026-11-30-electron-layer-patch-surface.md`（补丁面）
> 与 `docs/reports/2026-11-30-v45-build-prerequisites.md`（构建前置，Prompt 4 的答案）。

---

## 一句话背景

BaoFlashBrowser Next 是自编译 Electron 39.8.10 / Chromium 142 的 Flash 浏览器。
已完成 16 轮 PPAPI 移植 spike：从 142 到 156/159 需 2–2.8 周，技术可行，**不含 Electron 层**。
见 `docs/reports/2026-11-30-ppapi-port-feasibility-verdict.md` §4。

---

## 已结案（不要再查）

### 一、补丁面：9 份 electron 补丁，6 份免搬

| 补丁 | v45.3.2 | v47 | 处置 |
|---|---|---|---|
| 0003 hidden-view drag regions | 上游已有 | 上游已有（类改名 `WebContentsViewHost`） | 丢 |
| 0004 wrappable deferred destruction | 上游已有（逐字，含我们的注释） | 上游已有 | 丢 |
| 0005 render-process-gone ordering | 上游已有 | 上游已有 | 丢 |
| 0006 detached view bounds | 上游已有（连注释逐字） | 上游已有 | 丢 |
| 0007 webcontents clone | 上游已有（含 spec 测试） | 上游已有 | 丢 |
| 0008 frameless resize DPI | 未应用，apply 干净 | 同 | **待 A/B** |
| 0010 / 0011 / 0012 DevTools | 需手工 rebase，**9 个 hunk** | 同 | 搬，0.5–1 天 |

→ 落到事先写定的判据：**「≥5 份 already applied 或 clean」⇒ Electron 层不是瓶颈。**

### 二、构建前置：源玛能拿，工具链四件套拿不到

| 依赖 | 结论 |
|---|---|
| chromium 156 源码 + 全部子仓 | **能拿**。`D:\git_cache` 149 个镜像 25.05 GB，156/159/142 的 commit 都在 |
| node v24.22.2 / nan / squirrel.mac / Mantle / ReactiveObjC | **能拿**（镜像齐，pin 全 present） |
| **Sparkle** | **拿不到**（镜像无，142 的 DEPS 也无）；**但只影响 mac** |
| **gn 510ec799** | **不需要**。gn 2616 实测能 gen 156（见下） |
| **clang llvmorg-24** | **拿不到**，本地 clang 22 |
| **rust-toolchain llvmorg-24** | **拿不到**，本地 rust 1.92.0-dev/llvmorg-22 |
| **cpython3 3.11.9.chromium.38** | **拿不到**（CIPD 包），但**有 `--script-executable` 可绕** |
| ninja 1.12.1.chromium.4 | **已有**（三版 pin 相同，本地就是 1.12.1） |
| yarn 4.18.0 | **已有**（`electron/.yarn/releases/yarn-4.18.0.cjs` 随仓库带） |
| PGO profiles | **testing 形状不需要**（`chrome_pgo_phase` 恒 0） |

**结论：源玛这条路通，工具链四件套（clang/rust 两件是真卡点）不通。**

### 三、四条已经做过的实测（别再重做）

1. **gn 2265 不能处理 156，2616 能。** 我复现过：156 的 `build/config/compiler/BUILD.gn`
   里 `config("split_dwarf")` 的 `else` 分支有 `c_additional_outputs` 直接赋值；
   2265 报 `Assignment had no effect` exit 1，2616 报 `Done. Made 2 targets from 3 files` exit 0。
2. **`--script-executable` 能绕 cpython3。** 我实测：`.gn` 里 `script_executable = "//third_party/cpython3/host/bin/python3"`
   时 gen 报 `Could not execute interpreter` exit 1；加 `--script-executable=<系统python>`
   后 gen 成功，且 **build.ninja 里写的就是覆盖后的路径**（不是原值）。
3. **`/WX` 会把未知 clang flag 变成硬错。** clang 22 上
   `/WX /clang:-fdiagnostics-show-inlining-chain` → `error: unknown argument ... [-Werror,-Wunknown-argument]` exit 1；
   不加 `/WX` 只是 warning。**所以 156 那两个 clang-24-only flag 必须改树，靠 `treat_warnings_as_errors=false` 不够**
   （s159 两条都做了）。
4. **args.gn 里的未知 arg 只是 WARNING，不阻断。** 实测 `use_alloc_token = false` 写进一个没有该
   declare_args 的树 → `WARNING: Build argument has no effect`，exit **0**。
   所以「156 没有 use_alloc_token」不影响，写了也无害。

### 四、两条会误导人的方法学

1. **`git apply --check` 的退出码判不了"是否已应用"**。正向 1 + 反向 0 ⇒ 已应用；
   两者皆 1 ⇒ 必须 grep 文件内容。
2. **`--3way` 报 cleanly 也可能重复插入**（0007：`Clone` 变 2 份）；报冲突也不能无脑取 theirs
   （0007 的 theirs 是整张 API 表的旧写法）。

---

## 仍未解决（这是 Prompt 5 要收口的）

1. **0008 是否必要** —— 且现在有更强理由怀疑它不必必要：
   `frameless_view.cc` / `frameless_view.h` / `win_frame_view.cc` / `win_frame_view.h`
   在 **v39→v45 之间全部改过**，且 v45 的 `WinFrameView::ResizingBorderHitTest()` 多出
   "外部命中带"逻辑（`RestoredFrameBorderInsets()` 非空时走另一条路径），
   那正是我们 142 上缺的 #50706。**v45 大概率本来就没有「缩放带太窄」。**
2. **0010→0011→0012 在 v45 上的真实 rebase 工时** —— 只做到"冲突已分类、API 已确认存在"。
3. **clang/rust 22→24 的代偿代价** —— 两条路：
   - **改树**（s159 的做法）：`toolchain.gni` 的 `clang_version` 24→22，摘掉两个 clang-24-only flag。
     **142 的 tag 本来就是 `clang_version = "22"`**，所以这份 diff 只有 3 行，可直接复用。
   - **换 CIPD 通道**（拿真 clang 24）。
   改树能编过，但**丢什么**没验：`-fdiagnostics-show-inlining-chain` 的诊断能力、
   `-fno-lifetime-dse` 的 UB 优化。

---

## Prompt 2.5 · 0008 行为 A/B（半天，**先做这个**）

```
在 stock Electron 45.5.0 上判定 0008（frameless resize band DPI）是否必要。
**不需要编译**，用现成二进制。

## 现成资产
app\.cache\el-latest\el45\electron.exe
  250,417,152 B  FileVersion 45.5.0  chrome 156.0.8078.109
  SHA-256 231AB12BB3B6DBE647855F969D282920A8544968510F6274311BA06DA406A63D
这是我们上一轮跑「22088 行 app 代码在 45.5.0 上 36/40 通过」用的那份。
**先核对它是不是官方 45.5.0**（比对官方 release 的 checksums），再当基线用。

## 为什么怀疑 0008 不必要
1. 立论是错的：补丁注释说「高 DPI 下命中点按设备像素到达」，但
   DesktopWindowTreeHostWin::GetNonClientComponent 在 142/156/159 三版里都先
   ClientToDIPPoint() 转成 DIP 才交给 FramelessView；Electron 也没覆盖这个函数。
2. 目标文件在 v39→v45 间全部改过：
   frameless_view.cc/.h、win_frame_view.cc/.h 的 blob 都变了。
3. v45 的 WinFrameView::ResizingBorderHitTest() 里有我们 142 上缺的那条路径：
     if (RestoredFrameBorderInsets().IsEmpty())
       return FramelessView::ResizingBorderHitTest(point);
     const gfx::Insets inside = window_->has_frame() ? gfx::Insets()
         : gfx::Insets::TLBR(kResizeInsideBoundsSize, 0, 0, 0);
     return ResizingBorderHitTestImpl(point, inside);
   而 RestoredFrameBorderInsets() 在 has_frame() 或 !has_thick_frame() 时返回空，
   我们产品是 frame:false + thickFrame 默认 true ⇒ 走外面那条（side/bottom 由
   WM_NCHITTEST 处理）。这正是 #50706 的「外部命中带」。

## 要做的
同一台机器（150% 缩放，物理 2560x1600）、同一窗口尺寸（frame:false, 400x300）下，
沿四边/四角向内取样 WM_NCHITTEST，每点重复 3 次。

A 组：el45（stock 45.5.0）
B 组：我们自己的 .runtime\win-x64（39.8.10 + 0008）—— 只为对照，不是判定依据

取样点：四边距边 1/3/5/8 px；四角 1/5/10 px。
同时记录：请求 400x300 时窗口矩形实际是多少（外部命中带会让它变大）。

## 判据（先写死，再看结果）
- A 组边缘 ≥5 物理像素、四角在 5px 处能命中 → **0008 在 v45 上不必要，整个丢**。
  Electron 层就只剩 0010-0012 序列，补丁面工作量再降一档。
- A 组明显窄于我们 142 的读数 → 0008 需要保留，但**注释必须重写**
  （不能说"点按设备像素到达"，要写清真正的机制）。
- A 组与 B 组无差异 → 0008 无效，删掉，并回头查 142 上那三档带宽数据怎么测的。

## 约束
- 不改 D:\electron-build-142\cr\src
- **不需要编译**；如果发现必须编译才能判定，报告"卡在工具链"而不是绕过
```

---

## Prompt 5 · 出结论（半天）

```
写报告到 docs/reports/2026-12-02-electron-layer-verdict.md。

## 必须包含
1. 0008 的 A/B 结论（保留 / 删除 / 重写注释），附取样表
2. 0010→0011→0012 人工 rebase 的工时（估 vs 实测分开）
3. 工具链代偿方案的取舍：改树（3 行 diff，丢 clang24 诊断/优化）vs 换 CIPD 通道
4. **明确回答**：Electron 层给 PPAPI 移植的 9.6–14.1 天增加多少？
5. 会不会翻转结论
6. 版本建议：v45.3.2（stable）还是 159（nightly）

## 已知的版本选择依据（已换过两次）
旧依据 1「4 个回拣能被反向 apply 证明已在上游」→ 不成立（反向 apply 不是充分判据）。
旧依据 2「补丁面两棵树几乎一样」→ 成立但不再是区分点。

现在的依据是三条：
- 补丁面：两棵树一样（v47 的 DeprecatedWrappableBase/WeakRef 差异影响的正是可丢的 0004/0005）
- PPAPI 缺口：两棵树都是 0 文件，成本相同
- **区分点在工具链**：156 要 clang 24 + rust 24（本地全无）；
  159 的 gn 2616 现成、s159 已用 clang22/rust22 桥过并产出 3.48 GB out\Rel。
  但 **v45.3.2 是 stable**，产品资格压过工具链便利。

## 诚实要求
"2–2.8 周"不含 Electron 层。补丁面已证明不是瓶颈（0.5–1 天）。
但**出包这件事卡在工具链**：改树能编，但那是"能编"不是"该发"。
如果改树方案意味着放弃 clang 24 的某些保证，说出来，别用"能编译"糊过去。
```

---

## 给新会话的额外提醒

1. **生产树是 `D:\electron-build-142\cr\src`（chromium）**，electron 在其下 `electron/`（独立 git 仓库）。
   所有实验用 `%TEMP%`。生产树现状：chromium `e0b9e9eeb4cca` / porcelain 0；
   electron `353fb66eb0` / porcelain 4（原有 3 个 ` M` + 1 个未跟踪 spec 目录，别动）。
2. **不要执行 `e sync`**（几十 GB，要批准）。
3. **不要改 `docs/kernel/*.patch`**（生产资产）。
4. 试验 electron 补丁必须配 `objects/info/alternates` 指向 electron 仓的 `.git/objects`，
   否则 `--3way` 退化成 direct apply（"repository lacks the necessary blob"），结果不可信。
5. 完整证据链：`2026-11-30-ppapi-port-feasibility-verdict.md`（PPAPI 层）
   + `2026-11-30-electron-layer-patch-surface.md`（补丁面）
   + `2026-11-30-v45-build-prerequisites.md`（构建前置）。
   **不要读那 14 份 spike 过程报告。**
