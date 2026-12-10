# `identity` 通用 OAuth 半：调研、验证与实现结论

日期：2026-12-10
前置：[0029 commands 交付报告](2026-12-10-commands-delivered.md)

**结论：方向成立且值得做，但当前被两块“新基础设施”卡住，本轮未启用。**
仓库已恢复到 0029 的绿色状态（运行时 `8670AD93…7634`），`chrome.identity` 仍不存在。

---

## 一、前提已用证据确认

### 暴力猴只用通用半，而且必须同步

`sw.js` 里：

```js
// 1) getRedirectURL 的 **host**，喂给 declarativeNetRequest 做重写
{ type: 'redirect',
  redirect: { transform: { host: O.identity.getRedirectURL().split('/')[2], port: '', scheme: 'https' } } }
// 2) 开授权窗口
await O.identity.launchWebAuthFlow({ interactive: true, url: e })
```

它拿到返回的 URL 后**自己做 token 交换**（`fetch` 打 `/oauth2/token`）。
所以 `getAuthToken`（Chrome 帮扩展做 Gaia 交换）对它是多余的——
**通用半对 VM 是充分的**。

注意 `getRedirectURL()` 是**同步调用**且立即 `.split()`，这一点很关键（见第三节）。

### 别家也不是全量

| 浏览器 | `identity` 暴露的面 |
| --- | --- |
| **Firefox** | **只有** `getRedirectURL` + `launchWebAuthFlow` —— [MDN Functions 一节](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/identity#functions)就这两条 |
| Chrome / Edge | 7 函数 + 1 事件，其余 6 个全是 Google 账号专用 |

Chrome 那 6 个（`getAuthToken` / `getProfileUserInfo` / `getAccounts` /
`onSignInChanged` / `removeCachedAuthToken` / `clearAllCachedAuthTokens`）
在**没有账号体系时没有可实现的语义**。Firefox 早就得出同一结论。

**所以“只声明两个”不是我们的妥协，是照抄一个已上线多年的设计。**

### DNR 那条链路验证通过

`app/scripts/probe-dnr-redirect-transform.cjs`（已提交）：

```text
/rewrite（命中 filter） → 服务端收到 Host: localhost:<port>   ← host 被改写，path 保留
/plain  （不命中）      → 服务端收到 Host: 127.0.0.1:<port>   ← 未误伤
```

`redirect.transform` 在运行时**真的生效**，不是只有 schema 合法。
所以 VM 把各家 provider 的回调（`violentmonkey.github.io/auth_*.html`、
`127.0.0.1:45678/`）重写到 `https://<id>.chromiumapp.org/<原 path>` 这条路是通的。

---

## 二、已经写通的部分（本轮已回滚，代码形态记录在此）

回滚原因见第三节——半成品会让 `chrome.identity` 出现但不可用，比不存在更糟。

1. **本地 schema 只声明两个函数**（`identity.json`），类型 `WebAuthFlowDetails`
   带 `url` 与 `interactive`；`getRedirectURL` 用同步 `returns`，
   `launchWebAuthFlow` 用 `returns_async` 回 `responseUrl`。
2. **`kIdentity` 权限从“完全没注册”改为普通可授予**（此前
   `extensions/common/mojom/api_permission_id.mojom` 里有 `kIdentity = 85`，
   但 provider 里没登记，所以一直是 “Permission 'identity' is unknown.”）。
3. **API feature** 依赖 `permission:identity`。
4. **`launchWebAuthFlow` 的 C++ 骨架**：只接受 `https`（`http` 仅放行
   `127.0.0.1` / `::1` / `localhost`，RFC 8252 环回）、拒绝
   `interactive: false`、对返回值做**前缀校验**（必须是
   `https://<id>.chromiumapp.org/`，绝不信任应用层给的任意字符串）。
5. **请求 id 协议**代替嵌套回调：gin 没有
   `base::RepeatingCallback<void(..., base::OnceCallback<...>)>` 的转换器
   （实测报 `no member named 'FromV8'`），所以改成
   `handler(request_id, auth_url, redirect_prefix)` +
   `session.extensions.completeWebAuthFlow(id, url)`。

实测确认过 API 面是干净的：

```text
typeof chrome.identity  => "object"
keys                    => "getRedirectURL,launchWebAuthFlow"   ← 恰好两个
```

---

## 三、两个卡点（都需要新基础设施）

### 卡点 1：同步 `returns` 拿不到值 —— 需要渲染进程 custom binding

`chrome.identity.getRedirectURL()` 返回 `undefined`。

原因：Chromium 的 JSON schema `returns`（同步返回）只能由**渲染进程的
custom binding** 提供。扩展函数走 mojo 异步响应，通用绑定拿不到同步值。

**这正是 Chrome 把它写成 `[nocompile]` 并在
`chrome/renderer/resources/extensions/identity_custom_bindings.js`
里用 `apiFunctions.setHandleRequest` 自己算的原因**——那个实现只有六行：

```js
apiFunctions.setHandleRequest('getRedirectURL', function(path) {
  if (path === null || path === undefined) path = '/';
  else path = String(path);
  if (path[0] !== '/') path = '/' + path;
  return 'https://' + id + '.chromiumapp.org' + path;
});
```

**而 VM 是同步调用后立刻 `.split('/')[2]`**，所以这条不能退化成 Promise。

要在我们这边做，需要给 Electron 的渲染进程补一套 custom binding 注册
（`core_extensions_renderer_api_provider.cc` 里有先例：
`RegisterCustomBinding("context_menus", ...)` + GRD 资源 ID 映射）。
这是一块**新的、可复用的**基础设施，不止为 identity 服务。

### 卡点 2：`launchWebAuthFlow` 崩渲染进程

调用后浏览器进程被杀。症状与 0027 `contextMenus` 的经历一致：
`Params::Create` 失败 → `EXTENSION_FUNCTION_VALIDATE` → `BadMessage()` →
渲染进程以 `RESULT_CODE_KILLED_BAD_MESSAGE` 结束。

需要按 0027 的结论处理：**不用生成的 `Params::Create` 手工逐字段解析**
（或确认 schema 与生成代码的偏差）。

---

## 三补、渲染进程 custom binding 的尝试记录（2026-12-10 第二轮）

按原计划先补 custom binding 基础设施，走了三步、全部编译通过：

1. `extensions/renderer/resources/identity_custom_bindings.js` —— 照 Chrome 的实现
   （`apiBridge.registerCustomHook` + `apiFunctions.setHandleRequest('getRedirectURL', ...)`，
   纯 JS，不需要 native 辅助）。
2. 资源登记：`extensions/renderer/resources/BUILD.gn` 的 `generate_grd` `input_files`
   加进该文件；**已验证资源真的进包**——
   `out/Rel/gen/extensions/grit/extensions_renderer_generated_resources.h:44`
   有 `IDR_EXTENSIONS_RENDERER_GENERATED_IDENTITY_CUSTOM_BINDINGS_JS 45919`。
3. 关联：`core_extensions_renderer_api_provider.cc` 加脚本映射
   `{"identity", IDR_...}`，并按 `contextMenus` 的形态注册了 native handler
   （`IdentityCustomBindings`，空的 `AddRoutes`）。

**结果：`chrome.identity.getRedirectURL()` 仍然返回 `undefined`。**

已排除的因素：

- 资源没进包 —— **否**，IDR 常量已生成；
- 缺 native handler —— **否**，已注册；
- feature 需要 `custom_bindings` 开关 —— **否**，源码里没有这个字段，且 Chrome 的
  `_api_features.json` 里 `identity` 段与我们的形状完全相同
  （`dependencies` + `contexts`）。

**仍未定位**：脚本已打包、handler 已注册，但绑定没有被激活。

一个值得注意的对照：`context_menus_custom_bindings.js` 在我们构建里**确实生效**
（0027 观察到的 `generatedId` 注入就是它做的），说明机制本身可用。两者的差异是
Chrome 给 `identity` 注册的是 **`IdentityHooksDelegate`**（`RegisterHooksDelegate`）
而不是 native handler —— 下一步应该先确认 script 映射的消费方到底按什么 key 查找，
以及 hooks delegate 是否是激活的必要条件。

## 三补二、定位结果（第二轮追查）

把「API 名 → 脚本」的消费路径追到了分岔点：

**1. 脚本映射怎么被消费**

`CoreExtensionsRendererAPIProvider::PopulateSourceMap()`
（`core_extensions_renderer_api_provider.cc:168`）只填一张
**脚本名 → 资源 ID** 的表；`Dispatcher` 构造时调用它（`dispatcher.cc:309`）。

真正取源只有两处（其余是单测）：

- `ModuleSystem::LoadScript(module_name)` → `source_map_->GetSource(...)`
  （`module_system.cc:602`）—— 但 `loadScript()` 在 JS 里**只被用于 mojo 绑定**
  （`keep_alive.js`、`mime_handler_private_custom_bindings.js`），不涉及 API 自定义绑定；
- 用户脚本注入器（`user_script_injector.cc`、`user_script_set.cc`），无关。

所以 API 的自定义绑定脚本**不是**走 `loadScript` 进来的。

**2. API 绑定怎么选 hooks**

`APIBindingsSystem::CreateAPIInstance`（`api_bindings_system.cc:87-92`）：

```cpp
auto iter = binding_hooks_.find(api_name);
if (iter != end) hooks = std::move(iter->second);
else             hooks = std::make_unique<APIBindingHooks>(api_name, &request_handler_);
```

也就是说：**每个 API 可以有一个注册在它名字下的 hooks delegate**，没有就用默认的。

**3. 这就是两边的差异**

| | `contextMenus`（在我们构建里能生效） | `identity`（我尝试的写法） |
| --- | --- | --- |
| 注册的东西 | `RegisterNativeHandler("context_menus", ContextMenusCustomBindings)`（**模块名带下划线**） | `RegisterNativeHandler("identity", IdentityCustomBindings)` |
| Chrome 侧的 identity | — | **`RegisterHooksDelegate("identity", IdentityHooksDelegate)`** |

**结论（待验证）**：`RegisterNativeHandler` 只让 `require('identity')` 能拿到一个
native 模块，**并不会让绑定系统去执行 `identity_custom_bindings.js`**；
真正把脚本挂上去的是 **hooks delegate**，而 Chrome 给 identity 注册的正是它。

下一步应当：注册一个 `IdentityHooksDelegate`（哪怕 `InitializeTemplate` 空实现），
确认脚本是否随之执行；若仍不执行，再顺着 `APIBindingHooks::InitializeTemplate`
→ `delegate_->InitializeTemplate` 往 `binding.js` 里找脚本被 `require` 的地方。

## 三补三、激活点找到了

完整的加载链：

```
CoreExtensionsRendererAPIProvider::PopulateSourceMap()
  → 填 ResourceBundleSourceMap（API 名 → 资源 ID）
        ↓
APIBinding 创建
        ↓
ModuleSystem::OnNativeBindingCreated(api_name, api_bridge_value)
  → if (source_map_->Contains(api_name))
        LoadModuleWithNativeAPIBridge(api_name, api_bridge_value)   ← 执行脚本
        SetPrivateProperty(modules, api_name, exports)
        ↓
identity_custom_bindings.js 里的 apiBridge.registerCustomHook(...)
  → apiFunctions.setHandleRequest('getRedirectURL', ...)
```

关键代码在 `extensions/renderer/module_system.cc:504-526`，注释写得很直白：
「We need to load the custom bindings and store them in our modules」。

两个已排除的干扰项：

- **不是排序问题**：`kSources` 是 `base::MakeFixedFlatMap`，它在**编译期排序**
  （`base/containers/fixed_flat_map.h:100-103` 的示例就接受乱序输入），所以我把
  `{"identity", ...}` 插在 `contextMenus` 旁边不会导致查不到。
- **不是资源缺失**：`IDR_..._IDENTITY_CUSTOM_BINDINGS_JS 45919` 已生成。
- **不是缺 native handler**：已注册。

**所以剩下的可能是**：`OnNativeBindingCreated` 对 identity 根本没被调用，或
`api_name` 传进来的不是 `"identity"`。下一步应当**在这个函数里加一次临时埋点**
（打印 `api_name` + `source_map_->Contains()` 的结果），一次编译即可定位——
这是纯诊断，不需要再猜。

## 三补四、埋点否证了上一轮的结论

在 `ModuleSystem::OnNativeBindingCreated` 里加了临时埋点（写
`D:/bao-ns-trace.log`），重新编译并加载一个同时声明 `identity` 与 `contextMenus`
的扩展。

**结果：trace 文件根本没被创建——该函数一次都没被调用，连 `contextMenus` 都没有。**

已验证埋点确实编进了二进制（`bao-ns-trace.log` 字符串在 exe 里），所以不是
「没重编」。

**因此上一轮「激活点是 OnNativeBindingCreated」的结论是错的。** 我们扩展页的
API 绑定不走那条路径。

剩下唯一还没排除的入口是 `ModuleSystem::LoadModule`（`module_system.cc:656`，
`Require` 在 `:316` 调它），它同样会走
`LoadModuleWithNativeAPIBridge` → `source_map_->GetSource`。也就是说脚本很可能
是被 JS 侧 `require('<apiName>')` 拉起来的，而不是由 C++ 在绑定创建时推下去。

**下一步**：直接查是谁 `require('contextMenus')`——那是唯一确定能跑通的实例，
顺着它就能知道 identity 缺了什么。这比继续在 C++ 侧猜要快得多。

## 四、下一步（建议顺序）

1. **先补渲染进程 custom binding 能力**（卡点 1）
   这是通用基础设施：注册表 + GRD 资源 + `setHandleRequest`。
   做完 `getRedirectURL` 就是六行 JS。
2. **再修 `launchWebAuthFlow` 的解析崩溃**（卡点 2），照 0027 的手工解析法。
3. **然后做授权窗口**（B 方案）：
   - 独立小窗（约 480×640、固定尺寸）
   - 顶部**只读来源条**由外壳渲染：`🔒 host` + 右侧扩展名，不显示 path
   - 该 `WebContents` **不挂 page preload、不注入扩展**（这是 B 相对 A 的核心收益）
   - `WillStartRequest` 层拦 `https://<id>.chromiumapp.org/*`，
     **必须在发网络请求前**（那个域不是我们的）
   - 用户关闭 → 空字符串 → `The user did not approve access.`
4. **验收**：假 OAuth 服务 + DNR 重写 + 真实走完「拦截 → 拿到 code」全链路。

粗估：卡点 1 约 1 轮，卡点 2 半天，授权窗口 + 验收约 1–2 轮。

---

## 五、一句话总结

**方向对、前提已证、API 形状照 Firefox 是对的**——但“同步返回”和“授权窗口”
这两件事各自需要我们补一块基础设施，不是照抄 Chrome 的几个文件就能完成。
在补完之前，`chrome.identity` 保持不存在是正确的：**声明了却返回 `undefined`
或崩渲染进程，比没有更糟**。
