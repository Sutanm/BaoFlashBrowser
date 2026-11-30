# 阶段 3.5：dawn 缺失诊断 + `EnableFeatureCHROMIUM` 的 no-op 是否有害

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮**没有下载任何东西**，没有 `gclient sync`，没有碰 ppapi 侧那两处 TODO。

---

## 0. 两句话结论

**1. dawn 缺的是「生成物」，不是源码。** dawn 是完整的 git 源码检出（108,681 文件 / 838 MB，
HEAD `d76611e189`），缺的只是 30 个由**纯 Python 生成器**产出的头文件。
`ninja` 离线跑了 **294 秒**，7 个头全部产出（`webgpu_cpp.h` 565 KB / `webgpu.h` 266 KB /
`dawn_proc_table.h` 20 KB）。**拿到它的成本：0 GB 下载、0 联网、约 5 分钟。**

**2. `EnableFeatureCHROMIUM` 的 no-op，对当前这版 Flash 是「无害」——但依据不是「159 默认允许」。**
159 并没有把这两个行为变成默认允许，它是**把能力整体删掉了**（三处执法点全部保留且变成无条件）。
no-op 之所以无害，是因为**我在这版 Flash 的二进制里找不到那两个 feature 字符串**
（`pepper3d_*` 在 31 MB 的 DLL 里 ASCII 和 UTF-16 双双 0 命中）。
如果换一版 Flash 或换一个会调用它的插件，这就是**功能退化**。判断依据见 §3。

---

# 目标 1：dawn 到底缺什么

## 1.1 源码在不在

```
$ Get-ChildItem D:\s159\third_party\dawn -Recurse -File | Measure-Object
total files = 108681      total bytes = 837946055   (838 MB)

$ git -C D:\s159\third_party\dawn log --oneline -1
d76611e189 [M159] [glsl][opengl] Add snorm pack/unpack workaround
```

顶层有 `.gn` / `BUILD.gn` / `DEPS` / `src/` / `include/` / `generator/` / `scripts/` / `tools/`，
`.git` 也在。**源码是完整的。**

但 `include/dawn/` 只有 3 个文件：

```
BUILD.gn
dawn_proc.h                     ← 手写
dawn_thread_dispatch_proc.h     ← 手写
```

`dawn_proc_table.h`、`webgpu.h`、`webgpu_cpp.h` **不在源码树里**。
`include/webgpu/webgpu.h` 存在，但只有 1686 字节，内容是：

```c
#ifndef INCLUDE_WEBGPU_WEBGPU_H_
#define INCLUDE_WEBGPU_WEBGPU_H_
#include "dawn/webgpu.h"          // ← 转发到生成物
#endif
```

**所以：dawn 缺的是生成物。** 这不是我的推断，gn 自己把清单写下来了。

## 1.2 缺的具体是哪些（gn 的 output manifest）

`out/Rel/gen/third_party/dawn/` 下有一组 `*.expected_outputs`，它们是 gn 动作的产物声明：

| manifest | 条数 | 内容 |
|---|---|---|
| `headers_gen.expected_outputs` | 3 | `include/dawn/dawn_proc_table.h`、`include/dawn/webgpu.h`、`include/dawn/wire/client/webgpu.h` |
| `cpp_headers_gen.expected_outputs` | 5 | `include/dawn/webgpu_cpp.h`、`webgpu_cpp_print.h`、`include/webgpu/webgpu_cpp_chained_struct.h`、`include/dawn/wire/client/webgpu_cpp{,_print}.h` |
| `gen.expected_outputs` | 19 | `src/dawn/wire/**` 的 `WireCmd_autogen.cpp`、`ApiProcs_autogen.cpp.inc`、`ServerDoers_autogen.cpp` 等 |
| `dawn_utils_gen.expected_outputs` | 2 | `src/dawn/utils/ComboLimits.{h,cpp}` |
| `dawn_version_gen.expected_outputs` | 1 | `include/dawn/dawn_version.h` |
| **合计** | **30** | |

**我的 5 个高风险 TU 只需要其中 3 个**（`dawn_proc_table.h`、`webgpu.h`、`webgpu_cpp.h`）加
`dawn_version.h`。剩下的 26 个是 wire 序列化和 utils，与编译 `gles2_cmd_decoder.cc` 无关。

## 1.3 生成脚本在哪、要什么

```
third_party/dawn/generator/          ← 纯 Python，8 个脚本
  dawn_json_generator.py   64822 B   ← 主生成器（headers / cpp_headers / wire）
  dawn_json_parsing.py     28361 B
  generator_lib.py         17611 B
  opengl_loader_generator.py 11114 B
  dawn_gpu_info_generator.py  9490 B
  dawn_version_generator.py   9917 B
  extract_json.py            2432 B
  webgpu_docs_utility.py     23859 B
```

输入全部在本地：

```
third_party/dawn/src/dawn/dawn.json                       203360 B   ← 接口定义（唯一真源）
third_party/dawn/third_party/webgpu-headers/src/          （完整）
```

**没有 CIPD、没有 npm、没有联网依赖。** 它就是一个 `python dawn_json_generator.py --dawn-dir=... --output-dir=...`。

**但有一个路径断言需要注意**（阶段 3.5 块 2 也踩过同款）：

```python
# build_gles2_cmd_buffer.py:3992
assert script_dir.endswith(("src/gpu/command_buffer", "chromium/gpu/command_buffer"))
```

dawn 的脚本没有这个断言（它是靠 gn 传 `--dawn-dir`），所以直接经 gn 跑没有任何问题。

## 1.4 实测：跑它

我没有绕开 gn，直接用 ninja 点具体产物：

```
$ ninja -C out/Rel gen/third_party/dawn/include/dawn/webgpu.h
[1/2] ACTION //third_party/dawn/include/dawn:headers_gen__json_tarball
[2/2] ACTION //third_party/dawn/include/dawn:headers_gen
exit=0   elapsed=294s
```

产出：

```
gen/third_party/dawn/include/dawn/dawn_proc_table.h     20666 B
gen/third_party/dawn/include/dawn/webgpu_cpp.h         565673 B
gen/third_party/dawn/include/dawn/webgpu.h             266032 B
gen/third_party/dawn/include/dawn/webgpu_cpp_print.h   107126 B
gen/.../wire/client/webgpu.h                            44484 B
gen/.../wire/client/webgpu_cpp.h                       584362 B
gen/.../wire/client/webgpu_cpp_print.h                 107227 B
```

另外两个按需补：

```
$ ninja -C out/Rel gen/third_party/dawn/include/dawn/dawn_version.h      exit=0  7.9s
$ ninja -C out/Rel gen/services/viz/privileged/mojom/gl/gpu_client_type.mojom.h  exit=0  7.8s
$ ninja -C out/Rel gen/gpu/ipc/common/gpu_channel.mojom.h                exit=0  （我改过 .mojom，需重生成）
```

**294 秒是前面那一步（要跑完整条 dawn header 链），其余都是秒级。**

## 1.5 结果：块 2 里那 5 个「编不过」的高风险 TU 全过了

| 时点 | 11 个 gpu TU 的结果 |
|---|---|
| 块 2 结束时 | **3 clean / 8 失败**（全部 `file not found`，其中 5 个是 dawn） |
| 生成 dawn 头之后 | 7 clean / 4 失败（dawn 那 5 个里 4 个转 CLEAN，剩 1 个是真代码错误） |
| 修完 3 处真代码不兼容之后 | **11 clean / 0 失败 / 0 错误** |

```
files attempted  : 11
files clean      : 11
files with error : 0
total errors     : 0
```

`gles2_cmd_decoder` / `gles2_cmd_decoder_passthrough` / `_passthrough_doers` /
`_passthrough_handlers_autogen` / `gles2_external_framebuffer` —— **全部 CLEAN**。

### 顺带修掉的 3 处真代码不兼容（都不是 dawn 问题）

| 文件 | 142 的写法 | 159 的现实 | 修法 |
|---|---|---|---|
| `gles2_external_framebuffer.cc:291` | `feature_flags().oes_rgb8_rgba8` | FeatureFlag 与 `GL_OES_rgb8_rgba8` 探测一起被删 | `feature_info.IsWebGL2OrES3Context()`（ES3 强制 RGB8/RGBA8；ES2 时结果为 false，与被探测不到时的旧行为一致） |
| `gles2_external_framebuffer.cc:307` | `feature_flags().packed_depth24_stencil8` | FeatureFlag 删了，但 `GL_OES_packed_depth_stencil` 扩展**仍在探测和广播** | `IsWebGL2OrES3Context() \|\| extensions().contains("GL_OES_packed_depth_stencil")` |
| `command_buffer_proxy_impl.cc:339` | `last_state_lock_` + `last_state_` | 改名为 `shared_state_lock_`，状态走 `GetLastState()` | `AutoLockMaybe lock(lock_.get()); AutoLock shared_state_lock(shared_state_lock_); if (GetLastState().error != ...)` |

这三处的共同点：**都是 159 把「PPAPI/Pepper3D 那一批能力」整体删掉时顺带删掉的旁支**，
不是随机漂移。

## 1.6 仍然缺的 dawn 部件（但这些 TU 不需要）

```
$ ninja -C out/Rel gpu/ipc/common:gpu_channel_mojom
ninja: error: '../../third_party/dawn/third_party/directx-shader-compiler/src/utils/hct/hctgen.py',
  needed by 'gen/third_party/dawn/.../DxcDisassembler.inc', missing and no known rule
```

- `directx-shader-compiler/src/utils/hct/hctgen.py` —— DXC（D3D12 着色器编译器）的生成脚本，
  是 dawn 的**三级子仓库**。它属于 **Dawn 的 D3D12 后端**，与 `gpu/command_buffer/service` 编译无关
  （但会挂在 `gpu_channel_mojom` 这类大 target 的依赖链上）。
- `OpenGL-Registry/src/xml/gl.xml` —— 我在块 3 之前已经用同树的 `khronos/OpenGL-Registry` 补上。

**修 `gpu_channel_mojom` 的正确做法是逐产物点名**（我这么做了，13 个 `gpu_channel.mojom*` 逐个 `ninja`，
每个 exit=0），而不是整个 target —— 否则会被 DXC 拖住。

## 1.7 目标 1 的答案

> **dawn 缺的是生成物，不是源码。**
> 拿到它的成本：**0 GB 下载 · 0 联网 · 约 5 分钟**（`ninja` 一次 294 s + 三个秒级的按需产物）。
> 剩下一小块真正的硬缺口是 `directx-shader-compiler/src/utils/hct/hctgen.py`（三级子仓库，属 D3D12 后端），
> 但它**不在** `gpu/command_buffer/service` 的编译路径上。

---

# 目标 2：`EnableFeatureCHROMIUM` 的 no-op 有没有害

## 2.1 142 的两个旋钮到底控制什么

```
$ grep -n 'allow_buffers_on_multiple_targets_|allow_fixed_attribs_' 142/gpu/command_buffer/service/buffer_manager.cc
```

**`allow_buffers_on_multiple_targets_`** —— 门控 **3 个执法点**（默认 `false`）：

| 位置 | 门控的行为 |
|---|---|
| `UseShadowBuffer()` (L405) | 是否给 buffer 做 shadow 拷贝 |
| `CopyBufferSubData()` (L578) | 跨 ELEMENT_ARRAY_BUFFER / 其它目标的拷贝是否报错 |
| `SetTarget()` (L681) | ES2 规则：绑到 ELEMENT_ARRAY_BUFFER 的 buffer 不能再绑其它目标 |

**`allow_fixed_attribs_`** —— **是个死 setter**。全 142 的 `gpu/` 里只有：
```
buffer_manager.cc:42   allow_fixed_attribs_(false),   ← 构造
buffer_manager.h:333   void set_allow_fixed_attribs(bool allow)
buffer_manager.h:334     allow_fixed_attribs_ = allow;
buffer_manager.h:468   bool allow_fixed_attribs_;
gles2_cmd_decoder.cc:14621  buffer_manager()->set_allow_fixed_attribs(true);
```
**没有任何读者。** 真正起作用的是同一条 `EnableFeatureCHROMIUM` 分支里的下一行：

```cpp
const_cast<Validators*>(validators_.get())->vertex_attrib_type.AddValue(GL_FIXED);
```
—— 直接往校验器白名单里塞 `GL_FIXED`（ES1 的定点顶点属性类型）。

**两个旋钮都是 opt-in，默认关闭。**

## 2.2 159 是「默认允许」还是「能力被拿掉」

**是后者。三处执法点全部保留，而且变成无条件。**

```
159 SetTarget():                     // 没有 if，直接执法
  switch (buffer->initial_target()) {
    case GL_ELEMENT_ARRAY_BUFFER:
      switch (target) {
        case GL_ARRAY_BUFFER: ... return false;   // ← 仍然拒绝

159 CopyBufferSubData():             // 错误仍在
  buffer_manager.cc:537  "copying between ELEMENT_ARRAY_BUFFER and another buffer type"

159 UseShadowBuffer():
  return target == GL_ELEMENT_ARRAY_BUFFER;       // 142 的三个 disjunct 只剩一个

159 校验器白名单：
  static const GLenum valid_vertex_attrib_type_table[] = {
      GL_BYTE, GL_UNSIGNED_BYTE, GL_SHORT, GL_UNSIGNED_SHORT, GL_FLOAT,   // 没有 GL_FIXED
  };
```

**结论：159 的行为 == 142 把两个 feature 都关掉时的行为。它没有变成「默认允许」，而是把开关拆了。**

## 2.3 官方为什么删（提交原话）

```
$ git -C D:\s159 show -s --format='%H%n%an%n%ad%n%n%B' 91c469d813f74
91c469d813f7...  Gregg Tavares   Thu Apr 9 11:00:16 2026

Remove Pepper3D support from gles2_cmd_decoder.cc

Pepper3D is long gone. Pepper3D provided a full implementation
of OpenGL ES 2.0 where as WebGL provides a slightly smaller
subset. We no longer need those extra features so remove them.
```

改动的重点：

```
0   67  gpu/GLES2/extensions/CHROMIUM/CHROMIUM_enable_feature.txt   ← 扩展文档整篇删
0    1  gpu/command_buffer/gles2_cmd_buffer_functions.txt           ← 表项删 1 行
0    9  gpu/command_buffer/build_gles2_cmd_buffer.py                ← _FUNCTION_INFO 删 9 行
71  72  gpu/command_buffer/common/gles2_cmd_ids_autogen.h           ← 全表重编号（71/72！）
40  45  gpu/command_buffer/service/buffer_manager.cc                ← 两个旋钮的门控被拆掉
0   14  gpu/command_buffer/service/buffer_manager.h                 ← setter + 字段删
0   49  gpu/command_buffer/service/gles2_cmd_decoder.cc
0   37  gpu/command_buffer/service/gles2_cmd_decoder_passthrough_handlers.cc
```

两个额外收获：

1. **`EnableFeatureCHROMIUM` 在 142 是纯表驱动的**（`.txt` −1 行、`.py` −9 行）。
   这从另一侧证实了块 2 的结论：**恢复它应该改表，而不是手改 autogen。**
2. 那次删除让 `gles2_cmd_ids_autogen.h` **重排了 71/72 行** ——
   也就是说 159 相对 142 的命令号错位，根因就是这一个提交。
   块 2 里「142 的 517 != 159 的 517」由此有了确切出处。

## 2.4 那么 Flash 到底会不会调它？——直接查二进制

这是唯一能给出确定答案的办法。Flash 插件就在本地：

```
D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\pepflashplayer64.dll
31,265,280 B
```

把整个文件按 Latin-1 和 UTF-16LE 解成字符串表再搜（0.3 s）：

| 字符串 | ASCII | UTF-16 |
|---|---|---|
| `ppb_opengles2` 的接口名 `PPB_OpenGLES2ChromiumEnableFeature;1.0` | **1** | — |
| `PPB_OpenGLES2` | 12 | — |
| `PPB_Graphics3D` | 1 | — |
| **`pepper3d_allow_buffers_on_multiple_targets`** | **0** | **0** |
| **`pepper3d_support_fixed_attribs`** | **0** | **0** |
| **`pepper3d_`（任意前缀匹配）** | **0** | **0** |
| `GL_CHROMIUM_enable_feature`（扩展名） | **0** | — |
| `enable_feature`（任意包含） | **0** | — |
| `GL_CHROMIUM_framebuffer_multisample`（对照） | **2** | — |

那 1 次 `PPB_OpenGLES2ChromiumEnableFeature` 的上下文是一个**接口请求表**：

```
...PPB_OpenGLES2InstancedArrays;1.0...PPB_OpenGLES2FramebufferBlit;1.0...
PPB_OpenGLES2FramebufferMultisample;1.0.PPB_OpenGLES2ChromiumEnableFeature;1.0..
PPB_OpenGLES2Query;1.0..PPB_OpenGLES2VertexArrayObject;1.0...PPB_OpenGLES2DrawBuffers(Dev);1.0...
```

即：**Flash 确实把这个接口列进了它要 `GetInterface` 的清单，但二进制里没有任何一处传 feature 名进去。**

可信度支撑：
- 这个 DLL 的字符串表**很干净**：里面有 111 条 `..\..\..\..\flash\platform\pepper\*.cpp` 源路径，
  甚至有 `!pepper_local_load_file_` 这类内部前缀。不是加壳/压缩的。
- 有**正对照**：`GL_CHROMIUM_framebuffer_multisample` 出现 2 次 ——
  说明 Flash 该存 GL 扩展名字符串的时候确实存了。
- 有**反对照**：`GL_CHROMIUM_enable_feature` 出现 0 次。
  如果 Flash 走这条路，扩展名和 feature 名都该出现，实际两个都没有。

**所以：这版 Flash 请求了接口，但从不带 feature 名调用它。**

## 2.5 目标 2 的答案

> **`EnableFeatureCHROMIUM` 的 no-op 对当前这版 Flash（`pepflashplayer64.dll` 31,265,280 B）是「无害」。**
>
> **但依据不是「159 默认允许」——恰恰相反，159 是把能力整体删掉了**
> （三处 ES2 执法点全部保留且变成无条件，`GL_FIXED` 仍在黑名单里，
> 官方提交原话是「We no longer need those extra features so remove them」）。
> no-op 等于「142 把两个 feature 都关掉」，而**这版 Flash 的二进制里根本没有那两个 feature 字符串**，
> 所以「关掉」和「默认」在这版 Flash 上是同一件事。
>
> **残余风险（必须写清）**：
> - 这是**对某一个具体 Flash 构建**的结论，不是对「Flash」的结论。换版本 / 换插件要重做这个字符串审计。
> - 字符串表无命中是强证据，但不是「代码里绝无此路径」的数学证明（理论上可以用运行时拼接的字符串）。
>   要彻底关掉这个风险，唯一的办法是在 159 构建里把 `HandleEnableFeatureCHROMIUM` 的
>   `feature_str` 打日志，跑一次 4399 —— 那要等能出包。
> - **如果将来真的碰到会调它的内容，那就不是 no-op 的问题，而是要重建「按 context 放宽 ES2 校验」这条能力**：
>   多目标 buffer 的限制是 **WebGL 一致性要求**，不能全局取消，
>   必须像 142 那样做成 per-context 的 opt-in（`BufferManager` 拿得到 `FeatureInfo*`，
>   加一个 feature flag 是可行的落点）。这才是真正的工作量，约 1 天。

---

## 3. 这会改变「该不该移植」的判断吗

**不改。**

理由：
- 目标 1 把块 2 里最大的一个负面不确定性消掉了：**「5 个高风险 TU 编不过」是纯生成物缺失，
  5 分钟就能解，且解完之后 11/11 全清、0 代码错误。**
  这直接**下调**了块 2 的风险评级。
- 目标 2 得到的不是「功能退化」，而是「对这版 Flash 无害、但理由需要写清楚」。
  它没有引入新的工程量，只是把一个「将来可能要花 1 天」的条件风险标了出来。

**唯一会让判断翻转的情形**：如果字符串审计换到另一版 Flash 上发现 `pepper3d_*` 存在。
那时 `EnableFeatureCHROMIUM` 从「no-op 无害」变成「必须重建 per-context 校验放宽」，
块 2 从「1–3 天」变成「2–4 天」—— 仍然不足以改变周级的总体判断。

---

## 4. 时间记录

| 阶段 | 起 | 止 | 墙钟 |
|---|---|---|---|
| dawn 清点（文件数 / git / include） | 15:47 | 15:48 | 1 min |
| 找 manifest、定位生成器与输入 | 15:48 | 15:49 | 1 min |
| 跑 dawn 头生成（294 s，后台） | 15:49 | 15:54 | 5 min |
| 目标 2：142 两个旋钮的作用域 | 15:51 | 15:52 | 1 min |
| 目标 2：159 的执法点是保留还是移除 | 15:51 | 15:56 | 5 min |
| 回填 dawn 产物 + 3 处真代码修复 + 11 TU 复编 | 15:54 | 16:02 | 8 min |
| 移除提交考古（提交原话 + numstat） | 16:02 | 16:03 | 1 min |
| Flash DLL 字符串审计（含正/反对照） | 16:04 | 16:10 | 6 min |
| 写报告 | 16:10 | 16:25 | 15 min |
| **合计** | 15:47 | 16:25 | **约 38 min** |

时间盒 1 天，实际用了 38 分钟。**没有下载任何东西。**

---

## 5. 可复现命令

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'

# ---- 目标 1 ----
# 1) dawn 是完整源码检出
git -C D:\s159\third_party\dawn log --oneline -1
(Get-ChildItem D:\s159\third_party\dawn -Recurse -File | Measure-Object).Count     # 108681

# 2) gn 自己写下了缺哪些生成物
Get-Content D:\s159\out\Rel\gen\third_party\dawn\headers_gen.expected_outputs
Get-Content D:\s159\out\Rel\gen\third_party\dawn\cpp_headers_gen.expected_outputs
Get-Content D:\s159\out\Rel\gen\third_party\dawn\gen.expected_outputs
Get-Content D:\s159\out\Rel\gen\third_party\dawn\dawn_utils_gen.expected_outputs

# 3) 离线生成（约 5 分钟）
ninja -C out/Rel gen/third_party/dawn/include/dawn/webgpu.h
ninja -C out/Rel gen/third_party/dawn/include/dawn/dawn_version.h

# 4) 逐产物点名，别点整个 target（会被 DXC 的 hctgen.py 拖住）
ninja -C out/Rel gen/gpu/ipc/common/gpu_channel.mojom-shared.h
foreach ($f in (Get-ChildItem out/Rel/gen/gpu/ipc/common -Filter 'gpu_channel.mojom*')) { ninja -C out/Rel "gen/gpu/ipc/common/$($f.Name)" }

# 5) 复编 11 个 gpu TU
pwsh -File %TEMP%\run_target_compiles.ps1 -ObjRegex 'obj/gpu/(command_buffer|ipc)/' `
     -CmdFiles %TEMP%\gpu_sel_cmds.txt -LogDir %TEMP%\gpu_logs6 -RspDir %TEMP%\gpu_rsp

# ---- 目标 2 ----
grep -n 'allow_buffers_on_multiple_targets_|allow_fixed_attribs_' `
     D:\electron-build-142\cr\src\gpu\command_buffer\service\buffer_manager.cc
grep -n 'allow_fixed_attribs' -r D:\electron-build-142\cr\src\gpu      # 只有 setter，无读者

git -C D:\s159 show -s --format='%B' 91c469d813f74
git -C D:\s159 show --numstat --format='' 91c469d813f74

# Flash 二进制字符串审计
$b = [IO.File]::ReadAllBytes('D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\pepflashplayer64.dll')
$a = [Text.Encoding]::GetEncoding(28591).GetString($b)      # ASCII/Latin-1
$u = [Text.Encoding]::Unicode.GetString($b)                  # UTF-16LE
[regex]::Matches($a,'pepper3d_').Count                       # 0
[regex]::Matches($u,'pepper3d').Count                        # 0
[regex]::Matches($a,'PPB_OpenGLES2ChromiumEnableFeature').Count   # 1（接口请求表）
[regex]::Matches($a,'GL_CHROMIUM_framebuffer_multisample').Count  # 2（正对照）
[regex]::Matches($a,'GL_CHROMIUM_enable_feature').Count           # 0（反对照）
```

---

## 6. 本轮对 `D:\s159` 的改动

| 文件 | 改动 | 理由 |
|---|---|---|
| `gpu/command_buffer/service/gles2_external_framebuffer.cc` | `oes_rgb8_rgba8` → `IsWebGL2OrES3Context()` | 159 删了该 FeatureFlag 与扩展探测；ES3 强制 RGB8/RGBA8 |
| 同上 | `packed_depth24_stencil8` → `IsWebGL2OrES3Context() \|\| extensions().contains("GL_OES_packed_depth_stencil")` | FeatureFlag 删了，但扩展仍在探测/广播 |
| `gpu/ipc/client/command_buffer_proxy_impl.cc` | `last_state_lock_`/`last_state_` → `lock_`+`shared_state_lock_`+`GetLastState()` | 159 改名 |
| `out/Rel/gen/**`（不属源码） | 生成 dawn 头 / mojom 头 | 产物，非改动 |

**没有碰 ppapi 侧那两处 TODO。**
**生产树 `porcelain = 0`。**

---

## 7. 没做的事

1. 没有补 `directx-shader-compiler`（DXC），因此 `gpu_channel_mojom` 这类**大 target** 仍然不能整体构建
   —— 只能逐产物点名。这属于「Dawn D3D12 后端」，与 PPAPI 无关。
2. 没有验证 `gles2_cmd_decoder.cc` 的**链接**（只到编译）。
3. 没有在实际浏览器里跑 Flash 抓 `feature_str` 日志（要等能出包）。
4. 没有对其它版本的 Flash 做同样的字符串审计。
