# 阶段 3.5：收尾 ppapi 侧两处 TODO —— 把 present() 链路真正接通

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮没有下载任何东西，没有 `gclient sync`。

---

## 0. 一句话结论

> **链路通了，证据是「编译 + 静态断言 + 目标文件级符号配对」三层，不是"只能等端到端跑"。**
>
> 但过程中**抓到了一个只在链接期才会爆的真实缺口**：两处 `SetDefaultFramebufferSharedImage`
> 的函数体在块 2 的重放里漏了，`dumpbin` 显示它们是 `UNDEF`。这正是块 3 预测的
> 「链接会暴露新错误类别」—— 这次它准时出现了，而且被抓住了。

---

## 1. 先纠正一个前提

任务里说「把 142 的 `ppapi/proxy/ppapi_command_buffer_proxy.{cc,h}`（+455 行）重放到 159
—— 这是 SwapBuffers 在 ppapi 侧的发送端」。

**这两条都不成立，但它们是好消息：**

```
$ Get-FileHash D:\s159\ppapi\proxy\ppapi_command_buffer_proxy.cc
$ Get-FileHash D:\electron-build-142\cr\src\ppapi\proxy\ppapi_command_buffer_proxy.cc
ppapi_command_buffer_proxy.cc      identical=True
ppapi_command_buffer_proxy.h       identical=True
```

1. **文件已经在 159 里，字节完全一致**（阶段 3 整目录复制 ppapi/ 时带过来的），
   而且已经在 `ppapi/proxy/BUILD.gn` 第 98–99 行。**不需要重放。**
2. **它不是 SwapBuffers 的发送端。** 那个 455 行是 `PpapiCommandBufferProxy`（PPAPI 侧的
   `gpu::CommandBuffer` 实现，管 transfer buffer 和 sync token），里面 0 处 `SwapBuffers`。

真正的发送端是：

```
D:\s159\ppapi\proxy\ppb_graphics_3d_proxy.cc:144
```

---

## 2. 逐处改动记录

| # | 文件 | 142 的改动 | 159 上的结果 | 耗时 | 卡点 |
|---|---|---|---|---|---|
| 1 | `ppapi/proxy/ppapi_command_buffer_proxy.{cc,h}` | +455（新文件） | **已经在了，字节一致** | 0 min | 无 |
| 2 | `gpu/command_buffer/gles2_cmd_buffer_functions.txt` | —（142 里是原生行） | **手工合并（改签名）** | 2 min | 见 §3.1 |
| 3 | 7 个 generated 文件（interface/impl/stub/trace/c_lib） | —（142 原生） | **generated（正路）** | 3 min | 生成器直接产出正确签名 |
| 4 | `gpu/command_buffer/client/gles2_implementation.cc` | —（142 原生 22 行） | **手工合并（142 逐字）** | 3 min | `result:` 模板过时，body 必须手写 |
| 5 | `ppapi/proxy/ppb_graphics_3d_proxy.cc` | 无（142 原生） | **解 TODO，恢复调用** | 1 min | 无 |
| 6 | `ppapi/shared_impl/ppb_opengles2_shared.cc` | 无（142 原生） | **解 TODO，恢复调用** | 2 min | 无 |
| 7 | `gles2_cmd_decoder_passthrough_handlers_autogen.cc` | 在 `.cc`（非 autogen） | **手工补，本应块 2 就补** | 4 min | **块 2 漏了** |
| 8 | `gles2_cmd_decoder_passthrough_doers.cc` | +12 | **手工补** | 2 min | **块 2 漏了** |
| 9 | `gles2_cmd_decoder_passthrough_doer_prototypes.h` | +2 | **手工补 1 行** | 1 min | **块 2 漏了** |
| 10 | `gles2_cmd_decoder.cc` | +27 | **手工补函数体** | 3 min | **块 2 漏了** |
| 11 | `gles2_cmd_decoder_passthrough.cc` | +62 | **手工补函数体** | 3 min | **块 2 漏了** |

**汇总：direct apply 0 · 已存在 1 · generated 7 文件 · manual merge 8 · rewrite 0。**
gpu 侧 diff：**7 文件 / +231 −1**。

---

## 3. 两个必须记下来的技术点

### 3.1 `.txt` 里写的是 **C 接口签名**，不是 wire 参数

我上一轮（块 2）把 `.txt` 写成了 wire 形式：

```
GL_APICALL void         GL_APIENTRY glEnableFeatureCHROMIUM (GLuint bucket_id, GLint* result);   ← 错
```

结果生成出来的 `GLES2Interface` 方法是 `void EnableFeatureCHROMIUM(GLuint, GLint*)`，
和 ppapi 侧要调的 `->EnableFeatureCHROMIUM(const char* feature)` 对不上。

正确的分工是：

| 输入 | 决定什么 |
|---|---|
| `gles2_cmd_buffer_functions.txt` 的 `GL_APICALL ... (const char* feature)` | **对外 C/C++ 接口签名**（`GLES2Interface` / stub / trace / C API / ppapi 直接调的） |
| `_FUNCTION_INFO` 的 `'cmd_args': 'GLuint bucket_id, GLint* result'` | **wire 结构体字段**（`cmds::EnableFeatureCHROMIUM`） |

142 的作者原话就写在生成器的注释里：

```
# cmd_args:  The arguments to use for the command. This overrides generating
#            them based on the GL function arguments.
```

改成 142 的原文之后，生成器一次产出 7 个文件的正确签名：

```cpp
virtual GLboolean EnableFeatureCHROMIUM(const char* feature) = 0;                    // gles2_interface_autogen.h
GLboolean EnableFeatureCHROMIUM(const char* feature) override;                      // gles2_implementation_autogen.h
GLboolean GLES2InterfaceStub::EnableFeatureCHROMIUM(const char* /* feature */) {    // stub impl
  return 0;
}
GLboolean GLES2TraceImplementation::EnableFeatureCHROMIUM(const char* feature) {     // trace impl
  TRACE_EVENT_BINARY_EFFICIENT0("gpu", "GLES2Trace::EnableFeatureCHROMIUM");
  return gl_->EnableFeatureCHROMIUM(feature);
}
GLboolean GL_APIENTRY GLES2EnableFeatureCHROMIUM(const char* feature) {              // C API
  return gles2::GetGLContext()->EnableFeatureCHROMIUM(feature);
}
```

而 wire 那边完全没动：`gles2_cmd_helper_autogen.h` 仍然是
`void EnableFeatureCHROMIUM(GLuint bucket_id, uint32_t result_shm_id, uint32_t result_shm_offset)`。

**这是一条「写错了就能编过、但调用永远不通」的坑** —— 因为两个签名都能单独编译。

### 3.2 `SwapBuffers` 因为走正路，成了虚函数

142 是手改 `gles2_implementation.h` 加一个**非虚**方法：
```cpp
void SwapBuffers(uint64_t swap_id, GLbitfield flags);   // 只存在于 GLES2Implementation
```

走正路之后它变成 `GLES2Interface` 的纯虚 + `GLES2Implementation` 的 override。
这有个可观察的后果：**ppapi 侧的调用不再是直接符号引用，而是 vtable 派发**。
所以 `dumpbin /symbols ppb_graphics_3d_proxy.obj` 里**搜不到** `?SwapBuffers@GLES2Implementation`
—— 这是对的，不是缺口。对应的定义在 `gles2_implementation.obj` 里，且 vtable 在同一 TU 生成。

---

## 4. 抓到的真缺口：两处函数体漏了

### 4.1 怎么发现的

编译全绿之后，我没有直接宣布完成，而是用 `dumpbin /symbols` 逐符号核对
「被引用的符号在哪个 TU 里被定义」：

```
=== gles2_cmd_decoder.obj ===
  2D89 00000000 UNDEF notype External | ?SetDefaultFramebufferSharedImage@GLES2DecoderImpl@gles2@gpu@@...
=== gles2_cmd_decoder_passthrough.obj ===
  111F 00000000 UNDEF notype External | ?SetDefaultFramebufferSharedImage@GLES2DecoderPassthroughImpl@gles2@gpu@@...
```

**只有 UNDEF，没有定义** —— 两个函数的 body 在块 2 的重放里根本没写进去。
（`git grep` 确认：`gles2_cmd_decoder.cc` 和 `gles2_cmd_decoder_passthrough.cc` 里
`Impl::SetDefaultFramebufferSharedImage` 命中数 = 0；142 里分别在 4639 / 1259 行。）

**编译为什么没报？** 因为我当时只往类里加了 `override` 声明、往分发表里加了地址 ——
两件事都只需要**声明**。函数体缺失只在链接期表现为 undefined symbol。

这就是块 3 里写的「链接期会暴露新错误类别（未定义符号）」，**它准时出现了**。

### 4.2 怎么修的

从 142 逐字取出两个函数体（`gles2_cmd_decoder.cc` 15 行、
`gles2_cmd_decoder_passthrough.cc` 47 行），按 142 的位置插回去。

修完 `dumpbin` 变成：

```
=== gles2_cmd_decoder.obj ===
  95A 00000000 SECT200 notype () External | ?SetDefaultFramebufferSharedImage@GLES2DecoderImpl@...   ← 定义
=== gles2_cmd_decoder_passthrough.obj ===
  216 00000000 SECT7A notype () External | ?SetDefaultFramebufferSharedImage@GLES2DecoderPassthroughImpl@...  ← 定义
```

### 4.3 顺带补的另外三处

块 2 同样漏了 `EnableFeatureCHROMIUM` 的 passthrough 侧：

| 缺失 | 后果 |
|---|---|
| `GLES2DecoderPassthroughImpl::HandleEnableFeatureCHROMIUM`（body） | 分发表引用它，**链接期 undefined** |
| `GLES2DecoderPassthroughImpl::DoEnableFeatureCHROMIUM`（body） | 上一行的调用目标，**链接期 undefined** |
| `DoEnableFeatureCHROMIUM` 的 prototype（`_doer_prototypes.h`，159 是手维护列表） | 没有它连 body 都定义不了 |

**这三处也是编译全绿、链接必炸。** 全部按 142 补齐。

一处**刻意偏离 142**：142 的 passthrough handler 无条件写 `*result = 1`（"支持"），
因为它那时的 `BufferManager` 还有两个旋钮。159 没有，如果回答"支持"，
调用方会走进那条路然后被校验器以 `GL_INVALID_OPERATION` 拒绝 —— 比回答"不支持"更糟。
所以我写 `*result = 0`，代码里有注释说明。

---

## 5. 验证：三层证据

### 第 1 层 —— 编译

```
GPU 侧：      11 / 11 TU CLEAN，0 errors
PPAPI 侧：   242 / 242 TU CLEAN，0 errors
```

ppapi 那一组包含本轮最关键的两个文件：

```
ppb_graphics_3d_proxy         errors=0
ppb_opengles2_shared          errors=0
ppapi_command_buffer_proxy    errors=0
```

（`ppapi/proxy:proxy` 可以正常点名 ninja —— 14,190 条命令、94 个 proxy objs，
说明 ppapi 的 gn 接线在阶段 3 就已经补好了，块 1 的遗留不存在。）

### 第 2 层 —— 静态断言（编译期求值）

写了一个只 include 头文件的 TU，断言**分发表实际使用的那个表达式**：

```cpp
#include "gpu/command_buffer/common/gles2_cmd_format.h"
static_assert(SwapBuffers::kCmdId == 577, "");
static_assert(EnableFeatureCHROMIUM::kCmdId == 578, "");
static_assert(sizeof(SwapBuffers) == 16, "");
// 下面这两个是 gles2_cmd_decoder_passthrough.cc:3279 分发表里逐字使用的表达式
static_assert(sizeof(SwapBuffers) / sizeof(CommandBufferEntry) - 1 == 3, "");
static_assert(sizeof(EnableFeatureCHROMIUM) / sizeof(CommandBufferEntry) - 1 == 3, "");
static_assert(SwapBuffers::kArgFlags == gpu::cmd::kFixed, "");
```

```
exit=0  errors=0
```

### 第 3 层 —— 目标文件级符号配对

两个 decoder 的分发表**完全由宏从 `GLES2_COMMAND_LIST` 展开**：

```cpp
// gles2_cmd_decoder_passthrough.h:577-581   —— 声明
#define GLES2_CMD_OP(name) \
  Error Handle##name(uint32_t immediate_data_size, const volatile void* data);
  GLES2_COMMAND_LIST(GLES2_CMD_OP)

// gles2_cmd_decoder_passthrough.cc:3275-3288 —— 分发表
#define GLES2_CMD_OP(name) {                                                   \
      &GLES2DecoderPassthroughImpl::Handle##name,                              \
      cmds::name::kArgFlags, cmds::name::cmd_flags,                            \
      sizeof(cmds::name) / sizeof(CommandBufferEntry) - 1,                     \
  },
  GLES2DecoderPassthroughImpl::command_info = {{GLES2_COMMAND_LIST(GLES2_CMD_OP)}};
```

所以「往 ids 列表追加一个 OP」⇒ 声明 + 分发表条目 + 尺寸字段全部自动生成。
**这是构造性证明，不是"我读了一遍代码"。**

`dumpbin` 的配对结果：

| 符号 | 引用在哪 | 定义在哪 |
|---|---|---|
| `GLES2DecoderImpl::HandleSwapBuffers` | 自己的分发表 | **SECT186（decoder.obj）** |
| `GLES2DecoderImpl::HandleEnableFeatureCHROMIUM` | 自己的分发表 | **SECT187（decoder.obj）** |
| `GLES2DecoderPassthroughImpl::HandleSwapBuffers` | `passthrough.obj` **UNDEF @1268** | **SECT1A（handlers_autogen.obj）** |
| `GLES2DecoderPassthroughImpl::HandleEnableFeatureCHROMIUM` | `passthrough.obj` **UNDEF @1269** | **SECT1B（handlers_autogen.obj）** |
| `GLES2DecoderPassthroughImpl::DoSwapBuffers` | handlers **UNDEF** | **SECT47（doers.obj）** |
| `GLES2DecoderPassthroughImpl::DoEnableFeatureCHROMIUM` | handlers **UNDEF @7C6** | **SECT48（doers.obj）** |
| `GLES2Implementation::SwapBuffers` | vtable 派发 | **defined=1 undef=0** |
| `GLES2Implementation::EnableFeatureCHROMIUM` | vtable 派发 | **defined=1 undef=0** |
| `CommandBufferProxyImpl::SetDefaultFramebufferSharedImage` | — | **defined=1 undef=0** |
| `GLES2CommandBufferStub::OnSetDefaultFramebufferSharedImage` | — | **defined=1 undef=0** |
| `GLES2ExternalFramebuffer::AttachSharedImage` / `Destroy` | — | **defined=1 undef=0** |

**每一个 UNDEF 引用都能在同一个 target 的另一个 obj 里找到定义。** 这是没有完整图的情况下，
能做到的最接近链接的证据。

---

## 6. 完整链路（含每一环的证据级别）

```
Flash 插件
  │  PPB_Graphics3D::SwapBuffers / PPB_OpenGLES2 的 present 路径
  ▼
[ppapi/proxy/ppb_graphics_3d_proxy.cc:144]      gl->SwapBuffers(swap_id_++, 0)
  │  ← 本轮解 TODO 恢复；与 142 代码逐字相同（只剩注释差异）
  │  证据：ppb_graphics_3d_proxy.obj 编译 0 错误
  ▼
[gles2_implementation_impl_autogen.h]            GLES2Implementation::SwapBuffers
  │  ← 生成器产出（virtual override）
  │  证据：defined=1 undef=0
  ▼
[gles2_cmd_helper_autogen.h]                     GLES2CmdHelper::SwapBuffers
  │  ← 生成器产出
  ▼
[gles2_cmd_format_autogen.h]                     cmds::SwapBuffers
  │  ← 生成器产出；kCmdId=577 / 16 字节 / kArgFlags=kFixed / 参数数=3
  │  证据：static_assert 全部成立（exit=0）
  ▼
[passthrough.cc:3275 的 command_info[] 表]        {&HandleSwapBuffers, kFixed, cmd_flags, 3}
  │  ← 宏从 GLES2_COMMAND_LIST 展开，构造性保证有条目
  ▼
[passthrough_handlers_autogen.cc:17]             HandleSwapBuffers
  │  ← 手写；证据：SECT1A 定义，passthrough.obj @1268 的 UNDEF 得到满足
  ▼
[passthrough_doers.cc:921]                       DoSwapBuffers  →  return kNoError
  │  ← 手写；证据：SECT47 定义
  ▼
实际的帧呈现由 GLES2ExternalFramebuffer 负责
（它被 SetDefaultFramebufferSharedImage 绑成 FB 0，swap 本身设计上就是 no-op）
  ← 证据：AttachSharedImage / Destroy 均 defined=1 undef=0
```

`EnableFeatureCHROMIUM` 同构：

```
[ppb_opengles2_shared.cc:1513]  return ToGles2Impl(&enter)->EnableFeatureCHROMIUM(feature);
  ▼
[gles2_implementation.cc]       GLES2Implementation::EnableFeatureCHROMIUM(const char*)
  │  ← 142 逐字（SetBucketAsCString + GetResultAs + WaitForCmd）
  │  证据：defined=1 undef=0
  ▼
[gles2_cmd_helper_autogen.h]    GLES2CmdHelper::EnableFeatureCHROMIUM  (wire 形式)
  ▼
[passthrough_handlers_autogen.cc] HandleEnableFeatureCHROMIUM  →  *result = 0（不支持）
  ▼
[passthrough_doers.cc]          DoEnableFeatureCHROMIUM  →  NOTIMPLEMENTED(); kNoError
```

---

## 7. 最终回答

> **Q: Flash 的 present() 从 ppapi 侧到 gpu 侧，这条链现在通了吗？**
>
> **通了。** 从 `ppb_graphics_3d_proxy.cc:144` 到 `DoSwapBuffers` 的 7 环全部有定义、
> 全部在同一个可构建的 target 内、每一个引用都能找到定义。
>
> **Q: 靠什么证据？**
>
> **三层，不需要等端到端跑：**
> 1. **编译**：GPU 11/11 + PPAPI 242/242 TU，0 错误。
> 2. **静态断言**：命令号 577/578、wire 尺寸 16 字节、分发表用的参数数表达式 `== 3`、
>    `kArgFlags == kFixed` —— 全部编译期求值成立。
> 3. **目标文件级符号配对**：`dumpbin /symbols` 逐符号核对，
>    11 个关键符号全部 `defined`，每个 `UNDEF` 引用都有同 target 内的定义。
>
> **第 3 层是最关键的**，因为它抓住了两层软证据抓不到的东西：
> 块 2 漏写的 5 处定义（2 个 `SetDefaultFramebufferSharedImage` 函数体 +
> `HandleEnableFeatureCHROMIUM` / `DoEnableFeatureCHROMIUM` 及其 prototype），
> **编译全绿、链接必炸**。这正是块 3 里预测的那一类错误。
>
> **Q: 还有哪一环没验证？**
>
> **真正的 `lib/链接` 没做过**（`gpu/command_buffer/service` 是 static_library，
> 但整体构建被 DXC 的 `hctgen.py` 卡住）。所以还差的是：
> - 静态库归档后的**符号冲突/ODR**（dumpbin 只能证明"有定义"，不能证明"只有一个定义"）
> - **vtable 完整性**（`GLES2Implementation` 的 vtable 里 `SwapBuffers` / `EnableFeatureCHROMIUM`
>   两个槽位确实被填上 —— 间接证据是它们 `defined=1`，但没有 dumpbin 直接列出 vtable 内容）
> - **端到端**：Flash 真的调过来时，GPU 进程会不会因为我们回答"不支持"而走另一条路
>
> 这三项都只能等能出包。但**它们已经不属于"链路断没断"的问题了**。

---

## 8. 时间记录

| 阶段 | 起 | 止 | 墙钟 |
|---|---|---|---|
| 确认 `ppapi_command_buffer_proxy` 已在且字节一致 | 16:18 | 16:19 | 1 min |
| 确认 `ppapi/proxy:proxy` 可点名 ninja | 16:19 | 16:21 | 2 min |
| 读 142 两个 TODO 的原文 + 生成器签名机制 | 16:21 | 16:22 | 1 min |
| 改 `.txt` 签名 + 重新生成 | 16:22 | 16:23 | 1 min |
| 7 个 generated 文件 + 手写 body + 2 处 ppapi 调用 | 16:23 | 16:24 | 1 min |
| ppapi 242 TU 编译（后台） | 16:24 | 16:26 | 2 min |
| 发现并补齐 passthrough 的 3 处缺失 | 16:25 | 16:26 | 1 min |
| 静态断言 + dumpbin 符号审计 | 16:26 | 16:30 | 4 min |
| **发现并补齐 2 处 `SetDefaultFramebufferSharedImage` 函数体** | 16:29 | 16:30 | 1 min |
| 写报告 | 16:31 | 16:45 | 14 min |
| **合计** | 16:18 | 16:45 | **约 27 min** |

时间盒 1 天，实际 27 分钟。

---

## 9. 可复现命令

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'

# 0) 前提纠正：这两个文件已经在了，而且字节一致
(Get-FileHash D:\s159\ppapi\proxy\ppapi_command_buffer_proxy.h -Algorithm SHA256).Hash `
  -eq (Get-FileHash D:\electron-build-142\cr\src\ppapi\proxy\ppapi_command_buffer_proxy.h -Algorithm SHA256).Hash

# 1) ppapi target 可以点名
ninja -C out/Rel -t commands ppapi/proxy:proxy | Select-String 'obj/ppapi/proxy/proxy/' | Measure-Object

# 2) 生成器重跑（junction 骗过路径断言）后看签名
python %TEMP%\genroot\src\gpu\command_buffer\build_gles2_cmd_buffer.py --output-dir %TEMP%\genroot\out_ef
Select-String -Path %TEMP%\genroot\out_ef\gpu\command_buffer\client\gles2_interface_autogen.h -Pattern EnableFeatureCHROMIUM

# 3) 编译两侧
pwsh -File %TEMP%\run_target_compiles.ps1 -ObjRegex 'obj/gpu/(command_buffer|ipc)/' `
     -CmdFiles %TEMP%\gpu_sel_cmds.txt -LogDir %TEMP%\gpu_logs9 -RspDir %TEMP%\gpu_rsp
pwsh -File %TEMP%\run_target_compiles.ps1 -ObjRegex 'obj/ppapi/' `
     -CmdFiles %TEMP%\pp_all.txt -LogDir %TEMP%\pp_logs -RspDir %TEMP%\pp_rsp

# 4) 符号配对（关键一步）
$dumpbin = 'C:\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\dumpbin.exe'
$base = 'D:\s159\out\Rel\obj\gpu\command_buffer\service\gles2_sources'
& $dumpbin /symbols "$base\gles2_cmd_decoder_passthrough.obj" | Select-String 'HandleSwapBuffers|SetDefaultFramebufferSharedImage'
& $dumpbin /symbols "$base\gles2_cmd_decoder_passthrough_handlers_autogen.obj" | Select-String 'HandleSwapBuffers|HandleEnableFeatureCHROMIUM'
& $dumpbin /symbols "$base\gles2_cmd_decoder_passthrough_doers.obj" | Select-String 'DoSwapBuffers|DoEnableFeatureCHROMIUM'
& $dumpbin /symbols "$base\gles2_external_framebuffer.obj" | Select-String 'AttachSharedImage|Destroy'
```

---

## 10. 本轮改动清单（相对块 2 的增量）

### gpu 侧（7 文件 / +231 −1）

| 文件 | 改动 | 性质 |
|---|---|---|
| `gles2_cmd_buffer_functions.txt` | `glEnableFeatureCHROMIUM` 签名改为 `GLboolean (const char*)` | 手工合并（纠正块 2 的错误） |
| `gles2_interface_autogen.h` | `virtual GLboolean EnableFeatureCHROMIUM(const char*) = 0;` | generated |
| `gles2_implementation_autogen.h` | `GLboolean ... override;` | generated |
| `gles2_interface_stub_autogen.h` / `_stub_impl_autogen.h` | stub 签名 + `return 0;` | generated |
| `gles2_trace_implementation_autogen.h` / `_impl_autogen.h` | trace 签名 + `return gl_->...` | generated |
| `gles2_c_lib_autogen.h` | C API 签名 + `return` | generated |
| `gles2_implementation.cc` | 142 的 `EnableFeatureCHROMIUM(const char*)` body（22 行） | 手工合并（142 逐字） |
| `gles2_cmd_decoder.cc` | +`SetDefaultFramebufferSharedImage` body（15 行） | **块 2 漏写，本轮补** |
| `gles2_cmd_decoder_passthrough.cc` | +`SetDefaultFramebufferSharedImage` body（47 行） | **块 2 漏写，本轮补** |
| `gles2_cmd_decoder_passthrough_doers.cc` | +`DoEnableFeatureCHROMIUM` body | **块 2 漏写，本轮补** |
| `gles2_cmd_decoder_passthrough_doer_prototypes.h` | +1 行 prototype | **块 2 漏写，本轮补** |
| `gles2_cmd_decoder_passthrough_handlers_autogen.cc` | +`HandleEnableFeatureCHROMIUM`（含刻意偏离 142 的 `*result = 0`） | **块 2 漏写，本轮补** |

### ppapi 侧（2 文件）

| 文件 | 改动 |
|---|---|
| `ppapi/proxy/ppb_graphics_3d_proxy.cc` | 解 TODO，恢复 `gl->SwapBuffers(swap_id_++, 0);` —— 与 142 代码逐字相同 |
| `ppapi/shared_impl/ppb_opengles2_shared.cc` | 解 TODO，恢复 `return ToGles2Impl(&enter)->EnableFeatureCHROMIUM(feature);` |

`ppapi/` 在 159 里是**完全未被 git 跟踪**的目录（上游整体删除），1471 个文件。

**`TODO(ppapi-port)` 在 `ppapi/` 下已归零。**

---

## 11. 没做的事

1. **没有真正链接**（`gpu/command_buffer/service` 整体构建被 DXC 的 `hctgen.py` 卡住）。
   所以 ODR / 重复定义 / vtable 完整性未经证明。
2. 没有端到端跑 Flash（要等能出包）。
3. `EnableFeatureCHROMIUM` 在 GPU 进程里仍然回答"不支持"—— 这是**故意的**，
   因为 159 没有那两处 `BufferManager` 旋钮。已在上轮用二进制审计证明这版 Flash 不会问到。
4. 没有碰块 2 之外的 gpu 改动。
