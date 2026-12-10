# 交接提示词 v3：DNR `redirect.transform` 不作用于 302 重定向目标

> ## ⛔ 已被否决（2026-12-10 晚，本文不要再用）
>
> 本文的问题前提**不成立**：DNR 的 `redirect.transform` **是**作用于 302 目标的，
> 内核没有 bug，不需要修。上一轮的「实验 B 失败」是探针自己的 `urlFilter`
> 写成了 `|…/callback|`（尾部 `|` 锚定 URL 结尾）而 302 目标带 `?code=…` 造成的假阴性。
>
> 证据与复现命令：[`2026-12-10-dnr-302-verdict.md`](2026-12-10-dnr-302-verdict.md)
> （三个探针：`probe-dnr-redirect-matrix` / `probe-dnr-urlfilter-anchor` /
> `probe-identity-oauth-chain`）。
>
> 现状：[`2026-12-10-identity-delivered.md`](2026-12-10-identity-delivered.md) ——
> `identity` 的通用 OAuth 半（含授权窗口）已交付，内核一行没改。
>
> 下面保留原文仅作追溯，**不要照着做**。

> 用法：把「## 任务」以下整段作为新会话的第一条消息。
> **本文件取代 v1 / v2**：v1 的「查谁 `require('contextMenus')`」建立在一次伪证上，
> v2 的「照 v2 方案实现 identity」其前提已被本轮实验否证——`launchWebAuthFlow`
> 的内核侧已经做完且全绿，现在的瓶颈**不在 identity，在 DNR**。
>
> 如果你是来继续 identity 的：**先别做**。DNR 这条不通，identity 做什么都白搭。

---

## 任务

定位并修复：**在 `D:\electron-build-156\cr\src` 这套 Electron/Chromium 156 构建里，
declarativeNetRequest 的 `redirect.transform` 作用于直接请求，但不作用于
HTTP 302 重定向的目标 URL。**

修好之后再回去收尾 `chrome.identity.launchWebAuthFlow`（它的内核侧已经完成）。

---

## 已用两个实验确认的现象

### 实验 A（对照，能改写）

扩展页里加一条动态规则：

```js
await chrome.declarativeNetRequest.updateDynamicRules({
  removeRuleIds: [9],
  addRules: [{
    id: 9, priority: 1,
    action: { type: 'redirect',
              redirect: { transform: { host: 'localhost', port: String(port), scheme: 'http' } } },
    condition: { urlFilter: `|${origin}/callback|`, resourceTypes: ['main_frame'] }
  }]
})
```

然后**直接导航**到 `http://127.0.0.1:PORT/callback`：

```
服务端收到 → { "host": "localhost:3905", "url": "/callback" }    ✅ 被改写
```

### 实验 B（关键，不改写）

同一个规则，改成导航到 `/authorize`，由服务端 **302** 到 `/callback`：

```
[{"host":"127.0.0.1:2028","url":"/authorize"},
 {"host":"127.0.0.1:2028","url":"/callback?code=X"}]            ❌ 302 目标仍是原始 host
```

**实验 B 里完全没有注册 `webRequest.onBeforeRequest`**，所以不是 Electron 的
webRequest 把 DNR 绕过了。

---

## 已排除的假设（**别重复**）

1. ❌ **我的 `urlFilter` 写错** —— 一开始确实写错过（匹配了 `/authorize` 而不是
   `/callback`），改成匹配回调后仍然不改写。实验 A 用的就是同一个 filter，能命中。
2. ❌ **`webRequest.onBeforeRequest` 绕过 DNR** —— 实验 B 里一个 webRequest 都没注册。
3. ❌ **授权窗口的 session 有问题** —— 实验 B 里根本没有授权窗口，只有普通
   `BrowserWindow`，且它与加规则的扩展页**共用同一个 session**
   （`persist:bao-next-pages`）。
4. ❌ **规则没生效 / 权限不足** —— 实验 A 同规则同 session 能改写；扩展是
   Violentmonkey 官方包，带 `declarativeNetRequestWithHostAccess` + `<all_urls>`。

---

## 为什么这条重要

`chrome.identity.launchWebAuthFlow` 的典型用法（暴力猴的云同步就是）依赖它：

```js
// provider 的 redirect_uri 是扩展自己的域名，靠 DNR 把回调改写到 chromiumapp.org
{ type: 'redirect',
  redirect: { transform: { host: chrome.identity.getRedirectURL().split('/')[2],
                           port: '', scheme: 'https' } } }
await chrome.identity.launchWebAuthFlow({ interactive: true, url: authUrl })
```

provider 的回调**必然是 302**。DNR 不改写 302 目标，`launchWebAuthFlow` 就永远接不到
授权码——不管它自己实现得多正确。

影响面不止 identity：**任何依赖 `redirect.transform` 处理重定向的扩展都会失效。**

---

## 从哪里查起

规则本身解析没问题（实验 A 证明），所以问题在**请求拦截的接线**上：

```
extensions/browser/api/declarative_net_request/
  ruleset_manager.cc        ← 规则集管理与请求匹配入口
  ruleset_matcher.cc        ← 匹配后返回 RequestAction
  composite_matcher.cc
  request_action.cc
  web_contents_helper.cc
```

但真正把规则应用到网络请求上的拦截器**不在这几个文件里**。Chromium 用的是
`content::URLLoaderRequestInterceptor` 的实现（历史上叫
`extensions::RequestInterceptor` / `URLLoaderRequestInterceptor`），去这些地方找：

```powershell
cd D:\electron-build-156\cr\src
# 谁实现了 URLLoaderRequestInterceptor
Get-ChildItem . -Recurse -Include '*.cc','*.h' -ErrorAction SilentlyContinue 2>$null |
  Select-String -Pattern 'URLLoaderRequestInterceptor' -List |
  Select-Object -First 20 | ForEach-Object { $_.Path }
```

重点看两件事：

1. **拦截器是否被注册到「重定向后的新请求」上**。Chromium 的拦截器有一个
   `WillStartRequest` / `WillRedirectRequest` 之类的分叉；如果我们的接线只覆盖前者，
   就正好能解释实验 A 能、实验 B 不能。
2. **Electron 侧有没有替换/短路这套接线**。查
   `electron/shell/browser/` 下与 `URLLoaderFactory` / `ProxyingURLLoaderFactory`
   相关的代码——Electron 的 `webRequest` 和 DNR 都挂在这一层，二者可能互相覆盖。

### 先做的验证（10 分钟，纯读代码）

在拦截器的入口加一次**写文件的埋点**（**注意：不能用 `D:/` 路径，渲染进程在沙箱里
写不了，会静默失败——上一轮我就是被这个假阴性坑了整整两轮**；改用 `base::PathService`
或写到进程可写的临时目录，或者直接在**浏览器进程**里打日志），分别跑实验 A 和实验 B：

- 如果 B 里拦截器**根本没被调用** → 接线只覆盖初始请求，问题定位；
- 如果 B 里被调用了但**没匹配上** → 匹配逻辑对重定向请求的 URL/资源类型判断有问题。

---

## 环境与验证

### 构建

```powershell
cd D:\electron-build-156\cr\src
$env:vs2022_install='C:\BuildTools'
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'
$env:PATH="D:\electron-build-156\cr\src\third_party\depot_tools;$env:PATH"
cd out\Rel; ..\..\buildtools\win\gn.exe gen .; cd ..\..   # 改了 BUILD.gn 才需要
.\third_party\ninja\ninja.exe -C out\Rel electron
```

### 安装到运行时（**必须先删**）

```powershell
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
cd D:\java_workspace\BaoFlashBrowserNext\app
Remove-Item .runtime\win-x64\electron.exe -Force    # 否则 user-mapped section 占用
Copy-Item D:\electron-build-156\cr\src\out\Rel\electron.exe .runtime\win-x64\electron.exe
```

### 复现实验

```powershell
cd D:\java_workspace\BaoFlashBrowserNext\app
$env:ELECTRON_EXEC_PATH='D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
$env:BAO_SMOKE_BACKGROUND='1'
node scripts/probe-dnr-redirect-transform.cjs   # 实验 A：直接请求，当前通过
```

实验 B 需要新写一个探针（起一个 302 的假服务 + 普通 BrowserWindow 导航），
上面「实验 B」那段就是最小代码。

### 探针写法教训（血泪）

- **日志必须边跑边写**：`app.evaluate` 抛错会丢掉整个 `logs` 数组，什么都看不到。
  用 `console.log` 进 app stdout，或写文件。
- **判断成败别 grep 模糊的日志行**，用 `EVALUATE RETURNED` 之类明确标记——我曾因为
  grep 没匹配上，误判了三轮「崩溃」。
- **沙箱渲染进程写不了 `D:\`**，文件 I/O 失败是静默的。

---

## 仓库状态

- 主仓库 `D:\java_workspace\BaoFlashBrowserNext`，内核树 `D:\electron-build-156\cr\src`
  （注意 `cr\src\electron` 是**嵌套的独立 git 仓库**，`cr/src` 根是另一个）
- 当前全部干净，运行时 `F4956D6C46F7BA79B2DD56E4CA5EEB8A1CBA09EEAA62C9F89A15304FC7C38804`
  （279,427,072 B）
- 已交付：`cookies`(0026) / `contextMenus`(0027) / `downloads`(0028) / `commands`(0029) /
  `identity.getRedirectURL`(0030)
- `identity` 的完整排查记录在 `docs/reports/2026-12-10-identity-oauth-findings.md`

### identity 当前进度（修好 DNR 后接着做）

- ✅ `getRedirectURL` **完全可用**，扩展页与 Service Worker 都验过（同步返回、路径补
  `/`、查询串保留、`.split('/')[2]` 可用）。实现是**原生 hooks delegate**
  （`electron/shell/renderer/extensions/api/identity_hooks_delegate.cc`），靠
  `RequestResult::return_value` + `code == HANDLED` 同步返回，不需要 JS custom binding。
- ✅ `launchWebAuthFlow` **内核侧完成**：手工解析参数（生成的 `Params::Create` 失败会
  `BadMessage()` 杀渲染进程）、请求 id 协议（`setWebAuthFlowHandler` /
  `completeWebAuthFlow`）、对应用返回的 URL 做前缀校验。
- ❌ 授权窗口（B 方案）**已回滚**，代码在提交 `3bfe6c6` 之前的历史里，包含 5 分钟
  兜底超时。DNR 修好后可以直接取回。

### 安全约束（用户已拍板，不要改）

授权窗口用 **B 方案**：独立小窗（约 480×640、固定尺寸）+ 顶部**只读来源条**
（`🔒 host` + 右侧扩展名，**不显示 path**）+ 该 `WebContents` 不挂 preload、不注入
扩展/用户脚本 + 只允许 `https:`（`http:` 仅放行 `127.0.0.1`/`::1`/`localhost`）+
内核对接应用返回的 URL 做前缀校验。

`launchWebAuthFlow` 本质是「让扩展给你看任意网页并捕获你导航到哪」——**按定义是钓鱼
原语**，那条只读来源条就是它的对价，不能省。

### 本系列一贯的规矩

- **声明了就必须能实现**。做不到就不要在 schema 里声明——`undefined` 比「声明了但
  返回错东西 / 崩渲染进程」好得多。
- 权限警告**只能靠真正实现**消除，`kFlagInternal` 没用。
- 提交信息用中文 + conventional-commit 前缀，正文说清「为什么这么做」+「怎么验证的」。
