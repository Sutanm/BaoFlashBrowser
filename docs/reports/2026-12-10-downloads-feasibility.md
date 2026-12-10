# `chrome.downloads` 可行性调查

日期：2026-12-10
前置：[四项权限的补全评估](2026-12-09-extension-permission-completion-assessment.md) ·
[0027 contextMenus 交付报告](2026-12-10-context-menus-delivered.md)

**结论：可以做，但成本是 0026/0027 的数倍——建议先做「用户脚本实际需要的子集」，不要一次铺满 Chrome 全量语义。**

本文回答三个问题：27 处 `//chrome` 依赖各自怎么处置、真正的硬骨头是哪几块、值不值得做。

---

## 一、先纠正我之前的判断

之前在评估报告里我写「`downloads` 依赖 27 处 `//chrome` 硬依赖，等于重写一整套下载管理器」。**数量对，结论偏悲观。** 本次实测的实际情况：

| 层 | 是否已编译进本运行时 | 证据 |
| --- | --- | --- |
| `components/download/*`（含 `DownloadItemImpl` / `DownloadManagerImpl` / `DownloadFileImpl` / `DownloadCreateInfo`） | **全部可用** | 链接行 82 个 download 相关 obj |
| `content/browser/download/*`（`DownloadManagerImpl` / `DownloadItemUtils` / `DownloadRequestUtils`） | **全部可用** | `obj/content/browser/browser/download_manager_impl.obj` 等 |
| Electron 自己的 `api::DownloadItem` + `ElectronDownloadManagerDelegate` | **可用** | 14.2 KB，已实现 `DetermineDownloadTarget` / `OnDownloadPathGenerated` |
| `chrome/browser/download/*` | **零 obj** | 整层未编译 |

也就是说：**下载引擎本身不用重写**，`download::DownloadItem` 的取值方法（`GetState` / `GetReceivedBytes` / `GetTotalBytes` / `GetURL` / `GetFullPath` / `GetMimeType` / `IsPaused` / `GetGuid`）全都在。缺的只是 Chrome 在它上面套的那层「扩展 API 壳 + 偏好 + UI」。

另外确认了一件好事：`DownloadUrlParameters` **支持** `add_request_header()` 与 `set_method()`，所以 `downloads.download({headers, method})` 能真做，不需要绕开下载管理器自己发请求。

---

## 二、暴力猴到底用不用

用，而且是真的用。`sw.js` 里 `GM_download` 的完整链路：

```js
// 发起
const id = await browser.downloads.download({
  conflictAction, filename, method: method || 'GET',
  saveAs, url,
  headers: headers ? entries.map(/* 过滤 user-agent */) : undefined
})
// 进度
browser.downloads.onChanged.addListener(({id, error, state}) => {
  if (state?.current === 'in_progress') { /* 1s 轮询 */ }
  else if (state?.current === 'interrupted') { /* cbe(error.current) */ }
})
// 轮询
const [item] = await browser.downloads.search({ id })
const { state, totalBytes, bytesReceived, finalUrl } = item
// 取消
browser.downloads.cancel(dlId)
```

**用到的面**：`download` / `onChanged` / `search` / `cancel` 四个方法，字段 `{conflictAction, filename, headers, method, saveAs, url}` 与 `{state, totalBytes, bytesReceived, finalUrl, error}`。

注意 `headers` 是过滤过 `user-agent` 的——说明暴力猴有意支持自定义请求头，这不是摆设。

---

## 三、27 项依赖逐条分级

### A 类：可直换 Electron 已有能力（8 项，成本低）

| 依赖 | 用途 | 处置 |
| --- | --- | --- |
| `chrome/browser/profiles/profile.h` | `Profile*` | → `content::BrowserContext*`（同 0026/0027） |
| `chrome/browser/download/download_prefs.h` | 下载目录 / 是否询问 | → Electron 委托已实现（`GetItemSavePath` + save dialog） |
| `chrome/browser/platform_util.h` | 在文件夹中显示 / 打开 | → `shell.showItemInFolder` / `shell.openPath` |
| `chrome/browser/browser_process.h` | 全局 prefs / IO 线程 | 不需要（降到 BrowserContext 级） |
| `chrome/browser/extensions/chrome_extension_function_details.h` | 取发起窗口 | → 用 Electron 的 window 查找 |
| `chrome/browser/icon_loader.h` | 文件图标 | 简化：固定返回 16×16 空图标 |
| `chrome/browser/icon_manager.h` | 图标缓存 | 同上 |
| `chrome/common/extensions/api/downloads.h` | schema 生成类型 | **自建 JSON schema**（见硬骨头 ①） |

### B 类：纯 UI / 埋点 / 安全浏览，直接丢弃（13 项，零成本）

`download_bubble_ui_controller.h`（下载气泡）、`download_danger_prompt.h` +
`download_danger_dialog.h`（危险下载提示）、`download_item_warning_data.h`、
`download_ui_safe_browsing_util.h`、`download_stats.h`（UMA 埋点）、
`window_controller.h` + `window_controller_list.h`、`ui/browser_window.h` +
`browser_window_interface.h`、`download_open_dialog.h`、
`trust_safety_sentiment_service{,_factory}.h`（HATS 满意度调查）、
`download_file_icon_extractor.h`。

这些在本产品里没有对应物，也没有产品需求。**丢弃不影响 API 可用性**，只是
`getFileIcon` / `acceptDanger` 这类函数要么返回空、要么直接报错。

### C 类：必须自建（3 项，真正的成本所在）

| 依赖 | 规模 | 处置 |
| --- | --- | --- |
| `download_core_service{,_factory}.h` | — | 自建 `DownloadsEventRouter`：观察 `DownloadManager`，维护 `id ↔ DownloadItem` 映射，派发 `onCreated`/`onChanged`/`onErased` |
| `download_query.h` | 16.5 KB + 6 KB 头 | 自建查询引擎（可用子集，见下） |
| schema | 672 行 webidl | 见硬骨头 ① |

---

## 四、三个硬骨头

### ① schema 已迁到 WebIDL，而 Electron 的构建只吃 JSON

**这是本次调查最重要的发现。** Chromium 156 已经把 `downloads` 的 API 定义从
`downloads.json` 换成了 `downloads.webidl`（672 行；本树 `chrome/common/extensions/api/`
下 37 个 `.webidl` + 53 个 `.json`，是**部分迁移**状态）。

而 Electron 的 `electron/shell/common/extensions/api/BUILD.gn` 只接了
`generated_json_strings` / `generated_types` 两条 JSON 管线，`*.webidl` 完全没接。

两条路：

- **(a) 手写 672 行 JSON 等价物** —— 机械但可行。**风险**：0027 已经证明 schema 与
  实际解析不一致会直接杀掉渲染进程（`RESULT_CODE_KILLED_BAD_MESSAGE`），所以这份
  JSON 必须逐字段对齐 webidl，不能凭印象写。
- **(b) 给 Electron 接 webidl 管线** —— 要改共享构建配置（`json_schema_api.gni`
  那一套），影响面超出本系列范围，**不建议**。

### ② `DownloadQuery`（`search()` 的过滤/排序/分页引擎）不在本树

`chrome/browser/download/download_query.cc`（16.5 KB）未编译，且 `components/download`
下没有对应物。它支持 `query` / `filenameRegex` / `urlRegex` / `startedBefore` /
`startedAfter` / `totalBytesGreater` / `limit` / `orderBy` / `id` 等一整套查询语义。

**缓解**：暴力猴只用 `search({ id })`——一次按 id 的精确查找。绝大多数用户脚本
走 `GM_download`，也不会用复杂查询。所以可以先实现「id + 少量常用谓词」的子集，
把 `orderBy`/`limit`/正则类留作后续。

### ③ 冲突动作（`conflictAction`）语义需要实测对齐

Chrome 由 `DownloadTargetDeterminer`（**chrome 层，未编译**）处理
`uniquify`（默认，自动改名）/ `overwrite` / `prompt`。

Electron 走的是自己的 `OnDownloadPathGenerated` + `GetItemSavePath`，另有
`setSavePath()` / `setSaveDialogOptions()` 两条外部入口。两边**语义不一定等价**——
尤其是 `overwrite` 与 `prompt` 的边界。这块必须写探针实测，不能假设。

---

## 五、实现面

`downloads.webidl` 的 `Downloads` 接口：**14 个方法 + 4 个事件**。

```text
方法：download  search  pause  resume  cancel  getFileIcon  open  show
      showDefaultFolder  erase  removeFile  acceptDanger  setShelfEnabled  setUiOptions
事件：onCreated  onErased  onChanged  onDeterminingFilename
```

好消息：**没有渲染进程侧的 custom bindings**（对比 0027 的 `contextMenus`，
`extensions/renderer/resources/` 下没有任何 `*download*`），所以少了一整类坑。

---

## 六、建议

### 分两级，先做子集

**第一级（建议做）**——覆盖暴力猴与绝大多数用户脚本：

```text
download  search  cancel  pause  resume  erase  open  show  removeFile
onCreated  onChanged  onErased
```

**第二级（建议不做，明确记录）**：

| 方法 | 不做理由 |
| --- | --- |
| `getFileIcon` | 需要 `IconManager`；返回空图标即可，脚本极少依赖 |
| `acceptDanger` | 依赖 Safe Browsing 下载拦截，本产品没有 |
| `setShelfEnabled` | Chrome 下载架 UI，Electron 无此概念 |
| `setUiOptions` | 同上 |
| `onDeterminingFilename` | 依赖 `DownloadTargetDeterminer` 的钩子 |

### 工作量估计

| 阶段 | 内容 | 量级 |
| --- | --- | --- |
| 1 | 手写 `downloads.json`（对齐 672 行 webidl） | 大，且**必须逐字段核对** |
| 2 | `DownloadsEventRouter` + 14 个函数骨架 | 中大（参照 0027 的 MenuManager 移植） |
| 3 | `search()` 子集查询引擎 | 中 |
| 4 | 冲突动作实测对齐 + 探针 | 中，易反复 |
| 5 | 清单适配白名单移除 + 全量回归 + 补丁记账 | 小（已有成熟流程） |

对比：0026（cookies）约 1 轮，0027（contextMenus）约 2 轮。**`downloads` 粗估 3–4 轮**，
主要不确定性在阶段 1（schema 保真）与阶段 4（冲突动作）。

### 备选：只做 `download` + `onChanged` + `search({id})` + `cancel`

如果目标是「让暴力猴的 `GM_download` 真正可用」，最小闭环就是这四个——
`pause`/`resume`/`erase`/`open`/`show` 都是锦上添花。这样能把阶段 2 和 3 砍掉一半，
且不需要碰 `DownloadQuery` 的复杂谓词。

**但这个方案有个前提**：schema 仍然要写全（否则未声明的函数会让脚本报
「不是函数」），只是实现可以先留 `NOT_IMPLEMENTED`。**而「声明了但没实现」
正是本系列一直在避免的空壳**——所以如果真的只做子集，应该**在 schema 里就不声明**
未实现的方法，让脚本明确看到「不支持」，而不是调用时才失败。

---

## 七、待确认

1. **要不要做？** 如果做，按「第一级子集」还是「最小闭环」？
2. 如果做，阶段 1 的 JSON schema 我建议**先用脚本从 webidl 半自动转**（减少手抄错误），
   再逐字段人工核对——这个前置工作要不要先做？
3. `identity` 已判定不做，`downloads` 之后本系列就只剩 `chrome.commands`
   这条独立缺口（清单键能解析、无警告、但 API 在 chrome 层）。要不要一并规划？
