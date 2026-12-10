# 交付：`chrome.identity` 通用 OAuth 半（含扩展登录窗口）

日期：2026-12-10（第三轮）
前置：[`2026-12-10-dnr-302-verdict.md`](2026-12-10-dnr-302-verdict.md)
（DNR 阻塞不存在）、[`2026-12-10-identity-oauth-findings.md`](2026-12-10-identity-oauth-findings.md)

**结论：`chrome.identity` 的通用 OAuth 半完成。** `getRedirectURL`（第二轮已交付）+
`launchWebAuthFlow`（内核侧）+ **授权窗口（本轮，应用层）** 三段接起来，用暴力猴的真实
规则形状跑通了「假 provider → 302 → DNR 改写 → 窗口接住 → 扩展拿到 code」。

内核**一行没改**：`cr/src`、`cr/src/electron` 都在交付态，
`electron.exe` SHA-256 `F4956D6C46F7BA79B2DD56E4CA5EEB8A1CBA09EEAA62C9F89A15304FC7C38804`（279,427,072 B）。

---

## 一、这轮补的是什么

内核侧（0029 附近已交付）只做「参数校验 + 请求 id 协议 + 回调前缀校验」，
窗口留给应用层。本轮补的就是那个窗口：

| 文件 | 作用 |
|---|---|
| `app/src/main/extension-auth-window.ts` | 扩展登录窗口：窗口结构、来源条、导航策略、回调拦截、超时、IPC 对接 |
| `app/src/main/index.ts` | 启动时 `installExtensionAuthFlow()`（**早于任何扩展加载**）、退出时 `abortExtensionAuthFlows()` |
| `app/scripts/probe-extension-identity-auth-window.cjs` | 应用层验收（走真实启动路径，不自己装 handler） |

窗口结构：`BrowserWindow`（480×640、`resizable:false`、固定标题 `扩展登录 · <扩展名>`，
`page-title-updated` 被拦截，页面改不了标题）+ 顶部 36px **自绘只读来源条**
（住在 `window.webContents` 里，用外壳会话）+ 下面一个 `WebContentsView` 装页面
（用**网页会话**，也就是扩展所在的 session）。

## 二、为什么必须与扩展同一个 session

DNR 规则是**按 session 注册**的（`updateSessionRules` 落在网页分区）。暴力猴靠一条规则把
provider 的回调改写到 `https://<id>.chromiumapp.org/...`；换一个分区开窗口，规则就不在，
回调会直接打到 provider 的真实地址上，`launchWebAuthFlow` 永远等不到。

这条是**实测**而非推断：`probe-identity-oauth-chain.cjs` 的 phase1 显示，不拦截时
服务端一次都没收到 `/callback`，请求去了 `chromiumapp.org` 并以 `ERR_NAME_NOT_RESOLVED` 结束。

## 三、安全边界（已实现 + 已验收）

| 承诺 | 实现 | 验收方式 |
|---|---|---|
| 独立小窗、固定尺寸，不能伪装成主窗口标签 | `480×640`、`useContentSize`、`resizable/maximizable/fullscreenable:false`；不注册进标签表 | 探针读 `getContentSize()` / `isResizable()` |
| 只读来源条，**只显示 host** | 自绘文档，`🔒 <host>` + 右侧扩展名；只写 `textContent`（不拼 HTML，host 来自第三方） | 探针读来源条文本，断言含 host、**不含** path 与查询串 |
| 只允许 https（http 仅环回） | 开窗前校验一次；顶层导航（`will-frame-navigate`）再拦一次 | `escape` 场景：页面脚本跳 `http://example.com/steal` → 流程以「用户没同意」结束 |
| 回调**在发请求前**被截住 | `will-redirect`（`electron_navigation_throttle.cc:82`，跟随重定向前）→ `preventDefault()` → `completeWebAuthFlow` | 服务端从未收到 `/callback`；窗口停在 `chromiumapp.org` 前就结束 |
| 回调必须属于本扩展 | 内核侧前缀校验 + 应用侧 `event.url.startsWith(prefix)` 双保险 | `probe-extension-identity-web-auth.cjs` 的 `badPrefix` 用例 |
| 用户关窗＝取消 | `closed` → 回报空串 → 内核给 Chrome 同款文案 | 探针 `cancel` 场景断言 `The user did not approve access.` |
| 不挂 preload / 无 Node 能力 | 页面 `WebContentsView` 不传 `preload`，`sandbox`+`contextIsolation` | 探针在授权页里读 `typeof window.baoBrowser / require / process` → 全 `undefined` |
| 不会被当成脚本注入目标 | 授权窗口不是标签页，`scripting`/`userScripts` 的 tabId 定向注入找不到它 | 代码层面（窗口不入标签表） |
| 关不掉的窗口 | 5 分钟兜底超时，按取消收场 | 代码 + `escape` 场景的 20s 竞速（不依赖 5 分钟） |

### 已知边界（**没有**做到的那一条，必须写清楚）

**同 session 的 WebContents 会被已安装扩展的静态 `content_scripts` / 用户脚本注入**，
授权窗口的页面也不例外。

- 实测：探针带一份 `<all_urls>` 的静态 content script，授权窗口里读到的标记是
  `complete|injected`，且注入脚本**在隔离世界、能拿到 `chrome.runtime.id`**；
- 试过内核方案并**放弃**：加 `webPreferences.extensionScripts`、在三处
  `ExtensionWebContentsObserver` 创建点跳过——全都不生效。原因是注入其实发生在
  **渲染进程**（`extensions/renderer/script_injection_manager.cc` 拿推送到渲染进程的
  脚本集合本地匹配注入），不在浏览器进程的 observer 上。要真正关掉得在
  `blink::web_pref::WebPreferences` 上加字段并改注入点（会牵动 blink 全量重建），
  不属于本轮范围。**那次尝试已完整回滚**，内核仍是交付态（同一份二进制）。
- 参照系：**Chrome 自己也做不到**——它的 `WebAuthFlow` 用同一个 profile 开标签页，
  同样被注入，它靠的是一条信息条（`web_auth_flow_info_bar_delegate`）告诉用户"这是扩展在登录"。
  我们的来源条承担同一个职责，并且额外收紧了协议与窗口形态。
- 后续若要补：在 `WebPreferences` 加 `bool allow_extension_scripts`，在
  `ScriptInjectionManager::InjectScripts()`（以及 `user_script_injector.cc` 的
  `ShouldInjectScripts()`）里读它并直接返回。

## 四、验收（全部在 `app/` 下，`ELECTRON_EXEC_PATH` 指向自编译运行时）

| 探针 | 覆盖 | 结果 |
|---|---|---|
| `probe-dnr-redirect-matrix.cjs` | DNR 对直连/302 × 子资源/导航四象限 | 4/4 改写 |
| `probe-dnr-urlfilter-anchor.cjs` | `urlFilter` 尾部 `\|` 与查询串 | T1 不改写、T2/T3 改写（定位到真正原因） |
| `probe-identity-oauth-chain.cjs` | VM 形状规则 + 302 + 窗口接住 | 全链路 ok，服务端零回调 |
| `probe-extension-identity-auth-window.cjs` | **应用层**：窗口结构/来源条/preload/取消/降级/注入现状 | 全部通过 |
| `probe-extension-identity-web-auth.cjs` | 内核侧：非 https、`interactive:false`、无 handler、坏前缀 | 全部通过 |
| `probe-extension-identity.cjs` | `getRedirectURL` 扩展页 + Service Worker | 通过 |
| `probe-dnr-redirect-transform.cjs` | 原有 DNR 基线 | 通过 |

`vue-tsc --noEmit` 干净；单测 797/797；`startup` 冒烟 3/3。

全量冒烟（43 文件，并行 4）**1 个失败**：`tests/smoke/tearoff.test.cjs:893`
「拖动期跟随窗口应当置顶」。**与本次改动无关**——把 `app/src/main` 退回改动前的
提交（`c383256`）重编再跑，同一条仍然失败。属于既有/环境相关（窗口置顶与前台激活），
本轮未处理，登记在此以免下次再被当成新回归。

## 五、下一步（按价值排序）

1. **真 provider 走一遍**（VM 的 Dropbox/Google Drive 同步）：验证真实网络下的
   登录窗口体感与 cookie 归属，这一步只有真账号能做。
2. **content script 隔离**（`WebPreferences` 层面的内核项，见上）。
3. `identity` 剩下的 Chrome 专用六函数（`getAuthToken` 等）仍应**继续不声明**——
   没有账号体系时它们没有可实现语义（Firefox 也只暴露两个）。
4. 来源条可以再加一条「本次登录由 <扩展名> 发起」的文案，本轮只放了扩展名。
