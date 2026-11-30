# 阶段 3.5 (a) 第四轮：ipc 层接线 + 重链

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮只改了 `ipc/BUILD.gn` 一处接线；未拉任何东西。

---

## 0. 结论

> **A 类 9 个 → 归零。** 重链后 **61 个未定义符号，100% 是 `tint::`，非 tint 的 = 0**。
>
> ```
> total undefined = 61
>   C. tint (Go 缺口) = 61
>   A. 我们的层        = 0
>   B. 159 真删        = 0
>   D. 其他            = 0
> ```
>
> **11 个 `.cc` 的实测分布：**
>
> | 结果 | 数量 | 文件 |
> |---|---|---|
> | **接进去直接编过** | **7** | `ipc_channel_factory` `ipc_mojo_message_helper` `ipc_mojo_param_traits` `ipc_platform_file` `ipc_sync_message` `message_filter` `trace_ipc_message` |
> | **需要改（A 类）** | **1** | `ipc_sync_channel` |
> | **改不动（B 类：159 真删机制）** | **1** | `ipc_sync_message_filter` |
> | **死代码（两棵树都没编）** | **1** | `ipc_logging` |
> | **test-only，故意不接** | **1** | `ipc_test_sink` |
>
> **连锁深度 = 1**（接 9 个引出 2 个失败，那 2 个没有再拉出新文件）。

---

## 1. 接线

`ipc/BUILD.gn` 的 `component("ipc")` 里，159 只保留了 mojo-only 的 12 个文件
（`ipc_channel` / `ipc_channel_proxy` / `ipc_listener` / `ipc_message_pipe_reader` / `ipc_mojo_bootstrap` …）。
我把 142 那边属于同一个 component 的 9 个 `.cc` 追加进 `if (use_blink)` 块：

```
ipc_channel_factory.cc       ipc_mojo_param_traits.cc     message_filter.cc
ipc_mojo_message_helper.cc   ipc_platform_file.cc         trace_ipc_message.cc
ipc_sync_channel.cc          ipc_sync_message.cc          ipc_sync_message_filter.cc
```

同时把它们的 `.h` 和 `ipc_message_macros.h` / `ipc_message_templates.h` /
`ipc_message_templates_impl.h` / `ipc_sender.h` 一并列出（gn 要求 sources 里的头文件存在即可）。

依据：这 9 个在 **142 的 `ipc/BUILD.gn` 里都有明确条目**
（`ipc_channel_factory` 行 34-35、`ipc_sync_message` 行 41-42/99-100、
`message_filter` 行 41-44、`ipc_platform_file` 行 97-98/114-115、
`trace_ipc_message` 行 57-58、`ipc_mojo_message_helper` 行 95-96、
`ipc_mojo_param_traits` 行 20-21、`ipc_sync_channel` 行 55-56、
`ipc_sync_message_filter` 行 41-42）。

---

## 2. 逐个结果

### 2.1 直接编过：7 个

```
ipc_channel_factory.obj        ✓
ipc_mojo_message_helper.obj    ✓
ipc_mojo_param_traits.obj      ✓
ipc_platform_file.obj          ✓   ← 5 个 PlatformFileForTransit 符号的来源
ipc_sync_message.obj           ✓   ← 4 个 SyncMessage 符号的来源
message_filter.obj             ✓
trace_ipc_message.obj          ✓
```

**这两个关键文件（`ipc_platform_file.cc` / `ipc_sync_message.cc`）一行都没改就编过了** ——
说明它们的 159 API 兼容性没问题，之前 9 个未定义符号纯粹是「没接线」。

### 2.2 需要改（A 类）：`ipc_sync_channel.cc` —— 4 个错误

```
(156,16): error: 'OnDispatchMessage' is a private member of 'IPC::ChannelProxy::Context'
(378,7):  error: 'TryFilters' is a private member of 'IPC::ChannelProxy::Context'
(394,19): error: no member named 'OnMessageReceivedNoFilter' in 'IPC::ChannelProxy::Context'
(457,17): error: no viable conversion from 'const mojo::MessagePipeHandle'
                     to 'mojo::ScopedMessagePipeHandle'
```

前三个是**我恢复 `ipc_channel_proxy.h` 时把访问级别/方法集弄窄了**：
142 的 `Context` 里 `OnDispatchMessage`(238) / `TryFilters`(265) / `OnMessageReceivedNoFilter`(261)
都在 `protected:`(210) 段，我的版本把它们放进了 `private:`(226) 段，且漏了 `OnMessageReceivedNoFilter`。

第四个是 159 API drift：`mojo::MessagePipeHandle`（非拥有）→ `ScopedMessagePipeHandle`（拥有）。

**性质：A 类，可改**（把我自己恢复的头文件改回 142 的形状 + 一处 mojo 类型适配）。
本轮**没有改**——按你的要求先数清楚。

### 2.3 改不动（B 类）：`ipc_sync_message_filter.cc` —— 3 个错误

```
(90,32):  error: too many arguments to function call, expected single argument 'should_stop', have 2
(196,12): error: no type named 'AssociatedInterfaceSupport' in 'IPC::Channel'
(197,17): error: no member named 'GetAssociatedInterfaceSupport' in 'IPC::Channel'
```

第 2/3 条是决定性的：

```
142  ipc/ipc_channel.h:86   class COMPONENT_EXPORT(IPC) AssociatedInterfaceSupport {
142  ipc/ipc_channel.h:191  virtual AssociatedInterfaceSupport* GetAssociatedInterfaceSupport() = 0;
159  整个 ipc/ 目录 0 处提及 AssociatedInterfaceSupport
```

**159 把这个机制整个删掉了**（连带 `ChannelMojo` 的 associated-interface 转发）。
`ipc_sync_message_filter.cc` 的核心就是「在同步发送时把 associated interface 的请求转出去」，
所以它**主体依赖一个 159 已删除的机制** → **B 类，不是接线能解决的**。

第 1 条是 `base::RunLoop::Registry::Wait(stop_flags, 2)` 的签名 drift
（159 改成收单个 `should_stop` 指针）—— 这一条本身是 A 类可改，但改了也过不了前两条。

### 2.4 死代码：`ipc_logging.cc`

第一次接进去报 `'ipc/ipc_buildflags.h' file not found`。查证：

```
142  ipc/BUILD.gn 里 ipc_logging 出现次数 = 0
142  也没有生成过 gen/ipc/ipc_buildflags.h
159  同样没有
```

**`ipc_logging` 在 142 里就是没被编译的死代码**（`enable_ipc_logging` 默认 false，
且那个 buildflag 从来没被声明过）。所以它是「**139/142 时代就没通电的死代码**」，
不是 159 删的。**我把它从 BUILD.gn 里撤掉了**，并留了注释说明。

### 2.5 test-only：`ipc_test_sink.cc`

依赖 gtest 一类非生产代码，故意不接。

---

## 3. 重链结果

重新归档 `ipc.lib`（14/16 对象，absent 的 2 个就是 sync_channel / sync_message_filter）
和 `message_support.lib`，然后重跑 ppapi/v8 探针：

```
dropped inputs : 1517
undefined symbol : 61
  tint::  = 61
  非 tint = 0
```

**接线前 → 接线后：**

| | 接线前 | 接线后 |
|---|---|---|
| 总未定义 | 71 | **61** |
| A（ipc 层） | 9 | **0** |
| A（ppapi） | 0 | 0 |
| B | 0 | 0 |
| C（tint） | 61 | 61 |
| D（`main`） | 1 | **0**（顺手编了 `link_probe` 的 main 对象） |

**A 类归零，且没有新增任何 A/B/D。** 剩下的 61 个和 GPU 探针是同一批 Tint Go 生成对象。

---

## 4. 连锁深度 = 1

| 动作 | 引出 |
|---|---|
| 接 9 个 `.cc`（+ 12 个头） | 2 个编译失败 |
| 那 2 个失败 | **没有再拉出新文件**（`ipc_sync_channel.cc` 只需要头文件改访问级别；`ipc_sync_message_filter.cc` 需要 159 已删的机制） |

所以是「接一个引出几个」中的**最浅情况**：9 → 2，且 2 不再扩散。

---

## 5. 对「该恢复哪些」的判断

你的问题：「那些改不动的，是因为 159 真删了它们依赖的机制（B 类），还是因为它们是 139 特有的死代码？」

**两个都有，各一例，而且性质完全不同：**

| 文件 | 判定 | 依据 | 建议 |
|---|---|---|---|
| `ipc_logging.cc` | **139/142 时代就没通电的死代码** | 142 的 BUILD.gn 里 0 命中；`ipc_buildflags.h` 两棵树都不生成 | **不要恢复**（已撤掉） |
| `ipc_sync_message_filter.cc` | **159 真删了依赖的机制** | `Channel::AssociatedInterfaceSupport` 在 159 的 `ipc/` 里 0 处提及，142 有 3 处 | **要看 host 侧是否真的需要它**；若需要，得补回 `AssociatedInterfaceSupport` 机制（工作量不小） |
| `ipc_sync_channel.cc` | **A 类，我的头文件恢复得比 142 窄** | 142 里 `OnDispatchMessage`/`TryFilters`/`OnMessageReceivedNoFilter` 在 `protected:`(210)，我放进了 `private:`(226) 且漏了一个方法 | **改头文件即可**（半天内） |

**这决定了「半天接线」还是「重新审视」：**

- **`ipc_sync_channel` 这条线：半天内。** 改 `ipc_channel_proxy.h` 的访问级别 + 补 `OnMessageReceivedNoFilter` + 一处 mojo 类型适配。
  但注意 —— 它**会不会 really 需要**还取决于 host 侧：ppapi 探针里 `SyncChannel` **0 引用**，所以现在编不过也不影响任何链接。
- **`ipc_sync_message_filter` 这条线：要重新审视。** 它依赖的 `AssociatedInterfaceSupport` 是 159 整个删除的架构件，
  不是「补个 include」能解决的。**先确认 host 侧到底用不用 `SyncMessageFilter`**；
  如果用，那 `BrowserMessageFilter` 那条线的工作量会比原估的大。

---

## 6. 最终回答

> **Q1: ipc 层接线后，A 类 9 个归零了吗？**
>
> **归零了。** 重链后 61 个未定义符号，**100% 是 `tint::`，非 tint = 0**。
> 而且没有新增任何 A/B/D。
>
> **Q2: 新增了哪些问题？**
>
> 没有新增**链接层**问题。新增的是**编译层**的 2 个失败：
> - `ipc_sync_channel.cc`（A 类，4 个错误：3 个是我把 `ChannelProxy::Context` 恢复窄了，1 个是 mojo 类型 drift）
> - `ipc_sync_message_filter.cc`（B 类，3 个错误：主体依赖 159 已删的 `Channel::AssociatedInterfaceSupport`）
>
> 另外发现 **1 个死代码**（`ipc_logging`，两棵树都不编），已从 BUILD.gn 撤掉。
>
> **Q3: 连锁深度多少？**
>
> **1。** 接 9 个 → 引出 2 个失败 → 不再扩散。
>
> **Q4: 11 个 .cc 里几个能直接编过？**
>
> **7 个直接编过，1 个需要改（A），1 个改不动（B），1 个是死代码，1 个是 test-only。**
>
> 特别值得记的是：**承载那 9 个未定义符号的两个文件（`ipc_platform_file.cc`、`ipc_sync_message.cc`）
> 一行都没改就编过了** —— 这证明之前的问题 100% 是「没接线」，不是「代码不兼容」。

---

## 7. 对「3–6 周」的影响

**ipc 层的风险从「未知」变成「已量化」，估算可以收窄。**

| 项 | 上一轮 | 本轮 |
|---|---|---|
| ipc 层接线 | +0.5 天（预估） | **实际 ~1 小时**（9 个文件里 7 个零改动） |
| ipc 层剩余风险 | 未知 | **1 个 A 类文件（半天）+ 1 个 B 类架构件（要看 host 侧用不用）** |

**但 host 侧的风险上升了**：`ipc_sync_message_filter` 依赖的 `AssociatedInterfaceSupport`
是 159 整个删掉的机制。如果 host 侧（`BrowserMessageFilter` / `PepperRendererConnection`）
真的用到 `SyncMessageFilter`，那就不是「接线」而是「补回一个架构件」。

**下一轮开 host 侧时，第一件事应该是确认这一点**，而不是直接开始编。

区间维持 **3–6 周**；下限更实了（ipc 层 1 小时而非半天），上限不变（B 类架构件的不确定性仍在）。

---

## 8. 本轮改动

| 文件 | 改动 | 性质 |
|---|---|---|
| `ipc/BUILD.gn` | `component("ipc")` 的 `use_blink` 块追加 9 个 `.cc` + 12 个 `.h`；留注释说明 `ipc_logging` 为何**不**恢复 | 唯一一处构建脚本改动（你授权的那一处） |

**源码零改动**（本轮只接线，不修那 2 个失败）。

### 重建的产物

| 产物 | 状态 |
|---|---|
| `obj/ipc/ipc.lib` | 重归档，14/16 对象（absent = sync_channel / sync_message_filter） |
| `obj/ipc/message_support.lib` | 重归档 |
| `obj/spike_link/link_probe/link_probe_main.obj` | 新编 |

---

## 9. 可复现命令

```powershell
# 1) 接线后重新生成
gn gen out/Rel --fail-on-unused-args

# 2) 抽 ipc 的编译命令并直接编（绕过 order-only harddeps）
ninja -C out/Rel -t commands ipc:ipc > %TEMP%\ipc_cmds.txt
pwsh -File %TEMP%\run_compiles_v2.ps1 -CmdFiles %TEMP%\ipc_only.txt `
     -LogDir %TEMP%\ipc_logs -RspDir %TEMP%\ipc_rsp -Throttle 6
#   -> attempted 28, clean 26, errors 2 (sync_channel, sync_message_filter)

# 3) 重归档 ipc 库
python %TEMP%\rebuild_libs2.py %TEMP%\ipc_libs.txt

# 4) 重链 ppapi/v8 探针
python %TEMP%\drop_and_link.py link_probe
#   -> undefined symbol : 61   (100% tint::)
```

---

## 10. 没做的事

1. **没修那 2 个编译失败**（按你要求先数清楚）。
2. **没碰 host 侧**。
3. **没拉** Go / clang 24 / rust-toolchain / node_modules。
4. 生产树 `porcelain = 0`。
