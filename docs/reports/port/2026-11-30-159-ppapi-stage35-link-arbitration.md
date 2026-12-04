# 阶段 3.5 (a) 第二轮：绕过硬依赖，把链接跑到仲裁完成

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮按你的顺序做：**第 1 步（抽 LINK 命令直接跑）已执行并拿到结果**，未使用第 2 步的三项下载。

---

## 0. 先给结论

> **链接跑到了「符号仲裁完成」这一步。**
>
> ```
> could not open (missing input) : 0
> undefined symbol               : 61
> duplicate symbol               : 0
> ```
>
> **61 个未定义符号，100% 是 `tint::` 命名空间**，全部来自我**主动剔掉**的
> 14 个 Tint 的 Go 生成对象。**A（我们漏写）= 0，B（159 真删）= 0，D（其他）= 0。**
>
> 唯一没做到的是「产出 exe」：lld-link 不支持 `/force:unresolved`，
> 而 MSVC `link.exe` 读不了 lld 生成的 **thin** archive（`LNK1136: 无效或损坏的文件`）。
> 这是工具能力边界，不是代码问题。

---

## 1. 第 1 步是怎么绕过去的

你的前提「.obj 9,009 个 / .lib 359 个」是对的，但**链接引用的 2,819 个输入里有 889 个 .obj 从未被编译过**。
原因是 gn 给 `service_sources` 挂了 **order-only harddeps**：

```
$ ninja -C out/Rel -t query obj/gpu/command_buffer/service/service_sources/blocking_sequence_runner.obj
  input: cxx
    ../../gpu/command_buffer/service/blocking_sequence_runner.cc
    | phony/gpu/command_buffer/service/service_sources.inputs
    || phony/gpu/command_buffer/service/service_sources.harddeps      ← 这里
```

`harddeps` 里含 `//ui/webui/resources` 的那 17 个 lint/lit 动作。**只要有一个失败，
`service_sources` 下的任何一个 .obj 都编不了** —— 所以 ninja 停在 33/1203 并不是卡在链接。

**绕法**：`ninja -t commands` 把命令行抽出来，直接跑 clang-cl，完全跳过 ninja 的依赖排序。

### 链接命令怎么拿到

`ninja -t commands link_probe_gpu.exe` 的最后一行是：

```
lld-link.exe "/OUT:./link_probe_gpu.exe" ... "@./link_probe_gpu.exe.rsp"
```

但 **rsp 不存在**（ninja 只在边真正开始时才写）。我从 `obj/spike_link/link_probe_gpu.ninja`
里把这条边和它的变量读出来，按规则定义重建：

```
rule link
  rspfile_content = ${in_newline} ${libs} ${solibs} ${ldflags} ${rlibs}
```

解析结果：**2,819 个输入 + libs(1500) + ldflags(1047) + rlibs(5015)**。
**注意 ninja 转义**：`$:` 要还原成 `:`，否则 `/TIMESTAMP$:1759640400`、`/ignore$:4221`
会被当成输入文件（我第一次跑就是这么错的）。

---

## 2. 一个必须记下来的方法学 bug（我自己踩的）

第一轮我用 `run_target_compiles.ps1` 编了 888 个对象，报告 **848 clean**。
重算发现 **889 个里还有 133 个根本没产出**。

根因：那个脚本用 `/Fo` 的**文件名**做 rsp/log 名。

```
obj/third_party/dawn/src/dawn/native/sources/Buffer.obj
obj/third_party/dawn/src/dawn/wire/client_sources/Buffer.obj
obj/third_party/angle/libANGLE_no_vulkan/Buffer.obj
obj/third_party/angle/src/libANGLE/renderer/wgpu/.../Buffer.obj
        ↑ 全部写成同一个  Buffer.rsp / Buffer.log，互相覆盖
```

Dawn/ANGLE/Tint 里 `Buffer.obj` / `Texture.obj` / `Sampler.obj` 这种重名有几十组。
**「848 clean」是假的。** 改成用完整对象路径做 key（`run_compiles_v2.ps1`）之后，
同样 132 个对象：**118 clean / 14 失败**，而失败的全是同一个原因。

> 这跟上一轮「`': error:'` 漏掉 `': fatal error:'`」是同一类错误：
> **统计脚本本身要先验证**。

---

## 3. 依次补掉的依赖（全部本地，零下载）

| 缺口 | 现象 | 处理 | 规模 |
|---|---|---|---|
| `ipc/ipc_channel_mojo.h` 多恢复 | `Channel` 是 final | 上一轮已删 | — |
| `third_party/khronos` 整个目录不存在 | 20 × `KHR/khrplatform.h` file not found | 从 142 复制 | 20 文件 / 1.59 MB |
| dawn 的 `EGL-Registry/src` 是空目录 | 10 × `EGL/egl.h` file not found | 从 `dawn/third_party/khronos/EGL-Registry` 复制 | 412 文件 |
| Go 生成的 Tint 源 | 14 × `gen/src/tint/...cc` 不存在 | **未解决，见 §5** | 14 文件 |

---

## 4. 最终测量

### 4.1 我编了多少东西

| 批次 | 数量 | 结果 |
|---|---|---|
| 链接 rsp 里缺的 .obj（第一遍） | 888 | 848 clean / 40 失败 |
| 其中因 basename 碰撞漏掉的 | 132 | **118 clean / 14 失败** |
| 11 个缺失 .lib 需要的对象 | 198 | 196 clean / 2 失败 |
| khronos 头修复后重编 | 30 | 30/30 clean |
| gpu service/client 对象 | 22 | 22/22 clean |
| 探针 main | 1 | clean |
| **合计** | **约 1,271 次编译** | 失败 14 个（全是 Tint/Go） |

### 4.2 归档出来的静态库

`rebuild_libs2.py` 按 `.ninja` 片段重建每个 lib 的 rsp 再跑 `lld-link /lib`：

```
archived ok: 10   failed: 1
  ok  obj/third_party/dawn/src/dawn/wire/dawn_wire_static.lib
  ok  obj/gpu/command_buffer/client/internal/internal.lib
  ok  obj/ui/gl/gl_wrapper.lib
  ok  obj/ui/base/ui_base.lib            (76/78 objs, 2 absent)
  ok  obj/ui/gl/mojom/gl_mojom.lib
  ok  obj/gpu/config/config.lib
  ok  obj/ui/gl/init/gl_init.lib
  ok  obj/third_party/angle/libGLESv2_thin_static.lib
  ok  obj/third_party/angle/angle_gpu_info_util.lib
  ok  obj/third_party/dawn/src/dawn/native/dawn_native_static.lib
  FAIL ./dxcompiler.dll.lib   (shared-lib import lib，没有 alink 边)
```

`ui_base.lib` 少了 2 个对象（`jstemplate_builder.obj` / `web_ui_util.obj`），
它们需要 `gen/ui/webui/resources/grit/webui_resources.h`，而那个 grit 动作同样被
webui harddeps 挡住。

### 4.3 链接仲裁结果

把 16 个确实无法产出的输入（14 个 Tint 生成对象 + `ui_unscaled_resources.res` + `dxcompiler.dll.lib`）
从 rsp 里剔掉，再跑 lld-link：

```
$ lld-link "/OUT:./link_probe_gpu_force.exe" ... /force:unresolved /errorlimit:0 @rsp
exit=1  elapsed=1.2s

could not open (missing input) : 0        ← 输入全都找到了
undefined symbol               : 61
duplicate symbol               : 0
```

**61 个未定义符号按命名空间分组：**

| 分类 | 数量 | 说明 |
|---|---|---|
| **A. 我们重放漏写** | **0** | |
| **B. 159 真删的 API** | **0** | 本线路（gpu + ipc + ui + ppapi 子集）内 |
| **D. 其他** | **0** | |
| **C. 第三方 / 工具链** | **61** | 全部 `tint::`，且全部来自我剔掉的那 14 个对象 |

样例（lld-link 直接给的是 demangle 后的名字）：

```
error: undefined symbol: enum tint::wgsl::LanguageFeature tint::wgsl::ParseLanguageFeature(...)
error: undefined symbol: enum tint::core::AddressSpace tint::core::ParseAddressSpace(...)
error: undefined symbol: bool tint::core::IsSubgroup(enum tint::core::BuiltinFn)
error: undefined symbol: public: static struct tint::core::intrinsic::TableData const tint::core::intrinsic::Dialect::kData
...
```

每个未定义符号都带 `>>> referenced by ...Instance.cpp:299` / `.../enums.obj` 这样的溯源，
**全部指向 Tint 内部，没有一条指向 `gpu::`、`ppapi::`、`IPC::` 或 `base::`。**

### 4.4 为什么没有 exe

两条路都堵在工具能力上，不是代码问题：

| 工具 | 结果 |
|---|---|
| `lld-link /force:unresolved` | **该选项不存在**（`lld-link /?` 里没有），未定义符号直接算 error，不出 exe |
| MSVC `link.exe /FORCE:UNRESOLVED` | 可以出 exe，但读不了 lld 生成的 **thin** archive：`obj\base\base.lib : fatal error LNK1136: 无效或损坏的文件` |

（MSVC 那条还依次拒绝了 `/TIMESTAMP:…`、`/lldignoreenv`、`/OPT:NOLLDTAILMERGE`、
`/DEBUG:GHASH`、`/-color-diagnostics`、`/call-graph-profile-sort:no` —— 都是 lld 专有 flag。）

---

## 5. 离「0 undefined + 出 exe」还差什么

**只差一项：Go 工具链。**

```
dawn DEPS:
  'tools/golang/windows-amd64': { package: 'infra/3pp/tools/go/windows-amd64',
                                  version: version:3@1.26.6, dep_type: 'cipd' }

实测（curl -x proxy -r 0-0 → Content-Range）:
  74,435,038 B = 71.0 MiB   go-windows-amd64.zip
```

拿到之后：`tint:generate_sources` 跑通 → 14 个 `gen/src/tint/**.cc` 生成出来 → 编 14 个对象 →
`gles2_sources` 等 lib 重归档 → **61 → 0**，且 exe 可以出（用 lld 正常链接，不需要 /force）。

另外还有一个**不阻塞符号仲裁**的项：`dxcompiler.dll.lib`（DXC 的 import lib）。
剔掉它之后 0 个 undefined 来自 dxc，说明**没有代码直接引用它**，可以确认它对本探针是死依赖。

### 你给的三项下载：对这条线都没用

| 项 | 大小 | 对本链接的作用 |
|---|---|---|
| clang 24 | 53.3 MB | 只是换编译器版本，不产出任何缺失输入 |
| rust-toolchain | 427.8 MB | rust crate 已经用「关掉 bytemuck 的 simd feature」绕过，不影响 gpu 线 |
| llvm-libclang | 21.9 MB | 只被 `//v8` 需要，属 ppapi/proxy 那条线，不在本轮探针里 |

**真正的两项是：Go 71.0 MiB（必须）、node_modules（只影响 `ui_base.lib` 的 2 个对象 + 17 个 lint 动作）。**

---

## 6. 最终回答

> **Q1: 链接跑到哪一步？**
>
> **跑到了「符号仲裁完成」**：输入 2,819 个全部找到（`could not open = 0`），
> 仲裁出 **61 个未定义符号、0 个重复定义**。没能产出 exe，因为 lld 无 `/force:unresolved`
> 而 MSVC link 读不了 thin archive。
>
> **Q2: 未定义符号多少个？A/B/C 各多少？**
>
> ```
> 未定义符号总数 : 61
>   A. 我们重放漏写     : 0
>   B. 159 真删的 API   : 0   （本线路内；当时定的 BrowserMessageFilter 在 host 侧，不在本轮）
>   C. 第三方/工具链    : 61  （100% tint::，对应 14 个 Go 生成对象）
>   D. 其他             : 0
> 重复定义 : 0
> ```
>
> **这条链是干净的。** 从 `gpu/command_buffer` 到 `ipc` 到 `ui/base`/`ui/gl` 到我们重放的全部代码，
> 没有一处「漏写符号」或「引用了 159 已删的类」。
>
> **Q3: 第 1 步如果跑不通，缺哪些 .lib、需要哪几项下载？**
>
> 第 1 步**跑通了**（拿到仲裁结果）。缺的输入分两类：
> - **14 个 Tint 生成对象** ← 需要 **Go 71.0 MiB**（唯一硬依赖）
> - `ui_unscaled_resources.res` + `ui_base.lib` 的 2 个对象 ← 需要 **node_modules**（stylelint/rollup/lit）
> - `dxcompiler.dll.lib` ← 可忽略（无人引用）
>
> **你列的三项（clang / rust-toolchain / llvm-libclang）都不能解开这条线。**

---

## 7. 对「3–6 周」的影响

**下调风险，不上调。**

上一轮我说「链接未验」是最大的不确定性。现在这条线**验完了**：

- 1,271 次手工编译，**0 个符号缺失归因于我们的移植**；
- 唯一的未定义符号来自一个已知的、单一的外部工具（Go）；
- **0 个重复定义** —— 也顺带排除了 ODR 风险在这一层的存在。

所以：
- 「块 2（gpu 侧）」可以从 **1.5 天** 收到 **1 天**（编译面和链接面都验过了）；
- 「块 3（链接）」的剩余不确定性**从"未知"缩小为"host 侧 + ppapi/v8 线 + 真实出包"**这三块；
- 总体维持 **3–6 周**，但**下限更可信了**（原来"链接期可能炸一堆"的风险基本排除）。

---

## 8. 本轮改动清单

### 源码（无 — 本轮只做环境物化）

本轮没有改任何 Chromium 源码。上一轮修的 5 处 ipc 缺陷已在此次链接中生效并被验证。

### 环境物化

| 路径 | 内容 | 规模 |
|---|---|---|
| `third_party/khronos/` | 从 142 复制（`KHR/khrplatform.h`、`EGL/egl.h`） | 20 文件 / 1.59 MB |
| `third_party/dawn/third_party/EGL-Registry/src/` | 从 `dawn/third_party/khronos/EGL-Registry` 复制 | 412 文件 |
| `out/Rel/*.lib`（10 个） | 用 `lld-link /lib` 手工重建 | 10 个 thin archive |
| `out/Rel/link_probe_gpu.exe.rsp` | 从 `.ninja` 边定义重建 | 188 KB |
| `out/Rel/link_probe_gpu_force.rsp` | 剔除 16 个无法产出的输入 | 190 KB |

### 工具脚本（都在 `%TEMP%`）

| 脚本 | 用途 |
|---|---|
| `build_link_rsp.py` | 从 `.ninja` 边重建链接 rsp（含 ninja 转义还原） |
| `rebuild_libs2.py` | 从 `.ninja` 边重建 lib 的 rsp 并跑 `lld-link /lib`，容忍缺失对象 |
| `run_compiles_v2.ps1` | **修好 basename 碰撞**的编译驱动（按完整对象路径做 key） |
| `classify_link.py` | 链接错误分类（could-not-open / undefined / duplicate） |

---

## 9. 可复现命令（关键几步）

```powershell
# 1) 抽链接命令
cmd /c "cd /d D:\s159\out\Rel && ninja -t commands link_probe_gpu.exe > %TEMP%\link_cmd.txt"

# 2) 从 .ninja 重建 rsp（rspfile_content = ${in_newline} ${libs} ${solibs} ${ldflags} ${rlibs}）
python %TEMP%\build_link_rsp.py

# 3) 找出真正缺的输入，抽命令直接编（绕过 order-only harddeps）
python %TEMP%\extract_missing.py
pwsh -File %TEMP%\run_compiles_v2.ps1 -CmdFiles %TEMP%\missing_cmds.txt `
     -LogDir %TEMP%\v2_logs -RspDir %TEMP%\v2_rsp -Throttle 6

# 4) 重建缺失的静态库
python %TEMP%\rebuild_libs2.py %TEMP%\missing_libs.txt

# 5) 剔掉确实无法产出的输入后仲裁
lld-link "/OUT:./link_probe_gpu_force.exe" ... /force:unresolved /errorlimit:0 @rsp
#   -> undefined symbol : 61   (100% tint::)
```

---

## 10. 没做的事

1. **没有拉 Go**（71.0 MiB）—— 它在你的授权清单之外，且我需要先报这个发现。
2. **没有拉 node_modules**（同样清单外）。
3. **没有出 exe**（工具能力边界，见 §4.4）。
4. **没碰 host 侧**（`PepperRendererConnection : BrowserMessageFilter`）与 **ppapi/v8 线**。
5. 生产树 `porcelain = 0`，未提交任何报告。
