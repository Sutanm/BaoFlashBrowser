# 159 PPAPI 移植 · 阶段 3 进度与中断状态

日期：2026-11-30（凌晨中断，待续）
工作树：`D:\s159`（`159.0.8154.10`，git worktree）
生产内核：`D:\electron-build-142\cr\src` —— **全程未被触碰**

---

## 0. 生产内核完好性验证（中断时）

```
D:\electron-build-142\cr\src
  git status --porcelain  -> 0 行
  HEAD                    -> ab3f164c9d704  (bao/142-265)
  git count-objects in-pack -> 30855534     (与开工前一致)
  buildtools\win\gn.exe --version -> 2265 (3a4f5cea73ec)   (仍是 142 的 gn)
```

应用仓库 `D:\java_workspace\BaoFlashBrowserNext` 唯一改动：
`?? docs/reports/`（本报告 + 前一份 GN 清单）。

---

## 1. 今天完成的事

### 1.1 gn gen 通过（上一轮已完成，本轮未回退）

```
D:\s159> .\buildtools\win\gn.exe gen out\Rel
Done. Made 36824 targets from 5124 files in 60869ms        (exit 0)
```

需要两个环境变量，缺一即失败（**记下来，下次必带**）：

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'
$env:vs2022_install='C:\BuildTools'
```

- 不带 `DEPOT_TOOLS_WIN_TOOLCHAIN=0` → 走 depot_tools 的 toolchain 下载路径 →
  `get_toolchain_if_necessary.py --no-download` 失败
- 不带 `vs2022_install` → `_GenerateCandidatePaths()` 只找
  `%ProgramFiles%\Microsoft Visual Studio\2022\*`，
  而本机 VS 在 `C:\BuildTools`（BuildTools 版），于是
  `Exception: No supported Visual Studio can be found`

### 1.2 ppapi 目标拉进 gn 图

159 的 `//:gn_all` 完全不引用 `ppapi/`，所以 `gn gen` 不会加载
`ppapi/BUILD.gn`。用 `root_extra_deps` 显式拉入（写在 `out/Rel/args.gn`）：

```gn
root_extra_deps = [
  "//ppapi/shared_impl:shared_impl",
  "//ppapi/proxy:proxy",
]
```

`gn ls out/Rel '//ppapi/*'` 现在返回 12 个目标：

```
//ppapi/c:c                      //ppapi/proxy:common
//ppapi/proxy:ipc                //ppapi/proxy:ipc_sources
//ppapi/proxy:proxy              //ppapi/proxy:test_support
//ppapi/shared_impl:common       //ppapi/shared_impl:headers
//ppapi/shared_impl:shared_impl  //ppapi/shared_impl:test_support
//ppapi/thunk:headers            //ppapi/thunk:thunk
```

### 1.3 移植文件落盘

| 内容 | 数量 | 方式 |
|---|---|---|
| `ppapi/` 全量 | 1471 | Robocopy 从 142 逐字节复制（0.8 s / 9.31 MB） |
| `content/renderer/pepper/` | 147 | 同上（1.08 MB） |
| `ipc/` 恢复 | 38 个新增 + 12 个修改 | 见 §2 |
| `base/containers/contains.h` | 1 | 142 逐字节复制 |
| `ui/surface/`（TransportDIB） | 6 | 142 复制 + **改 BUILD.gn 砍 deps** |
| `build/config/nacl/{config,rules}.gni` | 2 | 142 复制（142 里已是 stub） |
| `components/nacl/{features,target_cpu,toolchain}.gni` | 3 | 同上 |
| `components/nacl/common/BUILD.gn` | 1 | 142 逐字节复制（11 行 buildflag stub，SHA256 已核对一致） |
| `gpu/ipc/common/gpu_command_buffer_traits.{h,cc}` + `_multi.h` | 3 | **按 159 的 capabilities.h 重写**，见 §3 |

---

## 2. `ipc/` 层的真实形状（今天最重要的发现）

阶段 1 的判断「159 把 legacy IPC 冻住了」**只对了一半**。今天的实测：

### 2.1 159 干的是「改名 + 删接口」，不是「删文件」

| 142 路径 | 159 现状 | 处理 |
|---|---|---|
| `ipc/ipc_param_traits.h` | 改名 `ipc/param_traits.h` | `ipc_param_traits.h` 写成 **转发 shim** |
| `ipc/ipc_message_utils.{h,cc}` | 改名 `ipc/param_traits_utils.{h,cc}`（974 行 vs 968，**159 是超集**） | `.h` 写 shim，`.cc` 删除 |
| `ipc/ipc_mojo_param_traits.{h,cc}` | 改名 `ipc/mojo_param_traits.{h,cc}` | `.h` 写 shim，`.cc` 保留（159 的多 22 行） |
| `ipc/ipc_message_protobuf_utils.h` | 改名 `ipc/param_traits_protobuf_utils.h` | 写 shim |

**教训**：一开始把 142 的这 6 个文件原样拷过来，导致
`redefinition of 'ParamTraits<...>'` / `'SimilarTypeTraits'` / `'NoParams'` /
`'CheckedTuple'` / `'WriteParam'` 共 **约 1000 行报错**。
改成 shim 后归零。**改名 ≠ 新文件，先查 159 有没有对应物。**

### 2.2 159 真的删掉了 legacy 发送方向（这是 O(n) 的证据）

159 的 `IPC::Channel` 是 `final`、不继承 `Sender`、没有 `Send`；
`IPC::ChannelProxy` 没有 `Send`；`IPC::Listener` 没有 `OnMessageReceived`；
`ipc.mojom` 的 `Channel` 接口只剩 `SetPeerPid` + `GetAssociatedInterface`
（**连 receive 方向都没了**，142 至少还有 port 加的 `Receive`）。

已恢复（全部带 `PPAPI revival` 注释，逐处注明出处）：

| 文件 | 改动 |
|---|---|
| `ipc/ipc_listener.h/.cc` | 加回 `virtual bool OnMessageReceived(const Message&)`，默认 `return false` |
| `ipc/ipc.mojom` | 加回 `[UnlimitedSize] Receive(Message message);`（+5 行） |
| `ipc/ipc_message_pipe_reader.h` | Delegate 加回 `OnMessageReceived` / `OnBrokenDataReceived`；加 `Send()`；加 `Receive(MessageView) override`；加 `class Message; class MessageView;` 前置声明 |
| `ipc/ipc_message_pipe_reader.cc` | 实现 `Receive()`（~20 行）与 `Send()`（~18 行），照抄 142 port；补 4 个 include |
| `ipc/ipc_channel.h/.cc` | 加 `bool Send(std::unique_ptr<Message>)`；实现 Delegate 三方法 |
| `ipc/ipc_channel_proxy.h/.cc` | `class ChannelProxy : public Sender`；`Send(Message*) override`；`AddFilter`/`RemoveFilter`；`Context::Send`/`OnSendMessage`/`OnMessageReceived`/`OnDispatchMessage`/`TryFilters`/`AddFilter`/`RemoveFilter`/`OnAddFilter` + `filters_`/`pending_filters_` 两个成员（~120 行） |
| `ipc/ipc_message.h/.cc` | **加回 routing/priority 全家**：`PriorityValue`、`SYNC_BIT`/`REPLY_BIT`/`REPLY_ERROR_BIT`/`UNBLOCK_BIT`/`PRIORITY_MASK`、`type()`/`flags()`/`routing_id()`/`set_routing_id()`/`priority()`/`set_sync()`/`is_sync()`/`set_reply()`/`is_reply()`/`set_reply_error()`/`is_reply_error()`/`set_unblock()`/`should_unblock()`/`set_dispatch_error()`/`dispatch_error()`/`SetHeaderValues()`、`enum SpecialRoutingIDs{MSG_ROUTING_NONE, MSG_ROUTING_CONTROL}`、`IPC_REPLY_ID`/`IPC_LOGGING_ID`；Header 字段 `pad_routing/pad_type/pad_flags` **改回** `routing/type/flags`（全树无他处引用 `pad_*`）；`.cc` 加 `GetRefNumUpper24()` + 4 个构造函数/方法 |

> **Header 字段改回是安全的**：159 只是重命名成 `pad_*`，**线上格式一字节没变**，
> 所以这不破坏任何序列化兼容性。

### 2.3 一处一行修好的

`base/trace_event/builtin_categories.h`：`ppapi_proxy` 分类被删了
（142 有 `ppapi` + `ppapi_proxy`，159 只剩 `ppapi`）。
`ppapi/proxy/plugin_resource.h:203` 用 `TRACE_EVENT2("ppapi_proxy", ...)`，
缺分类会炸成 `constexpr variable 'kCatIndex_...' must be initialized by a
constant expression`（102 行）。加回 `perfetto::Category("ppapi_proxy")` 即好。

---

## 3. `gpu/ipc/common:command_buffer_traits` 的重建（不是拷贝）

159 把 `gpu::Capabilities` 砍掉了 11 个成员、`GLCapabilities` 砍了 3 个，
`gpu::MailboxHolder`、`gpu::GpuMemoryBufferFormatSet` **整个类型都没了**。
所以 traits 必须按 **159 的**结构体重写，不能拷 142。

关键实测结论支撑这个决定：

```
ppapi/ 里对 gpu::Capabilities 成员的访问： 0 处
（用 max_copy_texture_chromium_size / image_ycbcr_420v / gpu_rasterization /
  angle_rgbx_internal_format / disable_2d_canvas_copy_on_write /
  supports_rgb_to_yuv_conversion / chromium_gpu_fence / using_vulkan_context /
  gpu_memory_buffer_formats / disable_one_component_textures /
  max_viewport_width / max_viewport_height 共 13 个字段名逐个 `git grep`
  -- 'ppapi/*' ，全部 0 命中）
```

**Capabilities 在 PPAPI 里纯粹是 blob 透传**（`ppb_graphics_3d_proxy.cc:251`
构造一个空的 `gpu::Capabilities` 塞进 IPC 消息）。所以：
- `IPC_STRUCT_TRAITS_BEGIN(gpu::Capabilities)` 只列 159 现存的 21 个成员
- 去掉 `ParamTraits<gpu::MailboxHolder>` / `<gpu::GpuMemoryBufferFormatSet>`
  / `<gpu::VulkanYCbCrInfo>`（ppapi 从不使用）
- 去掉 `//ui/gfx/ipc/buffer_types` 依赖（该目录 159 已不存在）
- 去掉 `//third_party/khronos` 依赖（159 checkout 无此仓库）

`BUILD.gn` 加回 `group("command_buffer_traits")` +
`source_set("command_buffer_traits_sources")`。

---

## 4. 实测结果（截至中断）

### 4.1 ninja 目标不可用，改用直调编译器

`ninja ppapi/shared_impl:shared_impl` 因为**与 PPAPI 无关的** CIPD 缺口而无法执行：

```
ninja: error: '../../third_party/typescript/windows-amd64/src/lib/tsc.exe',
  needed by 'gen/third_party/lit/v3_0/tsconfig_build_ts.json',
  missing and no known rule to make it
```

- `third_party/typescript/*/src` 是 DEPS 里的 **cipd** 包，本 checkout 没拉
- `third_party/llvm-libclang`（`gcs`）同样缺失
- 依赖路径：`ppapi/proxy → ppapi/shared_impl → media/base → ui/gl →
  ui/base → ui/webui/resources → cr_elements:build_ts → lit:build_ts → tsc.exe`
  —— 是 **ui/base 拖进来的**，与 ppapi 本身无关

**绕法（已验证可行）**：从 ninja 的 action graph 抽出 246 条 clang-cl 命令行
直接跑，得到的正是「259 个 ppapi 源文件能否对着 159 编译」这个问题的答案。

```powershell
# 生成命令行清单
ninja -C out/Rel -t commands <246 个 obj 目标>   # 去重后过滤 ppapi .cc
# 逐条执行（脚本：D:\s159\out\Rel\run_ppapi_compiles.ps1）
```

前置：先手工生成几个缺失的生成物（都是 ppapi 传递依赖的普通产物，
与移植无关）：

```
gen/services/viz/public/mojom/compositing/internal/singleplanar_format.mojom.h
gen/services/viz/public/mojom/compositing/internal/singleplanar_format.mojom-features.h
gen/components/nacl/common/buildflags.h
gen/media/media_buildflags.h
```

### 4.2 各轮数字（同一批 246 个翻译单元）

| 轮次 | 通过 | 失败 | 修了什么 | 剩余根因 |
|---|---|---|---|---|
| 1 | 0 | 246 | — | `BUILDFLAG_INTERNAL_IS_NACL` 未定义（241 行）→ 在 `build/build_config.h` 加 142 port 的两行 shim |
| 2 | 0 | 246 | — | **脚手架 bug**：`obj/ppapi/*` 输出目录不存在 |
| 3 | 142 | 104 | 建目录 | `ipc/message_filter.h` 等 16 个头缺失 → 恢复 port 创建的 18 个 ipc 文件 |
| 4 | 145 | 101 | ↑ | `IPC::Message` 丢 routing/priority 全家（105 行）+ `base::Value::Dict/List` 改名（24 行） |
| 5 | 151 | 95 | ↑ | `Sender`/`Listener::OnMessageReceived`（45 行）+ `ppapi_proxy` trace 分类（14 行）+ 2 个 API 漂移 |
| 6 | 153 | 93 | ↑ | **正则漏了 `fatal error`**，暴露出 ~1000 行 `redefinition` |
| 7 | 未跑完（用户叫停） | — | 改名文件改 shim、trace 分类、整条 Send 链路 | — |

**单点验证**：`ppapi/proxy/dispatcher.cc`（此前因 `Sender`/`Listener` 失败）
在 §2.2 全部恢复后 → **rc=0 编译通过**。这是整条 legacy IPC 发送链路已打通的证据。

### 4.3 剩下来要跑的

```powershell
cd D:\s159
& pwsh -NoProfile -File D:\s159\out\Rel\run_ppapi_compiles.ps1
# 结果：C:\Users\95470\AppData\Local\Temp\ppapi_compile_results.xml
```

注意：脚本里 `args.gn` 的 `root_extra_deps` 还在；
`ppapi/proxy` 侧的 `ppapi/proxy/proxy` 输出目录已存在，无需重建。

### 4.4 已知还剩的零星项（第 5 轮观察，未处理）

| 错误 | 文件 | 判断 |
|---|---|---|
| `no matching function for call to 'WrapMemory'` | `ppapi/shared_impl/ppb_audio_shared.cc:134` | 机械（`base::UnsafeSharedMemoryRegion::Map` 签名变化） |
| `no matching member function for call to 'FromInterleaved'` | 同上 `:253` | 机械（`media::AudioBus` 签名变化） |
| `no member named 'EnableFeatureCHROMIUM' in 'gpu::gles2::GLES2Implementation'` | `ppb_opengles2_shared.cc` | 机械 |
| `field type 'PluginDelegateMock' is an abstract class` | `ppapi/proxy/ppapi_proxy_test.cc` | 测试文件，可跳过 |

---

## 5. 对 O(1) / O(n) 判定的影响（当前置信度）

阶段 1 静态推断「ipc 层 143 之后冻结」→ **实测部分推翻**：

**O(n) 的部分（每个大版本都要重做一次，但工作量有界）**

159 相对 142 又多删了一整层：
- 142 还留着 `Sender` / `ChannelProxy::Send` / `Listener::OnMessageReceived`
  / `Channel::Send`，port 只需加 `mojom::Channel::Receive` + 313 行宏
- 159 把这四样全删了，**且 `ipc.mojom` 的 `Channel` 连 receive 方向都没了**
- 结果是：单纯「拷 142 的 port 补丁」**不够**，必须在 159 上重做一次
  发送/接收两端（今天写了约 200 行）

**O(1) 的部分（一次搞定，之后只跟 API 改名）**

- 259 个 ppapi 源文件**没有一处**需要重写语义
- 全部错误都是：缺 include / 类型改名 / 方法签名漂移 / 缺 trait 成员 / 缺 buildflag
- `gpu::Capabilities` 这类"结构体被砍字段"的情况，PPAPI 只是 blob 透传，
  改成按新结构体重写 trait 即可，不需要动 ppapi 代码

**修正后的结论**：不是纯 O(1)，也不是 O(n)「整层重写」。
更像是 **O(1) + 每次大版本一次"IPC 层考古"**——
把上游每个大版本删掉的 legacy IPC 接口补回来。补的量在缩小
（142 需要 24 个文件，159 需要多补约 200 行），但**不能假设为零**。

---

## 6. 下次开工的第一步

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'
$env:vs2022_install='C:\BuildTools'
cd D:\s159
& pwsh -NoProfile -File D:\s159\out\Rel\run_ppapi_compiles.ps1
```

预计 15 分钟。然后按 §4.4 处理零星项。

**收尾提醒**：spike 结束时需要
`git -C D:\electron-build-142\cr\src worktree remove D:\s159`
清掉生产仓库 `.git/worktrees/` 里的残留记录。
