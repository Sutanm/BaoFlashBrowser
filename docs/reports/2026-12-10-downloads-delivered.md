# 0028-156：`chrome.downloads` 交付报告

日期：2026-12-10
前置：[downloads 可行性调查](2026-12-10-downloads-feasibility.md) ·
[0027 contextMenus 交付报告](2026-12-10-context-menus-delivered.md)

**状态：已完成。** 内核补丁
[0028-156-extension-downloads.patch](../kernel/0028-156-extension-downloads.patch)，
正式运行时 `9F3C640ADBB1F6A79F952EE9077D8EA26CC3AD945437D7C3B862D7276CCAAA1C`（279,394,304 B）。
`downloads` 已从清单适配白名单移除。

---

## 一、可行性报告里被推翻的判断

| 我原来的判断 | 源码事实 |
| --- | --- |
| 672 行 WebIDL 要手抄成 JSON，是最大成本 | **错。** `schema_loader.py` 原生支持 `.webidl`（走 `web_idl_schema` 现代解析器），复制文件 + 两条 BUILD.gn 列表即可，14 个函数 + 4 个事件全部生成 |
| Chrome 走 `DownloadUrlParameters::CreateForWebContents` | **错。** 156 里没有这个函数；service worker 场景 Chrome 用裸构造 + 手工补 `render_process_host_id` / `initiator`（`downloads_api.cc:1199-1206`） |
| 裸构造让字段为空导致 CHECK | **错。** 反例是 Electron 自己的 `Session::DownloadURL` 用同一个裸构造且正常 |
| stderr 无 FATAL → 不是 CHECK | **错。** Windows GUI 进程的 stderr 不挂控制台，"无输出"只证明没抓到 |

## 二、真正的根因：respond 的时序

`download()` 崩溃的根因是**从 `DownloadManager::Observer::OnDownloadCreated` 里 respond**。

Chrome 的响应点在 `DownloadUrlParameters::set_callback()` 的 `OnStarted`
（`downloads_api.cc:1249,1262`），而不是 observer 回调里。两者的差别是：

- observer 回调在 `CreateNewDownloadItemToStart` 内部执行，此时 `Run()` 的
  `RespondLater()` **还没返回**；
- `set_callback` 的 `OnStarted` 在 item 创建完成后、从 `resource_downloader` 侧调用。

定位过程里我一度把「observer 链」当成嫌疑人（因为 `session.downloadURL` 单独跑正常），
但那个对照实验有个漏洞：**当时 router 根本没建**，observer 没挂上。补上
「先 `search({})` 建 router，再 `session.downloadURL`」的对照后，observer 链被证明清白，
差异确实只剩 respond 时序。

## 三、顺带修掉的两个正确性问题

### ① 下载归属的排队假设

原实现用 `std::deque` 假设「创建顺序 == 请求顺序」，任何插队的下载（页面自己触发的、
`session.downloadURL`、两个并发 `download()`）都会把 id 响应给错的 `ExtensionFunction`。

改成 Chrome 的形状：归属在 `OnStarted` 里记录（`SetExtensionOwner`），
`pending_starts_` 整个删除。

### ② `onErased` 双触发

`OnDownloadRemoved` 与 `OnDownloadDestroyed` 都派发过 `onErased`，每次 erase 触发两次。
现在只在 `OnDownloadRemoved` 派发——销毁路径也会在关机时跑，那时报「已删除」是假话。

## 四、两个必须补的语义

- **`render_process_host_id`**：`-1` 会让 `BeginDownloadInternal:1879` 的
  `DownloadRequestUtils::IsURLSafe` 整段被跳过。扩展给的 URL 不可信，必须补。
- **`download_source = EXTENSION_API`**：否则下载统计与归属错位。

## 五、一个 schema 层的事实

**Chromium 156 的 `downloads.webidl` 里 `DownloadQuery` 没有 `id` 字段。**

后果是 `search({id})` 会返回**全部**下载、`erase({id})` 会删**全部**——这正是
暴力猴 `GM_download` 的用法（`sw.js` 里 `search({id:e})` / `cancel(dlId)`）。

处理方式：从**原始参数字典**读 `id`（`ReadIdFilter`），与 `contextMenus.generatedId`
同法。这是在 schema 表达之外补的一层，已在代码注释里说明理由。

## 六、验收（`app/scripts/probe-extension-downloads.cjs`）

| 断言 | 结果 |
| --- | --- |
| 14 个方法齐全 | ✅ |
| `download()` 返回 id | ✅ |
| `search({id})` 只返回该下载 | ✅ |
| `onCreated` / `onChanged` 触发 | ✅ |
| `cancel` 后 state 变 `interrupted` | ✅ |
| 对已取消项 `resume` 被拒 | ✅ |
| `erase` 返回被删 id、之后 `search` 为空 | ✅ |
| `onErased` 收到该 id | ✅ |
| 非法 id 文案 | `Invalid downloadId 999999` |
| `showDefaultFolder` / `setShelfEnabled` 同步返回 `undefined` | ✅（Chrome 语义） |

回归：contextMenus 端到端、cookies 鉴别、权限/警告验收、平台验收、
**单测 797/797**、typecheck 0、**全量冒烟 43 文件 0 失败**、两个门禁通过。

## 七、清单适配

`unavailableExtensionPermissions` 现在只剩 `['identity']`。

一个需要说清的点：暴力猴清单里 `downloads` 在 **`optional_permissions`**，
未请求前 `chrome.downloads` 是 `undefined`——**这正是 Chrome 的语义**
（API feature 依赖 `permission:downloads`）。必选权限下的可用性由
`probe-extension-downloads.cjs` 覆盖。

## 八、剩余

只剩 `chrome.commands`（清单键能解析、不产生警告、但 API 在 chrome 层，
暴力猴 8 条命令 + `_execute_action` 静默失效）。它依赖
`ExtensionCommandService` + 平台快捷键注册面，建议单独立项。

`identity` 维持「永不实现」。
