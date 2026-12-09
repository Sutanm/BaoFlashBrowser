# 0026-156：实现 `chrome.cookies`

日期：2026-12-10
前置：[四项权限的补全评估](2026-12-09-extension-permission-completion-assessment.md) ·
[cookies 进行中记录](2026-12-09-cookies-completion-in-progress.md)

**状态：已交付。** 内核补丁 [0026-156-extension-cookies.patch](../kernel/0026-156-extension-cookies.patch)，
正式运行时 `7D195300657DCA78CB4F876C459CCB80695F55FAE086F7415CF93C3BE4C72374`（279,254,016 B），
已登记进 `runtime-manifest.json`。

## 交付了什么

| 层 | 内容 |
| --- | --- |
| schema | `electron/shell/common/extensions/api/cookies.json`（6 函数 + `onChanged` + 7 类型），由 `generated_json_strings` / `generated_api_types` 编译成 C++ |
| 权限 | `{mojom::APIPermissionID::kCookie, "cookies"}`，**非内部权限**（可正常授予） |
| API feature | `_api_features.json` 的 `"cookies"`，依赖 `permission:cookies` |
| 函数注册 | `cookies.get` / `getAll` / `set` / `remove` / `getAllCookieStores` / `getPartitionKey` |
| 事件 | `cookies.onChanged`，经 `CookieManager::AddGlobalChangeListener` 转发 |
| 实现 | `electron/shell/browser/extensions/api/cookies/cookies_api.{h,cc}`（202 + 627 行） |
| 构建 | 新增 `:cookies` source_set，`include_dirs = [ "//electron" ]` |

清单适配白名单已把 `cookies` 移除，因此暴力猴重新声明并使用它。

## 三个真正的技术障碍（都不是「照抄 Chrome」能解决的）

### ① 异步回调依赖对象保活，`RespondLater()` 之后对象会被销毁

最初表现为所有带 url 的 cookie 调用永久挂起，而它们**确实执行了** `Run()`
（用写文件的探针确认过：`Run entered` → `params ok` → `manager resolved` → `waiting for callback`，
然后没有下文）。同一分区上 Electron 自己的 `session.cookies.get()` 却完全正常。

根因：`ExtensionFunctionDispatcher::DispatchWithCallbackInternal()` 里
`scoped_refptr<ExtensionFunction> function` 是**局部变量**，
`function->RunWithValidation().Execute()` 返回后引用计数归零，对象立即析构，
`weak_factory_` 随之失效——所以回调即使被 mojo 调用也被跳过，
连 `mojo::WrapCallbackWithDefaultInvokeIfNotRun` 的兜底都不会跑。

决定性判据：把 `getAll` 改成同步 `RespondNow` 后立刻正常（`ok:0`）；
用定时器 + `AddRef()` 自保后 `OnGotAllCookies` 就打印出来了。

修法：每个异步路径在 `return RespondLater()` 之前 `AddRef()`，
在回调的每条响应分支 `Release()`。（`ExtensionFunction` 是
`RefCountedThreadSafe`，这是它支持的用法。）

### ② `GetCookieList` 必须用 inclusive 的 SameSite 上下文

即便回调能回来，`cookies.set` / `get` / `getAll(url)` 仍然拿不到结果。
原因是没有设置 SameSite 上下文时，CookieMonster 按"跨站不可见"处理，
把结果全过滤掉了。

修法：与 Electron 原生 `Cookies::Get()` 保持一致，设置
```cpp
options.set_same_site_cookie_context(
    net::CookieOptions::SameSiteCookieContext::MakeInclusive());
options.set_do_not_update_access_time();
```

### ③ `set` 的回读必须按名字筛选

`GetCookieList` 返回该 url 下**全部** cookie，`front()` 未必是刚写进去的那条，
于是 `cookies.set` 会回报另一条 cookie（表现为 `httpOnly` 字段"丢"了）。
按 `name_` 匹配后正确。

## 验收（全部实测）

`node app/scripts/probe-extension-cookies.cjs` —— 每条都是**真实副作用**断言：

| 断言 | 结果 |
| --- | --- |
| `getAllCookieStores` | `[{id:"0", tabIds:[]}]` |
| `set` | 回读 `baoProbe=roundTrip`，`domain=127.0.0.1`、`path=/`、`storeId=0`、`session=false` |
| `get` | `baoProbe=roundTrip` |
| `getAll(url)` | `[baoProbe=roundTrip]` |
| `set` httpOnly | 回报 `httpOnly=true`；`getAll` 能读到自己的 httpOnly cookie |
| `remove` | `{removed:"baoProbe", stillThere:false}` —— 删掉后确实读不到 |
| `getPartitionKey` | `{partitionKey:{}}`（未分区） |
| 页面侧对照 | httpOnly cookie **不**出现在页面 `document.cookie` 里 |

> 页面侧那条断言很关键：它同时证明"写进的是真 CookieMonster（不是内存假象）"
> 和"httpOnly 语义真的生效"。

回归：
- `verify-extension-permissions.cjs`：首次启用 / 旧安装迁移 / 重新加载均 0 条警告；
  `cookies` 现被授予且命名空间为 `object`；其余三项仍不可用
- `verify-violentmonkey-platform.cjs`、`probe-violentmonkey-settings.cjs` 通过
- 全量冒烟 **43 文件 0 失败**
- typecheck 0、单元测试 **797 条通过**
- `kernel-manifest-check` / `runtime-check` 通过

## 剩下的三项

`schema 生成 + 权限注册 + API feature + 函数注册 + 链接` 这套脚手架已在 0026 上验证可行，
`contextMenus` / `downloads` 可以复用。真正需要复用的是本页 §① ——
**任何异步扩展 API 都必须自己 `AddRef` 保活**，否则会表现为"调用永远挂起"，
而且极难定位。这条对 `contextMenus`（菜单点击事件）和 `downloads`（下载进度）同样适用。

`identity` 的结论不变：Electron 不带 Gaia/signin，不建议实现。
