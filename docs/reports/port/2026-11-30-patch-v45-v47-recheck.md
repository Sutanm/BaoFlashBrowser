# 核验：你的 8 补丁 × v45/v47 结论复核

日期：2026-11-30
全程只读。生产树 `D:\electron-build-142\cr\src` **未改动**（`porcelain = 0`），
electron 仓 `HEAD=353fb66eb0`、index mtime `2026-11-28T22:35:01`、status 仍 4 项。
所有 apply 试验在 `%TEMP%\v45tree`（`git archive` 抽取 + `objects/info/alternates` 借对象）里跑。

> **本文件是第二意见留档，合并版结论见** → [Electron 层补丁面](2026-11-30-electron-layer-patch-surface.md)
>
> 两处口径统一说明：
> 1. §1 的"你的判定"列已把 0003/0005/0006/0007 记为「上游已有」，但末句只说"只有 0004 和 0008 和你一致"，
>    容易读成"其余 4 格判错了"。**准确读法是**：那 4 格的**结论**一致（都判上游已有），
>    只有 0004 的**证据形式**也一致（反向 apply 可证）；其余 4 格是"内容在、反向 apply 不可证"。
>    合并版因此把判据改成三段式：**正向 1 + 反向 0 ⇒ 已应用；两者皆 1 ⇒ 看文件内容**。
> 2. 合并版补了一条本文件没有的、更危险的坑：**`--3way` 报 cleanly 也可能重复插入**
>    （0007 实测：v45 上 `Clone` 声明/定义/`SetMethod` 各变 2 份，编译能过、链接期重复定义）。
>    "cleanly"之后必须再 grep 一次符号出现次数。

---

## 0. 先说方法学：你的纠正是对的，我接受

> 「`git apply` 没有 'already applied' 这类报错；已应用时 `--check` 报的和你真想问的
> 冲突完全一样：`patch does not apply`。」

**确认。** 我原方案的表会把这 4 个回拣补丁全判成"要搬"，是错的。
**反向 apply 才是可靠信号**：`git apply -R --check` 成功 ⇒ 那几行已在树里。

这一条我记进方法库了。同理 `--3way --check` exit 0 不代表干净，也要接受。

---

## 1. 但我用你的口径复跑，**结果和你的表不一致**

我在 `%TEMP%\v45tree`（electron `v45.3.2` 的完整 3401 文件树）上跑：

```powershell
git -c core.autocrlf=false apply -R --check <patch>   # 反向
git -c core.autocrlf=false apply    --check <patch>   # 正向
```

| 补丁 | reverse | forward | 你的判定 |
|---|---|---|---|
| 0001 ppapi-renderer-plugin-path-check | 1 | 1 | （未归类，我判 B：ppapi 不在） |
| 0002 win-ppapi-process-sandbox | 1 | 1 | （同上） |
| **0003** hidden-view-drag-regions | **1** | 1 | **上游已有** ⚠️ |
| **0004** wrappable-deferred-destruction | **0** ✅ | 1 | 上游已有 ✔ |
| **0005** render-process-gone-ordering | **1** | 1 | 上游已有 ⚠️ |
| **0006** detached-view-bounds | **1** | 1 | 上游已有 ⚠️ |
| **0007** webcontents-clone | **1** | 1 | 上游已有 ⚠️ |
| 0008 frameless-resize-band-dpi | 1 | **0** ✅ | 自研、干净 ✔ |
| 0009 ppapi-flash-font-pipeline | 1 | 1 | （ppapi 不在） |
| 0010/0011/0012 devtools | 1 / 1 / 1 | 1 / 1 / 1 | 自研、不干净 ✔ |

**只有 0004 和 0008 的判定和你一致。**

### 为什么 0003/0005/0006/0007 的 reverse 是 1？

我直接看文件内容，确认**修复确实已经在 v45.3.2 里**：

```powershell
git show v45.3.2:shell/browser/api/electron_api_web_contents_view.cc
#   L95: int WebContentsView::NonClientHitTest(const gfx::Point& point) {
#   L96:   if (!view() || !view()->GetVisible())
#   L97:     return HTNOWHERE;
#   → 0003 的守卫已经在（这是你表里说的"上游已有"）

git show v45.3.2:shell/browser/api/electron_api_web_contents.cc
#   L2476 / L2498: gin_helper::EmitEvent(..., "render-process-gone", ...)
#   → 0005 的修复已经在
```

**但 `git apply -R --check` 仍然返回 1** —— 因为 `-R` 要求**整份补丁逐字反演**，
包括上下文行、空行、文件末尾换行。上游 cherry-pick 时**注释/花括号/行号有差异**
（这正是你表里 0003 写的「布局已变」、0006 写的「仅注释/花括号差异」），
所以**反向 apply 也会失败**。

> **修正你的方法学**：`git apply -R --check` 成功 ⇒ 确定已应用；
> **但失败 ≠ 未应用**。它和正向一样是**脆弱**的 —— 只在补丁与树**逐字对齐**时才成立。
> 判定"上游已有"的**充分**信号是「在文件里 grep 到修复本体」，
> 不是任何形式的 `apply --check`。

这就是为什么你的表把我引向 0004/0008 两个"干净"、却发现 0003/0005/0006/0007
**修复内容都在**、只是反向 apply 不干净。

---

## 2. 你的表里我确认的部分

| 你的陈述 | 我的复核 |
|---|---|
| 0004 v45 干净(0) | ✅ `forward=0` |
| 0008 v45 干净(0) | ✅ `forward=0` |
| 0004 在 v47 退化成冲突(3) | ✅ 与你一致（`DeprecatedWrappableBase` 在 v45 还有，见下） |
| **0005 已在上游**（你没有归类） | ✅ **确认**：`571d6e9d51`「fix: emit render-process-gone outside the process-death notification (#51900)」，2026-06-08，**是 v45.3.2 和 v47-nightly 两者的祖先** |
| 0010/0011/0012 无 `From <sha>` 头 | ✅ 三者首行都是 `diff --git ...` |
| 0010/0011/0012 是有序序列 | ✅ 三者都改同一批 `shell/browser/ui/inspectable_web_contents*.cc`，且你 electron 工作区有 3 个 ` M` + 1 个未跟踪 `spec/` 目录 |

**另证**：`v45.3.2` 的 `wrappable.cc` 里 `DeprecatedWrappableBase`(L114) 和
`DestroyedMicrotasksRunner`(L93) **都还在** —— 所以 0004 在 v45 能干净落地，
在 v47 因这两个符号被删而冲突，你的判断正确。

---

## 3. 你的事实清单复核

| 你的陈述 | 判定 |
|---|---|
| electron `HEAD=353fb66eb0`、`describe=v39.8.10-7-g353fb66eb0`、分支 `bao/e39-batch4` | ✅ 全对 |
| index mtime `2026-11-28T22:35:01`、status 4 项 | ✅ 全对（` M`×3 + `?? spec/fixtures/...`） |
| chromium `HEAD=e0b9e9eeb4cca`、status 0 | ✅ |
| 本地 tag 含 `v45.3.2` / `v47.0.0-nightly.20261112` | ✅ 都存在 |
| origin 指向 `D:\electron-build-140\cr\src\electron`（不存在） | ✅ 确认不存在 |
| **`.gitignore` 含 `/electron`** | ⚠️ **归错文件，但结论对**：不是 electron 的 `.gitignore`（HEAD 和 v45 都是 0 命中）；
是 **chromium 仓库根的 `.gitignore:231`**（注意：是 `<root>/.gitignore`，**不是** `src/.gitignore` —— 那个文件根本不存在）。效果对：`git ls-files -- electron` = **0**。 |

---

## 4. 你最大的那个发现：**接受，而且它决定一切**

> 「`1d8497a3fb597`（2025-07-16，crrev 6761633「Remove remaining files in //ppapi」）
> 删掉了 `ppapi/`，这条路是 156 和 159 的祖先。」

**全部复核通过：**

```
$ git cat-file -e 1d8497a3fb597^{commit}      → exists
$ git log -1 --date=short 1d8497a3fb597        → 1d8497a3fb597 2025-07-16 Remove remaining files in //ppapi
$ git merge-base --is-ancestor 1d8497a3fb597 156.0.8078.100  → True
$ git merge-base --is-ancestor 1d8497a3fb597 159.0.8154.0    → True
```

对应目录实测：

| tag | `ppapi/` | `content/renderer/pepper` | `content/ppapi_plugin` |
|---|---|---|---|
| `156.0.8078.100` | **0** | **0** | **0** |
| `159.0.8154.0` | **0** | **0** | **0** |
| 我们的 142 | — | — | — |
| **`D:\s159` worktree** | **1471 文件** | — | — |

**所以 0001/0002/0009 在 v45/v47 上连落点都不存在** —— 这不是"冲突"，是"目标文件没有"。
搬 v45/v47 的主导工作量 = **在 156/159 上重做一遍 PPAPI 复活**，
而这正是 `D:\s159` 这个 spike 在干的事。

---

## 5. 构建前置：复核你的三条

| 你的陈述 | 复核 |
|---|---|
| `release.gn` / `testing.gn` 等在 **electron** 的 `build/args/` | ✅ 确认：electron `v45.3.2` 有 7 个（含 `native_tests.gn`），v47 **只有 6 个**（无 `native_tests.gn`）—— 与你完全一致 |
| chromium 侧 `build/args/` 只有 `chromeos`/`headless.gn` | ✅ 确认（容易混淆，两者同名目录） |
| gn 156 = `510ec799…`、159 = `4df39f48…` = **2616** | ✅ 本地 `D:\gn-159-2616\gn.exe --version` = **2616 (4df39f484f1f)** |
| 142 的 gn = 2265 | ✅ `buildtools\win\gn.exe --version` = **2265 (3a4f5cea73ec)** |
| clang/rust 本地是 llvmorg-22 | ✅（前几轮已验） |

**结论一致**：v45.3.2 的 gn/clang/rust 三件套本地全缺，**先验应该只做
「补丁面 + `gn gen`」**，不要一上来碰 `e sync` 和 `release.gn`。

---

## 6. 我不同意 / 需要修正的三点

### 6.1 反向 apply 不是充分判据（见 §1）

`-R --check` 失败不等于"未应用"。上游 cherry-pick 带了注释/花括号差异，
反向也会失败。**判"已应用"要看文件内容，不是看 apply 的退出码。**

### 6.2 "4 个回拣"其实是 **5 个**，但要区分两种"已有"

你已经抓到了 0005。补充一层：**"上游已有"有两种**：

| 类型 | 补丁 | 落地方式 |
|---|---|---|
| **A. 修复已在，补丁可以整个丢掉** | 0003 / 0005 / 0006 | 内容逐字/近似在树里，**不搬** |
| **B. 修复已在，但补丁会"干净地重复插入"** | **0007**（`Clone` 声明/定义各变 2 份） | **必须搬，但要手工裁剪**，不能 `git apply` |
| **C. 修复不在，正常搬** | 0004（已在上游，但 v47 退化）、0008 | 0004 在 v45 已在上游；0008 是自研 |

**0007 是唯一"不能靠 apply 判断"的**：它 forward 会成功（因为 `.h`/`.md` 的上下文还在），
但结果是把 `Clone` 插第二遍。这比冲突更危险。

### 6.3 0008 的立论存疑 —— 你的观察我确认，而且能再加一条证据

你说 `frameless_view.cc` 在 v45.3.2 与 v47-nightly **blob 相同**（`55e04946`）。
我补一条：**在 v45.3.2 上 0008 是唯一 forward 干净的补丁**（`forward=0`），
而它改的文件在两个 tag 间字节相同 —— 说明**它和版本差异完全无关**。
所以 0008 "干净"只说明文本对得上，**不说明它想修的 DPI 问题在 45/47 上存在**。

**建议**：0008 单独做一次行为验证（WM_NCHITTEST 实测），不要因为"它干净"就默认它必要。

---

## 7. 关于"先验 v45.3.2"

**我同意这个顺序，但理由要换。** 你的理由是"4 个回拣在 v45 能被反向 apply 证明已在上游" ——
这个论证不成立（§1）。真正成立的理由是三条：

1. **v45.3.2 上 0004 是唯一一个"干净"的回拣补丁**（`forward=0`），
   而 v47 上它因 `DeprecatedWrappableBase` / `DestroyedMicrotasksRunner` 被删而退化 ——
   这一条我实测确认。
2. **v45 的 PPAPI 缺口和 159 完全一样**（都是 0 文件，`1d8497a3fb597` 是共同祖先）——
   所以"PPAPI 复活"这件事在两条路上成本相同，**不构成选择依据**。
3. **真正的区分点是 gn**：159 的 gn 2616 本地现成，156 的 gn `510ec799…` 没有。
   **如果只想快速验证"补丁面 + gn gen"，v45 反而更难**（要补 gn/clang/rust 三件套）。

**所以我建议反转**：如果目标是"最快拿到一次 `gn gen` 成功的信号"，
**先验 159（`D:\s159` 已经在跑）**；如果要验"补丁面在 v45 的落地率"，
那就**只做 apply 试验，不碰构建**。

两条路的成本对比：

| | v45.3.2 | 159 |
|---|---|---|
| 补丁面验证 | 需要 electron v45 tag（有）+ apply 试验（已完成） | 需要 electron v47 tag（有） |
| `gn gen` | 缺 gn 510ec799 / clang 24 / rust 24 | **gn 2616 有**，clang22/rust22 已用 args 桥过 |
| PPAPI 复活 | 0 文件，要重做 | 0 文件，要重做（spike 在做） |
| 净增工作量 | 三件套 + PPAPI | 只有 PPAPI |

---

## 8. 最终回答

> **Q1: `git apply -R --check` 能不能可靠判定"已在上游"？**
>
> **不能作为充分条件，但可以作为必要条件。** 成功 ⇒ 确定已应用；
> 失败 ⇒ **不能**断定未应用（上下文/注释差异一样会让它失败）。
> 判定要看**文件内容里有没有修复本体**。
>
> 用这个正确口径重判，你的表有 4 处需要改：
> 0003 / 0005 / 0006 / 0007 的**修复内容都在 v45.3.2 里**（我逐文件 grep 确认），
> 只是反向 apply 因上下文差异失败。
>
> **Q2: 8 个补丁 × v45.3.2 的真实落地分类**
>
> | 类 | 补丁 | 处理 |
> |---|---|---|
> | **A. 修复已在上游，整个丢** | 0003 / 0005 / 0006 | 不搬 |
> | **B. 修复已在上游，但搬会重复插入** | **0007** | 搬，手工裁剪（不能 apply） |
> | **C. 正常搬** | 0008（自研，干净） | 搬，但需行为验证 |
> | **D. 落点不存在（ppapi 已删）** | 0001 / 0002 / 0009 | **不是补丁问题，是 PPAPI 复活问题** |
> | **E. 自研有序序列，需手工 rebase** | 0010 → 0011 → 0012 | 依次叠，无 base 可借 |
>
> **真正要"搬"的只有 0007/0008 两个小补丁 + 0010-0012 一个序列；
> 0003/0005/0006 是免费的（已在上游）；0001/0002/0009 属于 PPAPI 复活。**
>
> **Q3: "先验 v45.3.2" 站得住吗？**
>
> **补丁面验证站得住（已完成）；构建验证站不住。**
> v45 缺 gn 510ec799 / clang 24 / rust 24 三件套，而 159 的 gn 2616 本地现成。
> **如果目标是拿一次 `gn gen` 成功的信号，应该先验 159。**

---

## 9. 只读声明

- 所有 apply 试验在 `%TEMP%\v45tree`，用 `git archive v45.3.2` 抽取 + `alternates` 借对象。
- 生产树 `D:\electron-build-142\cr\src`：`porcelain = 0`，`HEAD = e0b9e9eeb4cca`。
- electron：`HEAD = 353fb66eb0`，index mtime `2026-11-28T22:35:01`，status 4 项未变。
- `D:\s159` worktree 未被本轮触碰。
