# 阶段 3.5 (a) 第三轮：ppapi/v8 线的链接探针

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮只拉了 **llvm-libclang（20.9 MiB）**，未拉 Go / rust-toolchain / node_modules。

---

## 0. 结论

> **ppapi/v8 线链接：未定义符号 71 个。**
>
> | 分类 | 数量 | 明细 |
> |---|---|---|
> | **A. 我们恢复的层** | **9** | **全部来自 `ipc/` —— 两个 `.cc` 文件从未被加进 `ipc/BUILD.gn`** |
> | B. 159 真删的 API | **0** | |
> | C. 第三方 / 工具链 | **61** | 100% `tint::`（Go 缺口，与 GPU 探针同一个根因） |
> | D. 其他 | **1** | `main`（我没编 link_probe 自己的 main 对象，纯操作遗漏） |
>
> **其中来自我们手工恢复的 ipc 层 = 9 个**（4 个 `IPC::SyncMessage` + 5 个 `IPC::PlatformFileForTransit`）。
>
> 覆盖范围：`ppapi/proxy`（109 对象，全部就位）+ `ppapi/shared_impl` + `ipc` + `gpu/service` **全覆盖**；
> **v8 完全没覆盖**（1,137 个 v8 对象全部缺失，而且链接进来的 ppapi 代码**一个 v8 符号都不引用**）。

---

## 1. 第 1 步：llvm-libclang 确实在 ppapi 的闭包里

`llvm-libclang` **不是 gn target**（`gn path` 报 `Label not found`），它是 v8 metagen 动作的**文件依赖**。
用 ninja 本身验证最直接：

```
$ ninja -C out/Rel -n ppapi/proxy:proxy
ninja: error: '../../third_party/llvm-libclang/bindings/python/clang/cindex.py',
  needed by 'gen/v8/metagen/layouts.json', missing and no known rule to make it
```

**第一条边就撞它。省不了这 20.9 MiB。**

---

## 2. 第 2 步：只拉了 llvm-libclang

```
$ curl -x http://127.0.0.1:7890 -L -o rust-libclang.tar.xz \
   https://commondatastorage.googleapis.com/chromium-browser-clang/Win/\
rust-libclang-96a18bf5ffa2b24f9cf3d1c731a9eb121c1acad9-4-llvmorg-24-init-17044-gc3223914.tar.xz

curl exit=0  elapsed=55.3s
bytes = 21908536   (DEPS size_bytes 21908536 → 完全一致)
sha256 = 83e53bfa846e7f810ca7d96d0872ad5535163f9259c464d867de2cd97e8a7672
       = DEPS sha256sum → 一致
```

解到 `third_party/llvm-libclang/`：**17 文件 / 88.3 MB**，`bindings/python/clang/cindex.py` 就位。

**效果**：`ppapi/proxy:proxy` 从「第一步就缺文件」变成 **4,111 条边、0 缺文件**，末尾是 `LIB ppapi_proxy.lib`。

### 没拉 clang 24 —— 而且现在拉代价更大

clang 24（Win，**53,275,320 B = 50.8 MiB**，sha256 `357f648893f2…`）我核实了地址和大小，但**没有拉**，理由：

**换编译器会让已完成的对象全部失效。** ninja 的 `.ninja_log` 和 sccache 的 key 都含编译器指纹；
现在 `out/Rel` 里有 **约 1,271 个手工编出来的对象**（上一轮为 GPU 探针补的），
换 clang 24 意味着这些要重编一遍，而且 GPU 探针的结论会失去可比性。

建议顺序：**先把 ppapi/v8 和 host 两条线验完，再整体切 clang 24 + 重编一次**。
那时 clang 24 的收益（诊断可信、156 前置）才不会被重复劳动吃掉。

---

## 3. 第 3 步：ppapi/v8 探针

### 3.1 规模

```
$ ninja -C out/Rel -n ppapi/proxy:proxy
[4111/4111] LIB obj/ppapi/proxy/ppapi_proxy.lib
```

`link_probe`（deps = base + gpu/service + ppapi/proxy）：

```
inputs        : 4423
  .obj        : 4101   missing: 1494
  .lib/.rlib  : 480    missing: 27
```

**注意**：`ppapi/proxy:proxy` 的图里同样含那 14 个 `lint_css` + lit + tint + 3 个 RC —— 
**和 GPU 线一模一样的 order-only harddeps**。所以还是走「抽命令 / 剔缺失输入」的路子。

### 3.2 缺的 1,494 个对象分布

| 路径 | 数量 |
|---|---|
| `obj/media/base/base` | 167 |
| `obj/v8/src/inspector` | 37 |
| `obj/third_party/libaom/intrinsics_avx2` | 35 |
| `obj/third_party/libvpx/intrinsics_sse2` | 28 |
| `obj/third_party/libaom/intrinsics_sse2` | 22 |
| `obj/third_party/libaom/intrinsics_sse4_1` | 19 |
| `obj/third_party/libvpx/intrinsics_avx2` | 18 |
| `obj/third_party/dawn/src` | 14 |
| 其余（libaom/libvpx/opus/highway/v8-inspector-protocol…） | 约 1,150 |

**v8 本体 1,137 个对象全部缺失** —— v8 从未构建过。

### 3.3 剔掉缺失输入后仲裁

我用同一套 `drop_and_link`：剔除 1,518 个不存在的输入，`/force:unresolved /errorlimit:0` 仲裁。

```
link exit = 1
could not open (missing input) : 0
undefined symbol               : 71
duplicate symbol               : 0
```

---

## 4. 71 个未定义符号的归属

| 分类 | 数量 | 明细 |
|---|---|---|
| **A. 我们的 ipc 层** | **9** | 见 §4.1 |
| A. ppapi | 0 | 归档 `ppapi_shared.lib` 后归零 |
| **B. 159 真删的 API** | **0** | |
| C. tint（Go） | 61 | 与 GPU 探针同一批 14 个 Tint 对象 |
| C. v8 | **0** | 见 §5 |
| C. media / codec / dawn | 0 | 剔除的输入没有产生被引用的符号 |
| D. 其他 | 1 | `main`（我没编 `link_probe` 自己的 main） |

### 4.1 那 9 个：两个 `.cc` 从未进过 `ipc/BUILD.gn`

```
public: static int  IPC::SyncMessage::GetMessageId(IPC::Message const&)
public: static base::PickleIterator IPC::SyncMessage::GetDataIterator(IPC::Message const*)
public: IPC::SyncMessage::SyncMessage(int, unsigned int, IPC::Message::PriorityValue, ...)
public: virtual IPC::SyncMessage::~SyncMessage()
        ↑ 4 个，来自 ipc/ipc_sync_message.cc

public: IPC::PlatformFileForTransit::PlatformFileForTransit()
public: IPC::PlatformFileForTransit::PlatformFileForTransit(void*)
public: bool IPC::PlatformFileForTransit::IsValid() const
public: void* IPC::PlatformFileForTransit::GetHandle() const
public: bool IPC::PlatformFileForTransit::operator==(IPC::PlatformFileForTransit const&) const
        ↑ 5 个，来自 ipc/ipc_platform_file.cc
```

**根因**：这两个 `.cc` 都**在磁盘上存在**（我阶段 3 从 142 复制过来的），
但 `ipc/BUILD.gn` **一行都没引用它们**。

### 4.2 这是一类系统性缺口，不是两个孤立文件

我把 `ipc/` 下所有「磁盘上有、`ipc/BUILD.gn` 里没有」的文件列了一遍：

```
ipc_channel_factory.cc          ipc_channel_factory.h
ipc_logging.cc                  ipc_logging.h
ipc_mojo_message_helper.cc      ipc_mojo_message_helper.h
ipc_mojo_param_traits.cc        ipc_mojo_param_traits.h
ipc_platform_file.cc            ipc_platform_file.h
ipc_sync_channel.cc             ipc_sync_channel.h
ipc_sync_message_filter.cc      ipc_sync_message_filter.h
ipc_sync_message.cc             ipc_sync_message.h
ipc_test_sink.cc                ipc_test_sink.h
message_filter.cc               message_filter.h
trace_ipc_message.cc            trace_ipc_message.h
                                （以及 ipc_sender.h、ipc_message_macros.h 等纯头）
```

**37 个文件，其中 11 个是 `.cc`，全部 `tracked=False`（我复制的）且 `inBUILD=False`。**

这些 `.cc` 定义的符号**永远不会出现在任何链接里**。这次只暴露了 9 个，
是因为只有 9 个被链接进来的代码引用到 —— 其余是**潜伏的**。
一旦 host 侧（`content/browser/renderer_host/pepper`）接进来，会一次性炸出来。

### 4.3 顺带修掉的一处：我自己写的 traits 文件编不过

`gpu/ipc/common/gpu_command_buffer_traits.cc`（我在块 2 手写的）有 2 个编译错误：

```
gpu_command_buffer_traits.cc(68,17): error: no viable conversion from
    'const Name' (aka 'const signed char[16]') to 'span<const uint8_t>'
gpu_command_buffer_traits.cc(75,14): error: no matching member function for call to 'ReadBytes'
```

原因：159 的 `Pickle::WriteBytes` 收 `span`，`PickleIterator::ReadBytes` 收**长度**并返回
`optional<span>`，而 142 的写法是 `WriteBytes(ptr)` / `ReadBytes(&span)`。修法：

```cpp
m->WriteBytes(base::as_byte_span(p.name));
std::optional<base::span<const uint8_t>> bytes = iter->ReadBytes(sizeof(p->name));
if (!bytes || bytes->size() != sizeof(p->name)) return false;
```

修完这个对象才产出，**9 个 `IPC::ParamTraits<gpu::*>` 未定义符号随之消失**
（95 → 85 → 归档 ppapi lib 后 → 71）。

> 这也说明：**块 2 那轮「11/11 TU 全清」没有覆盖到这个文件** ——
> 它不在 `gpu/command_buffer/service` 的编译集里，直到这一轮才被链接引用到。

---

## 5. v8：这条线**没有覆盖**

必须写清楚，因为这和你的预期不同：

| 项目 | 数字 |
|---|---|
| rsp 里的 v8 对象 | **1,137** |
| 其中存在 | **0** |
| 未定义符号里的 `v8::` | **0** |

**v8 一个对象都没参与链接，而链接进来的代码也一个 v8 符号都不引用。**

也就是说：`//ppapi/proxy` 虽然在 gn 上 dep 了 54 个 v8 target（把 1,137 个对象拉进了链接行），
但**本探针里被链接的 ppapi 代码并不使用 v8**。
`PPB_Var` 的 v8 序列化在 **plugin 侧**（`ppapi/proxy/var_serialization_rules` 等），
而 `link_probe` 的 deps 只到 `//ppapi/proxy`（renderer/host 侧），没有把 plugin 侧拉进来。

**所以「v8 的 var 序列化」这一块，本轮没有测到，也无法用这个探针测到。**
要覆盖它得编 v8 本体（1,137 个对象）并让 plugin 侧的序列化代码进链接 —— 那是另一个量级的活。

---

## 6. 覆盖了移植本体的多少

| 模块 | 规模 | 本轮覆盖 |
|---|---|---|
| `ipc/`（我们手工恢复的层） | `ipc.lib` + `message_support.lib` | ✅ **完整链接**（符号级验证） |
| `ppapi/proxy` | **109 对象，全部就位** | ✅ **完整链接**（`ppapi_proxy.lib` 已归档） |
| `ppapi/shared_impl` | **140 对象** | ✅ **完整链接**（`ppapi_shared.lib` 已归档） |
| `gpu/command_buffer/service` | 上一轮已验 | ✅ |
| `gpu/command_buffer/client` | 新增 `gles2_implementation.lib`（2/13 对象） | ⚠️ 部分 |
| **v8** | 1,137 对象 | ❌ **0**（且无引用） |
| `media` / codec / dawn | 约 350 对象 | ❌ 未编（剔除后无被引用符号） |
| host 侧（`BrowserMessageFilter`） | — | ❌ **本轮按你要求未开** |

**口径**：`ppapi/proxy` + `ppapi/shared_impl` + `ipc` 这三块是移植本体的核心，
**本轮把它们的符号级完整性验完了**。v8 侧没有。

---

## 7. 最终回答

> **Q1: ppapi/v8 线链接，未定义符号多少个？A/B/C/D 各多少？**
>
> ```
> 总数 71
>   A. 我们恢复的层   :  9   （全部 ipc）
>   B. 159 真删的 API :  0
>   C. 第三方/工具链  : 61   （100% tint，Go 缺口）
>   D. 其他           :  1   （main，操作遗漏）
> 重复定义 : 0
> ```
>
> **Q2: 其中来自我们手工恢复的 ipc 层的有几个？**
>
> **9 个。** 4 个 `IPC::SyncMessage`（`ipc/ipc_sync_message.cc`）+ 5 个
> `IPC::PlatformFileForTransit`（`ipc/ipc_platform_file.cc`）。
> **根因不是"写错了"，而是"这两个 .cc 从来没被加进 `ipc/BUILD.gn`"。**
> 系统性地看：`ipc/` 下有 **37 个我恢复的文件不在 BUILD.gn 里，其中 11 个是 .cc**。
> 这次只暴露 9 个符号，是因为只有它们被引用到；其余是潜伏的。
>
> **Q3: 这条线覆盖了移植本体的多少？**
>
> **`ppapi/proxy`（109 对象）+ `ppapi/shared_impl`（140 对象）+ `ipc` 全部覆盖，符号级验完。**
> **v8 覆盖 0** —— 1,137 个 v8 对象全缺，而且被链接的 ppapi 代码不引用任何 v8 符号
> （`PPB_Var` 的 v8 序列化在 plugin 侧，不在本探针的 deps 里）。

---

## 8. 对「3–6 周」的影响

**需要上调一处。** 上一轮我说「链接期风险基本排除」—— **对 GPU 线成立，对 ipc 层不成立。**

新证据：**`ipc/BUILD.gn` 缺 11 个 `.cc`**。这不是「改个名字」能发现的，只有真链接才暴露。
而且**它们会随 host 侧接入成批放大**（host 侧大量使用 `SyncChannel` / `SyncMessageFilter` /
`MessageFilter` / `ChannelFactory` —— 正好是缺失的那几个）。

修正后的判断：

| 项 | 上一轮 | 本轮 |
|---|---|---|
| 块 2（gpu 侧） | 1 天 | **1 天**（不变，已验完） |
| **ipc 层补齐 + 复验** | 未列出 | **+0.5 天**（补 11 个 .cc 进 BUILD.gn，重链，验证） |
| 块 3（链接） | 剩余=host+ppapi/v8+出包 | **剩余=host + v8 本体 + 出包** |
| **总计** | 3–6 周 | **3–6 周**（下限略升，仍在区间内） |

**为什么不上调区间**：11 个 `.cc` 加进 BUILD.gn 是纯机械操作，工作量半天，不是结构问题。
但它证明了「链接验证」这件事**必须真的做到符号级**，光编 TU 是不够的 —— 这是方法学结论，
会体现在后面每个子系统的估算里（每个恢复层都预留 0.5 天的"接进构建图并重链"）。

---

## 9. 本轮改动

### 源码

| 文件 | 改动 | 性质 |
|---|---|---|
| `gpu/ipc/common/gpu_command_buffer_traits.cc` | `WriteBytes`/`ReadBytes` 改成 159 的 span 形式 + 加 `<base/containers/span.h>` | **A 类修复**（我的文件编不过） |

### 环境

| 路径 | 内容 | 来源 |
|---|---|---|
| `third_party/llvm-libclang/` | 17 文件 / 88.3 MB | GCS 下载，sha256 校验通过 |

**没有改任何 BUILD.gn**（所以那 11 个 `.cc` 仍未接线 —— 这是本轮要报的发现，不是本轮要修的）。

---

## 10. 可复现命令

```powershell
# 1) 确认 llvm-libclang 在闭包里
ninja -C out/Rel -n ppapi/proxy:proxy
#   -> error: ... llvm-libclang/bindings/python/clang/cindex.py ...

# 2) 拉 + 校验 + 解包
curl -x http://127.0.0.1:7890 -L -o %TEMP%\rust-libclang.tar.xz `
  https://commondatastorage.googleapis.com/chromium-browser-clang/Win/rust-libclang-96a18bf5ffa2b24f9cf3d1c731a9eb121c1acad9-4-llvmorg-24-init-17044-gc3223914.tar.xz
(Get-FileHash %TEMP%\rust-libclang.tar.xz -Algorithm SHA256).Hash   # 83e53bfa...
tar -xJf %TEMP%\rust-libclang.tar.xz -C D:\s159\third_party\llvm-libclang

# 3) 重建 link_probe 的 rsp 并仲裁
python %TEMP%\rsp_for_target.py link_probe
python %TEMP%\drop_and_link.py link_probe
#   -> undefined symbol: 71

# 4) 归档缺失的 ppapi 静态库后重跑
python %TEMP%\rebuild_libs2.py %TEMP%\ml_linkprobe.txt
python %TEMP%\drop_and_link.py link_probe
```

---

## 11. 没做的事

1. **没拉 clang 24**（会作废 1,271 个已编对象，建议最后统一做）。
2. **没拉 Go / rust-toolchain / node_modules**（按你的禁令）。
3. **没改 `ipc/BUILD.gn`** —— 11 个 `.cc` 仍未接线，这是发现，留给下一轮修。
4. **没测 v8 本体**（1,137 对象全缺；且本探针的 ppapi 代码不引用 v8）。
5. **没碰 host 侧**（按你的要求）。
6. 生产树 `porcelain = 0`。
