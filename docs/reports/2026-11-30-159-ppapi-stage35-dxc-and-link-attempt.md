# 阶段 3.5 (a)：DXC 本地镜像 + 尝试真正链接

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮**没有联网、没有下载、没有 gclient sync**。

---

## 0. 一句话结论

> **链接没有跑起来。** 构建走到了 **1191/1191，LINK 是最后一条边**，但它被
> **21 个纯环境失败**堵住（node_modules 不全 + rc.exe 解析 + tint 生成器），
> 与移植无关。所以「未定义符号有多少个」这个问题，这一轮**仍然没有数字**。
>
> **但构建阶段本身给出了很硬的产出**：它在我自己阶段 3 恢复的 `ipc/` 层里
> 抓出并修掉了 **5 处缺陷**，全部是「编译绿、构建才炸」的类型。
> 这恰好重复验证了块 3 的判断：真正的成本在「把东西编起来」，不在「改个名字」。

---

## 1. DXC：从本地镜像补齐（目标 1 完成）

### 1.1 你的前提需要一处修正

你说镜像里的 pin 是 `2b58d6d865832f7146d6e22e2106e562458bbd0a`。两个 pin 都在镜像里，
但 **dawn 的 DEPS 和 `README.chromium` 要的是另一个**：

```
$ grep -A1 'third_party/directx-shader-compiler/src' D:\s159\third_party\dawn\DEPS
  'third_party/directx-shader-compiler/src': {
    'url': '...DirectXShaderCompiler@2630a1873de4f41354b4449f6861957a838265f4',

$ grep Revision D:\s159\third_party\dawn\third_party\directx-shader-compiler\README.chromium
Revision: 2630a1873de4f41354b4449f6861957a838265f4
```

我用了 DEPS 指的那个（`2630a187…`）。

### 1.2 检出

```
$ git clone --shared --no-checkout D:\git_cache\...directxshadercompiler .../src
$ git -C ... checkout --detach 2630a1873de4f41354b4449f6861957a838265f4
HEAD is now at 2630a1873 Update version to 1.10.2611 (#9100)

exit=0   elapsed=10.7s   18,479 files / 127 MB
hctgen.py = True    ← src/utils/hct/hctgen.py
```

**零联网。** 之前 `src/` 是**完全空的**（0 文件），所以这是真缺口，不是我的误判。

### 1.3 效果：从「缺文件」到「8425 条边」

| | 之前 | 之后 |
|---|---|---|
| `ninja -n gpu/command_buffer/service:service` | `error: missing hctgen.py` | **exit=0，8,425 条边，0 缺文件** |

这一条本身就是目标 1 的答案：**dawn 的三级子仓库只要本地有 git 镜像，补起来是 11 秒的事。**

---

## 2. 构建：走到了哪一步

```
Run 1  (spike_link:link_probe_gpu)  4337/5511   22 失败  3006s
Run 2  (修 ipc 后)                  1191 条边的 dry-run：LINK 是第 1191 条
Run 3  (修 bytemuck/tsc/ipc 后)        33/1203   21 失败  （全部环境）
```

最终态：**`ninja -n` 显示只剩 1191 条边，最后一条是 `LINK link_probe_gpu.exe`。**
也就是说：**只要那 21 条边能过，链接就会跑。** 它们过不了。

---

## 3. 构建阶段抓到的 5 处真缺陷（全部是我自己阶段的遗漏）

这几处**编译全绿、只有真构建才会炸**，全部在 `ipc/` 层。

| # | 问题 | 性质 | 修法 |
|---|---|---|---|
| 1 | `ipc/ipc_message.cc` 缺 `#include "base/trace_event/trace_log.h"` | **我阶段 3 漏写** | 补 include（142 有，我漏了） |
| 2 | `TraceLog::process_id()` 在 159 已删 | **159 真删** | 改用 `base::GetCurrentProcId()`，语义不变 |
| 3 | `ipc/ipc_channel.cc` 缺 `#include "ipc/ipc_message.h"` | **我阶段 3 漏写** | 补 include（`unique_ptr<Message>` 析构需要完整类型） |
| 4 | `ipc/ipc_channel_mojo.{h,cc}` **被我多恢复了** | **我阶段 3 判断错** | 删除这两个文件 |
| 5 | `Message::attachment_set()` 是 `protected` | 142 靠 `friend class ChannelMojo` 绕过，该类已不存在 | 加一个窄口径 public 访问器 |

第 4 条最值得记录：

```
$ git -C D:\s159 status --porcelain -- ipc/ipc_channel_mojo.h
?? ipc/ipc_channel_mojo.h            ← untracked = 我复制进来的

$ git -C D:\s159 show HEAD:ipc/ipc_channel.h | head -1
class COMPONENT_EXPORT(IPC) Channel final : public internal::MessagePipeReader::Delegate {
```

**159 把 `ChannelMojo` 折进了 `Channel` 本身**（`Channel` 变成 `final` 的 mojo-only 类）。
我按 142 的形状把它整类恢复回来，后果是：

```
ipc_channel_mojo.h(39,23): error: expected class name                  ← Channel 是 final
ipc_channel_mojo.h(40,7):  warning: base 'MessagePipeReader::Delegate' is inaccessible due to ambiguity
ipc_channel_mojo.h(54,12): error: no type named 'AssociatedInterfaceSupport' in 'IPC::Channel'
```

142 的 `ChannelMojo` 里只有两个函数还有用（`ReadFromMessageAttachmentSet` /
`WriteToMessageAttachmentSet`），我把它们**降级为 `ipc_message_pipe_reader.cc` 里的文件级静态函数**，
连同 `ipc_channel_mojo.{h,cc}` 一起删掉。修完 `LIB obj/ipc/ipc.lib` 成功产出。

### 顺带两处环境适配（不是移植）

| 问题 | 处理 |
|---|---|
| `bytemuck` 的 `nightly_portable_simd` 需要比 142 rustc 更新的 `SupportedLaneCount` | 在该 crate 的 BUILD.gn 里关掉该 feature（只影响 `core::simd` impl）；注释写明拿到匹配的 rust-toolchain（DEPS: Win tar.xz **427,769,668 B**）后必须还原 |
| `tsc.exe` 存在但执行失败 `TS2322: Type 'string \| TrustedHTML'` | 补上 3pp 的 `lib.dom.d.ts` 补丁（4 个 hunk，`patch.exe` 全部成功）——上次我只让它"存在"，没让它"能用" |

---

## 4. 链接为什么没跑：21 个失败全是环境

```
$ ninja -C out/Rel -n spike_link:link_probe_gpu | tail -1
[1191/1191] LINK link_probe_gpu.exe link_probe_gpu.exe.pdb
```

21 个失败逐条分类：

| 类别 | 数量 | 具体 | 根因 |
|---|---|---|---|
| `lint_css` | 15 | `gen/ui/webui/resources/*/lint_css_result.txt` | `third_party/node/node_modules/stylelint` **不存在** |
| `lit` bundle | 1 | `gen/third_party/lit/v3_0/bundled/lit.rollup.js` | node_modules 缺 rollup |
| `eslint` tsconfig | 1 | `gen/ui/webui/resources/tools/eslint/tsconfig_build_ts.json` | 同上（tsc 项目级失败） |
| tint 生成器 | 1 | `gen/src/tint/cmd/bench/enums_core_bench.cc` | tint generator |
| `RC` 资源 | 3 | `swiftshader/Vulkan.res`、`dxc/windows_version_resource.res`、`vulkan-loader/loader.res` | rc.exe 解析失败 |
| `RC` 资源 | 1 | `ui/resources/ui_unscaled_resources.res` | 同上（**这一条会阻塞链接**） |

### rc.exe 那条的确切原因（查清了）

`build/toolchain/win/tool_wrapper.py` 的 `ExecRcWrapper` 用**保存的 env block 整体替换**子进程环境：

```python
def ExecRcWrapper(self, arch, *args):
    env = self._GetEnv(arch)
    ...
    return subprocess.call(rcpy_args, env=env)
```

而 Windows 的 `CreateProcess` 在解析可执行文件时用的是**调用进程的 PATH，不是传入 env block 里的 PATH**。
隔离验证：

```python
env = 从 environment.x64 解析             # PATH 里确实有 Windows Kits\10\bin\10.0.26100.0\x64
subprocess.Popen(['rc.exe'], env=env)    # FAIL [WinError 2]
```
同一个 `rc.exe` 直接在本 shell（PATH 里手工加了 SDK bin）下跑 → 成功。

**结论：这不是我们的代码问题，是这套 env-block 机制在本机的 PATH 组合下失效。**
修它要动构建脚本（或改 `environment.x64` 之外的 PATH 传递），属于"改环境让它过"，
本轮按规矩**没有做**。

### node_modules

`third_party/node/node_modules` 目录**存在但不完整**（没有 `stylelint`、没有 rollup），
说明 `npm install`（gclient hook）从没跑过。**这一项必须联网，本轮禁止。**

---

## 5. 覆盖面：这一轮测了哪条线，没测哪条

| 线路 | 这一轮 | 说明 |
|---|---|---|
| GPU 侧（`gpu/command_buffer/service`：decoder / passthrough / external framebuffer / handlers / doers） | **编到了最后一步，链接被 env 挡住** | 1,191 条边里包含全部 gpu 对象与 20+ 个 `.lib`，LINK 是最后一条 |
| `ipc/` 层（我阶段 3 恢复的部分） | **真构建跑了，抓出 5 处缺陷并修完**，`ipc.lib` 产出成功 | 这是本轮最大的收获 |
| ppapi 侧（`ppapi/proxy`） | **没测** | 它拉 54 个 v8 target → 需要 `//third_party/llvm-libclang`（GCS，20.9 MiB），本轮禁止下载 |
| **host 侧**（`content/browser/renderer_host/pepper`，含 `PepperRendererConnection : BrowserMessageFilter`） | **没测**，这一轮和上一轮都没碰 | `BrowserMessageFilter` 在 159 整个类被删，这条线要单独测 |

所以那条"已知确定命中项"（`BrowserMessageFilter`）**不在本轮覆盖范围内**，
它无法被这一轮的链接验证。

---

## 6. 最终回答

> **Q: 链接这一环，跑到了哪一步？**
>
> **跑到了「LINK 是最后一条边、但它前面的 21 条环境边过不去」。**
> 具体位置：`1191/1191`，`LINK link_probe_gpu.exe` 已排上，从未执行。
> `ipc.lib` 成功归档；`gles2_sources` 与 20+ 依赖库的对象都已产出。
>
> **Q: 未定义符号有多少个？其中多少「我们漏写」、多少「159 真删」？**
>
> **未定义符号：0 个被测到——因为链接根本没运行。** 这个数字这一轮拿不到。
>
> 但构建阶段给出了同类问题的实测分布（这是在「链接前」暴露的，不是链接期）：
>
> | 分类 | 数量 | 明细 |
> |---|---|---|
> | **A. 我们漏写 / 判断错** | **5** | 漏 include ×2、`ChannelMojo` 整类多恢复 ×1、`attachment_set` 访问级别 ×1、`TraceLog::process_id` 适配 ×1 |
> | **B. 159 真删的 API** | **0**（在本轮覆盖的这条线内） | `BrowserMessageFilter` 那条在 host 侧，不在覆盖范围 |
> | **C. 环境 / 产物缺失** | **21** | node_modules 17、rc.exe 4、tint 1 |
>
> **Q: 这个结果把「3–6 周」变成多少？**
>
> **不变，3–6 周。** 但这一轮把它的**构成**钉得更实了：
>
> - 这 5 处缺陷全部是**小的、机械的**（补 include、删多余文件、加访问器）。没有一处需要重写。
> - 它们的共同形态是：**代价不在"改"，在"发现"** —— 每一处都只有把真正的构建跑起来才会暴露，
>   而真正构建的启动成本（DXC、node_modules、rust toolchain、llvm-libclang）比修它们贵几个数量级。
> - 这恰好是"每个大版本一次考古"的定量写照：**O(1) 的修改量 + O(n) 的环境搭建量**。
>
> 对估计的**具体影响**：
> - 「块 2（gpu 侧）」原本标 1–3 天；这轮证明它的编译面是干净的（11/11 TU），
>   但**首次真构建会额外暴露 3–5 处 ipc 类小缺陷**，所以下限从 1 天抬到 **1.5 天**，上限不变。
> - 「块 3（链接）」的不确定性**没有下降反而更清楚了**：要真正验链接，
>   必须先解决 node_modules + llvm-libclang + 匹配的 rust-toolchain 三项**下载**问题
>   （合计约 0.4 GB rust + 21 MB libclang + npm），否则永远停在 LINK 前一步。
> - 总数仍是 **3–6 周**，但"链接未验"这条风险现在有了明确的前置条件清单，
>   不再是"试了才知道"。

---

## 7. 本轮改动清单

### 源码（都是修我自己阶段的缺陷）

| 文件 | 改动 | 分类 |
|---|---|---|
| `ipc/ipc_message.cc` | +`#include "base/trace_event/trace_log.h"`；`TraceLog::process_id()` → `base::GetCurrentProcId()`；+`<base/process/process_handle.h>` | A |
| `ipc/ipc_channel.cc` | +`#include "ipc/ipc_message.h"` | A |
| `ipc/ipc_message_pipe_reader.cc` | 去掉 `#include "ipc/ipc_channel_mojo.h"`；内联 `ReadFromMessageAttachmentSet` / `WriteToMessageAttachmentSet` 为文件级静态函数；改用新访问器 | A |
| `ipc/ipc_message.h` | +`attachment_set_for_legacy_ipc()` public 访问器 | A |
| `ipc/ipc_channel_mojo.h` / `.cc` | **删除**（159 已把该类折进 `Channel`） | A |
| `third_party/rust/bytemuck/v1/BUILD.gn` | 注释掉 `nightly_portable_simd` feature 与 `-Zallow-features` | 环境适配 |
| `third_party/typescript/windows-amd64/src/lib/lib.dom.d.ts` | 应用 3pp 补丁（4 hunk） | 环境适配 |
| `out/Rel/environment.x64` | 修 PATH 里的双反斜杠（无效尝试，见 §4） | 构建产物 |
| `out/Rel/args.gn` | `root_extra_deps` += `//spike_link:link_probe_gpu` / `link_probe_ppapi_subset` | 探针接线 |
| `spike_link/`（新增） | `BUILD.gn` + `link_probe_main.cc` | 探针 |
| `third_party/dawn/third_party/directx-shader-compiler/src/` | 从本地镜像检出 127 MB | 环境补齐 |

### 新发现的 GN 事实（写进报告备查）

`component()` 在 **非 component 构建**下展开成 `source_set`，不产生 `.lib`：

```
$ ninja -t targets all | grep gpu.command_buffer.service
obj/gpu/command_buffer/service/gles2_sources.lib: alink     ← 只有内层 source_set 有 lib
（没有 service.lib）
```

推论：`deps = [ "//gpu/command_buffer/service" ]` 会把**全部对象**直接放进链接行，
**不需要 `/WHOLEARCHIVE`**，也不存在「只拉 main() 引用到的对象」的问题。探针因此写得比原计划简单。

---

## 8. 可复现命令

```powershell
# 1) DXC（本地镜像，零联网，11 秒）
git clone --shared --no-checkout `
  D:\git_cache\chromium.googlesource.com-external-github.com-microsoft-directxshadercompiler `
  D:\s159\third_party\dawn\third_party\directx-shader-compiler\src
git -C D:\s159\third_party\dawn\third_party\directx-shader-compiler\src `
  checkout --detach 2630a1873de4f41354b4449f6861957a838265f4

# 2) 探针接线
#    args.gn: root_extra_deps += "//spike_link:link_probe_gpu"
gn gen out/Rel --fail-on-unused-args

# 3) 构建（必须用 cmd 重定向；PowerShell 管道会死锁，实测卡死过两次）
$env:PATH = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64;' + $env:PATH
cmd /c "cd /d D:\s159 && D:\s159\third_party\ninja\ninja.exe -C out/Rel -k 0 -j 8 spike_link:link_probe_gpu > %TEMP%\build.txt 2>&1"

# 4) 确认 LINK 是最后一条边
cmd /c "cd /d D:\s159 && D:\s159\third_party\ninja\ninja.exe -C out/Rel -n spike_link:link_probe_gpu > %TEMP%\dry.txt 2>&1"
Get-Content %TEMP%\dry.txt | Select-Object -Last 1     # [1191/1191] LINK link_probe_gpu.exe

# 5) rc.exe 问题的隔离验证
python -c "import subprocess; env=dict(i.split('=',1) for i in open(r'D:\s159\out\Rel\environment.x64').read()[:-2].split(chr(0))); subprocess.Popen(['rc.exe'], env=env)"
# -> FileNotFoundError: 证实 CreateProcess 用调用进程的 PATH，不用 env block 的 PATH
```

**一个操作教训**：本轮有两次「ninja 看起来没跑起来」——
`ninja ... 2>&1 | Out-File` 在 PowerShell 里会死锁（ninja 无子进程、CPU 停在 8 秒、日志 0 字节）。
改用 `cmd /c "... > file 2>&1"` 后立刻正常。以后所有长构建都该用后者。

---

## 9. 没做的事

1. **链接仍然没跑**（21 个环境边）。没有测到任何未定义符号。
2. **没修 node_modules**（需要 npm install → 联网）。
3. **没修 rc.exe 的 env-block 问题**（要改构建脚本，属于"改环境让它过"）。
4. **没测 ppapi/proxy**（需要 llvm-libclang，20.9 MiB，禁止下载）。
5. **没测 host 侧**（`BrowserMessageFilter` 那条）。
6. 没有为了"让链接过"而 stub 任何符号。
