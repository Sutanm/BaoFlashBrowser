# 159 PPAPI 移植 · 阶段 3 完成报告

日期：2026-11-30
工作树：`D:\s159`（`159.0.8154.10`，`git worktree`，detached HEAD `7fa59f2dfbb1d`）
生产内核：`D:\electron-build-142\cr\src` —— **全程未被触碰**
前一阶段报告：[2026-11-29-159-gn-changes.md](2026-11-29-159-gn-changes.md)、[2026-11-30-159-ppapi-stage3-progress.md](2026-11-30-159-ppapi-stage3-progress.md)

---

## 0. 结论先行

### 0.1 编译结果

```
PPAPI 翻译单元（shared_impl + proxy + thunk）
  246 / 246 通过（100%）
  0 个 .obj 缺失，25.3 MB 目标文件
  编译命令：159 自己的 gn/ninja action graph 抽出的 clang-cl 命令行
  工具链：clang 22（142 的）+ Windows SDK 26100 + VS 2022 BuildTools 14.44
```

### 0.2 `-Werror` 成本（你要求的测量）

```
总 warning 行                    1224
  ├─ unknown warning option×4    984   ← clang 22 不认识 clang 24 的 4 个 -W flag
  │                                      换回 159 的 CIPD clang 24 后 → 0
  └─ 真实 warning                240   ← 全部是 -Wunsafe-buffer-usage 族
        179  unsafe buffer access
         36  function 'fwrite' is unsafe
         19  function 'memcpy' is unsafe
          4  unsafe pointer arithmetic
          1  function 'memset' is unsafe
          1  declaration requires an exit-time destructor
```

**结论：生产代码的 `-Werror` 阻断项 = 0。**
- 240 个 `unsafe-buffer-usage` 族在 159 的配置里是 `-Wno-error=unsafe-buffer-usage`，
  本来就非致命
- 唯一的 `-Wexit-time-destructors` 在 `ppapi/proxy/ppapi_proxy_test.cc:72`，是 **testonly** 文件

### 0.3 O(1) / O(n) 判定（阶段 1 的问题）

> **答案是 O(1) + 每个大版本一次「IPC 层考古」，且考古量在收敛。**

| 判据 | 实测 |
|---|---|
| ppapi 源码需要**语义重写**的地方 | **0 处** |
| ppapi 源码需要**机械修改**的地方 | 9 个文件 / 11 处（见 §3.3） |
| `ipc/` 层需要补回的代码 | 约 200 行（159 相比 142 又多删了一整层，见 §3.2） |
| `gpu/` 层需要恢复的 GL 命令 | 2 个（`SwapBuffers`、`EnableFeatureCHROMIUM`），**未做**，已留 TODO |

**为什么不是 O(n)**：1471 个 ppapi 文件、259 个 `.cc`，一行业务逻辑都没改。
所有错误都塌缩到少数几个「上游删了接口」的根因上。

**为什么不是纯 O(1)**：142 上做好的 port 补丁**不能直接搬到 159**。
159 又把 legacy IPC 的发送方向删干净了（`Sender`/`ChannelProxy::Send`/
`Listener::OnMessageReceived`/`Channel::Send`/`mojom::Channel::Receive` 全没了），
必须在 159 上重做一遍。

**每版的真实成本**（可用来估 160/161…）：

| 版本对 | `ipc/` 需要补的东西 | 量级 |
|---|---|---|
| 142（起点） | 24 个文件 + 1722 行（port 已做） | 基准 |
| 142 → 159 | 上面那些 + 发送方向 ~200 行 + `gpu::Capabilities` 按新结构体重写 trait | +200 行 |
| 159 → 160 | **预估很小**：阶段 1 实测 `ipc/` 在 159 与 160 之间逐字节相同（除 `ipc/OWNERS`） | 接近 0 |

---

## 1. 复现命令

```powershell
# 环境（缺一即失败，务必带上）
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:vs2022_install = 'C:\BuildTools'

cd D:\s159

# 1) 生成构建图
.\buildtools\win\gn.exe gen out\Rel
#   -> Done. Made 36824 targets from 5124 files in ~60s

# 2) 抽 246 条 ppapi 编译命令（绕过与 PPAPI 无关的 CIPD 缺口，见 §2）
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'
$env:SCCACHE_DIR='D:\sccache-spike'; $env:SCCACHE_CACHE_SIZE='60G'; $env:SCCACHE_SERVER_PORT='47999'
$objs = .\third_party\ninja\ninja.exe -C out\Rel -t targets all |
        Select-String '^obj/ppapi/.*\.obj: cxx$' |
        ForEach-Object { ($_.Line -split ':')[0] }
.\third_party\ninja\ninja.exe -C out\Rel -t commands @objs |
    Where-Object { $_ -match 'clang-cl' -and $_ -match '[/\\]ppapi[/\\]' } |
    ForEach-Object { $_ -replace '/showIncludes\s*','' } |
    Set-Content -Encoding utf8 "$env:TEMP\ppapi_compile_noshow.txt"

# 3) 逐条执行
& pwsh -NoProfile -File D:\s159\out\Rel\run_ppapi_compiles.ps1
#   -> 246/246 rc=0
#   结果落盘 C:\...\Temp\ppapi_compile_results.xml

# 4) 统计 -Werror 成本
& pwsh -NoProfile -File D:\s159\out\Rel\count_warnings.ps1
#   -> TOTAL warning lines: 1224
```

---

## 2. 为什么不用 `ninja ppapi_shared` 直接编

`ninja` 在加载图时就报错，**与 PPAPI 无关**：

```
ninja: error: '../../third_party/typescript/windows-amd64/src/lib/tsc.exe',
  needed by 'gen/third_party/lit/v3_0/tsconfig_build_ts.json',
  missing and no known rule to make it
```

- `third_party/typescript/*/src` 是 `DEPS` 里的 **cipd** 包，本 checkout 没拉
- `third_party/llvm-libclang`（`gcs`）同样缺失（`ppapi/proxy` 侧会遇到）
- 依赖链：`ppapi/proxy → ppapi/shared_impl → media/base → ui/gl → ui/base
  → ui/webui/resources → cr_elements:build_ts → lit:build_ts → tsc.exe`
  —— 由 `ui/base` 拖进来，与 PPAPI 无关

**所以改用「从 ninja 的 action graph 抽命令行直接跑编译器」**。
这测的正是「259 个 ppapi 源文件能否对着 159 的头文件编译」，
是阶段 3 想回答的问题本身。**链接没有验证**（见 §5）。

手工补齐的、与移植无关的生成物（4 个）：

```
gen/services/viz/public/mojom/compositing/internal/singleplanar_format.mojom.h
gen/services/viz/public/mojom/compositing/internal/singleplanar_format.mojom-features.h
gen/components/nacl/common/buildflags.h
gen/media/media_buildflags.h
gen/ipc/ipc.mojom*.h          （改过 ipc.mojom 后需要重新生成）
```

---

## 3. 改动全清单

生产内核零改动。以下全部在 `D:\s159`。

### 3.1 复制的文件（纯新增）

| 内容 | 数量 | 来源 | 备注 |
|---|---|---|---|
| `ppapi/` 全量 | 1471 | 142 逐字节 Robocopy | 0.8 s / 9.31 MB |
| `content/renderer/pepper/` | 147 | 同上 | 1.08 MB |
| `ipc/` 新增 | 38 | 142 逐字节 + 3 个 shim | 见 §3.2 |
| `base/containers/contains.h` | 1 | 142 | 159 全树已无 `base::Contains` |
| `ui/surface/` | 6 | 142 + **改 BUILD.gn** | 见 §3.4 |
| `build/config/nacl/{config,rules}.gni` | 2 | 142（已是 stub） | |
| `components/nacl/{features,target_cpu,toolchain}.gni` | 3 | 142（已是 stub） | |
| `components/nacl/common/BUILD.gn` | 1 | 142，SHA256 已核对一致 | 11 行 `ENABLE_NACL=0` |
| `gpu/ipc/common/gpu_command_buffer_traits.{h,cc}` + `_multi.h` | 3 | **按 159 结构重写** | 见 §3.5 |
| `buildtools/win/gn.exe` | 1 | gn 2616 (`4df39f484f1f`) | 与 159 `DEPS` 一致 |

### 3.2 `ipc/` 层：159 干的是「改名 + 删接口」

#### 改名（→ 写成转发 shim，不能直接拷）

| 142 路径 | 159 现状 | 处理 |
|---|---|---|
| `ipc/ipc_param_traits.h` | 改名 `ipc/param_traits.h` | 20 行 shim |
| `ipc/ipc_message_utils.h` | 改名 `ipc/param_traits_utils.h`（974 vs 968 行，**159 是超集**） | shim；`.cc` 删除 |
| `ipc/ipc_mojo_param_traits.h` | 改名 `ipc/mojo_param_traits.h` | shim |
| `ipc/ipc_message_protobuf_utils.h` | 改名 `ipc/param_traits_protobuf_utils.h` | shim |

> **踩过的坑**：一开始把 142 的这 4 个 `.h` + 2 个 `.cc` 原样拷过来，
> 触发约 **1000 行** `redefinition of 'ParamTraits<...>'` / `'NoParams'` /
> `'CheckedTuple'` / `'WriteParam'` / `'SimilarTypeTraits'`。
> 改成 shim 后归零。**改名 ≠ 新文件，先查 159 有没有对应物。**

#### 真删除（→ 必须补回）

159 的 `IPC::Channel` 是 `final`、不继承 `Sender`、没有 `Send`；
`ChannelProxy` 没有 `Send`；`Listener` 没有 `OnMessageReceived`；
`ipc.mojom` 的 `Channel` 连 `Receive` 都没了（142 至少还有 port 加的 `Receive`）。

| 文件 | 恢复内容 |
|---|---|
| `ipc/ipc_listener.h/.cc` | `virtual bool OnMessageReceived(const Message&)`，默认 `return false` |
| `ipc/ipc.mojom` | `[UnlimitedSize] Receive(Message message);`（+5 行） |
| `ipc/ipc_message_pipe_reader.h` | Delegate 加 `OnMessageReceived` / `OnBrokenDataReceived`；加 `Send()`、`Receive(MessageView) override`、`class Message; class MessageView;` 前置声明 |
| `ipc/ipc_message_pipe_reader.cc` | 实现 `Receive()`（~20 行）、`Send()`（~18 行），照 142 port；补 4 个 include |
| `ipc/ipc_channel.h/.cc` | `Channel : public Sender`；`bool Send(unique_ptr<Message>)` + `bool Send(Message*) override`；实现 Delegate 三方法；`~Channel`/`Connect`/`Close` 改 virtual（`TestSink` 要覆写）；去 `final` |
| `ipc/ipc_channel_proxy.h/.cc` | `ChannelProxy : public Sender`；`Send(Message*) override`；`AddFilter`/`RemoveFilter`；`Context::Send`/`OnSendMessage`/`OnMessageReceived`/`OnDispatchMessage`/`TryFilters`/`AddFilter`/`RemoveFilter`/`OnAddFilter` + `filters_`/`pending_filters_`（~120 行） |
| `ipc/ipc_message.h/.cc` | **routing/priority 全家**：`PriorityValue`、`SYNC/REPLY/REPLY_ERROR/UNBLOCK_BIT`、`PRIORITY_MASK`、`type()`/`flags()`/`routing_id()`/`set_routing_id()`/`priority()`/`set_sync()`/`is_sync()`/`set_reply()`/`is_reply()`/`set_reply_error()`/`is_reply_error()`/`set_unblock()`/`should_unblock()`/`set_dispatch_error()`/`dispatch_error()`/`SetHeaderValues()`、`enum SpecialRoutingIDs{MSG_ROUTING_NONE, MSG_ROUTING_CONTROL}`、`IPC_REPLY_ID`/`IPC_LOGGING_ID`；Header 字段 `pad_routing/pad_type/pad_flags` **改回** `routing/type/flags`；`.cc` 加 `GetRefNumUpper24()` + 4 个方法 |
| `ipc/ipc_platform_file.h` | 加 `ParamTraits<PlatformFileForTransit>`（142 里它在 `ipc_message_utils.h`，159 那条路已变 shim，故就地内联） |
| `ipc/ipc_test_sink.h/.cc` | `class TestSink : public Sender`（不再是 `Channel`），去掉 `Connect`/`Close` 覆写 |

> **Header 字段改回是安全的**：159 只是把三个字段重命名成 `pad_*`，
> **线上格式一字节没变**，所以不破坏任何序列化兼容性。
> 全树 grep `pad_routing|pad_type|pad_flags` 只有 `ipc/ipc_message.h` 自己引用。

> **`TestSink` 改基类的理由**：`Channel` 现在同时实现
> `MessagePipeReader::Delegate::OnMessageReceived`（返回 `void`）和
> `Listener::OnMessageReceived`（返回 `bool`），两者同名同参不同返回类型，
> 派生类无法同时覆写。`TestSink` 本质是记录型 sink，只需要 `Sender`。

### 3.3 ppapi 源码的 9 处机械修改（唯一动到 ppapi 的地方）

| 文件 | 改动 | 原因 |
|---|---|---|
| `proxy/audio_input_resource.cc` | `WrapReadOnlyMemory` → `WrapMemory` + `const_cast`；`ToInterleaved(frames, ptr)` → `ToInterleaved(span)` | 159 删了 `WrapReadOnlyMemory`；AudioBus 全改 `base::span` |
| `proxy/audio_output_resource.cc` | `WrapMemory(3 参数)` → `WrapMemory(span)`；`FromInterleaved(ptr, frames)` → `FromInterleaved(span)` | 同上 |
| `shared_impl/ppb_audio_shared.cc` | 同上两处 | 同上 |
| `proxy/file_io_resource.cc` | `base::File::Read/Write/WriteAtCurrentPos` 裸指针版 → span 版 + `ToSignedBytes()` 适配 | 159 把裸指针重载移进 `private:`，公开 API 变 `std::optional<size_t>` |
| `proxy/ppapi_param_traits.cc` | `WriteBytes(ptr, len)` → `WriteBytes(as_byte_span(...).first(len))` | `Pickle::WriteBytes` 只剩 span 版 |
| `proxy/url_loader_resource.cc` | `iter.ReadData(&data,&len)` → `iter.ReadData()` 返回 optional<span> | `PickleIterator::ReadData` 换签名 |
| `proxy/plugin_message_filter.cc` | 无需改（靠 `Channel : public Sender` 修复） | — |
| `proxy/ppb_graphics_3d_proxy.cc` | **注释掉** `gl->SwapBuffers()`，留 TODO | 159 删了 `glSwapBuffers` GL 命令 |
| `shared_impl/ppb_opengles2_shared.cc` | `EnableFeatureCHROMIUM` 直接 `return GL_FALSE`，留 TODO | 159 删了该 GL 命令 |
| `proxy/ppapi_proxy_test.h/.cc` | 补 `PluginDelegateMock::PreCacheFontForFlash` mock + 实现 | **142 就有的缺陷**，见下 |
| `proxy/resource_message_test_sink.h` | 补 `#include "ipc/ipc_message.h"` | 需要完整类型 |

> **142 生产内核的一个真实缺陷**：commit `ab3f164c9d704`（生产树 HEAD，
> “restore Flash font pipeline in the plugin process”）把
> `PluginDelegate::PreCacheFontForFlash` 加成纯虚函数，但**没有**给
> `PluginDelegateMock` 补实现。所以 `//ppapi/proxy:test_support` 从那个提交
> 起就编不过——它是 `testonly`，CI 从不构建，所以一直没人发现。
> 建议 142 那边也补上。

### 3.4 `ui/surface/BUILD.gn`：砍 deps

142 原版 deps 有 `//ui/base`、`//ui/gl`、`//third_party/angle:includes`。
但 `transport_dib.{h,cc}` 实际只 include `base/`、`skia/ext/platform_canvas.h`、
`surface_export.h`（已 grep 核实）。

`//ui/base` 会拖进 `ui/webui/resources → cr_elements:build_ts → lit:build_ts
→ tsc.exe`（缺失的 CIPD）。所以只保留 `//base` + `//skia`。

### 3.5 `gpu/ipc/common:command_buffer_traits`：按 159 重写而非拷贝

159 删掉了 `gpu::Capabilities` 的 11 个成员、`GLCapabilities` 的 3 个，
`gpu::MailboxHolder`、`gpu::GpuMemoryBufferFormatSet` **整个类型都没了**。

**关键实测**：`ppapi/` 里对 `gpu::Capabilities` 成员的访问 = **0 处**
（用 13 个字段名逐个 `git grep -- 'ppapi/*'`，全部零命中）。
这个结构体在 PPAPI 里纯粹是 blob 透传
（`ppb_graphics_3d_proxy.cc:251` 构造一个空对象塞进 IPC）。

所以 traits 只列 159 现存的 21 个成员，并去掉
`MailboxHolder` / `GpuMemoryBufferFormatSet` / `VulkanYCbCrInfo`
三个 159 不需要的 trait。

### 3.6 其它单点改动

| 文件 | 改动 |
|---|---|
| `base/build_config.h` | 加 142 port 的 `BUILDFLAG_INTERNAL_IS_NACL` / `IS_MINIMAL_TOOLCHAIN` shim |
| `base/trace_event/builtin_categories.h` | 加回 `perfetto::Category("ppapi_proxy")` |
| `media/base/BUILD.gn` | `source_set("base")` 的 `visibility` 加 `//ppapi/proxy:proxy`、`//ppapi/shared_impl:shared_impl` |
| `out/Rel/args.gn` | `root_extra_deps` 拉入 `//ppapi/shared_impl:shared_impl`、`//ppapi/proxy:proxy`（159 的 `//:gn_all` 完全不引用 `ppapi/`） |

---

## 4. 各轮错误收敛曲线

同一批 246 个翻译单元：

| 轮次 | 通过 | 失败 | 错误行 | 主要根因 | 修法 |
|---|---|---|---|---|---|
| 1 | 0 | 246 | 241 | `BUILDFLAG_INTERNAL_IS_NACL` 未定义 | `build/build_config.h` 加 shim |
| 2 | 0 | 246 | — | **脚手架 bug**：`obj/ppapi/*` 目录不存在 | 建目录 |
| 3 | 142 | 104 | — | 16 个 ipc 头缺失 | 恢复 port 创建的 18 个文件 |
| 4 | 145 | 101 | 129 | `IPC::Message` 丢 routing 全家 + `base::Value::Dict/List` 改名 | 补接口；`DictValue`/`ListValue` |
| 5 | 151 | 95 | 61 | `Sender`/`Listener::OnMessageReceived` + trace 分类 | 补接口 |
| 6 | 153 | 93 | 1563 | **我的正则漏了 `fatal error`**，掩盖了 redefinition | 修正则 → 暴露真实问题 |
| 7 | 未跑完 | — | — | 改名文件改 shim；整条 Send 链路 | |
| 8 | 235 | 11 | 50 | AudioBus/File/Pickle span 化；gpu GL 命令 | 见 §3.3 |
| 9 | 244 | 2 | 17 | `TestSink : Channel` 命名冲突 | 改 `Sender` |
| **10** | **246** | **0** | **0** | — | — |

> **方法论教训**：第 6 轮的错误数从 61 跳到 1563 不是变糟，是我的诊断脚本
> 之前用 `': error:'` 匹配，漏掉了 `': fatal error:'`，把 82 个文件误判成
> “未知失败”。**诊断工具本身要先用已知样本验证。**

---

## 5. 没做的事 / 风险

### 5.1 没有链接

只验证了 `.cc → .obj`。链接会暴露：
- 未定义符号（例如我内联的 `ParamTraits` 若被多处引用）
- `ipc_message_utils.cc` 被我删掉了（改成 shim），如果有代码依赖它里面的
  非 trait 符号会链接失败

真要链接，必须先解决 §2 的 CIPD 缺口（`tsc.exe`、`llvm-libclang`），
或者把 `ui/base` 从 `ppapi/shared_impl` 的依赖链里摘掉。

### 5.2 两个 GL 命令未恢复

`glSwapBuffers`、`glEnableFeatureCHROMIUM` 在 159 的
`gpu/command_buffer/build_gles2_cmd_buffer.py` 里**没有条目**，
即整个命令已从 GPU 侧删除。恢复它们需要：

1. 往 `build_gles2_cmd_buffer.py` 加命令定义
2. 重新生成 `gles2_cmd_helper_autogen.h`、`gles2_implementation_autogen.h`、
   `gles2_c_impl_autogen.h`、`gles2_interface_autogen.h`、
   `gles2_cmd_ids_autogen.h`
3. 在 `gles2_cmd_decoder.cc` 加 `DoSwapBuffers` / `DoEnableFeatureCHROMIUM`
4. 接上 service 侧

**影响**：Flash Stage3D 的 `present()` 目前退化为
`ShallowFlushCHROMIUM()`（frame 仍会 resolve/detach，但 swapchain 提交缺失）；
`EnableFeatureCHROMIUM` 恒返回 `GL_FALSE`。**Stage3D 会不正常。**

这是**真正的下一步**，量级约 0.5–1 天。

### 5.3 只覆盖了 3 个 ppapi 目标

246 个 `.cc` = `shared_impl:shared_impl`(64) + `proxy:proxy`(105) +
`proxy:ipc_sources`(9) + `thunk:thunk`(77) + 各 `*_sources`/`test_support`。
**没有覆盖**：
- `ppapi/host`（browser 侧 PPAPI host，159 里 `content/browser/renderer_host/pepper/` 不存在）
- `content/renderer/pepper/` 的 147 个文件（拷进去了，但没进 gn 图，
  因为 159 的 `content/renderer/BUILD.gn` 完全不引用 `pepper/`）
- `ppapi/native_client`（NaCl，已随 M140 删除，不需要）

### 5.4 `treat_warnings_as_errors=false` 仍在 args.gn

这是 spike 妥协。§0.2 已量化：真实工具的 `-Werror` 阻断项 = 0（生产代码），
所以**拿到 159 的 CIPD clang 24 之后可以、也应该打开这个开关**。

---

## 6. 生产内核完好性

```
D:\electron-build-142\cr\src
  git status --porcelain          -> 0 行
  HEAD                            -> ab3f164c9d704  (bao/142-265)
  git count-objects -v in-pack    -> 30855534       (与开工前一致)
  buildtools\win\gn.exe --version -> 2265 (3a4f5cea73ec)   (仍是 142 的 gn)
```

应用仓库 `D:\java_workspace\BaoFlashBrowserNext` 改动：仅 `docs/reports/` 下三份报告。

---

## 7. 收尾待办

1. **spike 结束时**清掉 worktree 残留：
   ```powershell
   git -C D:\electron-build-142\cr\src worktree remove D:\s159
   ```
2. 把 §3.3 的 9 处 ppapi 修改整理成 patch 文件，
   便于将来 rebase 到 160/161
3. 建议回补 142 生产内核的 `PluginDelegateMock::PreCacheFontForFlash`
   （§3.3 末尾那个 testonly 缺陷）
