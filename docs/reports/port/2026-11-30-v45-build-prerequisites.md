# v45.3.2 构建前置（Prompt 4 的答案）

> **⚠ 本文 §2 / §3 / §7 已被推翻（2026-12-01）。** 当时结论"clang24/rust24/cpython3 拿不到、必须改树代偿"
> 是在**代理未开**的条件下得出的。代理打通后实测：clang/rust 走 **GCS**（不是 CIPD），
> cpython3 走 CIPD，三者都能下载且 sha256 与 156 的 DEPS 吻合。
> **156 的树一行都不用改**，s159 那套代偿 args 一条都不要带。
> 现行结论看 → [工具链就位](2026-12-01-toolchain-156-ready.md)。
> 保留下来的仍然有效的部分：§1（gn 2265 不能处理 156，2616 能）、§4（PGO 在 testing 形状下不需要）、
> §5（源码与依赖三态表）、§6（构建时长估算）。

日期：2026-11-30
问题：把 Electron 层从 v39/142 搬到 v45.3.2（chromium 156.0.8078.100），**建得起来吗**？

**方法声明**：本文每条关键结论都标了「实测 / 源码 / 推断」。上一轮我把 `cipd` 说成"不存在"，
把"离线跑不了 CIPD 引导"当结论，两处都错——`D:\depot_tools` 里 `cipd`、`cipd.bat`、
`.cipd_client.exe`（v2.10.0）、`.cipd_bin\` 全都在。断的不是引导链，是网络。

---

## 0. 三句话

1. **源码能拿**：`D:\git_cache` 149 个镜像 25.05 GB，156/159/142 的 commit 与全部子仓 pin 都在。
2. **工具链四件套拿不到**：clang 24、rust 24、cpython3 是 CIPD 包，本机 CIPD 通道不通；gn 不需要（2616 顶得住）。
3. **但四件套里只有两件是真卡点**：cpython3 有 `--script-executable` 可绕（实测），
   clang/rust 必须改树（3 行 diff 复用 s159 的做法 + 摘 flag）。**所以"能编"是有路的，"该发"另说。**

---

## 1. gn：不需要 510ec799，2616 能处理 156（**已实测复现**）

156 的 `build/config/compiler/BUILD.gn` 里 `config("split_dwarf")` 的 `else` 分支有
`c_additional_outputs` 直接赋值（不是模板参数、不是占位符技巧，就是普通赋值）。
我在 `%TEMP%` 里搭了最小树复刻该形态：

| gn | 结果 |
|---|---|
| 2265（`buildtools\win\gn.exe`，142 用） | `ERROR ... Assignment had no effect.` → **exit 1**，不出 build.ninja |
| 2616（`D:\gn-159-2616\gn.exe`，159 用） | `Done. Made 2 targets from 3 files in 11ms` → **exit 0** |

配套证据：

- `ninja_version` 三版完全相同：`version:3@1.12.1.chromium.4`；本地 `ninja.exe` = **1.12.1**（源码）。
  所以 ninja 不需要换。
- gn 没有版本身份断言：树里没有 `gn_version` 与 BUILD.gn 的交叉校验。
- 反向也安全：2616 相对 2265 只删了 `code_signing_*` 四个废弃内建变量，156 只在
  `tools/emacs/gn.el` 的高亮里提到，无实际使用（源码）。
- 顺带实测：**args.gn 里写未知 arg 只是 WARNING，exit 0**。
  所以"159 的 args 里有 `use_alloc_token`、156 没有"这件事**不构成问题**。

**残留风险（推断，无法离线验）**：2616 比 156 晚约 423 个 chromium commit。
若某内建变量的**语义**在 156→159 之间变了（而非新增），`gn gen` 发现不了，只有编译才暴露。

---

## 2. cpython3：不需要拿到，`--script-executable` 可绕（**已实测**）

156 的 `.gn` 是：

```gn
script_executable = "//third_party/cpython3/host/bin/python3"
```

142 的是 `script_executable = "python3"`（走 PATH）。`third_party/cpython3` 是 CIPD 包
（`infra/3pp/tools/cpython3/$platform`，`version:3@3.11.9.chromium.38`），本地不存在。
156 全仓有 **33 个 `.gn`/`.gni` 文件**用 `exec_script(`（源码统计，其中 `build/` 下 25 个），
所以这个覆盖会影响所有生成期脚本——不是只影响一两个。

**实测**（最小树 + 不存在的 interpreter）：

| 命令 | 结果 |
|---|---|
| `gn gen out` | `ERROR Could not execute interpreter.` → exit 1 |
| `gn gen out --script-executable=<系统 python>` | `EXEC_SCRIPT_RETURNED=HelloFromPython` / `Done` → **exit 0** |

而且**生成的 ninja 里写的就是覆盖后的路径**，不是 `.gn` 原值：

```
out\toolchain.ninja:  command = C$:/.../Python311/python.exe ../gen.py
out\build.ninja:      command = ... gn.exe ... --script-executable="C$:\...\python.exe" --regeneration gen .
```

**所以 cpython3 不是卡点**，一次命令行覆盖即可。s159 是把 `.gn` 改成 `"python3"` 解决的，两种都行。

---

## 3. clang 24 / rust 24：本地只有 22，必须改树

### 3.1 硬断言在哪

156 `build/config/compiler/BUILD.gn:1525-1531`（源码逐行确认）：

```gn
if (_perform_consistency_checks) {
  _versions_match = filter_include([ _clang_revision ],
                                   [ "llvmorg-$clang_version-*" ]) != []
  assert(_versions_match,
         "clang_revision=\"$_clang_revision\" but clang_version=\"$clang_version\"...")
}
```

`clang_version` 在 `build/toolchain/toolchain.gni:44`，156 是 **`"24"`**，**142 的 tag 本来就是 `"22"`**（源码）。
所以 s159 那份 `24 → 22` 的改动，在 156 上**同样必要且同样只要 1 行**。

`clang_version` 不只用于断言，也参与路径拼接（156 `build/toolchain/win/toolchain.gni:896`）：

```gn
_clang_lib_dir = rebase_path("$clang_base_path/lib/clang/$clang_version/lib/windows", root_build_dir)
```

本地 `third_party/llvm-build/Release+Asserts/lib/clang/` 下只有 **`22`**（实测），
所以改成 `"22"` 后这条路径才成立。**改一个数同时修好断言和路径，是巧合但可靠。**

### 3.2 多余的 clang-24-only flag 必须摘，靠关 `/WX` 不够

156 相对 142 **新增**了 5 个 `-Wno-*`（源码 diff 出的集合差），其中两个 clang 22 不认识，
且**在 `/WX` 下是硬错**（实测）：

| flag | 156 出现 | clang 22 + `/WX` 实测 |
|---|---|---|
| `-Wno-stringop-overread` | 2 处 | **error: unknown warning option** → exit 1 |
| `-Wno-unused-but-set-global` | 1 处 | **error: unknown warning option** → exit 1 |
| `-Wno-unused-template` | — | exit 0（认得） |
| `-Wno-deprecated-builtins` | — | exit 0（认得） |

另外两个 `cflags` 也是 clang 24+（源码确认 156 `compiler/BUILD.gn`，142 命中 0）：

- `"/clang:-fdiagnostics-show-inlining-chain"`（Win 分支）→ clang 22 + `/WX` 实测 **exit 1**
- `"-fno-lifetime-dse"` → clang 22 + `/WX` 实测 **exit 1**

**关键**：`treat_warnings_as_errors` 在 156 默认 `true`，`/WX` 由 `config("treat_warnings_as_errors")` 施加。
关掉它能让这 4 个 flag 降级为 warning，**但那是把整个仓库的 Werror 关掉**——s159 为 spike 这么干过，
它的 args.gn 里自己写着 `Release builds must NOT use this`。

**结论：要发版，必须摘这 4 个 flag（改树），不能靠关 `/WX`。**

### 3.3 rust 侧

- 156 `build/config/rust.gni`：`use_chromium_rust_toolchain = rust_sysroot_absolute == ""`（源码）。
  所以设了 `rust_sysroot_absolute` ⇒ 用自带 prebuilt stdlib，不要求树内 rust。
- 但 `toolchain_has_rust = custom_toolchain_supports_platform`（=true），
  于是 `compiler/BUILD.gn:1534-1585` 的 rust 一致性检查**仍会执行**；
  s159 遇到的 `find_std_rlibs.py --rustc-revision: expected one argument` 在 156 上同样会出现
  ⇒ 必须显式给 `rustc_version = "rustc 1.92.0-dev (...)"`（**推断**，基于 s159 实测经验 + 156 同形代码）。
- `build/rust/std/rules/BUILD.gn` 引用 `attribute_docs.rs`：156 **3 行**、159 **3 行**、142 **0 行**（源码）。
  本地 rust 22 没有这个文件（实测 `Test-Path` = False）⇒ 必须走 `rust_sysroot_absolute` 路径，
  让 gn 不去读这 3 行。s159 已验证这条路。

### 3.4 改树的代价（必须诚实说）

| 摘掉的东西 | 丢什么 |
|---|---|
| `-fdiagnostics-show-inlining-chain` | 内联链诊断。只影响看编译告警时的信息量，不影响产物 |
| `-fno-lifetime-dse` | 一项 UB 优化。**可能影响运行时行为**，但方向是"更保守"，不是"更激进" |
| clang 24 的模块化 libc++ 头 | Windows 上 `clang_modules_platform_supported` 本来就假，**无影响** |
| `clang_version = "24" → "22"` | 只影响断言与资源库路径 |

**PGO / ThinLTO 不受这条影响**（那是 `chrome_pgo_phase` 与 `use_thin_lto` 的事，见 §4）。

---

## 4. PGO：`testing.gn` 形状确实不需要，可以绕开 CDN

源码链路（156）：

```
build/config/compiler/pgo/pgo.gni:26   chrome_pgo_phase = 0
                                        if (!is_cronet_build && !dcheck_always_on && is_official_build && ...)
                                          chrome_pgo_phase = 2
```

`testing.gn` = `is_official_build=false` + `dcheck_always_on=true` ⇒ **两个条件都不满足，phase 恒 0**。
`pgo/BUILD.gn` 把整个 PGO 配置包在 `if (chrome_pgo_phase == 2 && ...)` 里，
electron 的 `inputs +=` / `read_file(state_file)` 也在这个块内 ⇒ **phase=0 时连文件都不读**。

`v8_builtins_profiling_log_file` 只在 `release.gn` 里设；`testing.gn` 与 `all.gn` 都没有。
v8 侧该值默认 `"default"`，且内置 PGO 要求 `!v8_dcheck_always_on`，而
`v8_dcheck_always_on = dcheck_always_on` = true ⇒ 同样关闭。

**所以第一次验证走 `import("//electron/build/args/testing.gn")` 零下载。**
我们自己的 `out\Testing\args.gn` 正是这个形状（`import testing.gn` + `enable_plugins` + `symbol_level=1` + `cc_wrapper`），
已经跑过 **200,628 条 ninja edge**——这是它成立的实测证据。

---

## 5. 源码与依赖：能拿，但 `e sync` 仍是几十 GB

| 项 | 大小 | 依据 | 三态 |
|---|---|---|---|
| chromium 156 自身 | 4.01 GB / 505,122 文件 | `ls-tree -r -l` 求和（实测） | **能拿**（git_cache 有 commit） |
| 子仓（v8/skia/angle/ffmpeg/pdfium/devtools/boringssl/webrtc） | ~1.4 GB | 同上 | **能拿**（镜像齐） |
| node v24.22.2 | ~0.60 GB | 同上 | **能拿**（`github.com-nodejs-node` 有 tag，实测） |
| nan @675cefeb | ~0 | — | **已有**（镜像有） |
| squirrel.mac @fffea30 / Mantle / ReactiveObjC | 小 | — | **能拿**（镜像有，pin 实测 present） |
| **Sparkle @79bc9e87** | 小 | — | **拿不到**（镜像无；142 的 DEPS 也无）；**mac 专用，win 可跳** |
| gn 510ec799 | 2.7 MB | — | **不需要**（§1） |
| clang llvmorg-24 | Win 49.4 MB + runtime | `DEPS` object_name | **拿不到** |
| rust llvmorg-24 | Win ~397 MB | 同上 | **拿不到** |
| cpython3 3.11.9.chromium.38 | ~50 MB | `DEPS` cipd | **不需要**（§2） |
| ninja 1.12.1.chromium.4 | — | — | **已有**（三版 pin 相同） |
| yarn 4.18.0 | 3.78 MB | — | **已有**（`electron/.yarn/releases/yarn-4.18.0.cjs` 随仓库带，实测） |
| yarn 依赖包 | ~350 MB | — | **部分**（Berry cache 1431 zip；v45 lock 命中率未逐条核） |

磁盘：`D:\git_cache` **25.05 GB / 149 镜像**（实测）；
现有 142 树 `src` **47.37 GB**（其中 `.git` **14.91 GB**、`out\Rel` 14.31 GB、`out\Testing` 16.74 GB）；
D 盘余 **140.3 GB**。→ v45 另起一份完整 `src` 需要 ~40–50 GB，够。

**out/ 是共用的**：`out\Rel\args.gn` 第一行 `import("//electron/build/args/all.gn")`，
electron 就是 `src/electron` 子目录，`src/out` 只此一份。
⇒ **不能和 142 的 out 共存**，必须另起一份 `src` 或切换 revision。

---

## 6. 建一次要多久（**估的，不是测的**）

我们 142 树的 `.ninja_log` 实测（我按 mtime 分桶算了构建会话）：

| 目录 | 总 edge | 最大会话 edge / 跨度 |
|---|---|---|
| `out\Rel` | 203,405 | 79,286 / **182.2 分钟**；另一个 62,969 / 243.3 分钟 |
| `out\Testing` | 200,628 | （同量级） |

单会话跨度 182–243 分钟，且那是**增量会话**不全是冷启动。冷启动全量 + clang 22 代偿（无 PGO/ThinLTO 差异）
⇒ **估 5–8 小时**，误差 ±30%。**这个数字是估的**，v45 的树还不存在。

---

## 7. 结论

**「能不能建」和「该不该发」是两个问题，别混。**

- **能建**：源码能拿；gn 用 2616；cpython3 用 `--script-executable` 绕；
  clang/rust 用 s159 那套改树（`clang_version` 1 行 + 摘 4 个 flag + `rust_sysroot_absolute` + `rustc_version`）。
- **该不该发**：摘 `-fno-lifetime-dse` 是**放弃一项 UB 优化**，摘 `-fdiagnostics-show-inlining-chain` 只丢诊断。
  前者可以接受（保守方向），后者无所谓。但**这意味着我们的 v45 产物不是"官方 clang 24 建的"**，
  与 Electron 官方 release 有工具链代差。这条要写进 ADR，不能在发版说明里含糊。
- **真正的阻塞不是技术，是 CIPD 通道**。如果哪天要发正式版、要与官方同工具链，
  这一步绕不过去。

**工期影响**：补丁面 0.5–1 天（已查明 6/9 免搬）。构建前置改树 + 首次 `e sync`（几十 GB）+ 冷启动编译，
**1.5–3 天**（含试错）。所以 Electron 层给 PPAPI 那 9.6–14.1 天的净增量是 **+2–4 天**，不翻转结论。

---

## 8. 复跑

```powershell
# gn 能力实测（最小树）
#   .gn / BUILDCONFIG.gn / tc\BUILD.gn 里放一个 config 带 c_additional_outputs 直接赋值
D:\electron-build-142\cr\src\buildtools\win\gn.exe gen out   # 2265 → exit 1 "Assignment had no effect"
D:\gn-159-2616\gn.exe gen out                                # 2616 → exit 0

# script_executable 覆盖
#   .gn 里 script_executable = "//third_party/cpython3/host/bin/python3"
gn gen out                                       # → "Could not execute interpreter" exit 1
gn gen out --script-executable=<系统python路径>   # → exit 0，且 ninja 里写的是覆盖后的路径

# /WX 与未知 flag
clang-cl.exe -c /WX "/clang:-fdiagnostics-show-inlining-chain" t.c   # exit 1
clang-cl.exe -c /WX "-Wno-stringop-overread" t.c                     # exit 1
clang-cl.exe -c "/clang:-fdiagnostics-show-inlining-chain" t.c       # exit 0（仅 warning）

# 未知 build arg 无害
#   args.gn 里写 use_alloc_token = false（树里无此 declare_args）→ WARNING，exit 0
```
