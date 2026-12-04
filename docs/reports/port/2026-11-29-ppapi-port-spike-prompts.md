# 高版本 PPAPI 移植 Spike —— 新会话提示词（v5）

> 用途：在新会话里把下面的 prompt 依次贴进去，做「把 PPAPI Flash 复活到高版本 Chromium」的可行性 spike。
>
> **v5 修订（2026-11-29，阶段 3 执行到 `gn gen` 时的实测反馈）**：
> 1. **最重要的通用教训：`gclient` 不止拉 git 依赖，它还提供一整套 CIPD 工具链
>    （gn / ninja / clang / rust / cpython）。** 我们当初同意"依赖用复制 + checkout pin"，
>    那只覆盖了 git 依赖，**漏掉了 CIPD**。详见新增的「跳过 gclient 的完整代价」一节。
> 2. **隐藏维度：gn 二进制版本。** 142 的 gn 是 2265，159 的 DEPS 要求 `4df39f484f1f`（= 2616）。
>    旧 gn 缺 `len()` / `string_hash()` / `expand_directory()` 三个**内置函数** —— 这类缺失
>    **无法通过改 GN 文件绕过**（改文件只能绕过 target 变量，绕不过没有的函数）。
>    实测：一旦用错 gn 硬凑，会在第 19 轮撞上语义错误（`public_inputs` 携带依赖边），
>    而且即使凑过，生成的构建图也不再等价于上游，**spike 结论失效**。
> 3. **已备好正确的 gn**：`D:\gn-159-2616\gn.exe`（2616 / `4df39f484f1f`，2.59 MB，
>    从 CIPD 直链拉取，已验三个内置函数全部可用）。
> 4. **clang/rust 版本断言可以不改 `clang_base_path` 解决**（路线 D）：改
>    `tools/clang/scripts/update.py` 与 `build/toolchain/toolchain.gni` 的版本号，
>    让 assert 通过，而不是绕过守卫。理由见「工具链版本断言：路线 D」一节。
> 5. **clang 22 编 159 已验证可行**：12 个 C++23 特性探针全过（deducing this / std::expected /
>    `[[assume]]` / std::print / std::byteswap / std::ranges::to / std::views::zip / if consteval /
>    static operator() / multidim subscript / std::to_underlying / std::flat_map 未用）。
>
> **v4 修订（2026-11-29，基于 P1.5 实测结果）**：
> 1. **P1.5 已跑完，结论 A，把握度 80%**：净增量符号 **6 个**、需触碰代码约 **28 处**、
>    外部符号存活率 **91%**（587/643）、外部 include 存活率 **92%**（454/492）。
> 2. **推翻了 P1.5 自己的两条降级理由**（详见「P1.5 的实测结果」一节）：
>    - "4 个核心头是硬骨头" → 实测 include 闭包是闭的，只需多拷 2 个文件；
>    - "签名漂移外推 30–60 处" → 换成"从源码提取实际调用形式"重测，**37/39 方法名存活，净缺失 0**。
> 3. **P1.5 剩下的真盲区只有一条**：方法名存活 ≠ 签名兼容，这一类只有编译能答。
> 4. **Prompt 3 新增第 0 步「18 个上游头的替代品审查」**：决定是"改用 159 的 API"（一次性）
>    还是"本地恢复 142 文件"（每版重拷的技术债）。
>
> **v3 修订（2026-11-29，基于 P1 静态对比的实测反馈）**：
> 1. **新增 Prompt 1.5「API 面静态体检」**，插在 P1 与 P2 之间。原因：P1 用「1747 个新文件 3-way 零冲突」
>    作为 O(1) 的证据，但**新文件在 3-way 里定义上不会冲突**（它们是 `A` 不是 `M`），所以那条证据是
>    同义反复。真正没被覆盖的风险是：那 1747 个 **139 时代的文件**要在 **159 的头文件**上编译。
> 2. **判据 v3**：把「routing 骨架在不在」升级为「routing 骨架 + **必须适配的 API 清单长度**」双条件。
>    P1 已回答前者（A），后者要靠 P1.5 给出数字。
> 3. **把握度校准**：P1 自评 85%，本文档作者复核后下调为 **70%**，扣掉的 15% 全在 API 面。
> 4. 记录 P1 挖到的一个结构性事实（结论比「骨架还在」更强）：**142 上的移植本身就是「废墟重建」**，
>    `browser_message_filter.h` 在 140 就被删、在 142 tag 里就不存在、是我们的 patch `A` 加回来的；
>    142 的 `MessagePipeReader::Send` 也是 `return false` 空桩。→ 159 要恢复的是**同一组文件**，
>    而我们有现成的。这才是 O(1) 的真支点。
>
> **v2 修订（2026-11-29，基于 P0 冷启动的实测反馈）**：
> 1. **目标版本从 160 改为 159** —— 160 缺 11 个 submodule pin（`D:\git_cache` 快照停在 2026-11-13/14，
>    而 160 的 tag 是 11-14 20:05），且**没有任何 Electron 正式版 pin 到 ≥160**（最新 v45→156，
>    nightly v47→159）。在 160 上只能编 Chromium、编不出 Electron。
> 2. **判据换掉**：墙不是「5 个 legacy IPC 头」，而是 `IPC::Message` **本体被拆空**。
>    原来那三格判据全部作废（详见「判据 v2」）。
> 3. **阶段 3 跳过 electron**：`ppapi_proxy` 是 Chromium 侧目标，不需要重放 188 个 Electron 补丁。
>    这把「墙有多高」和「能不能出可用 electron」两个问题解耦了。
> 4. 修正了工具链事实：electron 树在 `cr\src\electron`（不是 `cr\electron`）；三个环境变量默认**都没设**；
>    sccache 缓存在 **C 盘且只有 10 GiB**。

---

## 使用顺序

| 阶段 | Prompt | 目的 | 时间盒 |
|---|---|---|---|
| 0 | Prompt 0 · 冷启动 | 核对事实，只读不写（**已跑完，可跳过**） | 10 分钟 |
| 1 | Prompt 1 · 静态对比 | 判断墙有多高，零写入（**已跑完：A**） | 半天 |
| 1.5 | Prompt 1.5 · API 面静态体检 | 补上 P1 的唯一盲区（**已跑完：A，把握 80%**） | 半天 |
| 2 | Prompt 2 · 决策点 | **已跳过**（判据先定后看已完成，见文末说明） | — |
| 2.5 | **Prompt 2.5 · 工具链与 CIPD** | **v5 新增**：先把 gn/clang/rust 摆平，再谈编译 | 1 小时 |
| 3 | Prompt 3 · 真编译 | 判"继续"时做；**第 0 步（18 个上游头审查）已跑完** | 3-5 天 |
| 4 | Prompt 4 · 出结论 | 量化成 O(1)/O(n) 与工时 | 半天 |

**重要**：阶段 2 的判断标准必须**先看、先认**，再开始动手。

**阶段 2 为什么跳过**：判据 A/B/C 在 P1.5 开跑**之前**就写在文档里了，P1.5 落在 A，
中间没有回头改标准。阶段 2 的唯一作用是防"看结果后找理由"，这个保护已兑现。
保留的唯一价值是"若落在 B 怎么办"的分支，既然没落在 B，就是走形式。

---

## 跳过 gclient 的完整代价（v5 新增，通用教训）

**这是本轮最重要的发现，对任何"不跑 gclient"的计划都成立。**

我们最初的计划是"依赖用复制 + checkout 到 159 pin"，理由是本地 git 对象全都有、
不想联网拉 13 GB。**但那只覆盖了 git 依赖，漏掉了 CIPD。**

`gclient sync` 实际做两件事：

| 依赖类型 | 内容 | 我们的方案覆盖了吗 |
|---|---|---|
| **git 依赖**（DEPS 的 `deps` 段） | 273 个 gitlink（v8/skia/angle/icu/...） | ✅ 复制 + checkout 到 159 pin |
| **CIPD 依赖**（DEPS 的 `src/buildtools/*` 等） | **gn / ninja / clang / rust-toolchain / cpython3 / libc++** | ❌ **完全没覆盖** |

具体的 CIPD 包声明（159 DEPS）：

```python
'src/buildtools/win': {
  'packages': [{ 'package': 'gn/gn/windows-amd64',
                 'version': Var('gn_version') }],       # = git_revision:4df39f484f1f
  'dep_type': 'cipd',
}
```

**我们当初从生产树复制了 clang/rust/ninja，但没意识到 gn 也是 CIPD 包，而且它的版本必须落在目标版本的区间内。**

### 后果：gn 版本是隐藏的硬阻塞

| | 版本 |
|---|---|
| 142 的 gn（生产树） | `2265 (3a4f5cea73ec)` |
| 159 的 DEPS 要求 | `4df39f484f1f` → **`2616`** |

旧 gn 缺这些**内置函数**：

```
len(...)                 → Unknown function
string_hash(...)         → Unknown function
expand_directory(..)     → Unknown function
```

**关键：这类缺失无法通过改 GN 文件绕过。** 改文件能绕过 target 变量（`public_inputs` 之类），
绕不过"函数不存在"。硬凑的结局是：改到第 19 轮撞上语义错误（`public_inputs` 携带依赖边，
删掉它等于删掉构建图的一条边），而且**即使凑过，生成的 ninja 也不再等价于 159 的构建图，
spike 结论直接失效**。

### 正确做法

gn 的 CIPD 包只有 **2.59 MB**（zip 封装 1.28 MB），不是"大文件"。直链：

```
https://chrome-infra-packages.appspot.com/dl/gn/gn/windows-amd64/+/git_revision:4df39f484f1f49f5c7f6264adc88d27811cb7b00
```

**已下载并验证，放在 `D:\gn-159-2616\gn.exe`**：

```
版本：2616 (4df39f484f1f)   ← 与 159 DEPS 一致
len([1,2,3])         → 3            ✅
string_hash("abc")   → ba7816bf     ✅
expand_directory()   → 语法通过      ✅
```

### 给以后任何 spike 的检查清单

在决定"跳过 gclient"之前，先做这三件事：

1. **列出目标版本 DEPS 里所有 `dep_type: 'cipd'` 的条目**（不只是 `deps` 段的 git 依赖）
2. **逐个确认本地有没有、版本对不对**（gn / ninja / clang / rust 各有独立版本号）
3. **对每个 CIPD 包，先试它的"最小可运行性"**（例如 gn：跑一个 `len()` 探针）

漏掉第 1 步的代价是：你会用错误的工具链硬凑十几个文件，然后在一个语义错误上发现
"凑过去也没意义"。

---

## 工具链版本断言：路线 D（v5 新增）

159 的 `build/config/compiler/BUILD.gn` 有一个一致性检查块：

```gn
config("clang_revision") {
  if (is_clang && clang_base_path == default_clang_base_path && current_os != "zos") {
    #  L1508  clang revision assert（读 cr_build_revision vs update.py 的常量）
    #  L1533  clang_version assert（比对 llvmorg-$clang_version-*）
    #  L1542  rust revision assert
    #  L1599  defines = [ "CR_CLANG_REVISION=..." ]   ← 也在这个守卫里
  }
}
```

本地 clang 是 `llvmorg-22-init-8940-g4d4cb757`，159 期望 `llvmorg-24-init-17044`；
本地 rust 是 `15283f6f`，159 期望 `96a18bf5`。**直接跑 `gn gen` 会 assert 失败。**

### 三条路，选 D

| | A：改 `clang_base_path` | **D：改版本号常量** | B：CIPD 拉新 clang |
|---|---|---|---|
| 联网 | 否 | **否** | 是（~1 GB） |
| 改上游文件 | 否（改 args.gn） | 是（2 个 py + 1 个 gni，各 1 行） | 否 |
| assert | 绕过（不进守卫） | **让它通过** | 真的通过 |
| `CR_CLANG_REVISION` define | **丢失** | 保留 | 保留 |
| 用的 clang | 22（旧） | **22（旧）** | 24 |
| 失败模式 | C++ 特性错误 | C++ 特性错误 | 无 |

**A 和 D 用的是同一个旧 clang，编译风险完全一样。** 差别只在 D 不用绕守卫、
不改 `args.gn`、`CR_CLANG_REVISION` 照常定义 —— 改动更小，更贴合上游逻辑。

路线 D 的具体改动（**全部在 worktree 里，不碰生产树**）：

| 文件 | 改动 |
|---|---|
| `tools/clang/scripts/update.py` | `CLANG_REVISION` → `llvmorg-22-init-8940-g4d4cb757`，`SUB` → 4 |
| `build/toolchain/toolchain.gni` | `clang_version = "24"` → `"22"`（`llvmorg-$clang_version-*` 的 assert 比对这一位） |
| `tools/rust/update_rust.py` | `RUST_REVISION` → `15283f6f…`，`SUB` → 1 |
| `build/config/compiler/BUILD.gn` | 去掉 crubit/bindgen 两条 assert（142 的 toolchain 没这两项） |

### clang 22 能不能编 159 的 C++23？——已实测，能

用 clang-cl + `/std:c++23preview` + MSVC STL（**注意：159 在 Windows 上用 MSVC STL，
不是 libc++**）跑了 12 个特性探针：

| 特性 | 结果 |
|---|---|
| deducing this | ✅ |
| `std::expected` | ✅ |
| `[[assume]]` | ✅ |
| `std::print` | ✅ |
| `std::byteswap` / `std::to_underlying` | ✅ |
| `std::ranges::to` / `std::views::zip` | ✅ |
| `if consteval` | ✅ |
| static `operator()` / `operator[]` | ✅ |
| multidim subscript | ✅ |
| `std::flat_map` | ❌ MSVC STL 缺，但 **159 全树 0 处使用** |

**结论：clang 22 满足需求，路线 D 成立。**

---

## 判据 v3（P1 已答一半，P1.5 补另一半）

### 旧判据为什么作废

v1 假设「5 个 legacy IPC 头是从老 tag checkout 的完整文件」，并据此判断可移植性。
P0 实测推翻了它：

| 版本 | `ipc_message_macros.h` | 含 `#define IPC_MESSAGE_ROUTED` |
|---|---|---|
| 138.0.7204.0 | 550 行 | 7 处 |
| 142.0.7444.265（上游） | **444 行** | **0 处** |
| **我们的 HEAD** | **757 行** | **7 处** |

上游 `da8aa9d9fdc8 "Remove IPC_MESSAGE_ROUTED_ macros"`（2025-07-10）就已删掉 ROUTED 宏，
而**我们的 HEAD 相对 142 tag 多了 +313 行**——是我们**手工把 139 时代的宏重写回去的**。
五个头里只有 3 个是原样拷贝（`ipc_message_utils.h` / `ipc_sender.h` / `ipc_platform_file.h`
的 blob 与 tag 一致），`ipc_channel_handle.h` 是全新恢复，`ipc_message_start.h` 加了 `PpapiMsgStart`。

所以「能不能用同一招 checkout 一个文件」这个问题**不成立**——那招不存在，是手写的。

### 真正的墙

```
                    142.0.7444.265      149 / 160
ipc/ipc_message.h     271 行             100 行（149 与 160 的 blob 完全相同：9d4de869）
routing_id            3 处               0
IsSync / has_reply    有                 0
```

160 的注释原文：`// A message is essentially now nothing more than a pickle with an attachment set.`
Header 里只剩 `pad_routing` / `pad_type` / `pad_flags` 三个占位字段。

**上游不是改名，是把消息路由/同步/类型这一层整体删掉了。** PPAPI 的 252 个
`ppapi/proxy/` 文件全跑在这层上。

### 但墙是一次性的（这是唯一支持 O(1) 的硬证据）

`ipc/` 的 churn：

| 区间 | 变化 |
|---|---|
| 142.0.7444.265 → 143.0.7499.0 | 58 files, +659 / **−3169** ← 拆毁集中在这一格 |
| 143.0.7499.0 → 149.0.7827.95 | 24 files, +135 / −955 |
| 149.0.7827.95 → 160.0.8163.0 | 28 files, +150 / −1039 |

而 Blink 挂载点还活着：`third_party/blink/public/web/web_plugin.h` 142=313 行 / 57 virtual，
160=341 行 / 62 virtual，**149→160 只差 +29 / −1**。

**所以正确的判据不是「墙会不会越爬越高」，而是「重写 IPC 路由层这一次性成本有多大」。**

### 判据 v3（两段式，先定后看）

**第一段（P1 已答）**：159 的 `ipc/` 里还有没有「按 routing id 分发」的骨架？

P1 的答案：**A** —— routing **概念**被删干净，但承载它的所有**机制**（mojo 管道、
on-wire header 布局、`MessagePipeReader` 双向收发、`ipc_mojo_bootstrap` 的同步消息队列）
全部幸存。缺的是约 4500 行「路由/分发/同步」薄胶水。

**但 P1 的支撑证据里有一条不能用**：它把「1781 个移植文件 3-way 零冲突」当作证据。
**新文件在 3-way 里定义上不会冲突**（它们是 `A` 不是 `M`），`ppapi/` 在 140 整目录被删，
所以在 159 上全是新增 —— 这段证据是同义反复。真正有意义的只有那 **74 个 `M` 类文件**
（48 干净 / 26 冲突），而它们全在外围接线。

**第二段（P1.5 要答）**：那 1747 个 **139 时代的新文件**，要编译在 **159 的头文件**上，
**必须适配的 API 清单有多长？**

| 档 | 条件 | 结论 |
|---|---|---|
| **A · O(1)** | routing 机制可局部恢复 **且** API 适配清单 < 20 个符号（多为改名） | **继续**，进阶段 3，1–2 周 |
| **B · O(1.5)** | routing 要重写 ~200 行 filter 层 **或** API 清单 20–80 个（含签名变化） | **继续但降预期**，3–4 周 |
| **C · O(n)** | 需整体迁 mojo **或** API 清单出现大量 content 核心接口重构 | **停止**，钉死 142 |

### 一个比「骨架还在」更强的结构性事实（P1 挖到，已复核）

```
browser_message_filter.h
  138.0.7204.0   有
  139.0.7258.0   有
  140.0.7339.0   无      ← 上游删空（ba37006a "Remove content_enable_legacy_ipc GN arg"）
  142.0.7444.265 无      ← 上游 142 里就不存在
  我们的 HEAD     有      ← git diff 显示 A（我们新增的）
```

且 142 上游的 `MessagePipeReader::Send()` 本身就是 `return false` 空桩。

**推论：142 上我们的移植成果，已经是「在废墟上重建」，不是「在完好的地基上做适配」。**
所以 159 要恢复的是**同一组文件**，而我们手上已经有现成的一套 ——
这才是 O(1) 的真支点，比「零冲突」硬得多。

---

## Prompt 0 · 冷启动（**v1 已执行，可跳过**）

如需重跑，用 v1 原文即可。但注意 v1 里这几条是**错的**，别再照抄：

| v1 说法 | 实际 |
|---|---|
| electron 树在 `D:\electron-build-142\electron` | 在 `D:\electron-build-142\cr\src\electron`（`.gclient` 的 solution 是 `src/electron`，chromium 的 src 不是 gclient solution） |
| 环境变量已设 | `SCCACHE_SERVER_PORT` / `DEPOT_TOOLS_WIN_TOOLCHAIN` / `VS2022_INSTALL` 在 Process/User/Machine 三个 scope **全未设置**，必须每条命令自己带 |
| sccache 在 D 盘 | 缓存在 `C:\Users\95470\AppData\Local\Mozilla\sccache\cache`，**max 10 GiB**（现有 6.01 GB）。`D:\sccache`（3.86 GB）是历史残留，当前不用 |
| `git checkout <tag>` 即可切版本 | 只覆盖 chromium **被跟踪**内容。160 有 **272 个 gitlink**，`git worktree`/`checkout` 后这些目录是**空的**，必须另外补 |

---

## Prompt 1 · 静态对比（v2，零成本，先做这个）

```
开始阶段 1：纯静态对比。不编译、不 gclient sync、不动任何工作树。
只用 git ls-tree / git cat-file / git show / grep（读本地对象，零写入）。

目标版本：
  主 = 159.0.8154.10   （完全离线可构建；对齐 electron v47.0.0-nightly.20261112 的 159.0.8154.0）
  副 = 160.0.8163.0    （只读，用来判断"墙是否随版本恶化"）
  基线 = 142.0.7444.265

为什么是 159 不是 160：160 缺 11 个 submodule pin（D:\git_cache 快照停在 2026-11-13/14，
而 160 的 tag 是 11-14 20:05），且没有任何 Electron 正式版 pin 到 ≥160（最新 v45→156，
nightly v47→159）。160 上只能编 Chromium、编不出 Electron。

## 第一优先：回答单一决定性问题

**159/160 的 ipc/ 里，还有没有"按 routing id 分发消息"的骨架？**

逐项对比 142.0.7444.265 与 159.0.8154.10 / 160.0.8163.0：
- ipc/ipc_channel_proxy.h / .cc       —— 还有 proxy + filter 结构吗
- ipc/ipc_message_pipe_reader.h/.cc   —— 读到的消息还按 routing 分发吗
- ipc/ipc_mojo_bootstrap.h/.cc
- ipc/ipc_message.h 的 pad_routing / pad_type / pad_flags 三个占位字段，
  在 142 里分别对应哪些真实字段、被哪些函数使用（给函数名清单）
- ipc/BUILD.gn 的 target 与 source 列表差多少（142 vs 159，文件级 diff）

结论必须落成一句可判定的话：
  A) routing 骨架还在（哪怕改名/挪位置）→ 路由层可局部恢复，O(1) 有戏
  B) routing 概念消失但只影响 ppapi/proxy 一层 → O(1.5)
  C) 只剩 raw mojo pipe、无 routing → 必须整体迁 mojo，O(n)

## 第二优先：量化爆炸半径

在 142 的工作树里 grep（只读）：
- ppapi/proxy/ 下 252 个文件里，引用 routing_id / IsSync / has_reply /
  IPC_BEGIN_MESSAGE_MAP / IPC_MESSAGE_ROUTED 的文件数各是多少
- 从"引用最少"的一端起挑 10 个文件，逐个看它到底用了这层的多少能力
  （只用了宏包装？还是真的用 routing 做多路分发？）

这决定了改动是"机械替换"还是"理解语义重写"。

## 第三优先：3-way 可应用性

142 的 6 个自有提交，在 159 / 160 上分别 `git apply --3way --check`，报几成能干净应用：
  3d64140  re-apply the PPAPI Flash revival on Chromium 142.0.7444.265
  （另 3 个 ppapi 修复 + MV2 + dbghelp，请用 git log 确认具体 hash）

这是"每版本重爬一次"还是"一次适配长期用"的**辅助**度量。

## 第四：复核爆炸半径口径

我原先说 1642 文件 / 272,364 行（口径 = ipc + content/renderer/pepper + ppapi），
P0 实测更宽口径是 ≈1973 文件 / 291,703 行，多出的 85 个外围接线点分布：
  third_party/ 26（blink 的 web_font.h、web_pepper_socket.h、plugin_data.cc、
                  dom_plugin_array.cc 等 + 10 个 gitlink）
  gpu/ 23（gles2_external_framebuffer、command buffer 解码器）
  sandbox/ 10（bpf_ppapi_policy_linux、sandbox_type.cc）
  services/network/ 8、gin/ 5、build/ 4（含 nacl stub）、components/ 4、
  base/logging.cc、buildtools/win/gn.bat

请把这 85 个文件的完整清单贴出来，并按"PPAPI 必需 / 142 那次顺手加的"分类。
有些可能是当年顺手改的，159 上并不需要——这直接决定真实工作量。

## 约束
- 纯只读
- 不要修改 docs/kernel/ 下的任何补丁
- 不要碰 D:\electron-build-142\cr\src 的工作树

## 输出
Markdown 表格，每个「有/无」附命令输出。末尾一句结论：落在 A / B / C 哪一档，把握有多大。
如果信息不足，明确说"信息不足，还差什么"，不要硬套。
```

---

## Prompt 1.5 · API 面静态体检（v3 新增，零成本，进阶段 3 之前必做）

```
阶段 1.5：API 面静态体检。纯只读（git grep / git cat-file），不编译、不动工作树。

## 为什么需要这一步

阶段 1 用「1747 个新文件 3-way 零冲突」作为 O(1) 的证据，但那条证据**不成立**：
新文件在 3-way 里定义上是 A（新增）不是 M（修改），本来就不会冲突；
而 ppapi/ 在 140 就被整目录删除，所以在 159 上全是新增。这是同义反复。

真正没被覆盖的风险是：**那 1747 个 139 时代的源文件，要编译在 159 的头文件上。**
3-way 干净 ≠ 能编译。

这一步就是把那个风险量化成一个数字。

## 要做什么

以 HEAD 工作树（= 142 + 我们的移植）为源码侧，提取被移植代码引用的全部外部 API 符号，
逐个在 159.0.8154.10 上验证是否还存在；不存在的再查是否改名。

### 范围（按风险从高到低）

1. `content/renderer/pepper/`（208 文件）—— 用的 content/blink API 面最宽
2. `content/browser/renderer_host/pepper/`（61 文件）—— 用 content 公共接口
3. `content/ppapi_plugin/`（9 文件）
4. `ppapi/proxy/`（252 文件）—— 主要在自家 API 上，风险较低
5. `gpu/` 那 23 个外围接线点（Stage3D 相关）
6. `third_party/blink/` 那 26 个（web_font / web_pepper_socket / plugin_data / dom_plugin_array）

### 方法

对每个目录：
  a. grep -oh '[a-z_]*::[A-Z][A-Za-z_]*' 提取所有「命名空间::类型」形式
     重点关注前缀：content:: / net:: / blink:: / gpu:: / media:: / mojo:: / base::
  b. 去重，得到符号清单
  c. 对每个符号在 159 tag 里 git grep 验证（不要限定路径，我第一次限窄了 content/public，
     导致 BrowserMessageFilter / SocketPermissionRequest 都误报"缺"，实际是路径问题）
  d. 缺失的，去掉命名空间前缀再查一次（判断是改名还是真删）

### 已知的坑（我踩过，别重复）

- **不要限定路径**。`content::SocketPermissionRequest` 定义在
  `content/public/common/socket_permission_request.h`，限定 `content/public/browser` 会误报缺失。
- **类定义可能不在 content/public**。`BrowserMessageFilter` 在 142 里就是
  `content/public/browser/browser_message_filter.h`，但那文件是**我们 patch 加回来的**，
  142 tag 里根本没有 —— 所以它"在 159 上缺"是**预期之内**，属于"要一起恢复"而不是"要适配"。
  这类要单独归类，不能混进"必须适配"清单。
- **git grep 159 时用 `git grep -l <符号> 159.0.8154.10`**，不是工作树 grep。

### 输出：一张「必须适配的 API 清单」

按这个格式，每个符号一行：

| 符号 | 类型 | 159 状态 | 归类 |
|---|---|---|---|
| `content::RenderFrameHost::GetProcess()` | 方法签名 | 存在但签名变化 | **必须适配** |
| `content::BrowserMessageFilter` | 类 | 159 无（142 tag 也无） | 属于「本就要恢复的集合」 |
| `net::IsValidTopLevelMimeType` | 自由函数 | 存在 | 无需动作 |

然后给三个数字：

1. **必须适配的符号数**（真需要改代码的）
2. **属于「本就要恢复」的符号数**（142 tag 里也没有，我们要一起加的）
3. **无需动作的符号数**

## 判据（与判据 v3 的第二段对齐）

| 必须适配的符号数 | 判断 |
|---|---|
| < 20 且多为改名 | **A 确认**，进阶段 3，工期 1–2 周 |
| 20–80 且含签名变化 | **B**，工期上调到 3–4 周 |
| 大量 content 核心接口重构 | **趋向 C** |

## 约束
- 纯只读
- 不要碰生产树
- 每个"缺"都要区分「159 删了」和「142 tag 里也没有（是我们的恢复物）」

## 诚实要求
如果这个体检发现必须适配的符号远超预期，就明确说出来，不要为了让结论好看而缩小范围。
阶段 3 要花 3–5 天 + 35 GB 磁盘，现在多花半天做体检是划算的。
```

---

## P1.5 的实测结果（已跑完，结论：A，把握 80%）

> 以下是 2026-11-29 实际执行的结果 + 对三个降级理由的复核。**如果重跑 P1.5，请拿这一节对照，
> 不要重新发明判据。**

### 数字（按"真正要动代码的地方"）

| 类别 | 数量 |
|---|---|
| 外部 `ns::Type` token（content/net/blink/gpu/media/mojo/base/ui/gfx/cc/viz/...） | 643 |
| 其中 159 缺失 | 56 |
| —— 142 tag 里有（159 真删了） | **11** |
| —— 142 tag 里也没有（我们的恢复物，零额外工作） | 45 |
| 11 个"真删"里落在本就要重建的 ipc 层 | 5 |
| **净增量符号** | **6**（`base::Contains` / `base::ByteSwap` / `base::RandInt` / `gin::DeprecatedWrapperInfo` / `blink::Impression` / `viz::ResourceSizes`） |
| 净增量对应的调用点数 | 15 处 |
| 外部 include（492 个里）在 159 缺失 | 80（其中 25 构建期生成、17 submodule 路径、**38 真缺**） |
| 38 真缺里属于移植文件集（零额外工作） | 24 |
| 38 真缺里需新补 | 14 |
| **合计需触碰的代码位置** | **约 28 处** |

### 三条复核结论（其中两条推翻了 P1.5 自己的降级理由）

**① "6 处是对已删功能的处理，含 `ui/surface/` 整目录消失这种硬骨头" → 不成立。**

P1.5 把 4 个"整份从 142 拷到 159"的上游核心头列为高风险，理由是"拷孤立文件进消失的目录，
它会 include 一堆 159 里已不存在的兄弟头"。我把这 4 个的 include 闭包逐个验了：

| 头文件 | 缺失的 include | 142 有吗 | 闭包深度 |
|---|---|---|---|
| `ui/surface/transport_dib.h` | `ui/surface/surface_export.h` | **有** | 该文件**零 include**，纯 `__declspec` 宏叶子 |
| `media/renderers/paint_canvas_video_renderer.h` | `media/renderers/video_frame_shared_image_cache.h` | **有** | 只依赖 `media/base/{media_export,video_frame}.h`，**都在** |
| `base/containers/contains.h` | 无 | — | 只用 `<algorithm>/<concepts>/<ranges>/<utility>`，**标准库** |
| `gpu/ipc/common/gpu_memory_buffer_support.h` | 无 | — | 12 个 include **全在** |

**闭包是闭的。** 代价从"6 处需要重写"降成"多拷 2 个文件"。

**② "签名级漂移未量化，抽样 12 个有 2 个可疑（17%），外推 30–60 处" → 外推不可信。**

P1.5 那 12 个方法名是随手挑的。我换成**从 pepper 源码提取实际调用形式**
（`ns::Type::method(`，只取真实出现的调用点）重测：

```
39 个实际调用的外部方法名
  159 里存在        37
  159 里找不到       2  → RendererPpapiHostImpl::GetForPPInstance
                          PepperPluginInstanceImpl::GetForTesting
                          两个都是我们自己类（1747 个新增文件里定义），零适配负担
```

**37/39 存活，净缺失 0。** 真实调用面几乎无漂移。**不需要再做那 367 个 token 的检查。**

**③ "16 个 142 上游头整份拷到 159" → 成立，但性质是技术债，不是编译阻塞。**

见下面「阶段 3 第 0 步」。

### 唯一剩下的真盲区

**方法名存活 ≠ 签名兼容。** 上面验的是"名字在不在"，不是"参数列表对不对"。
这一类**只有编译能答**，这也是把握度定为 80%（而非 90%+）的唯一原因。

---

## Prompt 2 · 决策点（先认标准再看结果）

```
停一下。在你看阶段 1 / 1.5 的结论之前，先把判据 v3 抄一遍并确认你认这三档：

  第一段（routing 机制，阶段 1 已回答 = A）
  第二段（必须适配的 API 符号数，阶段 1.5 给出）

  A · O(1)    : routing 机制可局部恢复 且 净增量符号 < 20（多为改名）→ 继续，进阶段 3
  B · O(1.5)  : routing 要重写 ~200 行 filter 层 或 净增量 20–80 → 继续但降预期
  C · O(n)    : 需整体迁 mojo 或大量 content 核心接口重构 → 停止，钉死 142

然后告诉我：
1. 两段各自的结论，以及合起来落在哪一档
2. 你凭什么这么判（引用具体命令输出，不要只给结论）
3. 这个判断最大的不确定性在哪
4. 如果落在 B，你打算怎么把 B 收窄成 A 或 C（哪些实验能消掉不确定性）

特别注意两条已经踩过的数错陷阱：
- 必须把"142 tag 里本来也没有、属于我们恢复物"的符号剔除后再数
  （例如 BrowserMessageFilter），否则会严重高估工作量。
- 必须区分"净增量符号数"和"需要触碰的代码位置数"。前者决定档位，
  后者决定工期。P1.5 实测：净增量 6 个，但要触碰约 28 处。
```

---

## Prompt 2.5 · 工具链与 CIPD（v5 新增，进 Prompt 3 之前必做）

```
阶段 2.5：把工具链摆平。1 小时，但能省掉一整天的"改 GN 文件硬凑"。

## 背景（这是上一轮踩的坑，别再踩）

我们最初的计划是"跳过 gclient，依赖用复制 + checkout pin"。那只覆盖了 git 依赖，
漏掉了 CIPD：gclient 还会拉 gn / ninja / clang / rust-toolchain / cpython3。
其中 gn 的版本不匹配会导致 gn gen 直接失败，而这类缺失无法通过改 GN 文件绕过
（改文件能绕过 target 变量，绕不过"内置函数不存在"）。

## 已备好的东西

D:\gn-159-2616\gn.exe   版本 2616 (4df39f484f1f)，2.59 MB，与 159 DEPS 的 gn_version 一致。
已验证：len([1,2,3]) → 3，string_hash("abc") → ba7816bf，expand_directory() → 语法通过。
（旧 gn 2265 对这三个都是 Unknown function。）

## 要做的事

1. 覆盖 gn 并验证版本
   Copy-Item D:\gn-159-2616\gn.exe D:\s159\buildtools\win\gn.exe -Force
   D:\s159\buildtools\win\gn.exe --version   → 必须输出 2616 (4df39f484f1f)

2. **revert 上一轮为绕开旧 gn 而做的全部 GN 改动**（23 个 tracked + 4 个 devtools + 3 个 stub）
   在 D:\s159 里 `git checkout -- .`
   devtools-frontend 是嵌套仓库，单独 `git checkout -- .`
   验证：git status --porcelain 只剩下 4 处环境适配

3. 只保留这 4 处环境适配（路线 D，见文档「工具链版本断言」一节）：
   tools/clang/scripts/update.py     CLANG_REVISION → llvmorg-22-init-8940-g4d4cb757, SUB → 4
   build/toolchain/toolchain.gni     clang_version "24" → "22"
   tools/rust/update_rust.py         RUST_REVISION → 15283f6f, SUB → 1
   SDK_VERSION 28000 → 26100（vs_toolchain.py + setup_toolchain.py）+ dbghelp optional

4. 再跑一次工具链探针，确认 gn 不再是瓶颈：
   在 %TEMP% 建一个小 root，BUILD.gn 里写 print(len([1,2,3]))，
   用 D:\s159\buildtools\win\gn.exe gen，确认不再报 Unknown function。

## 硬性纪律

**从现在起，任何 GN 文件的改动都必须记入清单**（路径 / 原始值 / 改后值 / 理由）。
原因：spike 的结论要能回答"如果真要移植，需要改哪些非源码文件"，
这份清单本身就是交付物。

**不允许"gn 报哪行就注释哪行"。** 如果 gn gen 报错，先判断是：
  a) gn 版本问题（换 gn，不改文件）
  b) 环境问题（SDK 版本、工具路径）
  c) 真正的 159 代码问题（这时才允许改，且必须记录）
分不清就停下来报告，不要连续 patch。

## 输出

一张表：4 处环境适配 + 任何新增改动，每行标 a/b/c 归因。
```

---

## Prompt 3 · 真编译 spike（仅阶段 2 判 A 或 B 时）

```
阶段 3：真编译。**不碰生产树**，**不跑 gclient**，**不重放 188 个 electron 补丁**。

## 前置：确认 Prompt 2.5 已完成

gn 必须是 2616 (4df39f484f1f)。用 2265 会在一堆内置函数上报 Unknown function，
而那是没法通过改 GN 文件解决的。先跑 `D:\s159\buildtools\win\gn.exe --version` 确认。

## 关键简化：这一阶段不需要 electron

要验的是 `ninja ipc` / `ppapi_shared` / `ppapi_proxy` —— 全是 Chromium 侧目标，
与 IS_ELECTRON 分支无关。`enable_plugins` 在 Chromium 层就有
（content/public/common/features.gni:16），不需要 electron 的 args。

所以：**跳过 electron 补丁重放**。这能把最大的不确定项（188 个补丁的 3-way 应用）
和"墙有多高"彻底解耦。只有确定"值得做"之后，才需要处理 electron。

## 步骤

0. **（v4 新增，已跑完）「18 个上游头的替代品审查」** —— 结论见下：9 个一次性适配 + 9 个本地恢复（约 2000 行技术债）

   P1.5 查明：有 16 个上游头文件是「从 142 整份拷到 159」的，加上补拷的 2 个
   （`ui/surface/surface_export.h`、`media/renderers/video_frame_shared_image_cache.h`），
   共 18 个。其中 3 个已知有 159 原生替代：

   | 142 的用法 | 159 的替代 | 状态 |
   |---|---|---|
   | `WebPluginScriptForbiddenScope::IsForbidden()` | `WebScriptForbiddenScope::IsForbidden()` | 同语义，改类名，2 处 |
   | `content/browser/child_process_security_policy_impl.h` | `content/browser/security/cpsp/` 同名文件 | 改 include 路径，5 处 |
   | `viz::ResourceSizes::CheckedSizeInBytes(...)` | `SharedImageFormat::EstimatedSizeInBytes(...)` | 1 处 |

   **要对剩下的 15 个做同样的检查**，逐个判断：
   - 159 有等效 API → **改调用点**（一次性成本，长期零成本）
   - 159 完全没有 → **本地恢复 142 的文件**（每版升级都要重拷，是技术债）
   - 恢复时要连 **include 闭包** 一起拷（P1.5 已验：那 4 个高风险头的闭包是闭的，
     但其余 14 个要同样验一遍）

   **为什么这一步值得单独花半天**：它决定你是"恢复 18 个 142 文件"
   （技术债，每版重拷）还是"改用 159 的 API"（一次性）。工作量差不多，长期成本差很多。

   产出：一张表，18 行，每行标注「改调用点 / 本地恢复 / 已无对应功能（需重写）」。

1. **先设长路径**（否则 checkout 会中途报 Filename too long 并留半残目录）
   git config --global core.longpaths true
   理由：160 最长被跟踪路径 380 字符，worktree 在 D:\s159\cr\src 下会到 399，
   超 260。这是最容易把"worktree 坏了"误诊成别的原因的坑。

2. **开 worktree**
   cd D:\electron-build-142\cr\src
   git worktree add D:\s159 159.0.8154.10
   先报告会占多少磁盘、预计耗时，我确认后再执行。

3. **依赖用复制，不用 gclient**
   159 的 pin 本地全都有（P0 已验：69 个 git 依赖本地可解 67、submodule 缺失 pin = 0）。
   从生产树 Robocopy /MIR 复制那 13.4 GB 依赖目录（v8、third_party 等 272 个 gitlink 对应的目录）。
   **绝对不要 junction / symlink 回生产树** —— gclient 会顺着 junction 把生产树的依赖
   checkout 改掉，等于间接污染生产内核。只能复制。

4. **写最小 args.gn**（不要照抄 142 的，那份 import 了 electron 的 all.gn）
   最少需要：is_debug=false、enable_plugins=true、sccache 配置。
   注意 159 上 enable_plugins 仍然存在（content/public/common/features.gni:16），不需要像 140 那样自己加 ppapi/buildflags。

5. **分步试编，每步记录错误数与分类**
   a. ninja -C out/Rel ipc            ← 先证明 IPC 层能编
   b. ninja -C out/Rel ppapi_shared   ← 再进一层
   c. ninja -C out/Rel ppapi_proxy    ← 真正的墙
   任何一步错误数 > 500，停下，记录，不要硬编。

   **注意编译顺序**：先编 `ipc` 能立刻暴露那 35 个文件里"宏依赖"的问题；
   先编 `ppapi_shared` 会先撞上 `base::Contains` / `viz::ResourceSizes` 这类小改名，
   容易被误判成"墙很高"。所以严格按 a→b→c。

6. **把 142 的 legacy IPC 恢复搬过去**（按阶段 1 确定的方法）
   注意：不是"checkout 一个文件"，是"手工合成的 +313 行宏"——
   动手前先搞清楚 142 那 313 行到底改了什么、依赖哪些还有、哪些已经没了。
   已知依赖 `CheckedTuple`/`WriteParam`/`ReadParam` 在 159 的 `ipc/param_traits_utils.h`
   里全都在；但 `ipc_param_traits.h` **改名成 `param_traits.h`**，宏里若有旧 include 会断（机械改名）。

## sccache：只设进程级，不要设全局

现有缓存在 C 盘且只有 10 GiB（现有 6.01 GB），142 的 out/Rel 有 45360 个目标，
编第二个版本时命中率会很低。spike 用自己一份：
  进程内 $env:SCCACHE_DIR='D:\sccache-spike'; $env:SCCACHE_CACHE_SIZE='60G'
**不要设成全局** —— 否则生产构建的下一次就是 100% miss，现有 6 GB 缓存全废。
并且把缓存配置写进每条命令的记录里（当作实验变量之一），
避免"159 编得慢"被误读成"移植有问题"。

## 每步都要记录
- 命令原文
- 错误总数
- 按类型分类：缺 include / 缺符号 / 类型不匹配 / 宏未定义 / 其他
- 这一类的判断：可批量机械修 / 需理解语义重写

## 禁止
- 不要试图一次编完整 electron
- 不要动生产树
- 不要在没记录的情况下连续尝试超过 3 次同类失败
- 不要跑 gclient sync（会去拉 CIPD 的 clang ~1GB + rust-toolchain ~1.2GB + 272 个 git 依赖）

## 收尾
spike 结束执行 `git worktree remove`，别在生产仓库留残留
（worktree 会在生产 .git\worktrees\ 下留记录）。
```

---

## Prompt 4 · 出结论

```
阶段 4：出结论。写报告到
D:\java_workspace\BaoFlashBrowserNext\docs\reports\2026-11-29-ppapi-port-spike.md

必须包含：

## 1. 事实（带命令输出）
- 142 → 159/160 之间 ipc/ 与 IPC::Message 的实际差异
- 每个编译阶段的错误数与分类
- 实际耗时（每个阶段）

## 2. 关键判断：A(O(1)) / B(O(1.5)) / C(O(n))（判据 v3 的两段都要填）
给出结论和证据。无法判定就明确说"信息不足，还差什么"。

## 3. 如果继续，工时估计
基于实测错误量外推，不用"感觉"。给乐观/现实/悲观三档，
并指出主要不确定性在哪。

## 4. 如果停止，替代方案
- 钉死 142 的维护成本（现有 12 份补丁里 4 份是 EOL 回拣）
- 什么信号出现时应该重新考虑移植

## 5. 一个必须回答的运营问题
**每版本重爬的成本**：如果结论是可以移植，那"下一次升级"要重做多少？
这是决定"一次爬最高然后钉住"还是"持续跟版本"的关键。
拿这次的实测数字外推，不要猜。

## 6. 工具链清单（v5 新增）\nspike 过程中改过哪些非源码文件（GN / py / gni）？每条写：路径 / 原始值 / 改后值 / 归因（gn 版本 / 环境 / 159 代码）。\n这份清单是"真要移植时需要改什么"的直接答案。\n\n## 7. 给下一个人的一句话
一年后有人接手，他需要知道的最重要的一件事是什么？

## 诚实要求
不要把"没跑通"包装成"部分成功"。如果这次 spike 证明了"这活太大不值得"，
那也是**成功的 spike** —— 它省了 3 个月。结论要敢写。
```

---

## 附：给新会话的补充信息（可贴在任何 prompt 后面）

```
## 背景（避免重新调研）

BaoFlashBrowser Next 是一个基于自编译 Electron 39.8.10 / Chromium 142 的 Flash 浏览器。
核心价值是复活了 PPAPI，让老 Flash 游戏能跑。

### 为什么考虑移植
- Electron 39 EOL = 2026-05-05，已过期
- 12 份内核补丁里 4 份是"上游已修但我们得回拣"的 EOL 税
- 实测：应用代码 22,000 行在 Electron 45.5.0 上跨 6 个大版本通过 36/40 用例，
  唯一真回归是 window.screenX 语义变化（WCO 窗口：39 返回窗口左上角，
  45 返回内容区左上角，差 7px）→ 应用层架构是干净的
- 但 4 份自研补丁（合计 84 行）在 45.5.0 上**一份都没被上游修掉**

### 为什么纠结
- 移植 PPAPI 是 27 万行量级，估 2–3 个月（**未实测**）
- 前车之鉴：138→140 原估 2–4 周，实测 2.2 天，**差一个数量级**
- 钉死 142 = 确定的小痛；移植 = 不确定的大痛或大收益

### 已排除
- **Modern 分支**（不带 Flash 追最新内核）：已证伪。即使摘掉 Flash，
  自研补丁 4 份一份不少，所以"Modern = 不自建内核"这个前提是假的
- **144 作为目标**：144 = Electron 40，EOL 2026-06-30，落地即过期。
  且 149 与 160 的墙一样高（`ipc_message.h` blob 逐字节相同），要爬就爬最高的

### 142 上已有的资产（这次要复用）
重跑移植时的三份必读（先读再动手）：
  docs/archive/2026-11-17-chromium140-ppapi-revival-ai-guide.md   （140 复活指南，34 KB）
  docs/reports/2026-11-21-142-flash-runtime.md                    （142 实战报告，47 KB）
  docs/archive/2026-11-14-flash-port-ai-runbook.md                （138 移植 runbook，31 KB）
```

---

## 一句话提醒（给你自己）

**这个 spike 的产出物是"一个数字"，不是"能跑的 Flash"。**

如果一周后拿到"错误 43 处，全是缺 include 和类型改名"，那是巨大的好消息。
如果拿到"ppapi_proxy 编不过，需要重写消息分发"，**那省了你 3 个月**。

两种结果都值这一周。
