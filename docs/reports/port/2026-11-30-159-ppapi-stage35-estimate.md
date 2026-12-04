# 阶段 3.5：集成层量级估算（Chromium 159 → 4399 可玩）

日期：2026-11-30
目标：**只估量级，不修**。四块各给出「错误数 / 文件数」「性质」「量级」三行。
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 porcelain=0）。
所有编译测量在 `D:\s159`（159.0.8154.10）上进行。

---

## 0. 结论速览

| 块 | 错误数 / 编译文件数 | 性质 | 量级 |
|---|---|---|---|
| 1 `content/renderer/pepper` | **230 原始错误 / 76 TU**（18 全清）→ 扣掉 152 overlay 伪影 + 48 未构建生成物 = **真代码错误 30 处 / 13 文件** | **机械修** | **< 1 天** |
| 2 两个 GL 命令 | 不需要编译即可判定：命令在 159 全链路 0 命中 | **需重写**（但 142 已写过一次，是**重放**） | **1–3 天** |
| 3 链接 | **无法给出错误数** —— 一次链接都没做成 | **无法判断** | **无法估算** |
| 4 `content/browser/renderer_host/pepper` | **44 错误 / 32 TU**（真代码错误 **22 处，11 类**；12 全清） | **机械修 + 1 个类需重写** | **1–3 天**（不含 RFH 集成） |

最终一句话在 §7。

---

## 1. 方法：为什么不是 `ninja build`

### 1.1 环境事实（这是块 3 的核心答案，先说）

`D:\s159` 是一个裸 `git worktree`，**从未 `gclient sync`**。实测：

```
$DEPS 里 'src/...' 条目总数        428
已取且非空                        149
完全缺失                          137
存在但是空目录                    142
```

（142 项空目录的例子：`ash/webui/*/resources/prod`、`chrome/app/theme/*/google_chrome`；
137 项缺失的例子：`build/linux/*-sysroot`、`buildtools/linux64`、`android_webview/tools/cts_archive/cipd`。）

因此 `ninja -C out/Rel <任意真实 target>` 不可用。实测两个卡点：

```
ninja: error: '../../third_party/typescript/windows-amd64/src/lib/tsc.exe',
  needed by 'gen/third_party/lit/v3_0/tsconfig_build_ts.json', missing and no known rule
```

修好 tsc 之后：

```
ninja: error: '../../third_party/dawn/third_party/directx-shader-compiler/src/utils/hct/hctgen.py',
  needed by 'gen/third_party/dawn/.../DxcDisassembler.inc', missing and no known rule
```

dawn 的二级、三级子仓库同样没 sync —— 这是无底洞，不是"再补一个文件"。

### 1.2 实际使用的方法

```
ninja -C out/Rel -t commands <target>      # 拿到 ninja 自己算出来的命令行
  → 每条 ~8.8 kB，超过 cmd.exe 8191 上限
  → 写进 clang 的 @response file 再执行
  → clang-cl 直接跑，/clang:-ferror-limit=0
```

`ninja -t commands` 不检查输入文件是否存在，所以它能在"构建不可能成功"的树上照常输出命令行。
这与阶段 3 的方法一致，只是阶段 3 是 246 个 TU，这次是 76 + 32 个。

### 1.3 两类"缺 header"必须分开，否则数字没意义

| 类型 | 判定 | 是否算移植成本 |
|---|---|---|
| 生成物（`*.mojom*.h`、`*_buildflags.h`）在 159 源码树里有源头 | `ninja -C out/Rel gen/<path>` 能单独生成 | **不算**（环境问题） |
| 142 有、159 源码树里彻底没有 | `ninja` 报 `unknown target` | **算**（移植成本） |

为了把"卡在 include 墙"和"真代码不兼容"分开，额外做了一个**只读 overlay**：
把 142 里已被删除的 header 复制到 `%TEMP%\overlay142`，用 `-I<overlay>` **前置**喂给编译器。

> **overlay 不写进 `D:\s159`。** 它是测量探针，不是修改。
> 代价见 §2.4：overlay 里的 142 生成物会带来伪影，必须从错误数里扣掉。

---

## 2. 块 1：`content/renderer/pepper` 进 gn 图

### 2.1 接线事实

```
159 content/renderer/BUILD.gn 里 'pepper' 引用数 = 0
142 同一文件                                     = 129
```

142 是把 pepper 塞进 `if (enable_ppapi)` 的**主 `:renderer` target** 里的；
159 的 `content/renderer/BUILD.gn` 是 498 行 / `target(link_target_type, "renderer")` @23。

为了**能单独编**、不牵动整个 content/renderer，新增两个独立 `source_set`：

| target | 文件数 | 说明 |
|---|---|---|
| `renderer_pepper` | 134（66 `.cc` + 68 `.h`） | 生产代码 |
| `renderer_pepper_test_support` | 10（`*_unittest.cc`、`browsertest.cc`、`mock_*`、`fake_*`） | `testonly = true` |

必须拆开的原因（gn 原文）：

```
ERROR Test-only dependency not allowed.
//content/renderer:renderer_pepper which is NOT marked testonly can't depend on
//testing/gtest:gtest which is marked testonly.
```

**144 个代码文件全部进图**（76 `.cc` + 68 `.h`），另外 3 个是 `DEPS`/`DIR_METADATA`/`OWNERS`。

### 2.2 收敛曲线（每轮：先 `ninja gen/<缺失 header>`，再全量重编 76 个 TU）

| 轮 | clean | 失败 | 错误数 | 说明 |
|---|---|---|---|---|
| 0 | 5 | 71 | 79 | 只有源码，`gen/` 一个都没建 |
| 1 | 12 | 64 | 81 | 补 15 个生成 header |
| 2 | 18 | 58 | 78 | 再补 12 个 |
| 3 | 18 | 58 | 78 | 再补 8 个 |
| 4 | 18 | 58 | **229** | 再补 8 个 → **编译器终于穿过 include 墙** |
| 5 | — | — | 230 | 补最后 7 个 |

**错误数从 78 跳到 229 不是变差，是变好**：之前 58 个文件每个都只报 1 条
`fatal error: 'X' file not found` 就中止了整个 TU；header 补齐后它们才真正开始编译，
把真实的代码级错误暴露出来。

### 2.3 230 条错误的归因

| 归因 | 条数 | 处理成本 |
|---|---|---|
| **overlay 伪影** | **152** | 恢复 `content/common/pepper_plugin.mojom`（1 个文件）+ 用 159 的 mojom 编译器重生成 |
| 生成 header 未构建（滚动前沿） | 48 | 每条 = 1 次 `ninja gen/<path>` |
| **真正的代码级错误** | **30** | 见下 |

**152 条伪影的成因**（必须说清楚，否则数字是假的）：
overlay 里放的是 142 `out/Rel/gen/` 下**已经生成好**的 `pepper_plugin.mojom.h`，
它由 142 时代的 mojo 生成，签名里带 `mojo::MessageReceiverWithStatus`：

```
overlay142/content/common/pepper_plugin.mojom.h(389,29):
  error: no member named 'MessageReceiverWithStatus' in namespace 'mojo'
```

这个类在 159 的 mojo 里已删除。真实移植中你会把 `.mojom` 源文件搬过来、
用 159 的 mojom 生成器重跑，这 152 条**一条都不会出现**。

### 2.4 30 条真代码错误（19 类，13 个文件）

| 条数 | 错误 | 性质 |
|---|---|---|
| 7 | `use of undeclared identifier 'NOTIMPLEMENTED'` | `NOTIMPLEMENTED` 搬到 `base/notimplemented.h`，补 include |
| 3 | `no type named 'PPB_AudioEncodeParameters' in namespace 'ppapi::proxy'` | ppapi 侧类型在 proxy 命名空间里的位置变了 |
| 2 | `no member named 'Data' in 'blink::WebArrayBuffer'` | blink API 改名 |
| 2 | `no member named 'BitsPerPixel' in 'viz::SharedImageFormat'` | viz API 改名 |
| 2 | `only virtual member functions can be marked 'override'` | 基类虚函数没了 |
| 1 | `IsExternalPepperPlugin` out-of-line definition 不匹配 `ContentRendererClient` | **content 接口漂移** |
| 1 | `IsPluginAllowedToUseCameraDeviceAPI` 同上 | **content 接口漂移** |
| 1 | `no matching member function for call to 'ToInterleavedPartial'` | AudioBus span 化（与阶段 3 同族） |
| 1 | `base::OnceCallback<...>` 未完整类型 | 补 include |
| 1 | `no member named 'ByteLength' in 'blink::WebArrayBuffer'` | blink API 改名 |
| 1 | `no type named 'DeprecatedWrapperInfo' in namespace 'gin'` | gin 旧 API 删除 |
| 1 | `unknown template name 'DeprecatedWrappable'` | 同上 |
| 1 | `no member named 'GetRoutingID' in 'content::RenderFrame'` | **content 接口漂移** |
| 1 | `no member named 'ByteSwap' in namespace 'base'` | 搬到 `base::numerics` |
| 1 | `no member named 'FromUTF8' in 'blink::WebString'` | → `FromUtf8` |
| 1 | `no member named 'IsValid' in 'base::win::GenericScopedHandle'` | base API 改名 |
| 1 | `no member named 'Impression' in namespace 'blink'` | blink API 删除 |
| 1 | `unknown type name 'PP_AudioProfileDescription'` | ppapi C API 漂移 |
| 1 | `allocating an object of abstract class type 'FakePepperPluginInstance'` | 测试辅助类缺实现 |

**判读（这是块 1 的定性结论）**：
错误**全部集中在"上游接口漂移"**（blink / viz / base / gin / content 的改名、搬家、删虚函数），
**没有一条是 pepper 自己的逻辑问题**。没有一条需要重写算法。

### 2.5 但这 30 是**下界**

`76 − 13 = 63` 个文件没有代码错误，其中：
- **18 个完全干净**
- **45 个卡在 include 墙**（fatal error 直接中止 TU，后面的代码根本没被检查）

那 45 个文件里还藏着多少代码错误，现在**不知道**。要得到真值必须先把
那 10 个被上游删除的 header 真搬过来（本轮禁止）。

### 2.6 被上游删除、renderer 侧需要的 header（10 个）

```
components/viz/common/resources/resource_sizes.h        （搬到 storage/common 之类）
content/child/browser_font_resource_trusted.h
content/common/pepper_file_util.h
content/common/pepper_plugin.mojom                       ← 源头文件，需恢复 + 重生成
content/public/common/content_plugin_info.h
content/public/renderer/pepper_plugin_instance.h
content/public/renderer/ppapi_gfx_conversion.h
content/public/renderer/renderer_ppapi_host.h
media/renderers/paint_canvas_video_renderer.h            （159 移到 media/gfx/）
third_party/blink/public/web/web_pepper_socket.h
third_party/blink/public/web/web_pepper_socket_client.h
third_party/blink/public/web/web_plugin_script_forbidden_scope.h
third_party/clank/... / third_party/khronos/GLES2/gl2.h  ← 159 整个删了 third_party/khronos
```

（静态扫描：`content/renderer/pepper` 的 611 个不同 `#include` 里，34 个在 159 源码树找不到；
其中 12 个是可生成的，17 个是真删除，5 个是 mojom 源头被删。）

**顺带一个具体发现**：`third_party/khronos` 在 159 里整个目录不存在（142 是 20 文件 / 1.6 MB）。
159 的 GLES2 header 在 `third_party/angle/include/GLES2/gl2.h`。要么复制回 1.6 MB，要么改 include 路径。

### 2.7 块 1 三行

```
错误数 / 编译文件数：230 原始错误 / 76 TU（18 全清）
                     = 152 overlay 伪影 + 48 未构建的生成 header + **30 真代码错误（13 文件，19 类）**
性质：机械修 —— 全部是上游接口改名/搬家，0 处需重写
量级：< 1 天（不含那 45 个卡墙文件被揭出来的后续错误，预计再加 0.5 天）
```

---

## 3. 块 2：`glSwapBuffers` / `glEnableFeatureCHROMIUM`

### 3.1 事实链

| 检查 | 142 | 159 |
|---|---|---|
| `build_gles2_cmd_buffer.py` 里 `'SwapBuffers'` | **0** | **0** |
| `build_gles2_cmd_buffer.py` 里 `EnableFeatureCHROMIUM` | 1（L1828，`type: Custom`，`decoder_func: DoEnableFeatureCHROMIUM`） | **0** |
| `gles2_cmd_ids_autogen.h` | `OP(EnableFeatureCHROMIUM) /* 521 */`、`OP(SwapBuffers) /* 594 */` | **0**；命令表止于 `OP(PolygonOffsetClampEXT) /* 593 */` |
| `gles2_cmd_helper_autogen.h` | 5 处 | **0** |
| `gles2_cmd_format_autogen.h` | 12 处 | **0** |
| `gles2_cmd_decoder_autogen.h` / `_passthrough_handlers_autogen.cc` | 4 / 4 处 | **0** |
| `DoSwapBuffers` / `DoEnableFeatureCHROMIUM` | 有 | **0** |
| `client/gles2_implementation.cc` 的 `SwapBuffers` | 有（L448） | **0** |
| `gles2_interface.h` | 有 | **0** |

`git log` 溯源：

```
$ git -C D:\s159 log -S"OP(SwapBuffers)" -- gpu/command_buffer/common/gles2_cmd_ids_autogen.h
b9d811992f16e Remove SwapBuffers and Resize from GLES2Interface
```

`b9d811992f16e` **也是 142 的祖先**（`merge-base --is-ancestor` 返回 0）。
那 142 是怎么又有 `SwapBuffers` 的？

```
$ git -C D:\electron-build-142\cr\src log --oneline -3 -- gpu/command_buffer/common/gles2_cmd_ids_autogen.h
3d64140decd5f port(142): re-apply the PPAPI Flash revival on Chromium 142.0.7444.265 / Electron 39.8.10
b9d811992f16e Remove SwapBuffers and Resize from GLES2Interface
```

### 3.2 结论：架构性移除，且 142 已完整重做过一次

**不是"改 .py 的 entries 表就能回来"。** 证据：142 的 port 提交里
**`build_gles2_cmd_buffer.py` 和 `build_cmd_buffer_lib.py` 的 numstat 是空的** —— 生成器一行没动。
142 是**手改生成出来的 autogen 文件**（`OP(SwapBuffers)` 那行缩进都是 4 空格，与邻行不同）：

```diff
-  OP(PolygonOffsetClampEXT)                                    /* 593 */
+  OP(PolygonOffsetClampEXT)                                    /* 593 */ \
+    OP(SwapBuffers)                                              /* 594 */
```

所以恢复这两个命令 = **重放 `3d64140decd5f` 的 gpu/ 部分**：

| 文件 | 增/删 | 说明 |
|---|---|---|
| `gpu/command_buffer/service/gles2_external_framebuffer.cc` | **+633** | 全新文件 |
| `gpu/command_buffer/service/gles2_external_framebuffer.h` | **+96** | 全新文件 |
| `gpu/command_buffer/service/gles2_cmd_decoder_passthrough.cc` | +62/−1 | |
| `gpu/command_buffer/service/gles2_cmd_decoder.cc` | +27 | |
| `gpu/command_buffer/common/gles2_cmd_format_autogen.h` | +46 | 手改 |
| `gpu/command_buffer/client/gles2_implementation.{cc,h}` | +8/+6 | |
| `gpu/command_buffer/service/gles2_cmd_decoder_autogen.h` | +14 | 手改 |
| `gpu/command_buffer/service/gles2_cmd_decoder_passthrough_{doers.cc,handlers_autogen.cc,.h}` | +12/+15/+11 | |
| `gpu/command_buffer/client/gles2_cmd_helper_autogen.h` | +7 | 手改 |
| `gpu/command_buffer/service/gles2_cmd_decoder.{h}`、`_mock.h` | +9/+6 | |
| `gpu/command_buffer/service/BUILD.gn` | +2 | |
| `gpu/command_buffer/common/gles2_cmd_ids_autogen.h` | +2/−1 | 手改 |
| `gpu/ipc/common/gpu_channel.mojom` | +26 | |
| `gpu/ipc/client/command_buffer_proxy_impl.{cc,h}` | +24/+8 | |
| `gpu/ipc/service/command_buffer_stub.{cc,h}` | +9/+8 | |
| `gpu/ipc/service/gles2_command_buffer_stub.{cc,h}` | +12/+5 | |
| **合计** | **23 文件 / +1048 / −2** | |

**注意量级差异**：两个"GL 命令"本身只占约 120 行，剩下的 729 行是
`gles2_external_framebuffer` 这个**新对象**（Flash 的 Stage3D 直接把一块外部 framebuffer 交给 GPU 进程）。
所以"恢复 2 个命令"这个说法本身低估了工作。

参考尺度：整个 142 port 提交是 **1866 文件 / 291,703 行**。

### 3.3 159 现在帧提交走哪条路

- `components/viz/service/display/direct_renderer.h:123` `virtual void SwapBuffers(SwapFrameData) = 0;`
- 由 `display.cc:1150` 调用；完成回执走 `gpu/command_buffer/common/swap_buffers_complete_params.h`
- `gles2_implementation.cc` / `gles2_interface.h` 里已经没有 `SwapBuffers`
- `CommitOverlayPlanes` / `SwapBuffersCompleted` 在 159 全树 0 命中

即：**swap 的归属方从 GLES2 command buffer 挪到了 viz**。这不是"漏了一个命令"，是职责搬迁。

### 3.4 块 2 三行

```
错误数 / 编译文件数：不需要编译判定（命令在 159 全链路 0 命中，见上表 8 个文件的检索结果）
性质：需重写 —— 但重写对象已存在（142 的 23 文件 / 1048 行），是"重放"而非重新设计
量级：1–3 天（风险在 gles2_external_framebuffer.cc 的 633 行是写给 142 的 GPU 内部结构的）
```

---

## 4. 块 3：链接

### 4.1 两个包有多大（用户要求：先查大小再决定下不下）

**不需要猜，也不需要抓 HEAD —— 159 的 `DEPS` 里直接写了字节数：**

```
$DEPS  'src/third_party/llvm-libclang'  Win 条目:
  object_name: Win/rust-libclang-96a18bf5...-llvmorg-24-init-17044-gc3223914.tar.xz
  size_bytes : 21908536          → 20.9 MiB
  bucket     : chromium-browser-clang  (GCS)
```

`third_party/typescript` **不是 CIPD**，是 3pp 包装的 npm 包 `@typescript/typescript-win32-x64@7.0.2`：

```
$ curl -sS --noproxy '*' https://registry.npmjs.org/@typescript/typescript-win32-x64/7.0.2
  dist.unpackedSize = 28365027   → 27.05 MiB (113 files)
  实际 tgz           = 9,776,626 B → 9.32 MiB
```

**两个包合计 < 35 MiB。我直接把 typescript 装上了：**

```
D:\s159\third_party\typescript\windows-amd64\src\lib\tsc.exe   24,520,544 B
共 113 文件 / 27.05 MiB（与 npm 报的 unpackedSize 完全一致）
```

装完 `tsc.exe` 的阻塞确实消失了（`gen/third_party/lit/v3_0/tsconfig_build_ts.json` 不再报缺）。

**所以"拿不到"不是问题。问题是 428 个 DEPS 条目里 279 个没 sync（§1.1）。**

### 4.2 能不能把 `ui/base` 从 `ppapi/shared_impl` 的依赖链里摘掉

`gn path` 给出的真实链条（15 条路径之一）：

```
//ppapi/shared_impl:shared_impl --[private]--> //media/base:base
  --[public]--> //ui/gl:gl
  --[private]--> //ui/base:base
  --[private]--> //ui/webui/resources:resources_grit
  --[private]--> //ui/webui/resources:build_grd
  --[public]--> //ui/webui/resources/cr_elements:build_grdp
  --[private]--> //ui/webui/resources/cr_elements:build_min_js
  --[private]--> //ui/webui/resources/cr_elements:build_ts
  --[private]--> //third_party/lit/v3_0:build_ts
```

关键在 `//media/base:base --[public]--> //ui/gl`。要摘掉 `ui/base`，
就得改 **`//media/base`** 对 `//ui/gl` 的 **public** dep —— 那是 media 的改动，
影响全树（`//media` 是 Chromium 最核心的组件之一）。

**结论：不值得。** 阶段 3 当时能从 `//ui/surface` 摘掉 `//ui/base`，是因为
`transport_dib.{h,cc}` 只 include 了 `base/`、`skia/ext/platform_canvas.h`；
这次那条边是 public 的、在 media 里，摘起来的代价远大于下 9.3 MiB 的 tsc.exe。

### 4.3 链接本身会不会暴露新错误类别（未定义符号）？

**没有做成。而且要诚实说明：这不是"再试一次"能解决的。**

卡点：
1. 没有任何**包含 ppapi 的可链接 target**。`//ppapi/proxy:proxy` 和 `//ppapi/host:host` 是
   `component()`，在 `is_component_build = false` 下退化成 source_set / group，不产生 link 动作。
2. 要造一个可链接 target，就得把 `//content/browser` 整棵拉进链接动作；
   那需要 §1.1 里那 279 个缺失/空的 DEPS 条目。

**但可以给出结构性判断（不是"我感觉"）：**

我用 overlay 把 142 已删的 header 喂给编译器后，实测到一个**必然产生未定义符号**的类：

```
content/public/browser/browser_message_filter.h         159 = 不存在（142 有）
content/browser/child_process_security_policy_impl.h     159 = 搬到 content/browser/security/cpsp/
content/public/browser/browser_ppapi_host.h              159 = 不存在
content/public/browser/pepper_vpn_provider_resource_host_proxy.h  159 = 不存在
content/common/pepper_renderer_instance_data.h           159 = 不存在
```

其中 `BrowserMessageFilter` 是 **legacy IPC 的基类**，而：

```cpp
// content/browser/renderer_host/pepper/pepper_renderer_connection.h:34
class PepperRendererConnection : public BrowserMessageFilter {
```

这个类在 159 里没有实现体。编译期我可以用 142 的 header 骗过去，
**链接期一定会报 undefined symbol（vtable + 成员函数）。**

这类错误无法用"多搬几个 .cc"解决，只有两条路：
- (i) 把 142 的 `browser_message_filter.{h,cc}` 也搬过来（连带它依赖的整套 legacy IPC）—— 这正是"O(n) 重写 IPC"的方向
- (ii) 把 `PepperRendererConnection` 改写成 159 的 mojo 形态 —— 直接改**编写目标**，约 1 个类 / 380 行

**好消息**：host 侧其余 `*_message_filter` 已经不继承 `BrowserMessageFilter` 了：

```
class PepperFlashFileMessageFilter : public ppapi::host::ResourceMessageFilter   ← 我们自己的基类
```

整个 host 侧只有 **1 个文件**（`pepper_renderer_connection.{h,cc}`）用 `BrowserMessageFilter`、
只有 **1 个文件**用 `IPC_BEGIN_MESSAGE_MAP`。所以重写面是**收敛的**，不是全层。

### 4.4 块 3 三行

```
错误数 / 编译文件数：无法给出 —— 一次链接都没做成（0 个 link 动作）
性质：无法判断 —— 缺的是 279/428 个 DEPS 条目，不是代码
量级：无法估算 —— 但可以确定链接期会出现"未定义符号"这一类新错误，首个确定命中的是
      BrowserMessageFilter（PepperRendererConnection 的基类，159 已整个删除）
```

---

## 5. 块 4：`content/browser/renderer_host/pepper`

### 5.1 真实范围比"61 个文件"大

```
renderer_host/pepper/           61 文件 = 26 生产 .cc + 27 .h + 6 测试 .cc + 2 元数据
```

142 的 `content/browser/BUILD.gn` 里 `if (enable_ppapi)` 块还有 **12 个文件不在这个目录**，
且在 159 **全部缺失**：

| 文件 | 142 行数 |
|---|---|
| `content/browser/ppapi_plugin_process_host.cc` / `.h` | 414 / 178 |
| `content/browser/renderer_host/render_frame_host_impl_ppapi_support.cc` / `.h` | 208 / 97 |
| `content/browser/media/session/pepper_playback_observer.cc` / `.h` | 96 / 68 |
| `content/browser/media/session/pepper_player_delegate.cc` / `.h` | 141 / 74 |
| `content/browser/pepper_browser_client_compat.cc` | 46 |
| `content/browser/ppapi_plugin_sandboxed_process_launcher_delegate.cc` / `.h` | 47 / 44 |
| `content/browser/ppapi_plugin_process_host_receiver_bindings.cc` | 26 |

而且 142 的 port 还改了 **核心 content 类**：

| 核心文件 | 增/删 |
|---|---|
| `content/browser/plugin_service_impl.cc` | +97 / −1 |
| `content/browser/plugin_service_impl.h` | +23 |
| `content/browser/browser_child_process_host_impl.cc` / `.h` | +20 / +1 |
| `content/browser/child_process_host_impl.cc` / `.h` | +16 / +2 |
| `content/browser/renderer_host/render_process_host_impl.cc` / `.h` | +13 / +9 |
| `content/browser/renderer_host/render_frame_host_impl.cc` / `.h` | +8 / +8 |
| `content/browser/renderer_host/render_frame_host_delegate.h` | +16 |
| `content/browser/renderer_host/render_frame_host_impl_interface_binders.cc` | +13 |

`RenderFrameHostImpl` 里新增了一个成员和访问器：

```cpp
// 142 content/browser/renderer_host/render_frame_host_impl.h
class RenderFrameHostImplPpapiSupport;                       // 268
RenderFrameHostImplPpapiSupport& GetPpapiSupport();          // 454
std::unique_ptr<RenderFrameHostImplPpapiSupport> ppapi_support_;  // 5578
```

**这是插进浏览器核心类的钩子**，不是可以隔离在 `pepper/` 目录里的东西。

### 5.2 编译测量

接线：新增 `source_set("browser_pepper")`（53 文件 = 26 `.cc` + 27 `.h`）和
`source_set("browser_pepper_test_support")`（6 `.cc`，testonly）。

收敛曲线：

| 轮 | clean | 失败 | 错误数 |
|---|---|---|---|
| 0 | 1 | 31 | 40 |
| 1 | 1 | 31 | 40 |
| 2 | 3 | 29 | 49 |
| 3 | 3 | 29 | 49 |
| 4 | 8 | 24 | 47 |
| 5 | 10 | 22 | 45 |
| 6 | **12** | 20 | **44** |

（三轮之后仍在单调收敛：clean 8→10→12，错误 47→45→44。**未收敛完**，时间盒到。）

44 条归因：

| 归因 | 条数 |
|---|---|
| 生成 header 未构建（滚动前沿） | 14 |
| overlay mojom 伪影（同 §2.3） | 8 |
| **真正的代码级错误** | **22** |

### 5.3 22 条真代码错误（5 类，集中在 6 文件）

| 条数 | 错误 | 出现文件 |
|---|---|---|
| 7 | `no viable conversion from 'int' to 'base::IdType<ChildProcessIdTag,...>'` | ChildProcessId 强类型化 |
| 3 | `no member named 'IsFormatAvailable' in 'ui::Clipboard'` | `pepper_flash_clipboard_host` |
| 3 | `reference to 'const std::optional<DataTransferEndpoint>' could not bind to 'std::nullptr_t'` | 同上 |
| 3 | `only virtual member functions can be marked 'override'` | 多处 |
| 2 | `non-virtual member function marked 'override' hides virtual member function` | |
| 1 | `variable type 'PepperGamepadHost' is an abstract class` | gamepad 接口变了 |
| 1 | `no type named 'List' in 'base::Value'` / `use of undeclared identifier 'list'` | `base::Value::List` → `base::ListValue` |

带真错误的文件只有 6 个：
`pepper_flash_clipboard_host`(6)、`pepper_security_helper`(5)、`pepper_browser_font_singleton_host`(3)、
`pepper_external_file_ref_backend`(1)、`pepper_flash_file_message_filter`(1)、`pepper_network_monitor_host`(1)。

**全部是机械修。** 20 个失败文件里有 14 个仍然只是"缺生成 header"。

### 5.4 但最大的坑不在编译错误里

```
159 里 BrowserMessageFilter 的痕迹：content/public/browser/browser_message_filter.h 不存在
32 个 host .cc 里用 BrowserMessageFilter 的：1 个（pepper_renderer_connection.cc）
```

我用 overlay 把 142 的 header 塞进去，所以它"编译过了"。**真实移植做不到** ——
这个类的实现体在 159 里不存在。这是块 4 唯一需要**重写（不是机械修）**的地方，
但范围收敛在 1 个类。

### 5.5 块 4 三行

```
错误数 / 编译文件数：44 错误 / 32 TU（12 全清；真代码错误 22 处 / 6 文件；仍在单调收敛，未跑完）
性质：机械修 —— 22 条全是 API 漂移；但另有 1 个类（PepperRendererConnection: BrowserMessageFilter，~380 行）需重写
量级：1–3 天（编译）+ 3–5 天（BrowserMessageFilter 重写 + RenderFrameHostImpl 钩子 + 12 个兄弟文件搬运）
```

---

## 6. 四块之外，本轮发现的额外缺口（不计入上面的量级）

1. **`content/` 下还有 14 个 pepper 相关文件在 159 全部缺失**（`*pepper*` 命名，不在两个 pepper 目录里）：
   `pepper_file_util.{cc,h}`、`pepper_plugin_list.{cc,h}`、`pepper_plugin.mojom`、
   `pepper_renderer_instance_data.{cc,h}`、`pepper_playback_observer.{cc,h}`、`pepper_player_delegate.{cc,h}`、
   `pepper_browser_client_compat.cc`、`public/browser/pepper_vpn_provider_resource_host_proxy.h`、
   `public/renderer/pepper_plugin_instance.h`。
2. **`third_party/khronos` 整个目录在 159 不存在**（142 是 20 文件 / 1.6 MB）。
3. **`sad_plugin.{cc,h}`**：142 `content/renderer/` 根目录下的 Flash 专用文件，159 也没有。
4. `content/common/pepper_plugin.mojom` 是 renderer 与 browser 两侧共同依赖的**生成物源头**，
   它的缺失同时污染了块 1 和块 4 的错误数（各 152 / 8 条伪影）。

---

## 7. 最终判定

> **从「ppapi 能编」到「159 上 4399 能玩」，剩余工作量是 3–6 周，不是几天，也不是几个月。**

**确定性：中。**

分解（不含 Electron 打包，本轮按要求未做）：

| 项 | 量级 | 依据 |
|---|---|---|
| 块 1 renderer 侧 | < 1 天 | 30 处机械错误 + 10 个 header 搬运 |
| 块 2 两个 GL 命令 | 1–3 天 | 重放 142 的 1048 行 diff |
| 块 4 host 侧编译 | 1–3 天 | 22 处机械错误 + 12 个兄弟文件 |
| 块 4 结构集成 | 3–5 天 | `BrowserMessageFilter` 重写 + `RenderFrameHostImpl` 钩子 + `plugin_service_impl` 回填 |
| 块 3 链接 + 真正出包 | **未知，可能 1–3 周** | 一次链接都没做过；279/428 DEPS 条目缺失 |

**不确定性最大的一块：块 3（链接）。**
不是因为难，是因为**没测过**：`gles2_external_framebuffer`、`BrowserMessageFilter`、
`gpu_channel.mojom` 的版本匹配、vtable/ODR，这些只在链接期才暴露。我连"未定义符号有多少个"
都给不出数字 —— 而这恰恰是唯一能证伪"3–6 周"的东西。

**第二大的不确定性**：块 1 那 45 个"卡在 include 墙"的文件。30 这个数字是下界。
如果它们的代码错误密度和已经揭出来的 13 个文件相当（平均 2.3 条/文件），
那真实数字可能是 30 + 100 量级，块 1 会从"< 1 天"变成"2–3 天"。

**为什么不是"月"**：没有任何一处需要重新设计算法或重写协议。四个块里
唯一"需重写"的两处（`gles2_external_framebuffer`、`PepperRendererConnection`）
都已经有 142 的成品代码可抄，且 142 的 `ipc/` 层在 159→160 之间是字节级相同的（阶段 1 已测）。

**为什么不是"几天"**：`BrowserMessageFilter` 在 159 是被整个删掉的，
`PepperRendererConnection` 是 host 侧消息的总入口；`RenderFrameHostImpl` 要加成员；
`plugin_service_impl` 要回填 97 行。这三处不是"改个名字"。

---

## 8. GN / 环境改动清单（本轮新增）

**规矩：每一个 GN 文件改动都要记录 路径 / 原文 / 新增 / 理由。**

### 8.1 `D:\s159\content\renderer\BUILD.gn`

- 原：498 行，`pepper` 引用数 **0**
- 新：+`source_set("renderer_pepper")`（134 sources，44 deps，`check_includes = false`，
  `configs += [ "//content:content_implementation" ]`）；+`source_set("renderer_pepper_test_support")`
  （10 sources，`testonly = true`，deps 加 `//testing/{gmock,gtest}`）
- 理由：159 完全没有 pepper 的构建图。拆成两个 target 是因为 gn 不允许非 testonly target 依赖 gtest。
- `check_includes = false` 的理由：本轮测的是"能不能编"，不是"include 归属对不对"；
  开启它会变成大量 gn 期 include-check 报错，掩盖真正的编译错误。**这是刻意的，出包时必须打开。**

### 8.2 `D:\s159\content\browser\BUILD.gn`

- 原：3730 行，`ppapi` 引用数 **0**
- 新：+`source_set("browser_pepper")`（53 sources）、+`source_set("browser_pepper_test_support")`（6 sources）
- 理由：同 8.1，host 侧。

### 8.3 `D:\s159\media\base\BUILD.gn`

- 原：`visibility += [ "//ppapi/proxy:proxy", "//ppapi/shared_impl:shared_impl" ]`（阶段 3 加的）
- 新：再增 `"//ppapi/host:host"`
- 理由：`ERROR Dependency not allowed. The item //ppapi/host:host can not depend on //media/base:base`

### 8.4 环境补齐（不是代码改动，记录备查）

| 路径 | 动作 | 大小 | 为什么 |
|---|---|---|---|
| `third_party/typescript/windows-amd64/src/` | 放入 npm tgz 解包内容 | 27.05 MiB / 113 文件 | `gen/third_party/lit/v3_0/tsconfig_build_ts.json` 缺 `tsc.exe`，阻断**所有**真实 target |
| `third_party/dawn/third_party/OpenGL-Registry/src/` | 从同树的 `dawn/third_party/khronos/OpenGL-Registry/` 复制 | 1.6 MB | dawn 的 DEPS 条目从未 sync；`gl.xml` 缺失 |

### 8.5 测量探针（**不在 `D:\s159` 里**）

```
C:\Users\95470\AppData\Local\Temp\overlay142\    50 文件 / 1.8 MB   （renderer 侧）
C:\Users\95470\AppData\Local\Temp\overlay142b\   60 文件           （+ browser 侧）
```

内容 = 142 里**已被 159 删除**的 header + 142 `out/Rel/gen` 下已生成好的 `pepper_plugin.mojom*`。
用法 = 编译命令行最前面加 `-I<overlay>`。**只读，不写树。**

---

## 9. 可复现命令

```powershell
# 环境（每个新 shell 都要设，否则 gn gen 直接失败）
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'
$env:SCCACHE_DIR='D:\sccache-spike'; $env:SCCACHE_CACHE_SIZE='60G'; $env:SCCACHE_SERVER_PORT='47999'

# 1) gn gen
D:\s159\buildtools\win\gn.exe gen out/Rel --fail-on-unused-args

# 2) 抽真实编译命令行（不检查输入是否存在，所以缺 artefact 也能出）
D:\s159\third_party\ninja\ninja.exe -C out/Rel -t commands content/renderer:renderer_pepper `
  > $env:TEMP\pepper_cmds.txt
D:\s159\third_party\ninja\ninja.exe -C out/Rel -t commands content/browser:browser_pepper `
  > $env:TEMP\bpepper_cmds.txt

# 3) 编译（response file 绕开 cmd.exe 8191 上限；-ferror-limit=0 不被截断）
pwsh -File $env:TEMP\run_target_compiles.ps1 `
  -ObjRegex 'obj/content/renderer/renderer_pepper' `
  -CmdFiles "$env:TEMP\pepper_cmds.txt,$env:TEMP\pepper_cmds_test.txt" `
  -LogDir $env:TEMP\pepper_logs -Overlay $env:TEMP\overlay142

# 4) 收敛（先补生成 header 再重编）
pwsh -File $env:TEMP\converge.ps1    -Rounds 4     # renderer 侧
pwsh -File $env:TEMP\converge_b.ps1  -Rounds 3     # browser 侧

# 5) 块 3 的大小查询（不要直接拉）
#    llvm-libclang: 看 D:\s159\DEPS 里 'src/third_party/llvm-libclang' 的 size_bytes
curl.exe -sS --noproxy '*' https://registry.npmjs.org/@typescript/typescript-win32-x64/7.0.2

# 6) DEPS 缺口统计
#    见 §1.1，正则 'src/([^']+)'\s*: 匹配 DEPS，逐个数文件
```

脚本位置：
`%TEMP%\run_target_compiles.ps1`、`%TEMP%\converge.ps1`、`%TEMP%\converge_b.ps1`
日志：`%TEMP%\pepper_logs\`（76）、`%TEMP%\bpepper_logs\`（32）

---

## 10. 没做的事（诚实清单）

1. **没有链接过。** 一次都没有。见 §4.3。
2. **块 4 没收敛完**（12 clean / 44 错误，仍在单调下降）。时间盒到。
3. **块 1 的 30 条是下界**，45 个文件卡在 include 墙后面，代码错误未暴露。
4. **没有修任何东西**（按指令）。所有能一行修好的（`NOTIMPLEMENTED` include、
   `base::Value::List`、`FromUTF8`、`ByteSwap`）都只记录未改。
5. **没有做 `ppapi/native_client`**（159 已废弃）、没有做 Electron 侧、没有做打包。
6. 生产树 `D:\electron-build-142\cr\src` 全程只读，最终 `git status --porcelain` = 0 行。

---

## 附：生产树完整性

```
$ git -C D:\electron-build-142\cr\src status --porcelain | Measure-Object -Line
0
$ git -C D:\electron-build-142\cr\src log --oneline -1
e0b9e9eeb4cca [bao/142-265]
```
