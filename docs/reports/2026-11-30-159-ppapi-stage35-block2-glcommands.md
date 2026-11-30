# 阶段 3.5 块 2：重放 `3d64140decd5f` 的 gpu/ 部分（23 文件 / +1048 / −2）

日期：2026-11-30
提交：`3d64140decd5f port(142): re-apply the PPAPI Flash revival on Chromium 142.0.7444.265 / Electron 39.8.10`
目标：不只补完块 2，而是**给一次真实的升级取样**——记时、记卡点、判断「能不能走正路」。
生产树 `D:\electron-build-142\cr\src` 全程只读。

---

## 0. 三句话结论

1. **重放完成**：23 个文件全部落地，编译验证 **11 个 TU / 3 全清 / 0 处代码错误**（其余 8 个卡在 dawn 与一个 viz mojom，与移植无关）。
2. **「正路」是可行的，而且比 142 的做法更好**——两个命令都能变成 `build_gles2_cmd_buffer.py` 的表项，**重新生成不会丢**。这是本轮最有价值的结论。
3. **但正路只覆盖 2 个命令中的 1 个半**：`SwapBuffers` 完全可以表驱动；`EnableFeatureCHROMIUM` 因为用到 159 生成器里已经过时的 `result:` 模板，客户端实现必须手写。

---

## 1. 逐文件重放记录

### 1.1 `git apply` 的实际成功率

```
$ git -C D:\s159 apply --check <单个文件的 diff>     # 逐文件试
APPLY OK   = 2
  gpu/command_buffer/service/gles2_external_framebuffer.cc   ← 纯新增
  gpu/command_buffer/service/gles2_external_framebuffer.h    ← 纯新增
APPLY FAIL = 21
```

**修改类文件 0/21 能用 `git apply` 落地。** 两个成功的是纯新增文件，
因为它们没有上下文可比对——这正是「能 apply」与「不能 apply」的分界线。

142 和 159 的命令号已经**完全不对应**：

| 命令号 | 142 | 159 |
|---|---|---|
| 517 | `GetProgramResourceLocation` | `CopySubTextureCHROMIUM` |
| 593 | `PolygonOffsetClampEXT` | 不存在（159 只到 576） |
| 594 | `SwapBuffers` | — |

命令表整体重排过，所以任何按行号/上下文套用的补丁都会失败。

### 1.2 逐文件表

「耗时」是按阶段实测的墙钟时间，脚本批量处理的阶段按文件数摊分。

| # | 文件 | 142 的改动 | 159 上的结果 | 耗时 | 卡点 |
|---|---|---|---|---|---|
| 1 | `gles2_external_framebuffer.cc` | +633（新文件） | **direct apply** | <10 s | 无（纯新增） |
| 2 | `gles2_external_framebuffer.h` | +96（新文件） | **direct apply** | <10 s | 无 |
| 3 | `gles2_cmd_ids_autogen.h` | +2/−1 | **generated** | <10 s | 142 是手改，本轮由生成器产出 |
| 4 | `gles2_cmd_format_autogen.h` | +46 | **generated** | <10 s | 142 手改；本轮生成器产出 94 行（含 EnableFeatureCHROMIUM） |
| 5 | `gles2_cmd_helper_autogen.h` | +7 | **generated** | <10 s | 同上 |
| 6 | `gles2_implementation.h` | +6 | **不再需要** | — | 声明由 `gles2_implementation_autogen.h` 生成 |
| 7 | `gles2_implementation.cc` | +8 | **rewrite（手工）** | ~4 min | 见 §3.3：`result:` 模板过时 |
| 8 | `gles2_cmd_decoder.h` | +9 | manual merge | ~1 min | 直接命中 |
| 9 | `gles2_cmd_decoder.cc` | +27 | **manual merge + 语义降级** | ~3 min | `set_allow_*` 两个旋钮在 159 已删 |
| 10 | `gles2_cmd_decoder_autogen.h` | +14 | manual（保留手写） | ~1 min | 生成器**不产出** `Handle*` |
| 11 | `gles2_cmd_decoder_mock.h` | +6 | manual merge | <10 s | 直接命中 |
| 12 | `gles2_cmd_decoder_passthrough.h` | +11 | manual merge | <10 s | 直接命中 |
| 13 | `gles2_cmd_decoder_passthrough.cc` | +62/−1 | **部分失效** | ~2 min | 锚点 `OnGpuSwitched()` 在 159 被删；`IsEmulatedFramebufferBound` 的改法仍适用 |
| 14 | `gles2_cmd_decoder_passthrough_doers.cc` | +12 | manual merge | <10 s | 直接命中 |
| 15 | `gles2_cmd_decoder_passthrough_handlers_autogen.cc` | +15 | manual（保留手写） | ~1 min | 生成器**不产出** `Handle*` |
| 16 | `service/BUILD.gn` | +2 | manual merge | <10 s | 直接命中 |
| 17 | `gpu_channel.mojom` | +26 | manual merge | ~1 min | `Mailbox` 已在 159 的 import 里 |
| 18 | `command_buffer_proxy_impl.h` | +8 | manual merge | <10 s | 直接命中 |
| 19 | `command_buffer_proxy_impl.cc` | +24 | manual merge | ~1 min | 直接命中 |
| 20 | `command_buffer_stub.h` | +8 | manual merge | <10 s | 直接命中 |
| 21 | `command_buffer_stub.cc` | +9 | manual merge | <10 s | 直接命中 |
| 22 | `gles2_command_buffer_stub.h` | +5 | manual merge | <10 s | 直接命中 |
| 23 | `gles2_command_buffer_stub.cc` | +12 | **manual merge（换锚点）** | ~1 min | `OnGpuSwitched()` 被删，改插到 `CreateGpuFenceFromHandle` 前 |

**统计**：direct apply 2 / generated 3 / 不再需要 1 / manual merge 15 / rewrite 2（其中 1 个是语义降级）。

**额外多出 12 个文件**：走正路后，生成器会连带改 12 个 142 没碰过的文件
（`gles2_interface_autogen.h`、`gles2_implementation_autogen.h`、
`gles2_implementation_impl_autogen.h`、`gles2_interface_stub{,_impl}_autogen.h`、
`gles2_trace_implementation{,_impl}_autogen.h`、`gles2_c_lib_autogen.h`、
`gles2_cmd_format_test_autogen.h`、`gl2chromium_autogen.h`，加两个生成器输入文件）。

最终 diff：**32 个修改文件 + 2 个新文件 / +485 −3（其中 38 行是阶段 3 的 `gpu/ipc/common/BUILD.gn`）+ 新增文件 729 行 ≈ 1176 行**。
比 142 的 1048 行**多**，因为正路覆盖面更大——但换来的是「重新生成不丢」。

---

## 2. 「能不能走正路」——本轮最重要的判定

### 2.1 先看 142 是怎么做的

```
$ git show --numstat 3d64140decd5f -- gpu/command_buffer/build_gles2_cmd_buffer.py \
                                        gpu/command_buffer/build_cmd_buffer_lib.py
(空)
$ git -C D:\electron-build-142\cr\src show --numstat --format='' 3d64140decd5f | grep functions.txt
(空)
```

**142 的 port 一行都没动生成器，也没动 `gles2_cmd_buffer_functions.txt`。**
它直接手改了生成出来的 autogen 文件（`OP(SwapBuffers)` 那行连缩进都是 4 空格，和邻行不一致，
就是这个事实的指纹）：

```diff
-  OP(PolygonOffsetClampEXT)                                    /* 593 */
+  OP(PolygonOffsetClampEXT)                                    /* 593 */ \
+    OP(SwapBuffers)                                              /* 594 */
```

**后果：谁重跑一次 `build_gles2_cmd_buffer.py`，`SwapBuffers` 就没了。**

### 2.2 159 的生成器能不能表达这两个命令

我在一个**只读的 lab 目录**（用 junction 骗过脚本里 `assert script_dir.endswith("src/gpu/command_buffer")`
这条路径断言）里做了三组实验：

| 实验 | 结果 |
|---|---|
| 用**未改动**的 159 生成器跑一遍 | 30 个文件，命令表 **321 条，与 159 已签入的逐条一致**（唯一差异是末行的行尾 `\` 和 clang-format 折行） → **生成器是忠实的** |
| 把两行加在 `.txt` **开头** | 生成成功，但 `SwapBuffers` 拿到 **256**，后面 321 条全部 +2 → **全表重编号** |
| 把两行加在 `.txt` **末尾** | `SwapBuffers /* 577 */`、`EnableFeatureCHROMIUM /* 578 */`，**321 条既有命令一条都没有变号** |

所以关键机理是：**命令号按 `gles2_cmd_buffer_functions.txt` 的文件顺序分配**，
加在末尾才安全。142 当年也是追加（594 = 当时的最大号 +1），只是它改了生成物而没改源头。

### 2.3 生成器实际产出了什么

把两行加进 `.txt`、两条 `_FUNCTION_INFO` 表项之后，生成器产出与 142 手写版本**语义等价**的代码：

```cpp
// 生成器产出 —— 与 142 手写的 static_assert 完全相同
struct SwapBuffers {
  static const cmd::ArgFlags kArgFlags = cmd::kFixed;
  static const uint8_t cmd_flags = CMD_FLAG_SET_TRACE_LEVEL(3);
  void Init(GLuint64 _swap_id, GLbitfield _flags) {
    GLES2Util::MapUint64ToTwoUint32(static_cast<uint64_t>(_swap_id), &swap_id_0, &swap_id_1);
  }
  gpu::CommandHeader header; uint32_t swap_id_0; uint32_t swap_id_1; uint32_t flags;
};
static_assert(sizeof(SwapBuffers) == 16, ...);
```

而且顺带补上了 142 没有的东西：`GLES2Interface` 的纯虚函数、`GLES2InterfaceStub`/`GLES2TraceImplementation`
的空实现、C API 的 `glSwapBuffers`、`gl2chromium_autogen.h` 的宏映射、格式单测。一共 **12 个文件 / 185 行**，全部自动。

### 2.4 生成器**不**产出什么

| 东西 | 生成器 |
|---|---|
| ids / 格式结构 / client helper | ✅ |
| `GLES2Interface` + stub + trace + C API + gl2chromium | ✅ |
| 格式单测 | ✅ |
| **`HandleSwapBuffers`（validating decoder）** | ❌ 手写 |
| **`HandleSwapBuffers` / `HandleEnableFeatureCHROMIUM`（passthrough）** | ❌ 手写 |
| **`DoSwapBuffers` / `DoEnableFeatureCHROMIUM`** | ❌ 手写 |
| **`SetDefaultFramebufferSharedImage` 整条链** | ❌ 手写 |
| **`GLES2ExternalFramebuffer`（729 行）** | ❌ 手写 |

`type: Custom` 的命令，生成器只做客户端侧；服务端 handler 一律手写。
159 里没有 `HandleClientWaitSync`（在 passthrough 里手写）就是同一个道理。

### 2.5 判定

> **`SwapBuffers`：正路可行，而且是永久性的。** 
> 加 2 行 `.txt` + 1 条 `_FUNCTION_INFO` → 生成器产出 ids / 格式 / helper / interface / stub / trace / C API / 单测，
> **重新生成不会丢**。142 那种手改 autogen 的做法是不必要的技术债。
>
> **`EnableFeatureCHROMIUM`：正路只走了一半。**
> ids / 格式 / helper 都能生成，但客户端实现必须手写：159 生成器对带 `result:` 的命令
> 用的模板会生成 `helper_->EnableFeatureCHROMIUM(bucket_id, result_shm_id_, result_shm_offset_)`，
> 而 **`result_shm_id_` / `result_shm_offset_` 这两个成员在 159 已经不存在**
> （实测编译错误：`use of undeclared identifier 'result_shm_id_'`）。
> 加 `'impl_func': False` 可以让生成器只留声明、不生成坏掉的函数体，body 由手写补上。
>
> **更关键：`EnableFeatureCHROMIUM` 在 159 上是「永远无效」的。**
> 142 的 `HandleEnableFeatureCHROMIUM` 会去开关
> `buffer_manager()->set_allow_buffers_on_multiple_targets` 和 `set_allow_fixed_attribs`——
> 这两个旋钮在 159 里**共 0 处命中**（142 里 3 处 / 2 处）。所以这个命令即使在 159 上接通，
> 也没有可作用的语义。本轮把它实现成「收下请求、结果写 0、保持命令流同步」，
> **功能上是 no-op，是一个记录在案的开放项**。

---

## 3. 编译验证

### 3.1 方法

`gpu/command_buffer/service:gles2_sources`、`gpu/ipc/client:client`、`gpu/ipc/service:service`
都在 gn 图里，所以能照阶段 3 的办法抽出真实命令行（`ninja -t commands`）直接跑 clang-cl。

### 3.2 结果

```
files attempted  : 11
files clean      : 3
files with error : 8
total errors     : 8   → 全部是 "file not found"，0 处代码错误
```

| TU | 结果 |
|---|---|
| `gles2_implementation` | **CLEAN** |
| `gles2_interface_stub` | **CLEAN** |
| `gles2_trace_implementation` | **CLEAN** |
| `gles2_cmd_decoder` | `dawn/dawn_proc_table.h` 缺失 |
| `gles2_cmd_decoder_passthrough` | `dawn/webgpu.h` 缺失 |
| `gles2_cmd_decoder_passthrough_doers` | `dawn/dawn_proc_table.h` 缺失 |
| `gles2_cmd_decoder_passthrough_handlers_autogen` | `dawn/webgpu.h` 缺失 |
| `gles2_external_framebuffer` | `dawn/dawn_proc_table.h` 缺失 |
| `command_buffer_proxy_impl` | `services/viz/privileged/.../gpu_client_type.mojom.h` 缺失 |
| `command_buffer_stub` | 同上 |
| `gles2_command_buffer_stub` | 同上 |

**dawn 那 5 个是硬卡点**：`third_party/dawn/include` 只有 28 个文件，
缺 `dawn/dawn_proc_table.h` 与 `dawn/webgpu_cpp.h`——这两个是 dawn **生成**的
（`webgpu_cpp.h` 由 dawn 的 generator 从 `webgpu.h` 生成），而 dawn 的子仓库没 sync。
和阶段 3.5 块 3 是同一个根因。

### 3.3 另外做的头文件级验证

用一个只 include 的文件确认生成层的 `static_assert` 全部成立：

```cpp
#include "gpu/command_buffer/common/gles2_cmd_format.h"
static_assert(gpu::gles2::cmds::SwapBuffers::kCmdId == 577, "");
static_assert(gpu::gles2::cmds::EnableFeatureCHROMIUM::kCmdId == 578, "");
static_assert(sizeof(gpu::gles2::cmds::SwapBuffers) == 16, "");
static_assert(offsetof(gpu::gles2::cmds::SwapBuffers, flags) == 12, "");
```
→ `exit=0, errors=0`。

另外单独验证了 4 个头文件：`gles2_interface.h` ✓、`gles2_implementation.h` ✓、
`gles2_cmd_decoder.h` ✓（`SetDefaultFramebufferSharedImage` 这个新纯虚函数落位正确）、
`gles2_cmd_decoder_passthrough.h` ✗（缺 dawn）。

---

## 4. 计时

| 阶段 | 起 | 止 | 墙钟 | 内容 |
|---|---|---|---|---|
| A. 导出补丁 + 逐文件 apply 探测 | 12:57:56 | 12:59 | 2 min | 23 个 diff、`git apply` 逐文件判定 0/21 |
| B. **生成器实验**（lab + junction） | 12:59 | 13:05 | **6 min** | 基线复现、开头 vs 末尾插入、`impl_func` 语义 |
| C. 应用正路源码改动 | 13:05:52 | 13:06 | 1 min | `.txt` +2 行、`_FUNCTION_INFO` +2 条 |
| D. 生成层插入（13 文件 / 14 处） | 13:06 | 13:08 | 2 min | 用脚本按字面锚点插入，含手工重排成 clang-format 风格 |
| E. 解码器侧（8 文件 / 16 处） | 13:08 | 13:10:11 | 2 min | 含 1 处语义降级决策 |
| F. gpu/ipc 层（7 文件 / 8 处） | 13:10:11 | 13:10:51 | 1 min | 1 处换锚点 |
| G. 编译验证 + 修 bug | 13:11 | 13:22 | **11 min** | 11 个 TU、4 轮补生成 header、修 `result_shm_id_`、重生成幂等性验证 |
| **合计** | 12:57:56 | 13:22 | **24 min** | |

分类：**机械落盘 8 min（33%）· 需要理解 11 min（46%）· 编译等待与补生成 header 5 min（21%）**。
理解成本集中在 B 和 G 的两个问题上，见 §7。

### 4.1 重生成幂等性验证（正路的最终证据）

改完之后再用同一个生成器重跑一次：

```
total OP = 323
OP(PolygonOffsetClampEXT)   /* 576 */ \
OP(SwapBuffers)             /* 577 */ \
OP(EnableFeatureCHROMIUM)   /* 578 */ \
```

321 条既有命令的编号一个都没变，两个新命令稳定落在 577/578。
**这就是「正路」与「手改 autogen」的区别：重跑生成器不会丢，也不会全表重编号。**


---

## 5. 指示牌的例外与新增发现

1. **`EnableFeatureCHROMIUM` 是「无效恢复」**：159 删掉了它的两个作用目标
   （`set_allow_buffers_on_multiple_targets`、`set_allow_fixed_attribs`，159 中 0 命中）。
   本轮实现了线协议 + no-op 语义，**功能上没有恢复**。这是一条必须在报告里留痕的降级。
2. **`GLES2ExternalFramebuffer` 是上游代码，不是 Electron 私有代码**（Copyright 2022，
   注释写着「Only user of default emulated framebuffer is NaCL and hopefully will be deleted」）。
   它是**随 NaCl 一起被删的**，和 PPAPI 是同一批清理。因此 633 行的恢复不是「重写」，是「取回上游历史代码」。
3. **`Handle*` 一律不由生成器产出**——`type: Custom` 只有客户端侧被生成。
   这点在 142 和 159 上一致，不是版本差异。
4. **`result:` 模板在 159 是坏的**（引用已删成员）。这说明 159 里已经没有
   `result:` + 生成的 `impl_func` 的组合在用——所有这类命令都是手写 body。

---

## 6. 这个切片在「每次升级」里占多大比例

| 口径 | 数值 |
|---|---|
| 142 整个 port 提交 | **1866 文件 / 291,703 行** |
| 其中 gpu/ 切片（本轮） | **23 文件 / 1048 行** |
| 文件占比 | 23 / 1866 = **1.2 %** |
| 行数占比 | 1048 / 291,703 = **0.36 %** |
| 本轮实际改动（走正路后） | 34 文件 / ≈1176 行 |

**结论：GPU 协议切片只占整次移植的 1.2% 文件、0.36% 行，但它是风险密度最高的一块**
（命令号、wire format、两个 decoder、跨进程 mojom、以及 729 行上游回取代码全在这一块里）。

而它在本轮的实测成本是 **24 分钟**，其中真正需要「理解」的只有两处：
生成器的命令号分配机理（6 分钟）和 `result:` 模板过时（约 3 分钟）。

---

## 7. 最终回答

> **重放这 23 个文件 / 1048 行，实际花了 24 分钟（0.4 小时）。**
>
> **其中机械的约 8 分钟（33%），需要理解的约 11 分钟（46%），编译等待与补生成 header 约 5 分钟（21%）。**
> 理解全部集中在两个问题上：
> ①**命令号按 `gles2_cmd_buffer_functions.txt` 的物理顺序分配**——所以两行必须追加到文件末尾，
> 否则 321 条既有命令全部重编号（我在 lab 里两种都试了，加开头时 `SwapBuffers` 拿到 256、后面全 +2）；
> ②**159 生成器对 `result:` 命令的客户端模板引用了已删成员**（`result_shm_id_` / `result_shm_offset_`），
> 实测编译报错 `use of undeclared identifier`，所以这类命令的 body 必须手写（`impl_func: False` + 手写）。
> 这两个问题一旦答清，剩下 38 处落盘就是字面替换，8 分钟搞定。
>
> **如果每次大版本升级都要做一遍，这个切片代表的比例是：1.2% 的文件、0.36% 的行，
> 但它是整次移植里风险密度最高的一块。**
>
> 更重要的判断：**因为本轮把 142 的手改 autogen 换成了「改生成器 + 追加到函数列表末尾」的正路，
> 下一次大版本升级时，这 12 个生成文件（185 行）不再需要任何人工介入**——
> 只要 `gles2_cmd_buffer_functions.txt` 的两行和 `_FUNCTION_INFO` 的两条表项还在，
> 重跑生成器就会重新产出全部客户端侧代码（已实测幂等：321 条既有命令编号零变动），
> 只剩服务端 handler + `GLES2ExternalFramebuffer` 需要照顾。
> 这使得该切片从「每次都要重做 23 文件」降为「每次都要重做 ~10 文件」，
> 且**再也不会出现「谁重生成谁就把命令弄丢」的隐性炸弹**——这是 142 内核里一个真实存在的债。

---

## 8. 可复现命令

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'

# 0) 逐文件 apply 判定（结论：0/21 修改类文件可 apply）
git -C D:\electron-build-142\cr\src show --format='' 3d64140decd5f -- gpu/ > %TEMP%\port142_gpu.patch
git -C D:\s159 apply --check %TEMP%\port142_gpu.patch      # 全部失败

# 1) 生成器必须能从 'src/gpu/command_buffer' 路径运行（脚本自带的断言）
cmd /c mklink /J %TEMP%\genroot\src D:\s159
cd %TEMP%\genroot\src\gpu\command_buffer
python build_gles2_cmd_buffer.py --output-dir %TEMP%\genroot\out

# 2) 加两行到 gles2_cmd_buffer_functions.txt 的**末尾**，加两条 _FUNCTION_INFO，
#    再跑一遍 -> 命令号 577/578，321 条既有的不变

# 3) 编译验证（gpu 目标在 gn 图里，可用同一套抽取-直编方法）
ninja -C out/Rel -t commands gpu/command_buffer/service:gles2_sources > %TEMP%\gpu_cmds.txt
pwsh -File %TEMP%\run_target_compiles.ps1 -ObjRegex 'obj/gpu/(command_buffer|ipc)/' `
     -CmdFiles %TEMP%\gpu_sel_cmds.txt -LogDir %TEMP%\gpu_logs -RspDir %TEMP%\gpu_rsp
```

---

## 9. 没做的事

1. **没有链接**（dawn 缺失，同块 3）。
2. **5 个 TU 没编过**：`gles2_cmd_decoder`、`_passthrough`、`_passthrough_doers`、
   `_passthrough_handlers_autogen`、`gles2_external_framebuffer` —— 全部卡在 dawn。
   这 5 个恰好是**改动最大、风险最高**的文件。
3. **`EnableFeatureCHROMIUM` 功能未恢复**（只能做到线协议 + no-op）。
4. **`ppapi/proxy/ppapi_command_buffer_proxy.{cc,h}`（+455 行）没重放**——
   它在 ppapi 侧，阶段 3 已把 142 的 ppapi/ 整体复制过来，但当时 `SwapBuffers` 是被注释掉的；
   本轮改完 gpu 侧后，ppapi 侧那两处 TODO（`ppb_graphics_3d_proxy.cc` 的 `SwapBuffers`、
   `ppb_opengles2_shared.cc` 的 `EnableFeatureCHROMIUM`）可以解开，但**本轮没做**。
5. 生产树 `D:\electron-build-142\cr\src` 全程只读。
