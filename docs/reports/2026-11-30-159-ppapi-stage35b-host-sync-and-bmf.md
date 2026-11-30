# 阶段 3.5 (b)：host 侧 —— 同步发送的正路 + BrowserMessageFilter 定性 + 首次编译

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
本轮未拉任何东西，未改任何构建脚本。

---

## 0. 三个结论

> **1. 159 里同步发送没有正路 —— 整条 `IPC::SyncMessage` 家族被删干净了。**
> `ipc_sync_channel` / `ipc_sync_message` / `ipc_sync_message_filter` / `ipc_channel_factory`
> 在 159 的 `ipc/` 里 **全部 `git cat-file` 失败（= 上游删除）**，`IPC::Message` 里
> `is_sync` / `IsSync` / `SyncMessage` / `TakeReplyDeserializer` **全部 0 命中**。
> 但 **mojo 的同步调用机制是活的**（`sync_call_restrictions.h` 存在，80 个 `.mojom` 用 `[Sync]`，
> `ipc_mojo_bootstrap.cc` 里 `EnqueueSyncMessage` / `PopSyncMessage` / `WaitForIncomingSyncReply` 都在）。
> **→ 走【路 A】：机制在，只是换了层（mojo 而不是 IPC::SyncMessage）。**
>
> **2. `BrowserMessageFilter` 是「整类无替代」，不是改名/移位。**
> `content/public/browser/browser_message_filter.{h,cc}` 在 159 不存在；
> 全树只剩 2 处注释提及。159 的 `RenderMessageFilter` 改成了**纯 mojom 接口**
> （`class RenderMessageFilter : public mojom::RenderMessageFilter`），
> 没有「一个类挂多个 filter 到 channel 上」的分发层了。
>
> **3. host 侧首编：26 个 TU，3 个编过，23 个失败，只有 5 个不同的缺失头文件。**
> 其中 **4 个是 159 删的（B 类）**，1 个是**移位（C 类）**，1 个是**生成的（A 类）**。

---

## 1. 同步发送：查证过程

### 1.1 (a) 159 的 `ipc_channel.h` 还有 `CreateSyncMessageFilter()` 吗？

**没有。** 而且比这更彻底：

```
$ git -C D:\s159 cat-file -e HEAD:ipc/ipc_sync_channel.h        → 失败（上游删除）
$ git -C D:\s159 cat-file -e HEAD:ipc/ipc_sync_message.h         → 失败
$ git -C D:\s159 cat-file -e HEAD:ipc/ipc_sync_message_filter.h  → 失败
$ git -C D:\s159 cat-file -e HEAD:ipc/ipc_channel_factory.h      → 失败
```

`CreateSyncMessageFilter()` 在 142 里是 `SyncChannel` 的方法
（`ipc_sync_channel.h:112`），而 `SyncChannel` 本身在 159 被删了。
全树 `CreateSyncMessageFilter` 命中数 = **0**。

`IPC::Message` 上的同步支撑也全没了：

| 成员 | 159 `ipc_message.h` 命中 |
|---|---|
| `is_sync` | 0 |
| `IsSync` | 0 |
| `SyncMessage` | 0 |
| `GetMessageId` | 0 |
| `TakeReplyDeserializer` | 0 |
| `set_unblock` | 0 |

### 1.2 (b) 那 159 里「从非 channel 线程做同步 send」的正路是什么？

**是 mojo 层的同步调用，不是 IPC 层的同步消息。** 证据三条：

1. `mojo/public/cpp/bindings/sync_call_restrictions.h` **存在**（`SyncCallRestrictions` /
   `ScopedAllowSyncCall`）。
2. `[Sync]` 方法在 159 全树的 `.mojom` 里出现在 **80 个文件**中。
3. `ipc/ipc_mojo_bootstrap.cc` 里的端点实现保留完整的同步往返：

```
636:  std::optional<uint32_t> EnqueueSyncMessage(MessageWrapper message)
656:  MessageWrapper PopSyncMessage(uint32_t id)
679:  bool SyncWatch(const bool& should_stop) override
697:  MessageWrapper WaitForIncomingSyncReply(uint64_t request_id)
```

也就是说：**159 的同步能力还在，但只在 mojo 绑定这一层**。
`IPC::Message` 已经退化成「不透明字节 + 附件」的载体（`ipc_mojo_bootstrap.cc` 只把它当
`MessageWrapper` 搬运），**不再有「这个消息是 sync，等待 reply」的语义**。

### 1.3 `ppapi_thread.cc:139` 到底在干什么

142 的调用点（`content/ppapi_plugin/ppapi_thread.cc`）：

```cpp
136:  // PPAPI revival: create the cross-thread sync filter here, on the thread that
137:  // owns the channel, so Send() can use it from a worker thread without touching
138:  // SyncChannel::Send off-sequence.
139:  sync_message_filter_ = channel()->CreateSyncMessageFilter();
```

配套的 `Send()`（169-191）：

```cpp
169: bool PpapiThread::Send(IPC::Message* msg) {
178:   IPC::SyncChannel* ch = channel();
183:   const bool on_main_thread = ...BelongsToCurrentThread();
185:   if (!on_main_thread) {
186:     if (sync_message_filter_)
187:       return sync_message_filter_->Send(msg);      // ← 阻塞发送
190:   }
191:   return ch->Send(msg);
```

场景注释写得很清楚（170-177）：

> Flash 从 **worker thread** 调用 FlashFile API（CreateDir / OpenFile / …），
> 这些作为 **BROWSER-destined 的 sync 消息**来到这里；
> 直接在非 channel 序列上调 `SyncChannel::Send` 会踩
> `FATAL base/sequence_checker.cc:21 CalledOnValidSequence(&bound_at)`，
> 即插件进程 **IMMEDIATE_CRASH**（character-name UI 之后立刻黑屏）。

### 1.4 (c) 142 的 `ipc_sync_message_filter.cc`：除去 associated interface 还剩多少

**201 行总数，其中只有 22 行（11%）是 associated-interface 专属**（`GetRemoteAssociatedInterface`，
行 184-199）。**其余 179 行是纯「跨线程阻塞发送」逻辑**：

- `Send()`（32-103）：非 sync 消息 PostTask 到 IO 线程；sync 消息构造 `PendingSyncMsg`、
  `PostTask` 到 IO、然后用 `mojo::SyncHandleRegistry` 在**调用者自己线程上**等 reply 或 shutdown
- `SendOnIOThread` / `SignalAllEvents` / `OnMessageReceived` / `OnChannelError`：收发与唤醒

但这段代码的**关键前提是两个已经在 159 消失的东西**：

| 依赖 | 159 状态 |
|---|---|
| `message->is_sync()` | 删除 |
| `SyncMessage::GetMessageId(*message)` | 删除 |
| `static_cast<SyncMessage*>(message)->TakeReplyDeserializer()` | 删除 |

所以 **179 行不能直接搬** —— 它建立在一个 159 已删除的消息语义上。

### 1.5 判断：路 A 还是路 B

**路 A。** 机制在 mojo 层活着，只是 **`IPC::Message` 这层的同步语义没了**。

两条可行的改造方向（本轮只做评估，不实施）：

**方向 A1：把 ppapi 的同步消息改成 mojom `[Sync]` 方法。**
`ppapi/proxy/ppapi_messages.h` 里有 **23 条**同步消息：

| 家族 | 数量 | 说明 |
|---|---|---|
| `PPPClass_*` | **8** | HasProperty / HasMethod / GetProperty / EnumerateProperties / SetProperty / RemoveProperty / Call / Construct |
| `PPPPrinting_*` | 4 | QuerySupportedFormats / Begin / PrintPages / IsScalingDisabled |
| `PnaclTranslator_*` | 4 | **死代码（PNaCl 早已移除）** |
| `PPPInstance_*` | 2 | DidCreate / DidDestroy |
| `PPPMessageHandler_HandleBlockingMessage` | **1** | **Flash 的阻塞消息入口** |
| `PPPInstancePrivate_GetInstanceObject` | 1 | |
| `PPPInputEvent_HandleFilteredInputEvent` | 1 | |
| `ReserveInstanceId` / `SupportsInterface` | 2 | 实例建立时的两次握手 |

**真正被 Flash 依赖的其实是第 5 行那一条 + 若干 PPPClass**：
`PPPMessageHandler_HandleBlockingMessage` 就是 Flash 的 `HandleBlockingMessage`
（阻塞式 ActionScript 回调），`PPPClass_*` 是 JS↔Flash 的 class 桥（`ExternalInterface`）。
删掉 PNaCl 那 4 条后是 **19 条**。

**方向 A2：把跨线程 send 改成「异步 + 回调」，只在少数真阻塞点保留 mojo sync。**
`ppapi_thread.cc:139` 那一处改成「把消息 Post 回主线程再 `ch->Send`」，
即**去掉跨线程阻塞，改成排队**。这能解决 `CalledOnValidSequence` 崩溃，
但会改变 FlashFile API 的**同步语义**（Flash 期望 `OpenFile` 返回时文件已存在）。
风险比 A1 高。

**结论：A1 是正路，A2 是 hack。** A1 的工作量见 §5。

---

## 2. `BrowserMessageFilter`：整类无替代

### 2.1 位置

```
142:  content/public/browser/browser_message_filter.{h,cc}
159:  git cat-file → 失败（不存在）
      全树只剩 2 处注释提及：
        content/public/browser/content_browser_client.h:428  （注释）
        docs/threading_and_tasks_faq.md:159                  （迁移说明）
```

### 2.2 是「改名」还是「无替代」？

**无替代。** 对比同一个类的演化：

```
142  content/browser/renderer_host/render_message_filter.h:18
     class RenderMessageFilter : public mojom::RenderMessageFilter {   ← 已经是 mojom
159  content/browser/renderer_host/render_message_filter.h:18
     class RenderMessageFilter : public mojom::RenderMessageFilter {   ← 一样
```

**142 自己就已经把「消息路由」拆到 mojom 里了**，`BrowserMessageFilter` 只是残存的兼容层；
159 把它删掉，没有补一个等价类。现在 browser 侧接收 renderer 消息走的是
**每个 mojom 接口各自的 receiver 绑定**（`RenderFrameHostImpl` 注册 binder），
不存在「一个对象挂多个 filter 到 channel」的分发模型。

### 2.3 对 host 侧意味着什么

142 的 pepper 目录里有 **6 个** `*_message_filter.h` 类直接或间接依赖它：

```
pepper_flash_file_message_filter.h
pepper_host_resolver_message_filter.h
pepper_tcp_server_socket_message_filter.h
pepper_tcp_socket_message_filter.h
pepper_udp_socket_message_filter.h
pepper_vpn_provider_message_filter_chromeos.h
```

加上 `pepper_renderer_connection.h:34` 的
`class PepperRendererConnection : public BrowserMessageFilter`，
**7 个类要改成 mojom 接口实现**。

这不是「改个名字」能解决的 —— 每个 filter 的 `OnMessageReceived` 分发要拆成独立 mojom 接口 +
独立 binder 注册。**这是本 round 最大的单项工作量。**

---

## 3. host 侧首编：26 TU / 3 过 / 23 败 / 5 个根因

### 3.1 现状

`content/browser/renderer_host/pepper` 的 61 个文件**已经在磁盘上**（我早先搬的），
`content/browser/BUILD.gn` 里也已经有 `source_set("browser_pepper")`（L3669，59 处引用）。

**但 ninja 连规划都做不到**：

```
$ ninja -C out/Rel browser_pepper
ninja: error: '../../third_party/devtools-frontend/src/node_modules/@types/filesystem/index.d.ts',
  needed by 'gen/third_party/devtools-frontend/...'
```

devtools 的 node_modules 缺失（和之前查明的 node_modules 缺口是同一类）。
仍然是老办法：`ninja -t commands` 抽命令行直接编。

### 3.2 编译结果

```
attempted : 26
clean     :  3     ← pepper_printing_host / pepper_proxy_lookup_helper / quota_reservation
errors    : 23
elapsed   : 19.6s
```

**失败的 23 个只有 5 个不同的根因（连锁深度 = 1）：**

| 缺失头文件 | 引用次数 | 159 里的真实情况 | 分类 |
|---|---|---|---|
| `content/common/pepper_renderer_instance_data.h` | **11** | **上游删除** | **B** |
| `content/public/browser/browser_ppapi_host.h` | **7** | **上游删除** | **B** |
| `content/common/pepper_plugin.mojom` | 1 | **上游删除** | **B** |
| `content/browser/child_process_security_policy_impl.h` | 2 | **移位** → `content/browser/security/cpsp/` | **C** |
| `third_party/blink/public/common/runtime_feature_state/runtime_feature_state_context.h` | 2 | **是 `.tmpl` 模板生成的产物**，`gen/` 里没有 | **A（环境）** |

**分类合计（按受影响 TU 计）**：

| 类别 | TU 数 | 说明 |
|---|---|---|
| **A. 环境/生成物缺失** | 2 | `runtime_feature_state_context.h`（blink 模板生成，本轮未生成） |
| **B. 159 真删** | **19** | `pepper_renderer_instance_data.h`(11) + `browser_ppapi_host.h`(7) + `pepper_plugin.mojom`(1) |
| **C. 移位** | 2 | `child_process_security_policy_impl.h` → `content/browser/security/cpsp/` |
| **D. 我们的问题** | 0 | |
| **E. 其他** | 0 | |

### 3.3 那 3 个编过的是什么

`pepper_printing_host` / `pepper_proxy_lookup_helper` / `quota_reservation` ——
都是**不依赖 pepper 接口定义**的纯逻辑文件。这说明核心问题不在代码质量，在**接口头文件没了**。

---

## 4. 「12 个散在别处的文件」全都不在

```
content/browser/ppapi_plugin_process_host.h                       159=False
content/browser/ppapi_plugin_process_host.cc                      159=False
content/browser/renderer_host/render_frame_host_impl_ppapi_support.h   159=False
content/browser/renderer_host/render_frame_host_impl_ppapi_support.cc  159=False
content/browser/pepper_playback_observer.h                        159=False
content/browser/pepper_player_delegate.h                          159=False
```

这 12 个我**还没搬**。它们是 B 类（整块被删），搬过来会立刻引用 `pepper_plugin.mojom`
和 `BrowserMessageFilter` —— 就是上面已经确认的两个 B 类缺口。

---

## 5. 工作量评估：这一轮改变不改变「3–6 周」？

### 5.1 坏消息：host 侧比 pre-估的贵

| 工作项 | 规模 | 依据 |
|---|---|---|
| 补回 `pepper_plugin.mojom` + `pepper_renderer_instance_data.h` + `browser_ppapi_host.h` | 3 个头/接口定义，都是纯数据/接口 | 159 删的，内容可以从 142 直接搬 |
| 把 7 个 `*MessageFilter` 改成 mojom 接口 + binder 注册 | **7 个类** | `BrowserMessageFilter` 无替代 |
| 同步发送改造（19 条有效 sync 消息 → mojom `[Sync]`） | **19 条**，其中核心是 `HandleBlockingMessage` + 8 条 `PPPClass_*` | §1.5 方向 A1 |
| 搬那 12 个散文件 | 12 文件 | 全依赖上面两项 |

**粗估**：
- 3 个头文件补回：**0.5 天**
- 7 个 MessageFilter 改 mojom：**2–3 天**（每个 filter 要拆接口 + 加 binder + 改调用方）
- 19 条 sync → `[Sync]`：**2–3 天**（`HandleBlockingMessage` 要新设计插件侧的阻塞回调路径）
- 12 个散文件 + 接线 + 编译收敛：**1.5–2 天**

**host 侧小计：6–8.5 天**（约 **1.2–1.7 周**）。

### 5.2 那「3–6 周」还成立吗？

**成立，但要重新分配。**

| 块 | 之前 | 现在 |
|---|---|---|
| ipc 层 | 0.5 天 → **实测 1 小时** | 0.1 天（已完成） |
| gpu 侧 | 1 天 | 1 天（已验证） |
| ppapi/v8 线 | — | 0.5 天（已验证，A 归零） |
| **host 侧** | 标的是"大得多"但没数 | **6–8.5 天（本轮首次量化）** |
| v8 本体覆盖 | 未列 | 1–2 天（若要覆盖 `PPB_Var` 序列化） |
| 出包 + 端到端 | 未列 | 3–5 天 |

**合计：约 12–18 天 ≈ 2.5–3.5 周**，仍在 3–6 周区间内，**但下限抬了**。

**最关键的一句**：这轮**没有**发现「路 B」（159 完全没有同步能力）。
机制在 mojo 层活着，所以**是改造，不是重造**。这是 3–6 周能守住的主要原因。
如果当初是路 B，那就得推翻重估了。

---

## 6. 最终回答

> **Q1: 159 里同步 send 还有正路吗？**
>
> **有，但在 mojo 层，不在 IPC 层。**
> `IPC::SyncMessage` 家族在 159 被**整体删除**（`ipc_sync_channel/message/filter/channel_factory`
> 全部 `git cat-file` 失败，`IPC::Message::is_sync` 等 0 命中）。
> 但 mojo 的同步调用机制完整保留：`sync_call_restrictions.h` 在、80 个 `.mojom` 用 `[Sync]`、
> `ipc_mojo_bootstrap.cc` 里有 `EnqueueSyncMessage`/`PopSyncMessage`/`WaitForIncomingSyncReply`。
> **→ 路 A（改造），不是路 B（重造）。**
>
> **Q2: host 侧编译：未定义符号多少个，A/B/C/D/E 各多少？**
>
> **这一轮没到链接** —— 26 个 TU 里 23 个**编译失败**，卡在 5 个缺失头文件。
> 按受影响 TU 分类：
>
> | 类别 | TU | 根因 |
> |---|---|---|
> | A（生成物） | 2 | `runtime_feature_state_context.h` 是 blink `.tmpl` 生成物 |
> | **B（159 真删）** | **19** | `pepper_renderer_instance_data.h`(11)、`browser_ppapi_host.h`(7)、`pepper_plugin.mojom`(1) |
> | C（移位） | 2 | `child_process_security_policy_impl.h` → `content/browser/security/cpsp/` |
> | D（我们的问题） | 0 | |
> | E（其他） | 0 | |
>
> **连锁深度 = 1**：23 个失败 → 5 个根因，5 个根因不再扩散。
>
> **Q3: `BrowserMessageFilter` 是「整类无替代」还是「改名/移位」？**
>
> **整类无替代。** 159 的 `RenderMessageFilter` 本来就是纯 mojom 接口，
> `BrowserMessageFilter` 只是 142 的残存兼容层，被删后没有补等价类。
> 影响 **7 个 pepper filter 类**（6 个 `*_message_filter` + `PepperRendererConnection`）。
>
> **Q4: 这一轮改变不改变 3–6 周？**
>
> **不改变区间，但把 host 侧首次量化了：6–8.5 天（约 1.2–1.7 周）。**
> 全部块重估后合计约 **2.5–3.5 周**，仍在 3–6 周内，下限抬高。
> **关键是没有出现路 B** —— 同步能力在 mojo 层活着，所以是改造不是重造，
> 这是区间能守住的主要原因。

---

## 7. 本轮改动

**零改动。** 没有改任何源码或构建脚本。
（`content/browser/BUILD.gn` 里的 `browser_pepper` 是我更早一轮加的，本轮只是用它抽命令。）

产物：`obj/content/browser/browser_pepper/` 下 3 个目标文件。

---

## 8. 可复现命令

```powershell
# 1) 三条查证
git -C D:\s159 cat-file -e HEAD:ipc/ipc_sync_channel.h            # 失败 = 上游删除
git -C D:\s159 show HEAD:ipc/ipc_message.h | Select-String 'is_sync'   # 0 命中
Test-Path D:\s159\mojo\public\cpp\bindings\sync_call_restrictions.h    # True

# 2) BrowserMessageFilter
git -C D:\s159 cat-file -e HEAD:content/public/browser/browser_message_filter.h   # 失败
git -C D:\s159 grep -l 'BrowserMessageFilter' HEAD                # 只有 2 条注释

# 3) host 侧编译（绕过 devtools node_modules 的 ninja 规划）
ninja -C out/Rel -t commands browser_pepper > %TEMP%\bp_cmds.txt
pwsh -File %TEMP%\run_compiles_v2.ps1 -CmdFiles %TEMP%\bp_only.txt `
     -LogDir %TEMP%\bp_logs -RspDir %TEMP%\bp_rsp -Throttle 6
#   -> attempted 26, clean 3, errors 23
```

---

## 9. 下一轮建议的顺序

1. **先补 3 个头文件**（`pepper_plugin.mojom` / `pepper_renderer_instance_data.h` /
   `browser_ppapi_host.h`）—— 这是 19 个 TU 的解锁点，纯搬运，风险低。
2. **再补 `runtime_feature_state_context.h`**（跑 blink 的模板生成，或找到生成目标）。
3. 补完再编，把 23 个失败压到只剩 `BrowserMessageFilter` 相关的那 7 个类。
4. **然后才动 `BrowserMessageFilter` → mojom 的改造**（最大单项，2–3 天）。
5. 同步发送的 mojom `[Sync]` 改造放最后（2–3 天），因为它依赖前面全部就位。

**不建议**先啃 `BrowserMessageFilter` —— 它会把 19 个简单 B 类缺口和 7 个复杂改造混在一起，
失去可分辨性。

---

## 10. 没做的事

1. 没补那 5 个缺失头文件（本轮只做定性 + 首编）。
2. 没搬那 12 个散文件。
3. 没改 `BrowserMessageFilter` 相关的 7 个类。
4. 没做同步发送改造。
5. 没拉 Go / clang 24 / node_modules。
6. 生产树 `porcelain = 0`。
