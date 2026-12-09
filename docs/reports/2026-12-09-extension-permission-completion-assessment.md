# 四项未实现权限的补全评估与顺序建议

日期：2026-12-09
前置：[Violentmonkey 权限警告报告](2026-12-09-violentmonkey-permission-warnings.md)
结论先说：**建议从 `cookies` 开始**。

> **进展（2026-12-10）**：`cookies` 已按本页顺序完成并交付，见
> [0026 cookies 交付报告](2026-12-10-cookies-delivered.md)。
> 下一项按本页排序为 `contextMenus`。

## 评估口径

不是按「Chrome 源码有多少行」排序——那是干扰项。真正的成本由五个乘数决定：

| 乘数 | 为什么重要 |
| --- | --- |
| ① 依赖面 | 有多少 `chrome/browser/**` 依赖需要替换成 Electron 等价物。`//chrome/browser/extensions/api` 在本构建树里 **0 个 .obj、不在链接行上**，引入它是新建编译子树，不是增量。 |
| ② 已有可复用资产 | Electron 自己是否已经解决过同一底层问题（例如 `session.cookies` 已经实现了 CookieManager 访问）。 |
| ③ 语义可实现性 | 有些能力依赖 Electron 根本不带的子系统，再怎么投人都做不出来。 |
| ④ 暴力猴的实际需求面 | 全量 API 里它只用到几个方法；只做它用的部分能砍掉大量边缘语义（分区 cookie、`onChanged` 事件等）。 |
| ⑤ 可验证性 | 能否用一个本地探针做**行为级**断言（不是"命名空间存在"这种弱断言）。 |

## 关键前置发现（对所有四项都成立，且都降低成本）

`electron.exe` 的链接行里**已经有**这些 Chrome 层产物（`out/Rel/obj/electron/electron_app.ninja` 实测）：

```text
obj/chrome/common/extensions/extensions/chrome_api_permissions.obj
obj/chrome/common/extensions/extensions/chrome_extensions_api_provider.obj
obj/chrome/common/extensions/api/api_features/api_features.obj
obj/chrome/common/extensions/api/permission_features/permission_features.obj
obj/chrome/common/extensions/api/generated_api_types/cookies.obj
obj/chrome/common/extensions/api/generated_api_json_strings.lib
```

也就是说：**权限 ID 表、API 特征表、API schema（含 `cookies` 的完整 JSON schema）都已经在二进制里了**，
只是 `ElectronExtensionsClient` 只注册了 `CoreExtensionsAPIProvider` 与 `ElectronExtensionsAPIProvider`，
这两套 Chrome 层产物从未被实例化。

这意味着四项共同的第一步「非内部权限注册 + API feature + schema」**成本远低于早前估计**：
不需要新引入编译子树，只需要让 Electron 的 client 去注册已有的 provider，
再补 `ExtensionFunctionRegistry` 条目与浏览器侧实现。

> ⚠️ 但注册 `ChromeExtensionsAPIProvider` 会一次性放开 Chrome 层**全部** API 特征
> （包括 `identity`、`downloads`、`browsingData` 等本内核没有实现的）。
> 那会把「无警告但不可用」变成「声明即授予但调用失败」，比现状更糟。
> 正确做法是**只补要用到的那一个**，不要整体挂 provider。

## 四项逐项评估

### ① `cookies` —— 推荐起点

| 维度 | 评估 |
| --- | --- |
| 规模 | `cookies_api.cc` + `cookies_helpers.cc` 约 2,500 行，但**暴力猴只用 4 个方法**：`getAll` / `getAllCookieStores` / `set` / `remove`；`onChanged` 事件 **0 处引用**，可以不做。 |
| 依赖面 | 只有 **4 处** `//chrome` 依赖：`Profile::FromBrowserContext`（→ 直接用 `BrowserContext`）、`GetPrimaryOTRProfile`（Electron 无 OTR 体系，可去掉）、`ExtensionTabUtil::GetTabId/GetTabById`（→ Electron **已有** `GetElectronTabById`）、`WindowControllerList`（→ 用 0020 的 `BrowserWindows` 登记表）。 |
| 可复用资产 | **最关键**：Electron 自己的 `electron/shell/browser/api/electron_api_cookies.cc`（19 KB）已经完整实现了 `GetCookieManagerForBrowserProcess()` → `net::CookieStore` 的读/写/删，含 `set` 的 sameSite/httpOnly/expirationDate 映射。`cookies.set/remove` 的底层语义可直接照搬。 |
| 可实现性 | ✅ 完全可做。不依赖任何 Electron 缺失的子系统。 |
| 暴力猴实际用途 | `GM_cookie.list/set/delete` 三个 GM API；以及 `TabOpen` 里解析容器标签的 `cookieStoreId`（Electron 无容器标签，`getAllCookieStores` 返回单一条目即可满足）。 |
| 可验证性 | ✅ 强。可以真写一个 cookie、真读回来、真删掉，再跨页面验证 `document.cookie` 一致性。 |
| 风险 | 低。不涉及 UI、不涉及下载管线、不涉及 OAuth。 |
| **估工** | **最小**。 |

### ② `contextMenus` —— 第二

| 维度 | 评估 |
| --- | --- |
| 规模 | `context_menus_api.cc`（约 300 行）**很薄**，但真正的工作量在 `menu_manager.cc`（39 KB）+ `.h`（17 KB）。 |
| 依赖面 | `menu_manager.cc` 依赖 `Profile`、`state_store`、`ExtensionMenuIconLoader`、`guest_view`（`GuestViewBase` / `WebViewGuest`）、`blink::mojom::CustomContextMenuItem`。guest_view 那一串是**在 Electron 里没编译的**，需要条件编译或另找等价物。 |
| 可复用资产 | 部分。Electron 已有 `Menu` + `webContents.on('context-menu')`（`browser-window.ts:756` 已有用法），但那是**应用自己的菜单**，不是扩展菜单项模型。 |
| 可实现性 | ✅ 可做，但要**新建**菜单项模型 + 按扩展持久化 + 与 `context-menu` 事件接线 + 点击回传 `onClicked`。 |
| 暴力猴实际用途 | 网页右键菜单里的脚本命令。**注意**：它默认关闭（`useMenu` 设置），且 `Ve.commands?.onCommand` 那条快捷键通道是**另一件事**（见下）。 |
| 可验证性 | ⚠️ 中等。菜单是原生 UI，自动化只能验证「注册成功 / `menuManager` 里有条目 / 点击事件能回传」，真实弹出与点击需要 UI 自动化或人工。 |
| 风险 | 中。菜单是全局 UI 状态，多扩展/多窗口时容易出交叉污染。 |
| **估工** | 中。 |

### ③ `downloads` —— 第三

| 维度 | 评估 |
| --- | --- |
| 规模 | `downloads_api.cc` **347 KB**，是本仓库外最大的一块。 |
| 依赖面 | **27 处** `//chrome` 依赖，且全是硬依赖：`DownloadCoreService`、`DownloadPrefs`、`DownloadQuery`、`IconManager`、`DownloadDangerPrompt`、`BrowserWindowInterface`、HATS 情绪调查服务……这些在 Electron 里**全都不存在**。 |
| 可实现性 | ⚠️ 理论上可做，但等于**从头写一套下载管理器**：下载项生命周期、进度事件、取消/暂停/恢复、危险文件判定、文件名冲突策略。Electron 的 `session.downloadItem` 是另一套模型，不是 `chrome.downloads`。 |
| 暴力猴实际用途 | `GM_download` 的「用浏览器下载 API」模式，**默认关闭**，默认走原生 XHR 路径（这条路径已经能工作）。 |
| 可验证性 | 中等。 |
| 风险 | 高。会与已有的 `src/main/downloads.ts`（应用自己的下载功能）产生概念重叠。 |
| **估工** | 大。**当前唯一价值是让一个默认关闭的开关能打开。** |

### ④ `identity` —— 不建议做

| 维度 | 评估 |
| --- | --- |
| 规模 | **44 个文件、479 KB**，最大。 |
| 依赖面 | `identity_manager` / `IdentityManagerFactory` / `AccountConsistencyModeManager` / Gaia OAuth 流程 / `signin_switches` / 信息栏 UI。**Electron 一个都不带**，且这些属于 `//chrome/browser/signin`，引入它会拖进整个 Chrome 浏览器层。 |
| 可实现性 | ❌ **实质不可实现**。不是工作量问题，是缺子系统。 |
| 暴力猴实际用途 | 同步服务的 OAuth 授权按钮（Dropbox / OneDrive / Google Drive）。**这是唯一用途**，且用户完全可以改用 WebDAV / S3 / GitHub 走密码认证——那几条路径不碰 `identity`。 |
| 可验证性 | 需要真实第三方 OAuth 应用注册，无法本地闭环。 |
| **估工** | 不可行（若硬做，> 其余三项之和）。 |

## 建议顺序与理由

```text
cookies  →  contextMenus  →  downloads  →  identity(不做)
```

**从 `cookies` 开始**，四个理由：

1. **依赖面最小且都有现成等价物**：4 处 `//chrome` 依赖里，2 处可直接删（OTR、WindowControllerList），
   2 处有 Electron 现成实现（`GetElectronTabById`、`BrowserWindows` 登记表）。
2. **底层已经写好了一半**：`electron_api_cookies.cc` 已经解决了「怎么拿到 CookieManager、怎么把
   JS 对象映射成 `net::CanonicalCookie`」这两个最容易出错的部分。这是四项里**唯一**有可直接复用实现的。
3. **是四项里唯一"不扩大范围也能立刻见效"的**：暴力猴的 `GM_cookie` 是脚本作者实际会用的 API
   （同类脚本里很常见），补上就能真正跑通，而不是只让一个默认关闭的开关变可用。
4. **验证闭环最干净**：写 → 读 → 删，纯数据，无 UI、无外部服务、无时序依赖，
   可以做成完全确定的自动化断言。

同时它也最能验证「这套补全流程」本身是否顺畅（schema 已生成 → 注册 provider 增量 → 补函数 →
行为级探针）。**如果 cookies 走通了，剩下两项只是重复同一套动作**；如果 cookies 都走不通，
说明前置假设有问题，及早发现比在 downloads 上撞墙好。

## 关于「每完成一项就完善一项」的执行约定

每一项都按同一顺序收口，不留半成品：

1. **内核**：注册非内部权限 + API feature + `ExtensionFunctionRegistry` 条目 + 浏览器侧实现；
   写成 `docs/kernel/00NN-156-*.patch`，登记进 `runtime-manifest.json`。
2. **增量编译**：用现有 `out/Rel` 构建树增量（M2 全量编译仍暂停），核验 EXE 哈希后落到
   `app/.runtime/win-x64/electron.exe`。
3. **清单适配**：把该项从 `unavailableExtensionPermissions` 里移除，同步
   `tests/unit/extension-manifest.test.ts` 的期望值。
4. **行为级验收**：新探针必须断言真实行为（写进去能读出来），不是「命名空间存在」。
5. **回归**：本项目既有的四条验收（`verify-extension-permissions` / `probe-violentmonkey-settings` /
   `verify-violentmonkey-platform` / 全量冒烟）。
6. **文档**：更新本报告状态、M3 记录、权限报告里的「仅不再声明」表述。

## 待确认

- `cookies` 补全后，`GM_cookie` 会真正可用——这会**扩大**扩展的权限面（脚本能读写 cookie）。
  内核侧仍受 `host_permissions` 与站点授权约束，但这是从「不可用」到「可用」的实质变化。
- 是否只做暴力猴用到的 4 个方法（跳过 `getPartitionKey` 与 `onChanged`），还是做全 6 个函数？
  建议**先做 4 个**（够用、边界小），`getPartitionKey` 留到确有需求。
