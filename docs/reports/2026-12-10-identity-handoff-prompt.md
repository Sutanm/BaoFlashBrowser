# 交接提示词：排查 `chrome.identity` getRedirectURL 的同步返回

> ## ⛔ 已被否决（2026-12-10 晚，本文不要再用）
>
> 本文的「下一步：查谁 `require('contextMenus')`」建立在一次伪证上——当时的文件
> 埋点写在 `D:/`，而执行它的渲染进程在沙箱里，写失败是静默的。后来用活体证据
> （`contextMenus.create()` 同步返回 id）反证该函数确实被调用。
>
> `getRedirectURL` 的正确实现是**原生 hooks delegate**，已经做完并验收通过，
> 见 [identity 交付报告](2026-12-10-identity-delivered.md)。

> 用法：把下面整段作为新会话的第一条消息。它已经包含全部已验证的事实与已被排除的猜想，**直接跳到「下一步」，不要重复已经排除的方向**。

---

## 任务

在 `D:\java_workspace\BaoFlashBrowserNext`（主仓库）+ `D:\electron-build-156\cr\src`（Electron/Chromium 内核树）里实现 `chrome.identity` 的**通用 OAuth 半**：

- `identity.getRedirectURL(path?)` —— **同步**返回 `https://<extension-id>.chromiumapp.org<path>`
- `identity.launchWebAuthFlow({url, interactive})` —— 开授权窗口，拦到回调 URL 后 resolve

只做这两个。Chrome 另外 6 个函数（`getAuthToken` / `getProfileUserInfo` / `getAccounts` / `onSignInChanged` / `removeCachedAuthToken` / `clearAllCachedAuthTokens`）全部依赖 Google 账号体系，**没有诚实实现，一律不要声明**——Firefox 就是这么做的（MDN 的 Functions 一节只有这两个）。

**当前状态：全部已回滚，仓库是干净的。零交付。** 下面的事实都已核实过，可以直接用。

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

注意 `getRedirectURL()` 是**同步调用后立刻 `.split()`**。退化成 Promise 会让 VM 抛 `TypeError`，所以同步返回是硬要求。

VM 拿到回调 URL 后**自己做 token 交换**（`fetch` 打 `/oauth2/token`），所以它不需要 `getAuthToken`。

### 2. DNR `redirect.transform` 运行时真的生效（已验证，探针已提交）

`app/scripts/probe-dnr-redirect-transform.cjs` 的结论：

```
/rewrite（命中 filter） → 服务端收到 Host: localhost:<port>   ← host 被改写，path 保留
/plain  （不命中）      → 服务端收到 Host: 127.0.0.1:<port>   ← 未误伤
```

所以「VM 把 provider 回调重写到 `chromiumapp.org`，我们再拦」这条路是通的。

### 3. 权限常量与注册

- `extensions/common/mojom/api_permission_id.mojom` 里有 `kIdentity = 85`
- 但 `electron/shell/common/extensions/electron_extensions_api_provider.cc` **没登记**它，所以现在是 `Permission 'identity' is unknown.`
- 加一行 `{mojom::APIPermissionID::kIdentity, "identity"}` 即可，参照同文件的 `kCookie` / `kContextMenus`

### 4. `getRedirectURL` 在 Chrome 里是 JS 自定义绑定，不是 C++

`chrome/common/extensions/api/identity.webidl`：`[nocompile] static DOMString getRedirectURL(optional DOMString path);`
实现只有六行，在 `chrome/renderer/resources/extensions/identity_custom_bindings.js`：

```js
apiBridge.registerCustomHook(function(binding, id, contextType) {
  const apiFunctions = binding.apiFunctions;
  apiFunctions.setHandleRequest('getRedirectURL', function(path) {
    if (path === null || path === undefined) path = '/';
    else path = String(path);
    if (path[0] !== '/') path = '/' + path;
    return 'https://' + id + '.chromiumapp.org' + path;
  });
});
```

原因：schema 的**同步 `returns`** 只能由渲染进程自定义绑定提供；扩展函数只能走异步 mojo 回复，通用绑定拿不到同步值。

---

## 已排除的方向（**别重复**）

1. **❌ 资源没进包** —— 已加进 `extensions/renderer/resources/BUILD.gn` 的 `generate_grd` `input_files`，并验证生成了 `out/Rel/gen/extensions/grit/extensions_renderer_generated_resources.h` 里的 `IDR_EXTENSIONS_RENDERER_GENERATED_IDENTITY_CUSTOM_BINDINGS_JS 45919`。字符串 `chromiumapp.org` 也在 exe 里。

2. **❌ 缺 native handler** —— 照 `ContextMenusCustomBindings` 的形态注册了 `IdentityCustomBindings`（空 `AddRoutes`），`getRedirectURL` 仍返回 `undefined`。

3. **❌ 需要 `custom_bindings` feature 开关** —— 源码里没有这个字段；Chrome 的 `chrome/common/extensions/api/_api_features.json` 里 `identity` 段与我们写的形状完全相同（`dependencies` + `contexts`）。

4. **❌ `MakeFixedFlatMap` 排序问题** —— `base/containers/fixed_flat_map.h` 的 `MakeFixedFlatMap` 是**编译期排序**的（注释示例就接受乱序输入），把 `{"identity", ...}` 插在 `contextMenus` 旁边不影响查找。

5. **❌ `ModuleSystem::OnNativeBindingCreated` 是激活点** —— **这是被埋点否证的**。在该函数里加写文件埋点、重新编译、加载同时声明 `identity` 与 `contextMenus` 的扩展，**trace 文件根本没被创建**（连 `contextMenus` 都没有）。已确认埋点编进了二进制（`bao-ns-trace.log` 字符串在 exe 里），所以不是没重编。**我们扩展页的 API 绑定不走这条路径。**

6. **⚠️ `launchWebAuthFlow` 崩渲染进程**（另一个独立 bug，还没修）—— 症状与 0027 `contextMenus` 完全一致：`Params::Create` 失败 → `EXTENSION_FUNCTION_VALIDATE` → `BadMessage()` → 渲染进程以 `RESULT_CODE_KILLED_BAD_MESSAGE`（exit code 3）结束。**修法已知**：照 0027 的结论，别用生成的 `Params::Create`，手工逐字段从 `args()[0].GetDict()` 解析（未知键忽略）。

---

## 下一步（从这里开始，别绕路）

**查谁 `require('contextMenus')`。**

理由：`contextMenus` 的自定义绑定在我们构建里是**确定能跑通**的实例（0027 观察到的 `generatedId` 注入就是它做的）。它是唯一可用的参照物。

已知的取源点只有三处（其余是单测）：

- `ModuleSystem::LoadScript()`（`extensions/renderer/module_system.cc:602`）—— 但 `loadScript()` 在 JS 里**只用于 mojo 绑定**（`keep_alive.js`、`mime_handler_private_custom_bindings.js`），与 API 自定义绑定无关
- `ModuleSystem::LoadModule()`（`:656`）/ `LoadModuleWithNativeAPIBridge()`（`:661` → `GetSource` 在 `:669`）—— **`Require()` 在 `:316` 调它**
- 用户脚本注入器（无关）

所以脚本很可能是被 **JS 侧 `require('<apiName>')` 拉起来的**，而不是 C++ 在绑定创建时推下去的。前几轮一直在 C++ 侧找“谁推”，方向可能就是错的。

具体动作：

```powershell
# 在 extensions/renderer/resources 与 extensions/renderer/bindings 下找
Select-String -Path extensions\renderer\resources\*.js,extensions\renderer\resources\**\*.js -Pattern "require\('contextMenus'\)|require\(\"contextMenus\"\)"
# 也看 binding.js / api_binding 相关 JS 里有没有按 api 名 require 的逻辑
```

找到之后，identity 缺的多半就是同一个动作（可能是一个硬编码列表、或某个 feature 字段）。

如果查完发现 `contextMenus` 也是被 C++ 推的（与埋点结论矛盾），那就重新审视：夹在 **service worker** 与**普通扩展页**两条路径之间，也许 `OnNativeBindingCreated` 只服务其中一条。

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

增量编译链接约 4–8 分钟。改 `extensions/renderer/module_system.cc` 这类核心文件会触发较多重编。

### 安装到运行时

```powershell
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
cd D:\java_workspace\BaoFlashBrowserNext\app
Remove-Item .runtime\win-x64\electron.exe -Force   # 必须先删，否则 user-mapped section 占用
Copy-Item D:\electron-build-156\cr\src\out\Rel\electron.exe .runtime\win-x64\electron.exe
```

### 跑探针

```powershell
$env:ELECTRON_EXEC_PATH='D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
$env:BAO_SMOKE_BACKGROUND='1'
node scripts/probe-extension-commands.cjs      # 参照：真实按键 → onCommand
node scripts/probe-extension-downloads.cjs     # 参照：API 行为级
node scripts/probe-dnr-redirect-transform.cjs  # DNR transform
```

### 写探针的要点（血泪教训）

- **日志必须边跑边写**（`console.log` 进 app stdout，或写文件）。`app.evaluate` 抛错会丢掉全部 `logs`，什么都看不到。
- **`sendInputEvent` 打不到 OS 级全局热键**，但能打到 `WebContents` 级（`commands` 就是这么验的）。
- 判断成败别用 grep 日志行，用 `EVALUATE RETURNED` 之类明确标记——我曾因为 grep 没匹配上，误判了三轮“崩溃”。

---

## 仓库状态与规矩

- 主仓库 `D:\java_workspace\BaoFlashBrowserNext`，内核树 `D:\electron-build-156\cr\src`（注意：`cr\src\electron` 是**嵌套的独立 git 仓库**，`cr/src` 根是另一个）
- 当前全部干净，运行时 `8670AD93E25A06DEA14F8FF09CA90316566B7E061E5154606A342B47BE1D7634`（279,415,296 B）
- 已交付：`cookies`(0026) / `contextMenus`(0027) / `downloads`(0028) / `commands`(0029)
- 报告在 `docs/reports/`，其中 `2026-12-10-identity-oauth-findings.md` 有三轮排查的完整记录

### 本系列一贯的规矩（重要）

- **声明了就必须能实现**。做不到就不要在 schema 里声明——`undefined` 比“声明了但返回错东西/崩渲染进程”好得多。这条是前面几次返工的根因。
- 权限警告**只能靠真正实现**来消除，`kFlagInternal` 没用（0027 证明过）。
- 提交信息用中文 + conventional-commit 前缀，正文说清「为什么这么做」+「怎么验证的」。

---

## 安全约束（用户已拍板，不要改）

授权窗口用 **B 方案**：

- 独立小窗，约 480×640，**固定尺寸**（不可调整，避免被当成正常浏览）
- 顶部一条**只读来源条**，由外壳渲染：`🔒 host` + 右侧扩展名
- **只显示 scheme + host + 非默认端口，不显示 path**（path 容易被仿冒成可信样子）
- 该 `WebContents` **不挂 page preload、不注入扩展/用户脚本**——这是 B 相对「复用正常浏览器窗口」的核心收益
- 只允许 `https:`；`http:` 仅放行 `127.0.0.1` / `::1` / `localhost`（RFC 8252 环回）
- `WillStartRequest` 层拦 `https://<id>.chromiumapp.org/*`，**必须在发出网络请求之前**（那个域不是我们的）
- 用户手动关闭 → 空结果 → 错误文案 `The user did not approve access.`
- 内核要对应用层返回的 URL 做**前缀校验**，绝不信任应用给的任意字符串

`launchWebAuthFlow` 本质是「让扩展给你看任意网页并捕获你导航到哪」——**按定义是钓鱼原语**。Chrome / Edge / Firefox 都靠地址栏可见来缓解，我们的对价就是那条只读来源条。这条不能省。
