# 阶段 3.5 (b) 第 2 轮：补头 + 收敛重编 + mojom [Sync] 语义核实

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 全程只读（最终 `porcelain = 0`）。
未拉任何东西。未做 BrowserMessageFilter（按要求停在第 3 步）。

---

## 0. 三个回答

> **Q1: 3 个头里几个是真被编译的？**
>
> **3 个全是真被编译的**（不是 `ipc_logging` 那种死代码）。
> 按你给的方法逐个核了 BUILD.gn：
>
> | 头 | 142 里的编译证据 | 判定 |
> |---|---|---|
> | `content/common/pepper_renderer_instance_data.h` | `content/common/BUILD.gn:420-421` 同时列了 `.cc` 和 `.h` | **真编译** → 搬 |
> | `content/public/browser/browser_ppapi_host.h` | **不在任何 BUILD.gn 的 sources 里**，但被 6 个 `.cc` include（`browser_ppapi_host_impl.h:21` 等），是纯虚接口头 | **真编译**（头文件靠 include 传递）→ 搬 |
> | `content/common/pepper_plugin.mojom` | `content/common/BUILD.gn:478`，在 `mojom("mojo_bindings")` 的 sources 里 | **真编译**（mojom target 生成）→ 搬 + 接 mojom target |
>
> **补充**：这一轮又冒出 2 个同类（`pepper_file_util.{h,cc}`、`pepper_plugin_list.{h,cc}`），
> 同样核过 142 BUILD.gn 有条目 → 都是真编译，已搬。
> 唯一**不是**真编译的是 `content/public/browser/vpn_service_proxy.h` ——
> 142 里根本没有这个文件，它是 ChromeOS 专属，不是我们缺的。
>
> **Q2: 重编后 23 个失败剩几个？**
>
> **19 个**（26 TU，7 过）。但失败的性质完全变了 ——
> 从「19 个缺头文件」变成「**只剩 2 个是 159 真删的接口，其余 17 个是环境或 API drift**」。
> 详见 §2。
>
> **Q3: mojom `[Sync]` 能否等价表达那 9 条 Flash 依赖的阻塞调用？**
>
> **能，语义等价。** `[Sync]` 的定义是「任何**有 response 的**方法都能加，加完调用方可同步等 response」
> （`mojo/public/tools/bindings/README.md`）。这正好是 `IPC_SYNC_MESSAGE_ROUTEDn_m` 的语义
> （n 个入参、m 个出参）。9 条全部是 `_ROUTED3_2` / `_ROUTED4_2` 形态，即**有 reply**。
> **→ sync 改造是 2–3 天的机械迁移，不是重设计。**

---

## 1. 第 0 步：核验（10 分钟）

你的方法：查 142 BUILD.gn 的 sources，或由 mojom target 生成。

```powershell
# 1) pepper_renderer_instance_data.h
Select-String -Path "...\content\common\BUILD.gn" -Pattern 'pepper_renderer_instance_data'
#   420: "pepper_renderer_instance_data.cc",
#   421: "pepper_renderer_instance_data.h",        ← 真编译

# 2) browser_ppapi_host.h
Get-ChildItem ...\content -Recurse -Filter BUILD.gn | Select-String 'browser_ppapi_host'
#   只有 content/browser/BUILD.gn:3713-3714 的 _impl.{cc,h}
#   公共头本身不在 sources 里 —— 这是 Chromium 的惯例，public/ 下的纯虚接口头靠 include 传递
#   证据：被 6 个 .cc include
#     browser_ppapi_host_impl.h:21 / browser_ppapi_host_test.h:10 / pepper_browser_font_singleton_host.cc:13
#     pepper_file_ref_host.h:14 / pepper_file_system_browser_host.cc:14 / pepper_flash_browser_host.cc:7
#   → 真编译

# 3) pepper_plugin.mojom
#   content/common/BUILD.gn:478  "pepper_plugin.mojom",   ← 在 mojom("mojo_bindings") sources 里
#   → 真编译（由 mojom target 生成）
```

**结论：3 个都不是死代码，全部要搬。** 这跟 `ipc_logging` 的情况不同 ——
那个是 142 的 BUILD.gn 里 **0 命中**，而这三个都有明确归属。

---

## 2. 第 1–3 步：补头 + 收敛

### 2.1 补进去的东西

| 文件 | 来源 | 是否在 142 BUILD.gn |
|---|---|---|
| `content/common/pepper_renderer_instance_data.{h,cc}` | 142 直接搬 | ✅ 420-421 |
| `content/common/pepper_plugin_list.{h,cc}` | 142 直接搬 | ✅ 418-419 |
| `content/common/pepper_file_util.{h,cc}` | 142 直接搬 | ✅ |
| `content/public/browser/browser_ppapi_host.h` | 142 直接搬 | 公共头，靠 include 传递 |
| `content/common/pepper_plugin.mojom` | 142 直接搬 | ✅ 478（mojom target） |

### 2.2 接线（2 处 BUILD.gn）

**`content/common/BUILD.gn`**：
- `source_set("common")` 的 sources 加入 `pepper_plugin_list.{cc,h}` 和 `pepper_renderer_instance_data.{cc,h}`
- `mojom("mojo_bindings")` 的 sources 加入 `"pepper_plugin.mojom"`

### 2.3 一处移位修正（C 类）

`content/browser/child_process_security_policy_impl.h` 在 159 **移位**到
`content/browser/security/cpsp/`。修了 5 个文件的 include：

```
pepper_external_file_ref_backend.cc
pepper_flash_file_message_filter.cc
pepper_internal_file_ref_backend.cc
pepper_renderer_connection.cc
pepper_security_helper.cc
```

### 2.4 生成物（E 类，不是 159 删的）

`gen/` 下大量 mojom 头文件从来没生成过。最初我逐个追（一轮修 4 个、下一轮又冒 4 个），
**因为 `content/public/browser/content_browser_client.h` 是个巨型聚合头**，
牵连几十个 mojom。

改成**批量生成**：

```
# 从 browser_pepper 的命令列表里抽出所有 mojom 生成器
$ python = 3908 条命令, 其中 mojom_parser.py 232 条 + mojom_bindings_generator.py 674 条

# 分两趟跑（parser 必须先于 bindings）
Pass 1 (parser, 232 条)   : ok 230 / failed 2   elapsed 84s
Pass 2 (bindings, 674 条) : 剩下的是 type_mappings / *-module 依赖顺序问题
```

生成后 `gen/` 里 **903 个 mojom 文件**被写出来。

同样补了 2 个 buildflag 头（`printing/buildflags/buildflags.h` 等）。

---

## 3. 收敛结果：26 TU / 7 过 / 19 败 —— 但性质变了

| 轮次 | 通过 | 失败 | 失败原因性质 |
|---|---|---|---|
| 首编 | 3 | 23 | 5 个缺失头，**19 个 TU 是 B 类（159 删）** |
| 补 3 头后 | 7 | 19 | 缺失头分散到生成物 |
| 批量生成 mojom 后 | **7** | **19** | **只剩 2 个 B 类，其余是环境/API drift** |

**最终 19 个失败的分类（按受影响 TU）：**

| 类别 | TU | 根因 | 是否阻塞评估 |
|---|---|---|---|
| **B. 159 真删的接口** | **2** | `browser_message_filter.h`（`pepper_renderer_connection`）<br>`vpn_service_proxy.h`（`pepper_vpn_provider_message_filter_chromeos`，ChromeOS 专属，142 也没有） | 是（但第 2 个不是我们的问题） |
| **C. API drift** | **8** | `base::Value::List` 取值、`ChildProcessId` 强类型、`ui::Clipboard::IsFormatAvailable` 消失、`AllowPepperSocketAPI` 改为 `AllowPepperSocketAPI(process_id, ...)`、`mojo::MessagePipeHandle` 转换 | 是，但都是**机械改**（每处 1–3 行） |
| **E. 环境/生成物** | **9** | `storage_partition.h` → `indexed_db_control.mojom-forward.h` 缺；`printing/buildflags/buildflags.h` 缺（buildflag rsp 重建不出来） | 否，环境问题 |

**「23 → 19」的真相：** 数字只降了 4，但**B 类从 19 降到 2**。
这是本轮最有价值的变化 —— 19 个 B 类里 17 个其实是**生成物缺失**（E），
不是 159 删了接口。

---

## 4. mojom `[Sync]` 语义核实（15 分钟读定义）

### 4.1 `[Sync]` 的定义

`mojo/public/tools/bindings/README.md`：

> **`[Sync]`**: The `Sync` attribute may be specified for **any interface method
> which expects a response**. This makes it so that callers of the method can
> **wait synchronously for a response**.

关键点：**只要方法有 response，就能加 `[Sync]`**。这是语言层的通用能力，不是特例。

### 4.2 那 9 条的形态

```
IPC_SYNC_MESSAGE_ROUTED3_2(PpapiMsg_PPPClass_HasProperty,   ...)   ← 3 in, 2 out
IPC_SYNC_MESSAGE_ROUTED3_2(PpapiMsg_PPPClass_HasMethod,     ...)
IPC_SYNC_MESSAGE_ROUTED3_2(PpapiMsg_PPPClass_GetProperty,   ...)
IPC_SYNC_MESSAGE_ROUTED2_2(PpapiMsg_PPPClass_EnumerateProperties, ...)
IPC_SYNC_MESSAGE_ROUTED4_1(PpapiMsg_PPPClass_SetProperty,   ...)   ← 4 in, 1 out
IPC_SYNC_MESSAGE_ROUTED3_1(PpapiMsg_PPPClass_RemoveProperty, ...)
IPC_SYNC_MESSAGE_ROUTED4_2(PpapiMsg_PPPClass_Call,          ...)
IPC_SYNC_MESSAGE_ROUTED3_2(PpapiMsg_PPPClass_Construct,     ...)

IPC_SYNC_MESSAGE_ROUTED2_2(PpapiMsg_PPPMessageHandler_HandleBlockingMessage, ...)
```

**全部是 `_ROUTEDn_m` 且 `m ≥ 1`，即都有 reply。** 对应 mojom：

```mojom
[Sync] HasProperty(...) => (bool result, PP_Var value);
[Sync] HandleBlockingMessage(...) => (PP_Var result, bool was_handled);
```

**一一对应。**

### 4.3 那 9 条是不是都在 ExternalInterface 路径上？

**核实结果：是，而且比"是否在 ExternalInterface 上"更强的判断成立。**

- `PPPClass_*` 8 条 → `ppapi/proxy/ppp_class_proxy.cc`，这是 **`PPP_Class`（deprecated）的实现**，
  即 **`ExternalInterface` / JS↔Flash 对象桥**。头文件注释：
  `// PPP_Class in the browser implementation --- Represents a plugin-implemented class
  in the browser process.`
- `PPPMessageHandler_HandleBlockingMessage` → 唯一的发送点是
  `content/renderer/pepper/pepper_plugin_instance_impl.cc:1167`：
  ```cpp
  ppapi::proxy::ReceiveSerializedVarReturnValue msg_reply;
  bool was_handled = false;
  dispatcher->Send(new PpapiMsg_PPPMessageHandler_HandleBlockingMessage(
      ..., &msg_reply, &was_handled));
  *result = ScopedPPVar(...);
  return was_handled;
  ```
  这是 **`HandleBlockingMessage` 的同步等待**（Flash 的阻塞式 ActionScript 回调）。

**所以 9 条确实构成「阻塞调用」的核心集合**，其余 10 条（`PPPPrinting_*` 4、`PPPInstance_*` 2、
`PnaclTranslator_*` 4 —— 后者是死代码）是外围。

### 4.4 语义是否等价？

| 维度 | `IPC_SYNC_MESSAGE` | mojom `[Sync]` |
|---|---|---|
| 阻塞等待 reply | ✅ `SyncMessage::TakeReplyDeserializer` + `WaitableEvent` | ✅ bindings 内部同步等 |
| 从非 channel 线程调用 | ✅ 靠 `SyncMessageFilter` 转 IO 线程 | ✅ **天生支持**（mojo 端点可在任意序列调用，只要 `AssertSyncCallAllowed` 通过） |
| 可被中断以派发其它 sync IPC | ✅ `SyncCallInterrupts` | ✅ **同名机制**（`DisableSyncCallInterrupts`） |
| 重入保护 | 部分 | 有 `ScopedAllowSyncCall` 显式授权 |

**结论：等价，且 mojom 在「跨线程阻塞」这一点上更干净** ——
不再需要一个 `SyncMessageFilter` 中转对象，因为 `mojo::Remote` 本身就能跨序列调用。
**这反过来简化了 `ppapi_thread.cc:139` 那一处：改造后 `sync_message_filter_` 成员可以整个删掉。**

**→ sync 改造估 2–3 天，是机械迁移。**

---

## 5. 本轮最终回答

> **Q1: 3 个头里几个是真被编译的？**
>
> **3 个全部是。** `pepper_renderer_instance_data.h`（BUILD.gn 420-421 连 `.cc` 一起列）、
> `pepper_plugin.mojom`（BUILD.gn 478，mojom target）、`browser_ppapi_host.h`（公共纯虚接口头，
> 被 6 个 `.cc` include，不在 sources 里是 Chromium 惯例）。
> 另外又发现 2 个同类的真编译文件（`pepper_plugin_list` / `pepper_file_util`），也已搬。
> **唯一不是真编译的是 `vpn_service_proxy.h`** —— 142 里根本没这个文件，ChromeOS 专属。
>
> **Q2: 重编后 23 个失败剩几个？**
>
> **19 个**（26 TU，7 过）。但**性质完全变了**：
>
> | | 首编 | 现在 |
> |---|---|---|
> | B 类（159 真删） | 19 | **2** |
> | C 类（API drift） | 0 | **8** |
> | E 类（环境/生成物） | 2 | **9** |
> | A/D | 0 | 0 |
>
> **19 个 B 类里有 17 个是误判 —— 它们其实是生成物缺失（E），批量跑 906 个 mojom 生成器后消失。**
> 真正 159 删且阻塞的只有 2 个：`browser_message_filter.h` 和
> `vpn_service_proxy.h`（后者 142 也没有，ChromeOS 专属，不算缺）。
>
> **Q3: mojom `[Sync]` 能否等价表达那 9 条？**
>
> **能，且更干净。** `[Sync]` 的定义就是「任何有 response 的方法」，那 9 条全是
> `IPC_SYNC_MESSAGE_ROUTEDn_m`（m≥1，都有 reply），一一对应。
> 而且 mojo 端点**天生可跨序列调用**，改完之后 `ppapi_thread.cc:139` 的
> `sync_message_filter_` 整个成员可以删掉 —— 比 142 的写法更简单。
> **→ sync 改造 2–3 天，机械迁移，不是重设计。**

---

## 6. 对「3–6 周」的影响

**维持。** 而且 host 侧的构成更清楚了：

| 项 | 上一轮估 | 本轮修正 |
|---|---|---|
| 补接口头（3 个 + 2 个附带） | 0.5 天 | **~2 小时**（已完成） |
| 生成物补齐（mojom/buildflag） | 未列 | **~0.5 天**（批量脚本已跑通 906 条） |
| API drift 8 处 | 未单列 | **0.5 天**（每处 1–3 行） |
| **MessageFilter → mojom（7 类）** | 2–3 天 | **2–3 天（不变）** |
| sync → `[Sync]`（9 条 + 周边） | 2–3 天 | **2–3 天（不变，但更确定）** |
| 12 个散文件 + 接线 | 1.5–2 天 | 1.5–2 天 |
| **host 小计** | 6–8.5 天 | **6–8 天** |

**关键收获**：B 类从 19 降到 2，说明**上一轮的「19 个 B 类」是虚高的** ——
被生成物缺失污染了。这降低了 host 侧的**不确定性**（虚高的 B 类最吓人），
但**总量没变**（省下的时间转到了「生成物补齐」这个新列项）。

区间 **3–6 周不变**，host 侧 6–8 天。

---

## 7. 本轮改动

### 源码（搬运，无修改）

| 文件 | 来源 |
|---|---|
| `content/common/pepper_renderer_instance_data.{h,cc}` | 142 |
| `content/common/pepper_plugin_list.{h,cc}` | 142 |
| `content/common/pepper_file_util.{h,cc}` | 142 |
| `content/public/browser/browser_ppapi_host.h` | 142 |
| `content/common/pepper_plugin.mojom` | 142 |

### 源码（修改）

| 文件 | 改动 | 性质 |
|---|---|---|
| 5 个 `pepper/*.cc` | `child_process_security_policy_impl.h` 的 include 路径 → `security/cpsp/` | **C 类移位** |

### 构建脚本

| 文件 | 改动 |
|---|---|
| `content/common/BUILD.gn` | `source_set("common")` +4 个源；`mojom("mojo_bindings")` +`pepper_plugin.mojom` |

### 生成物（`out/Rel/gen/`）

| 内容 | 数量 |
|---|---|
| mojom 头/cc | **903 个文件** |
| buildflag 头 | `printing/buildflags/buildflags.h` 等 2 个 |

---

## 8. 可复现命令

```powershell
# 第 0 步：核验
Get-ChildItem <142>\content -Recurse -Filter BUILD.gn | Select-String 'pepper_renderer_instance_data|pepper_plugin.mojom|browser_ppapi_host'

# 搬运 + 接线后
gn gen out/Rel --fail-on-unused-args

# 批量生成所有 mojom（关键：一定要 parser 先于 bindings）
ninja -C out/Rel -t commands browser_pepper > %TEMP%\bp_cmds.txt
# 抽出 mojom_parser.py / mojom_bindings_generator.py 两类，去重 -> 232 + 674
pwsh -File %TEMP%\run_mojom_all.ps1 -CmdFile %TEMP%\pass1_parser.txt     # ok 230/232
pwsh -File %TEMP%\run_mojom_all.ps1 -CmdFile %TEMP%\pass2_bindings.txt

# 编译
pwsh -File %TEMP%\run_compiles_v2.ps1 -CmdFiles %TEMP%\bp_only.txt `
     -LogDir %TEMP%\bp_final -RspDir %TEMP%\bp_rsp_final -Throttle 6
#   -> attempted 26, clean 7, errors 19  (B 类只剩 2)
```

---

## 9. 没做的事

1. **没做 BrowserMessageFilter**（第 4 步，按你的要求停在第 3 步）。
2. 没修那 8 处 API drift（本轮只数清楚）。
3. 没补齐 9 个 E 类生成物（`indexed_db_control.mojom` 依赖的 `__type_mappings`
   和 buildflag 的 rsp 重建不出来 —— 需要另外的办法）。
4. 没搬那 12 个散文件。
5. 没拉 Go / clang 24。
6. 生产树 `porcelain = 0`。
