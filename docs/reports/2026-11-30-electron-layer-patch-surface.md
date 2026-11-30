# Electron 层补丁面结案：9 份里 6 份不用搬

日期：2026-11-30
范围：`docs/kernel/*.patch` 中**落在 electron 仓**的 9 份补丁，对 `v45.3.2` / `v47.0.0-nightly.20261112` 两棵树。

**方法声明（这是本报告全部结论的地基，也是上一版答复出错的地方）**

`git apply --check` 的退出码**不能**用来判"是否已应用"。我做了对照实验：

| 场景 | `apply --check` | `apply -R --check` | 树里的实际情况 |
|---|---|---|---|
| 0008（未应用） | 1 | 1 | 不在 |
| 0004（**已应用**） | **1** | **0** | **逐字在** |

**所以：正向 1 + 反向 0 ⇒ 已应用（唯一可靠的退出码信号）。**
正向 1 + 反向 1 ⇒ **什么都不能断言**——反向 apply 要求补丁与树逐字反演，上游带注释/花括号差异时反向也会失败（0003 就是这种：修复本体的守卫 `if (!view() || !view()->GetVisible())` 在 v45 里逐字存在，但反向 apply 仍返回 1）。

**判"已应用"的充分信号只有一个：在文件里 grep 到修复本体。**

试验环境：`%TEMP%\elchk45`（`git archive v45.3.2` 抽出 3401 文件）与 `%TEMP%\elchk47`（3224 文件），各自 `git init` + `objects/info/alternates` 指向 electron 仓借 preimage blob（否则 `--3way` 一律回退成 direct apply，报 "repository lacks the necessary blob"）。生产树未动。

---

## 1. 结论表

`upstream?` = 修复本体是否已在树里（grep 文件内容）。`--3way` 三列 = 退出码 / 冲突块 / **apply 之后的真实 diff**。

| 补丁 | v45.3.2 upstream? | v45 `--3way` | v47 `--3way` | 处置 |
|---|---|---|---|---|
| 0003 hidden-view drag regions | **是**（`!view() \|\| !view()->GetVisible()`） | 1 / 1 块 / 冲突待解 | 1 / 1 块（类改名 `WebContentsViewHost`） | **丢**（冲突解法＝取上游） |
| 0004 wrappable deferred destruction | **是**（`DeleteSoon` + `friend DeleteHelper` 连我们的注释都逐字在） | **0 / 0 块 / 零 diff**¹ | 1 / 3 块 | **丢** |
| 0005 render-process-gone ordering | **是**（`EmitRenderProcessGone` 已异步化） | 1 / 0 块 / **零 diff**² | 1 / 0 块 / 零 diff² | **丢** |
| 0006 detached view bounds | **是**（`SetContentsViewBounds` 连注释逐字在） | 1 / 3 块 | 1 / 3 块 | **丢**（冲突解法＝取上游） |
| 0007 webcontents clone | **是**（声明/定义/`SetMethod`/docs/**spec 测试**全在） | 1 / 2 块 / **.h 反而"cleanly"造成重复**³ | 1 / 2 块，同 | **丢** |
| 0008 frameless resize band DPI | 否 | **0 / 0 块 / 正常落地** | **0 / 0 块** | **待 A/B，见 §4** |
| 0010 devtools dock right WCO | 否 | 1 / 1 块 | 1 / 1 块 | **手工 rebase** |
| 0011 devtools dock RTL left | 否 | 1 / 1 块 | 1 / 1 块 | **手工 rebase** |
| 0012 devtools keeps page scroll | 否 | 1 / 2 块（`.h` 干净） | 1 / 2 块（`.h` 干净） | **手工 rebase** |

¹ 0004 是**唯一一个"真正 no-op"**：`--3way` 退出 0，`git status` 空，`DeleteSoon` 出现次数 2→2、`DeleteHelper` 1→1。
　 git 的三路合并发现"合并结果与现树逐字相同"，于是什么都没改。这是"已在上游"最强的证据形式。
² 0005 在两棵树上都是**原子失败**：`--3way` 退出 1、`git status` 空、0 冲突块。
　 原因唯一：补丁里 `spec/api-web-contents-spec.ts` 在 v45 起改名为 `spec/api-web-contents.spec.ts`。
　 失败反而无害——**语义修复本来就已在上游**。
³ 0007 的 `.h` 报 "cleanly"，但 `Clone` 声明从 1 份变 **2 份**。见 §3。

**落到 Prompt 3 事先写好的判据：9 份里 already applied 或 clean = 6 份 ≥ 5 ⇒「Electron 层不是瓶颈，工期不变」。**

真正要动手的只有 **0010 → 0011 → 0012 这一个有序序列**（9 个 hunk、3 个文件）。

### 1.1 那 4 个"冲突但仍要丢"的补丁，解法是"取上游"，零创作

| 补丁 | 冲突块 | ours（v45 现树） | theirs（补丁要写的） | 处置 |
|---|---|---|---|---|
| 0003 | 1 | `if (!view() \|\| !view()->GetVisible())` | 我们 E39 的 `if (!GetVisible())` + 4 行注释 | **留 ours，整块删 theirs** |
| 0005 | 0（原子失败） | — | — | **整个丢** |
| 0006 `.h` | 1 | 空行（v45 第 87 行已有声明，只是没注释） | 3 行注释 + 声明 | **留 ours** |
| 0006 `.cc` | 2 | v45 已有的 `ShowDevToolsContextMenu` 与 `SetContentsViewBounds` | 补丁的旧版上下文 | **留 ours** |
| 0007 | 2 | v45 新版 `SetMethod<&...>("name")` 模板链 | 补丁的旧版 `SetMethod("name", &...)` | **整个丢**（见 §3） |

验证方式：对 v45 pristine 逐条 grep 修复本体，**全部命中**。所以这 4 份的"冲突"只是文本层，
**不需要任何语义判断**。

---

## 2. 我上一版答复里错的那一格

上一版把 0004 在 v45 标成「干净(0)」——**错**。它实际是**已经应用，且是 no-op**：

```
$ git apply  -v --check 0004-...patch   → exit 1（搜不到 "#include \"wrappable.h\"" 后面跟 gin/object_template_builder.h）
$ git apply -R  --check 0004-...patch   → exit 0
$ git apply --3way 0004-...patch        → exit 0，"Applied ... cleanly"，git status 为空
$ git show v45.3.2:shell/common/gin_helper/wrappable.cc | grep DeleteSoon
  #include "base/task/sequenced_task_runner.h"
  if (base::SequencedTaskRunner::HasCurrentDefault()) {
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
$ git show v45.3.2:shell/common/gin_helper/wrappable_base.h | grep DeleteHelper
  friend class base::DeleteHelper<DeprecatedWrappableBase>;
```

连我们写的 `DisallowJavascriptExecutionScope` 那段注释都逐字在 v45 里——0004 是完整回拣进上游的。

其余 8 格我逐格复跑，与上一版一致（0003 冲突 1、0006 冲突 3、0007 冲突 2、0010 冲突 1、0011 冲突 1、0012 冲突 2 且 `.h` 干净、0008 干净、v47 上 0004 退化成冲突 3）。**所以「上一版表有 4 处要改」是夸大的：只有 0004 那一格错。**

---

## 3. 0007 是唯一"apply 会骗人"的补丁（实测）

`--3way` 对 0007 报 `electron_api_web_contents.h ... cleanly`，但 v45 里 `Clone` 已在。结果：

| | v45 之前 | v45 apply 之后 |
|---|---|---|
| `.h` 声明 | 213 | **213 + 217（2 份）** |
| `.cc` 定义 | 3246 | **3246 + 3273（2 份）** |
| `SetMethod` | 5782 | **5813 + 5983（2 份）** |

v47 同样（213+215 / 3953+3985 / 6540+6709）。**编译能过，链接期重复定义。**

更坑的是它的第二个冲突块（v45 行 5801–6113）：ours 与 theirs 是**同一整段 170 行的 `SetMethod` 链**，
差别只是 v45 已改用模板形式 `.SetMethod<&WebContents::Clone>("clone")`，而补丁带的是旧形式
`.SetMethod("clone", &WebContents::Clone)`。**"整体取 theirs"会把整张 API 表退回 E39 的旧写法**
（丢掉 `#if BUILDFLAG(ENABLE_PRINTING)`、`SetProperty` 的合并写法等）。

→ **解法只有一个：0007 整个丢掉。** 它在两棵树上的每一处都已在上游，且上游版本比我们的新。

判据：**`--3way` 报 cleanly 之后必须再 grep 一遍该符号出现次数**；报冲突时不能无脑取 theirs，
要先看清"theirs 是同一段代码的旧版本"还是"theirs 是真正的新改动"。这条已加入方法库。

---

## 4. 0008 的立论站不住（新增发现，非复读）

补丁注释写的是：

> `kResizeInsideBoundsSize` 以 DIP 定义，但高 DPI 下命中测试的点按设备像素到达

**这句话是错的。** 命中点在那之前就已经换算成 DIP 了，142/156/159 三个版本**一模一样**：

```
ui/views/win/hwnd_message_handler.cc  OnNCHitTest()
  MapWindowPoints(HWND_DESKTOP, hwnd(), &temp, 1);            // 客户端坐标，物理像素
  int component = delegate_->GetNonClientComponent(gfx::Point(temp));
        ↓
ui/views/widget/desktop_aura/desktop_window_tree_host_win.cc
  GetNonClientComponent(point):
    gfx::Point dip_position =
        display::win::GetScreenWin()->ClientToDIPPoint(GetHWND(), point);   // ← 这里就转 DIP
    return native_widget_delegate_->GetNonClientComponent(dip_position);
        ↓
ui/views/widget/widget.cc  Widget::GetNonClientComponent(point)  // point 已是 DIP
        ↓
NativeClientView → FramelessView::NonClientHitTest(dip_point)
```

`ClientToDIPPoint` 的实现三个版本也相同：`ScaleToFlooredPoint(client_point, 1.0f / GetScaleFactorForHWND(hwnd))`。
Electron 也没有覆盖 `GetNonClientComponent`（`git grep` 只在 Linux 侧命中，Windows 侧的唯一命中是 chromium patch 里的 hunk 头）。

而且**实测数字也不支持 DIP 模型**：

| 构建 | inset | DIP 模型预测带宽 | 实测带宽（150%） |
|---|---|---|---|
| 改前 | 5 DIP | 7.5 px | **4 px** |
| 改后（×1.5） | 7.5 DIP | 11–12 px | **7 px** |

两档都是预测的一半左右。说明真正的可抓区既不是 `inset` 也不是 `inset×DSF`，中间还有一层（`WinFrameView`/`GetHTComponentForFrame` 的 `kResizeAreaCornerSize`，或窗口矩形与内容矩形的偏移）没算清。

**处置**：不要在 v45 上"因为它干净就带上"。先做一次 stock v45 的 `WM_NCHITTEST` A/B（同一台 150% 机器、同一取样点序列），再决定 0008 是否保留。若 v45 的带宽本来就接近 5–7 px，**0008 整个可以删**，Electron 层就只剩那一个自研序列。

顺带：`frameless_view.cc` 在 v45.3.2 与 v47-nightly 间 **blob 相同**（`55e04946`），v39 是 `420a825f` —— 它是唯一一个与版本差异完全无关的目标文件。所以 0008 的"干净"只证明文本对齐，不证明缺陷存在。

---

## 5. 那个序列为什么冲突：v45 改了两处结构

0010/0011 冲突在同一个位置，原因不是"我们改了别人也改"，而是 **v45 把这段代码搬了家并加了保护**：

| | v39.8.10（我们的基线） | v45.3.2 / v47 |
|---|---|---|
| WCO 守卫所在函数 | `InspectableWebContents::LoadCompleted()`（581 行） | **`InspectableWebContents::ShowDevTools(bool)`**（v45 451 / v47 467 行） |
| 重入保护 | **无**（`is_showing_devtools_` 出现 0 次） | **有**：`if (is_showing_devtools_) { close_devtools_pending_ = true; return; }` + `base::AutoReset<bool> guard(&is_showing_devtools_, true);` |
| 守卫本身 | `if (win && win->IsWindowControlsOverlayEnabled())` | 逐字相同 |

所以冲突是**双向**：ours 侧（v39 的 `LoadCompleted` 上下文）在 v45 已经不存在，theirs 侧多了整个 re-entrancy 块。

**这个 v45 的改进要保留**，我们的 switch 判断必须重新表达进那个 guard 块里面，不能整个覆盖。

0012 的两个冲突则**全是机械改名**：

| 冲突点 | v39 写法 | v45/v47 写法 | 性质 |
|---|---|---|---|
| `inspectable_web_contents_view.cc` CloseDevTools | `DeprecatedLayoutImmediately();` | **`FlushPendingRootLayout(this);`**（v45 新增的匿名 namespace 辅助函数，定义在 34 行） | 改名，改完就好 |
| `inspectable_web_contents.cc` CloseDevTools | `embedder_message_dispatcher_.reset()` 在 `managed_devtools_web_contents_.reset()` **之后** | 同一句被**上移**到 `frontend_loaded_ = false` 后面 | 纯顺序漂移；补丁要删的 `if (!is_guest()) web_contents_->Focus();` 在两版里都逐字存在 |
| `inspectable_web_contents_view.h` | 加 `in_dock_transition_` | 同 | **cleanly**（唯一干净的一处） |

第二个冲突的解法没有歧义：**删掉 `if (!is_guest()) / web_contents_->Focus();` 两行、保留注释**，`embedder_message_dispatcher_.reset()` 归位到 v45 自己的位置（它已经在上面了，补丁再插的那一句要丢掉）。

依赖的 API 在两版都在，没有语义漂移：

```
contents_web_view_                      在（_view.h:97）
GetContentsView()->SetBoundsRect        在
views::View::FocusBehavior::NEVER/ALWAYS 在（chromium 156/159 ui/views/view.h 均有 enum class FocusBehavior 与 SetFocusBehavior）
in_dock_transition_ 新成员               可以加（.h cleanly 落地）
```

**工时估计：0.5–1 天**（人工 rebase 3 个 hunk + 编译通过），不是上一版担心的 3 天。

---

## 6. 构建前置：v45 与 v47 的差别只有 gn

| 组件 | 156（v45.3.2） | 159（v47） | 本地 |
|---|---|---|---|
| gn | `510ec7992c30f172205792f190e96111a896ba8f` | `4df39f484f1f` = **2616** | v45 **缺**；159 有（`D:\gn-159-2616\gn.exe`）；142 的 2265 不能用于两者 |
| clang | llvmorg-24（`init-7747-g62397f8b-53`） | llvmorg-24（`init-17044-gc3223914-1`） | **llvmorg-22**，两版都缺 |
| rust | `1edd55dc…-2-llvmorg-24-init-7747` | `96a18bf5…-4-llvmorg-24-init-17044` | **llvmorg-22**，两版都缺 |

`build/args/`：v45 有 7 个（含 `native_tests.gn`），v47 只有 6 个。首次验证用 `testing.gn` 的形状（`is_debug=false / is_component_build=false / is_official_build=false / dcheck_always_on=true / symbol_level=1`），它和我们现有 `out\Rel\args.gn` 只差 `dcheck_always_on` 一项。

chromium 树规模（`ls-tree -r -l` 求和，仅 chromium/src 自身）：

| tag | 文件数 | 大小 |
|---|---|---|
| 156.0.8078.100 | 505,122 | 4.01 GB |
| 159.0.8154.0 | 517,614 | 4.17 GB |
| 我们的 142 HEAD | 472,355 | 3.75 GB |

---

## 7. PPAPI：不是"142 自带"，是我们自己加的

复核 `1d8497a3fb597`（2025-07-16 "Remove remaining files in //ppapi"）是 156 和 159 的**共同祖先**，同时补一条更狠的事实：

| 树 | `ppapi/` 文件数 |
|---|---|
| tag `142.0.7444.265` | **0** |
| tag `156.0.8078.100` | 0 |
| tag `159.0.8154.0` | 0 |
| **我们的 `bao/142-265` HEAD** | **1471** |

**142 这个 tag 本身也没有 ppapi。** 我们树上的 1471 个文件来自分支上的 `3d64140decd5f "port(142): re-apply the PPAPI Flash revival on Chromium 142.0.7444.265 / Electron 39.8.10"`（`142.0.7444.265..HEAD` 共 195 个提交）。

推论有两条：

1. "PPAPI 复活"是我们的**自研资产**，不是从 142 继承来的。所以它在 156/159 上要**再写一遍**，和 `D:\s159` 正在做的事等价——这解释了为什么那块要 2–2.8 周。
2. 三份 ppapi 补丁（0001/0002/0009）在 v45/v47 上"落点不存在"，**不是补丁问题，也不是 Electron 层问题**，不应计入本节。

---

## 8. 版本选择：判据换掉了

上一版给的是"先验 v45.3.2"。**补丁面这条理由现在不成立**——两棵树的结果几乎一样（v47 多出的 `DeprecatedWrappableBase` / `WeakRef()` 差异影响的正是已经可以丢掉的 0004 / 0005）。

| 判据 | v45.3.2（156 stable） | v47（159 nightly） |
|---|---|---|
| 补丁面 | 9 份里 6 份免搬，剩 9 个 hunk | **相同** |
| PPAPI 缺口 | 0 文件，要重做 | 0 文件，要重做 |
| 工具链 | gn/clang/rust **三件全缺** | **gn 有**，clang/rust 缺 |
| 已有构建证据 | 无 | **`D:\s159` 已产出 3.48 GB `out\Rel`** |
| 产品资格 | **stable** | nightly，不上基线 |

**建议：目标版本定 v45.3.2，理由是"唯一有产品资格的 stable"，不是因为补丁好搬。**
工具链缺口是一次性采购（gn 510ec799 + clang 24 + rust 24 三个 CIPD 包），159 那套 `rust_sysroot_absolute` + `use_alloc_token=false` 的桥接经验可以复用。

而"先拿一次 `gn gen` 信号"的最短路径仍然在 159（`D:\s159` 已经在跑），**但那是验证 PPAPI，不是验证 Electron 层**。两件事不要混。

---

## 9. 仍未解决

1. **0008 是否必要** —— 待 stock v45 的 `WM_NCHITTEST` A/B。
2. **0010/0011/0012 尚未在 v45 上真跑编译** —— 目前只到了"冲突点已分类、依赖 API 已确认存在"。
3. `spec/api-web-contents-spec.ts` → `spec/api-web-contents.spec.ts` 改名（v45 起）。只影响"重放回拣补丁"的场景；既然回拣全部免搬，暂时无影响，但**任何以后写的 spec 补丁要按新文件名**。
4. 上一轮遗留：`D:\java_workspace\BaoFlashBrowserNext\shell\`（9 个 electron 源文件）与 `docs/api/web-contents.md`（94 KB）仍是未跟踪文件；`docs/reports/2026-11-30-patch-v45-v47-recheck.md` 是另一份第二意见文档（结论大部分与本报告一致，其 §1 对本报告的指责只有 0004 那一格成立）。

## 10. 复跑

```powershell
$el='D:\electron-build-142\cr\src\electron'
# 建两棵临时树（不用 worktree，避免动 index）
foreach($t in 'v45.3.2','v47.0.0-nightly.20261112'){
  $d="$env:TEMP\el_$($t.Split('.')[0])"
  git -C $el archive $t | tar -x -C $d
  cd $d; git init -q .; git add -A; git commit -qm $t
  New-Item -ItemType Directory -Force .git\objects\info | Out-Null
  [IO.File]::WriteAllText("$d\.git\objects\info\alternates", "$el\.git\objects`n")
}
# 逐份判定（forward 1 + reverse 0 ⇒ 已应用；两者皆 1 时看文件内容）
git apply --check <p>; git apply -R --check <p>
```
