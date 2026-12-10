# 交接提示词 v2：实现 `chrome.identity` 的通用 OAuth 半

> ## ⛔ 已被否决（2026-12-10 晚，本文不要再用）
>
> 本文是 v2，曾被当作最新结论。它给出的方案（原生 hooks delegate + `RequestResult
> ::return_value` 同步返回）**是对的，也已经落地**；但本文对 DNR 的判断是**错的**：
> 它认定「DNR 的 `redirect.transform` 不作用于 302 目标」，实际上 DNR 没有问题——那
> 是探针自己的 `urlFilter` 写成了 `|…/callback|`，尾部 `|` 锚定 URL 结尾，而 302
> 目标带 `?code=X`，于是匹配不上。
>
> 见 [DNR 判定证伪报告](2026-12-10-dnr-302-verdict.md)。identity 已完成，见
> [identity 交付报告](2026-12-10-identity-delivered.md)。

> 用法：把下面整段（从「## 任务」开始）作为新会话的第一条消息。
> **本文件取代 v1（`2026-12-10-identity-handoff-prompt.md`）**：v1 的「下一步：查谁
> `require('contextMenus')`」是建立在一次**伪证**上的（见「已验证的事实 5」），作废。

---

## 任务

在 `D:\java_workspace\BaoFlashBrowserNext`（主仓库）+ `D:\electron-build-156\cr\src`
（Electron/Chromium 156 内核树）里实现 `chrome.identity` 的**通用 OAuth 半**：

- `identity.getRedirectURL(path?)` —— **同步**返回 `https://<extension-id>.chromiumapp.org<path>`
- `identity.launchWebAuthFlow({url, interactive})` —— 开授权窗口，拦到回调 URL 后 resolve

只做这两个。Chrome 另外 6 个函数（`getAuthToken` / `getProfileUserInfo` / `getAccounts` /
`onSignInChanged` / `removeCachedAuthToken` / `clearAllCachedAuthTokens`）全部依赖 Google
账号体系，**没有诚实实现，一律不要声明**——Firefox 就是这么做的（MDN 的 Functions
一节只有这两个）。

**当前状态：全部已回滚，两边仓库都是干净的。零交付。** 下面的事实都已核实过，可以直接用。

---

## 已验证的事实（不要重新推导）

### 1. 暴力猴只用这两个，而且 `getRedirectURL` 必须同步

`vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip` → `sw.js`：

```js
// 拿 getRedirectURL 的 host，喂给 declarativeNetRequest 做重写
{ type: 'redirect',
  redirect: { transform: { host: O.identity.getRedirectURL().split('/')[2], port: '', scheme: 'https' } } }
// 开授权窗口
await O.identity.launchWebAuthFlow({ interactive: true, url: e })
```

`getRedirectURL()` 是**同步调用后立刻 `.split()`**。退化成 Promise 会让 VM 抛
`TypeError`，所以同步返回是硬要求。VM 拿到回调 URL 后**自己做 token 交换**
（`fetch` 打 `/oauth2/token`），所以它不需要 `getAuthToken`。

注意 VM 是 MV3，代码跑在 **Service Worker** 里——验收必须在 SW 上下文也过一遍，
不能只在扩展页（`options/index.html`）验。

### 2. DNR `redirect.transform` 运行时真的生效（已验证，探针已提交）

`app/scripts/probe-dnr-redirect-transform.cjs` 的结论：

```
/rewrite（命中 filter） → 服务端收到 Host: localhost:<port>   ← host 被改写，path 保留
/plain  （不命中）      → 服务端收到 Host: 127.0.0.1:<port>   ← 未误伤
```

所以「VM 把 provider 回调重写到 `chromiumapp.org`，我们再拦」这条路是通的。

### 3. 权限常量与注册

- `extensions/common/mojom/api_permission_id.mojom:112` 有 `kIdentity = 85`
- 但 `electron/shell/common/extensions/electron_extensions_api_provider.cc` **没登记**它，
  所以现在是 `Permission 'identity' is unknown.`
- 参照同文件的 `kCookie` / `kContextMenus` 加一行可授予项即可

### 4. `getRedirectURL` 在 Chrome 里是 JS 自定义绑定，不是 C++ 扩展函数

`chrome/common/extensions/api/identity.webidl`：`[nocompile] static DOMString getRedirectURL(optional DOMString path);`
实现六行，在 `chrome/renderer/resources/extensions/identity_custom_bindings.js`：
`apiBridge.registerCustomHook` + `apiFunctions.setHandleRequest('getRedirectURL', …)`。

**但这个形态我们不必照抄**——见事实 6。

### 5. 扩展页 API 绑定的激活点就是 `ModuleSystem::OnNativeBindingCreated`
（本轮新增，含一次伪证的复盘）

完整的加载链：

```
CoreExtensionsRendererAPIProvider::PopulateSourceMap()   （core_extensions_renderer_api_provider.cc:168）
  → 填 ResourceBundleSourceMap（脚本名 → 资源 ID）
        ↓
chrome.<api> 的 lazy accessor 被访问（native_extension_bindings_system.cc:666 / :695）
        ↓
CreateRootBinding（native_extension_bindings_system.cc:256-270）
  → ModuleSystem::OnNativeBindingCreated（module_system.cc:504）
  → if (source_map_->Contains(api_name))
        LoadModuleWithNativeAPIBridge(api_name, api_bridge_value)   ← 执行脚本
```

**硬证据（用当前运行时即可复现，不需要重编）**：

1. 运行时 `.runtime/win-x64/electron.exe` 是
   `8670AD93E25A06DEA14F8FF09CA90316566B7E061E5154606A342B47BE1D7634`（279,415,296 B）。
2. `node scripts/probe-extension-context-menus.cjs` 跑通，其中
   `chrome.contextMenus.create()` **同步返回 id**（`"baoRoot"` / `"baoRoot2"` / `"baoChild"`）。
3. `electron/shell/common/extensions/api/context_menus.json` 里 `create`
   **只有 `returns_async`，没有 `returns`** ⇒ 那个同步值不可能来自 schema，也不可能来自
   浏览器进程的异步回复。
4. 只能来自 `context_menus_handlers.js:137` 的 `return id`（由
   `context_menus_custom_bindings.js` 的 `setHandleRequest` 拉起）；而
   `api_binding.cc:643-646` 只在 `HANDLED` 时把 `return_value` 同步返回 ⇒ 那份 JS
   **确实被执行过** ⇒ `OnNativeBindingCreated` **确实被调用**。

**v1 的「埋点否证」是伪证**：那次埋点用文件 I/O 写
`D:/bao-ns-trace.log`，但执行它的是**沙箱渲染进程**（探针的 BrowserWindow 是
`sandbox: true`），Windows 沙箱渲染进程写不到 `D:\`，写失败是静默的——于是
「文件没创建」被读成「函数没调用」。「字符串在 exe 里」只能证明代码在，不能证明跑过。

**教训（写探针时照做）**：渲染进程的埋点**不要用文件 I/O**，用 `console.log`
（进 app stdout）或 `base::debug` 通道。同理，判断成败不要靠 grep 日志行。

### 6. 同步返回可以纯原生实现：`RequestResult::return_value`

`APIBindingHooks::RequestResult::return_value`（`api_binding_hooks.h:60`）在
`code == HANDLED` 时会被原样 `Return` 给调用方（`api_binding.cc:644-645`）。
**原生 hooks delegate 就能给同步返回值**，上游两个现成先例：

- `runtime.getURL` —— `extensions/renderer/api/runtime_hooks_delegate.cc:400-403`
  ```cpp
  RequestResult result(RequestResult::HANDLED);
  result.return_value = gin::StringToV8(isolate, url.spec());
  return result;
  ```
- `i18n.getMessage` —— `i18n_hooks_delegate.cc:305`

所以 `getRedirectURL` **不需要** JS 自定义绑定，`GRD` / `IDR` / 源映射全部不用碰：

| | JS 自定义绑定（v1 的做法，已回滚） | 原生 hooks delegate（用这个） |
| --- | --- | --- |
| GRD / IDR / `resources/BUILD.gn` | 需要 | 不需要 |
| 源映射 `{"identity", IDR_…}` | 需要 | 不需要 |
| 依赖 `source_map_->Contains()` 才算激活 | 是 | 否 |
| 覆盖扩展页 + Service Worker | 依赖 worker 侧 module_system | 是：`dispatcher.cc:1578-1588` 的 `CreateBindingsSystem` 对 worker 路径（`:644` 调用）同样遍历 `AddBindingsSystemHooks` |
| 与上游方向 | `bindings.md` 明说 JS hooks「will be deprecated」 | 官方推荐 native hooks |

`getRedirectURL` 走 `HANDLED` 就**不发 IPC**，浏览器侧不需要为它登记任何实现。

### 7. `launchWebAuthFlow` 当前会崩渲染进程（独立 bug，还没修）

症状与 0027 `contextMenus` 完全一致：`Params::Create` 失败 → `EXTENSION_FUNCTION_VALIDATE`
→ `BadMessage()` → 渲染进程以 `RESULT_CODE_KILLED_BAD_MESSAGE`（exit code 3）结束。

**修法已知**：照 0027 的结论，别用生成的 `Params::Create`，手工逐字段从
`args()[0].GetDict()` 解析（未知键忽略）。参见
`docs/reports/2026-12-10-context-menus-delivered.md`「三个非显然的坑」①。

### 8. 落点清单（照 0027/0028/0029 的既有形态）

| 件 | 文件 | 形态 |
| --- | --- | --- |
| schema | `electron/shell/common/extensions/api/identity.json` | 加到同目录 `BUILD.gn` 的 `generated_json_strings` `sources`（`context_menus.json` 就在那） |
| API feature | `electron/shell/common/extensions/api/_api_features.json` | `"identity": {"dependencies": ["permission:identity"], "contexts": ["privileged_extension"]}` |
| 权限 feature | `electron/shell/common/extensions/api/_permission_features.json` | `"identity": {"channel": "stable", "extension_types": ["extension"]}` |
| 权限常量登记 | `electron/shell/common/extensions/electron_extensions_api_provider.cc` | 参照 `kContextMenus` 加 `{mojom::APIPermissionID::kIdentity, "identity"}` |
| renderer 同步返回 | **新文件** `electron/shell/renderer/extensions/api/identity_hooks_delegate.{h,cc}` | 照抄 `RuntimeHooksDelegate` 的 `HandleRequest` 派发 + `ParseArgumentsToV8` |
| 注册 delegate | `electron/shell/renderer/extensions/electron_extensions_renderer_api_provider.cc` → `AddBindingsSystemHooks` | `bindings->RegisterHooksDelegate("identity", std::make_unique<IdentityHooksDelegate>());` |
| 新文件入编译 | `electron/filenames.gni` 的 `lib_sources_extensions` | `shell/renderer/extensions/api/…`（该 list 已含 `:931-934` 四行 renderer/extensions 文件） |
| `launchWebAuthFlow` | `electron/shell/browser/extensions/api/identity/identity_api.{h,cc}` | 函数注册在 `electron/shell/browser/extensions/electron_extensions_browser_api_provider.cc:642` 附近（`registry->RegisterFunction<…>()`） |

`getRedirectURL` 的实现要点：

```cpp
// path 从 signature->ParseArgumentsToV8() 的 parse_result.arguments[0] 取，
// 可选参数会被填 v8 null；语义照 Chrome：
//   null/undefined → "/"；首字符不是 '/' 则补 '/'
RequestResult result(RequestResult::HANDLED);
result.return_value = gin::StringToV8(
    isolate, "https://" + script_context->GetExtensionID() + ".chromiumapp.org" + path);
return result;
```

扩展 id 用 `script_context->GetExtensionID()`（`ScriptContext`，见
`get_script_context.h` 的 `GetScriptContextFromV8ContextChecked(context)`），
**不要**信任应用层传入的任何字符串。

---

## 已排除的方向（**别重复**）

1. **❌ 资源没进包** —— v1 已把 JS 加进 `extensions/renderer/resources/BUILD.gn` 的
   `generate_grd` `input_files` 并验证 IDR 生成。**这条路整体不用了**（见事实 6）。
2. **❌ 缺 native handler** —— 不是激活条件。
3. **❌ 需要 `custom_bindings` feature 开关** —— 源码里没有这个字段。
4. **❌ `MakeFixedFlatMap` 排序问题** —— 编译期排序，乱序输入没问题。
5. **❌ 查谁 `require('contextMenus')`** —— v1 的下一步，建立在伪证上，**作废**。
   `source_map_->GetSource` 的真实消费点就是 `OnNativeBindingCreated` 的
   `LoadModuleWithNativeAPIBridge`；`LoadScript` 那条只供 mojo 绑定
   （`keep_alive.js` / `mime_handler_private_custom_bindings.js`），与 API 无关。
6. **❌ 往沙箱渲染进程写文件埋点** —— 静默失败，只会得到假阴性。

---

## 下一步（从这里开始，别绕路）

1. **先只做 `getRedirectURL`**：schema（声明同步 `returns`）+ feature + permission +
   `IdentityHooksDelegate`。一次编译即可验完——这是最小可验证闭环。
2. **再修 `launchWebAuthFlow` 的解析崩溃**（事实 7），照 0027 手工解析法。
3. **然后做授权窗口**（安全约束见下），B 方案。
4. **最后验收**：假 OAuth 服务 + DNR 重写 + 真实走完「拦截 → 拿到 code」全链路。

第 1 步的验收断言（扩展页 + Service Worker **都要**跑）：

| 断言 | 期望 |
| --- | --- |
| `typeof chrome.identity` | `"object"` |
| `Object.keys(chrome.identity)` | 恰好 `getRedirectURL,launchWebAuthFlow` |
| `chrome.identity.getRedirectURL()` | `https://<id>.chromiumapp.org/`（**同步**，不是 Promise） |
| `chrome.identity.getRedirectURL('cb')` | `https://<id>.chromiumapp.org/cb` |
| `chrome.identity.getRedirectURL('/a?b=1')` | `https://<id>.chromiumapp.org/a?b=1` |
| `chrome.identity.getRedirectURL().split('/')[2]` | `"<id>.chromiumapp.org"`，**不抛 TypeError** |
| 不声明 `identity` 权限的扩展 | `chrome.identity` 为 `undefined` |

---

## 环境与验证

### 构建

```powershell
cd D:\electron-build-156\cr\src
$env:vs2022_install='C:\BuildTools'
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'
$env:PATH="D:\electron-build-156\cr\src\third_party\depot_tools;$env:PATH"
# 改了 BUILD.gn / schema 列表时先 gen
cd out\Rel; ..\..\buildtools\win\gn.exe gen .; cd ..\..
.\third_party\ninja\ninja.exe -C out\Rel electron
```

增量编译链接约 4–8 分钟。

### 安装到运行时（**必须校验，v1 就栽在这**）

```powershell
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
cd D:\java_workspace\BaoFlashBrowserNext\app
Remove-Item .runtime\win-x64\electron.exe -Force   # 不删会被 user-mapped section 占用
Copy-Item D:\electron-build-156\cr\src\out\Rel\electron.exe .runtime\win-x64\electron.exe
# 复制后立刻比对，两者 hash 必须一致，否则后面所有结论都是假的
(Get-FileHash .runtime\win-x64\electron.exe).Hash -eq (Get-FileHash D:\electron-build-156\cr\src\out\Rel\electron.exe).Hash
```

### 跑探针

```powershell
$env:ELECTRON_EXEC_PATH='D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
$env:BAO_SMOKE_BACKGROUND='1'
node scripts/probe-extension-context-menus.cjs      # 参照：同步返回 id 的活体证据
node scripts/probe-extension-cookies.cjs            # 参照：API 行为级
node scripts/probe-dnr-redirect-transform.cjs       # DNR transform
```

**Git Bash 跑探针要先修 PATH**，否则 `execFileSync('tar.exe')` 会拿到 GNU tar，
把 `D:\…` 当远程主机报 `tar: Cannot connect to D`：

```bash
export PATH="/c/Windows/System32:/c/Windows:$PATH"
```

### 写探针的要点（血泪教训）

- **日志必须边跑边写**：`console.log` 进 app stdout，或写文件（但**只在主进程**写，
  渲染进程写不了）；`app.evaluate` 抛错会丢掉全部 `logs`。
- **`sendInputEvent` 打不到 OS 级全局热键**，但能打到 `WebContents` 级。
- 判断成败用 `EVALUATE RETURNED` 之类明确标记，别 grep 日志行。
- 探针里 `chrome.*` 是 **lazy** 的：不访问就不会实例化，别指望「加载扩展」本身能触发任何绑定。

---

## 仓库状态与规矩

- 主仓库 `D:\java_workspace\BaoFlashBrowserNext`，内核树 `D:\electron-build-156\cr\src`
  （注意 `cr\src\electron` 是**嵌套的独立 git 仓库**，`cr/src` 根是另一个）
- 当前两边都干净，运行时 `8670AD93E25A06DEA14F8FF09CA90316566B7E061E5154606A342B47BE1D7634`（279,415,296 B）
- 已交付：`cookies`(0026) / `contextMenus`(0027) / `downloads`(0028) / `commands`(0029)
- 报告在 `docs/reports/`：`2026-12-10-identity-oauth-findings.md` 有完整排查记录，
  「三补五」是本节事实 5/6 的来源

### 本系列一贯的规矩（重要）

- **声明了就必须能实现**。做不到就不要在 schema 里声明——`undefined` 比「声明了但
  返回错东西 / 崩渲染进程」好得多。这条是前面几次返工的根因。
- 权限警告**只能靠真正实现**来消除，`kFlagInternal` 没用（0027 证明过）。
- 提交信息用中文 + conventional-commit 前缀，正文说清「为什么这么做」+「怎么验证的」。

---

## 安全约束（用户已拍板，不要改）

授权窗口用 **B 方案**：

- 独立小窗，约 480×640，**固定尺寸**（不可调整，避免被当成正常浏览）
- 顶部一条**只读来源条**，由外壳渲染：`🔒 host` + 右侧扩展名
- **只显示 scheme + host + 非默认端口，不显示 path**（path 容易被仿冒成可信样子）
- 该 `WebContents` **不挂 page preload、不注入扩展/用户脚本**——这是 B 相对
  「复用正常浏览器窗口」的核心收益
- 只允许 `https:`；`http:` 仅放行 `127.0.0.1` / `::1` / `localhost`（RFC 8252 环回）
- `WillStartRequest` 层拦 `https://<id>.chromiumapp.org/*`，**必须在发出网络请求之前**
  （那个域不是我们的）
- 用户手动关闭 → 空结果 → 错误文案 `The user did not approve access.`
- 内核要对应用层返回的 URL 做**前缀校验**，绝不信任应用给的任意字符串

`launchWebAuthFlow` 本质是「让扩展给你看任意网页并捕获你导航到哪」——**按定义是钓鱼原语**。
Chrome / Edge / Firefox 都靠地址栏可见来缓解，我们的对价就是那条只读来源条。这条不能省。
