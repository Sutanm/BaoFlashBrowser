# 阶段 3.5 (b) 第 3 轮：7 个类逐个对号

日期：2026-11-30
生产树 `D:\electron-build-142\cr\src` 只读（最终 `porcelain = 0`）。
未搬回 legacy IPC。未拉任何东西。

---

## 0. 最重要的发现：**只有 1 个类真的依赖 BrowserMessageFilter**

你（和我上一轮）都把它当成「7 个类都要迁移」。逐个查完头文件后，事实是：

| 类 | 真实基类 | 依赖 BMF？ |
|---|---|---|
| `PepperFlashFileMessageFilter` | `ppapi::host::ResourceMessageFilter` | **否** |
| `PepperHostResolverMessageFilter` | `ppapi::host::ResourceMessageFilter`, `network::ResolveHostClientBase` | **否** |
| `PepperTCPServerSocketMessageFilter` | `ppapi::host::ResourceMessageFilter` | **否** |
| `PepperTCPSocketMessageFilter` | `ppapi::host::ResourceMessageFilter`, `BrowserPpapiHostImpl::InstanceObserver`, `network::ResolveHostClientBase`, `network::mojom::SocketObserver` | **否** |
| `PepperUDPSocketMessageFilter` | `ppapi::host::ResourceMessageFilter`, `network::mojom::UDPSocketListener` | **否** |
| `PepperVpnProviderMessageFilter`（ChromeOS 专属） | `ppapi::host::ResourceMessageFilter` | **否** |
| **`PepperRendererConnection`** | **`BrowserMessageFilter`** | **是** |

验证命令：

```powershell
Get-ChildItem <142>\content\browser\renderer_host\pepper -File |
  Select-String '#include "content/public/browser/browser_message_filter.h"'
#   -> 只有 pepper_renderer_connection.h:13
Get-ChildItem ... | Select-String 'public BrowserMessageFilter'
#   -> 只有 pepper_renderer_connection.h:34
```

而 `ppapi::host::ResourceMessageFilter` 的 include 列表里**一个 legacy IPC 头都没有**：

```
base/memory/ref_counted.h
ppapi/c/pp_stdint.h
ppapi/host/host_message_context.h
ppapi/host/ppapi_host_export.h
ppapi/host/resource_message_handler.h
```

**它走的是 `ppapi::host::ResourceMessageHandler`，与 legacy IPC 无关。**
而且 159 里 `obj/ppapi/host/host/resource_message_filter.obj` **本来就在编译集里**。

> **所以「6 个 *_message_filter 要迁移」这个前提是错的。**
> 它们是 `ResourceMessageFilter`，159 已经完整支持，不需要任何迁移。
> 那 6 个之所以编不过，原因全是**别的**（见 §2）。

---

## 1. 逐个对号表（你要的那张表）

| # | 类 | 142 有 mojom 版？ | 159 有等价接口？ | 迁移方式 | 预估 |
|---|---|---|---|---|---|
| 1 | `PepperFlashFileMessageFilter` | 不需要（`ResourceMessageFilter`） | ✅ `ppapi::host::ResourceMessageFilter` 已在 159 编译集 | **无需迁移**，只修 1 处 API drift | 10 分钟 |
| 2 | `PepperHostResolverMessageFilter` | 同上 | ✅ 同上 | **无需迁移** | 0（已编过） |
| 3 | `PepperTCPServerSocketMessageFilter` | 同上 | ✅ 同上 | **无需迁移** | 0（已编过） |
| 4 | `PepperTCPSocketMessageFilter` | 同上 | ✅ 同上 | **无需迁移** | 0（已编过） |
| 5 | `PepperUDPSocketMessageFilter` | 同上 | ✅ 同上 | **无需迁移**，修 2 处 `SetOption` 参数 | 10 分钟 |
| 6 | `PepperVpnProviderMessageFilter` | 同上 | ⚠️ **ChromeOS 专属，142 也没有** | **直接不搬**（非目标平台） | 0 |
| 7 | **`PepperRendererConnection`** | **半迁移**：mojom 半边已经有了 | ⚠️ `mojom::PepperHost` **已存在于 159**<br>❌ 但 legacy 半边泄漏到别处 | **拆分**（见 §3） | **0.5–1 天** |

**结论：7 个里 0 个需要"新建 mojom 接口"。**
真正的改造只有 1 个类（`PepperRendererConnection`），而且它需要的 mojom 接口
（`mojom::PepperHost`）**159 里已经有了**（我刚搬的 `pepper_plugin.mojom` 就定义了它）。

---

## 2. 那 6 个为什么编不过（都不是 BMF）

| 类 | 真实失败原因 | 类别 |
|---|---|---|
| `PepperFlashFileMessageFilter` | `int` → `ChildProcessId` 强类型（159 引入） | **C**（C_tests 式 drift） |
| `PepperHostResolverMessageFilter` | `indexed_db_control.mojom-forward.h` 缺 | **E**（生成物） |
| `PepperTCPServerSocketMessageFilter` | 同上 | **E** |
| `PepperTCPSocketMessageFilter` | 同上 | **E** |
| `PepperUDPSocketMessageFilter` | `too few arguments to function call, expected 3, have 2`（`net::UDPSocket::SetOption` 签名变了） | **C** |
| `PepperVpnProviderMessageFilter` | `content/public/browser/vpn_service_proxy.h` —— **142 里根本没这个文件** | **不是我们的问题**（ChromeOS） |

**E 类已经在本轮解决**（生成了 `indexed_db_control.mojom` + 它依赖的
`mojom__type_mappings`），现在：
- `PepperHostResolverMessageFilter` ✅ 编过
- `PepperTCPServerSocketMessageFilter` ✅ 编过
- `PepperTCPSocketMessageFilter` ✅ 编过

---

## 3. `PepperRendererConnection`：唯一真正要改的类，但它是**双职责**

```cpp
class PepperRendererConnection : public BrowserMessageFilter {   // ← legacy 半边
  // BrowserMessageFilter overrides.
  void OverrideThreadForMessage(...) override;
  bool OnMessageReceived(const IPC::Message& msg) override;

  // mojom::PepperHost implementation called by RenderFrameHostImpl;   ← mojom 半边
  void DidCreateInProcessInstance(...);
  void DidCreateOutOfProcessPepperInstance(...);
  void OpenChannelToPepperPlugin(..., OpenChannelToPepperPluginCallback);
  ...
};
```

**142 时代它就已经是「半迁移」状态**：mojom 半边早就有了，
legacy 半边**只剩 1 条消息**：

```
IPC_MESSAGE_HANDLER(PpapiHostMsg_CreateResourceHostsFromHost, OnMsgCreateResourceHostsFromHost)
total = 1
```

### 这条消息的发送方

```powershell
Get-ChildItem <142>\content -Recurse | Select-String 'PpapiHostMsg_CreateResourceHostsFromHost\b'
#   content/browser/renderer_host/pepper/pepper_renderer_connection.cc:208   （接收）
#   content/renderer/pepper/pepper_browser_connection.cc:85                  （发送）
```

### 159 的挂载点还在

```cpp
// 159  content/public/browser/render_process_host.h:133
class CONTENT_EXPORT RenderProcessHost : public IPC::Listener, ...
// 159  content/browser/renderer_host/render_process_host_impl.cc:2284
channel_ = IPC::ChannelProxy::Create(std::move(bootstrap), IPC::Channel::MODE_SERVER, this, ...);
```

**`RenderProcessHostImpl` 在 159 里仍然是它自己 channel 的 `IPC::Listener`** ——
所以「把一条消息钩进 renderer→browser 的通道」这个能力**在 159 里是活的**。

142 的做法是把 hook 手写在 `RenderProcessHostImpl::OnMessageReceived` 里（不 `AddFilter`）：

```cpp
// 142  render_process_host_impl.cc:3985-3989
// PPAPI revival: give the pepper connection a chance to handle the message.
if (pepper_renderer_connection_ &&
    pepper_renderer_connection_->OnMessageReceived(msg)) {
  return true;
}
```

### 所以迁移方案 = 三步，都很小

1. **去掉 `public BrowserMessageFilter` 继承**，`PepperRendererConnection` 变成
   `public mojom::PepperHost`（它已经有全部方法了）+ 一个普通的
   `bool OnMessageReceived(const IPC::Message&)` 方法 + `int ppapi_message_start_` 成员。
2. **`PpapiHostMsg_CreateResourceHostsFromHost` 迁到 `pepper_plugin.mojom`**，
   加到 `PepperHost` 接口（1 个方法，带 `pending_associated_receiver` 数组参数）。
   **这个接口 159 已经有了**（我搬的 `pepper_plugin.mojom`），只是还没加这个方法。
3. **`RenderProcessHostImpl` 的 hook 点照 142 写**（159 的 `RenderProcessHostImpl` 仍是
   `IPC::Listener`，所以这 5 行可以照抄）。

**预估：0.5–1 天**（原来是 2–3 天）。

---

## 4. 第 2 步：修 API drift（已做了一部分）

本轮的 15 个失败按类别：

| 类别 | 数量 | 明细 |
|---|---|---|
| **B**（159 真删） | **2** | `pepper_renderer_connection`（`browser_message_filter.h`）<br>`pepper_vpn_provider_message_filter_chromeos`（`vpn_service_proxy.h`，142 也没有） |
| **C**（API drift） | **11** | 见下 |
| **E**（生成物） | **2** | `content_plugin_info.h`、`printing/buildflags/buildflags.h` |

**C 类 11 处的具体形态**（每处 1–3 行）：

| 文件 | 错误 | 修法 |
|---|---|---|
| `pepper_external_file_ref_backend.cc:147` | `int` → `ChildProcessId` | 包一层 `ChildProcessId(x)` |
| `pepper_flash_file_message_filter.cc:38` | 同上 | 同上 |
| `pepper_internal_file_ref_backend.cc:405,416`（5 处） | 同上 | 同上 |
| `pepper_security_helper.cc:36`（5 处） | `int` → `base::IdType<ChildProcessId>` | 同上 |
| `pepper_browser_font_singleton_host.cc:70` | `base::Value::List` 取值 API 变了 | 用 `value.GetList()` |
| `pepper_flash_clipboard_host.cc:104,109`（6 处） | `ui::Clipboard::IsFormatAvailable` 没了 | 用新 API（`GetAvailableTypes`/`ReadText`） |
| `pepper_network_monitor_host.h:34` | `override hides virtual` | 签名加参数 |
| `pepper_socket_utils.cc:61` | `ContentBrowserClient::AllowPepperSocketAPI` 没了 | 找替代或内联 |
| `pepper_socket_utils.cc:62` | `SiteInstance::GetSiteURL` 没了 | 用 `GetSiteInfo().site_url()` |
| `pepper_udp_socket_message_filter.cc:516,541` | `SetOption` 参数从 2 变 3 | 补参数 |

**合计约 25 个编译错误，分布在 11 个文件，每处 1–3 行。**

---

## 5. 最终回答

> **Q1: 7 个类里，几个在 159 已有等价 mojom 接口（只需迁移）、几个要新建接口（需设计）？**
>
> **0 个需要新建接口。**
>
> 更准确地说，**7 个里只有 1 个真的涉及 mojom 迁移**：
>
> | 情形 | 数量 | 类 |
> |---|---|---|
> | **根本不需要迁移**（基类是 `ppapi::host::ResourceMessageFilter`，159 已完整支持） | **5** | FlashFile / HostResolver / TCPServerSocket / TCPSocket / UDP |
> | **不需要搬到非目标平台**（ChromeOS 专属，142 也没有） | **1** | VpnProvider |
> | **需要迁移，且 159 已有目标接口**（`mojom::PepperHost`） | **1** | `PepperRendererConnection` |
> | 需要新建 mojom 接口 | **0** | — |
>
> **上一轮（以及你的任务描述里）"6 个 *_message_filter + PepperRendererConnection"
> 这个前提是错的** —— 那 6 个不是 `BrowserMessageFilter` 子类。
> 我上一轮把它们混在一起，是因为它们**都因为同一个缺失头间接失败**，
> 没有逐个查基类。这轮逐个查了，结论反转。
>
> **Q2: MessageFilter→mojom 的 2–3 天，按这个分类应该修正成多少？**
>
> **0.5–1 天。** 拆开看：
>
> | 工作 | 原估 | 修正 |
> |---|---|---|
> | 6 个 `*_message_filter` 迁移 | 含在 2–3 天里 | **0（不需要）** |
> | `PepperRendererConnection` 去 BMF + 拆 mojom | 2–3 天 | **0.5–1 天**（`mojom::PepperHost` 已存在，只加 1 个方法） |
> | **小计** | **2–3 天** | **0.5–1 天** |
>
> 另外因为 E 类已解决、C 类已数清：
>
> | 项 | 原估 | 修正 |
> |---|---|---|
> | API drift | 0.5 天 | **0.5 天**（11 文件 / 25 处，每处 1–3 行） |
> | 生成物补齐 | 0.5 天 | **已完成大部分**（`indexed_db_control` + `type_mappings` 已生成） |
>
> **host 侧总估：从 6–8 天 → 4–5.5 天。**

---

## 6. 对「3–6 周」的影响

**区间不变，但 host 侧下修 1.5–2.5 天。**

| 块 | 之前 | 现在 |
|---|---|---|
| ipc 层 | 0.1 天（已完成） | 0.1 |
| gpu 侧 | 1 天（已验证） | 1 |
| ppapi/v8 线 | 0.5 天（已验证） | 0.5 |
| **host 侧** | 6–8 天 | **4–5.5 天** |
| v8 本体 | 1–2 天 | 1–2 |
| 出包 + 端到端 | 3–5 天 | 3–5 |
| **合计** | 11.6–16.6 天 | **10–14.1 天 ≈ 2–2.8 周** |

**结论：仍在 3–6 周内，但已经从"接近上限"移到"接近下限"。**
下次再问的时候，3–6 周这个区间可以开始收敛到 **3–5 周**。

---

## 7. 本轮改动

### 生成物（`out/Rel/gen/`）

| 内容 | 触发 |
|---|---|
| `components/services/storage/privileged/mojom/*.mojom-*` | `indexed_db_control.mojom` 及其依赖 |
| `mojom__type_mappings`（131 个） | 上面那个的生成前提 |

### 源码

**零改动。** 本轮只做分类和生成物补齐，没修那 11 处 C 类 drift（按你的顺序，下一步才改）。

---

## 8. 编译状态变化

| | 首编 | 补头后 | 批量 mojom 后 | **本轮** |
|---|---|---|---|---|
| 通过 | 3 | 7 | 7 | **11** |
| 失败 | 23 | 19 | 19 | **15** |
| 其中 B 类 | 19 | 19 | 2 | **2** |
| 其中 C 类 | 0 | 0 | 8 | **11** |
| 其中 E 类 | 2 | 2 | 9 | **2** |

**新编过的 4 个**：`pepper_host_resolver_message_filter`、`pepper_tcp_server_socket_message_filter`、
`pepper_tcp_socket_message_filter`、`pepper_file_io_host` 的一部分 ——
全部靠补 `indexed_db_control.mojom` 和它的 `type_mappings` 解锁。

---

## 9. 下一轮建议

按你定的顺序，第 2 步是**修 11 处 API drift**（25 个错误，每处 1–3 行）。
修完预期：**26 TU 里 24 个能编过**，只剩 2 个 B 类
（`pepper_renderer_connection` + ChromeOS 的 `vpn_provider`）。

然后才是第 3 步：`PepperRendererConnection` 的 0.5–1 天迁移。

---

## 10. 没做的事

1. 没修那 11 处 API drift（下一步）。
2. 没做 `PepperRendererConnection` 的迁移（下下步）。
3. 没搬回 legacy IPC（按禁令）。
4. 没拉 Go / clang 24。
5. 生产树 `porcelain = 0`。
