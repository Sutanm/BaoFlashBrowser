# 0028-156：`chrome.downloads` 实现报告（进行中）

日期：2026-12-10
前置：[downloads 可行性调查](2026-12-10-downloads-feasibility.md) ·
[0027 contextMenus 交付报告](2026-12-10-context-menus-delivered.md)

内核补丁 [0028-156-extension-downloads.patch](../kernel/0028-156-extension-downloads.patch)，
正式运行时 `9F3C640ADBB1F6A79F952EE9077D8EA26CC3AD945437D7C3B862D7276CCAAA1C`（279,394,304 B）。

> **状态：API 已全部注册并可用，但 `downloads.download()` 在下载项创建阶段崩溃浏览器进程，尚未修复。**
> 因此 `downloads` **仍在**清单适配白名单里——在 `download()` 真正可用之前移除它，
> 会让扩展以为能下载而实际崩溃，比"不支持"严重得多。

---

## 一、最重要的发现：WebIDL 管线是通的

调查报告里我认为最大的成本是"Chrome 156 已把 `downloads` 的 schema 迁到 672 行 WebIDL，
而 Electron 只吃 JSON"。**这个判断被推翻了：**

`tools/json_schema_compiler/schema_loader.py` 原生支持三种扩展名：

```python
if schema_extension == '.json':     json_schema.Load(...)
elif schema_extension == '.idl':    idl_schema.Load(...)
elif schema_extension == '.webidl': web_idl_schema.Load(...)   # 现代 WebIDL 解析器
```

直接把 `downloads.webidl` 复制进 `electron/shell/common/extensions/api/` 并加进
`generated_json_strings` / `generated_types` 两条列表就能生成代码——实测
`downloads.obj` 正常编译，14 个函数 + 4 个事件全部生成。

**672 行手抄 JSON 的风险归零。**

## 二、权限注册的一个坑

`downloads` 原本在 `electron_extensions_api_provider.cc` 里注册为
`APIPermissionInfo::kFlagInternal`（"识别但不授予"）。这导致
`chrome.permissions.contains({permissions:['downloads']})` 恒为 `false`，
`chrome.downloads` 命名空间**完全不出现**（`typeof` 为 `undefined`）。

因为清单解析会**排除** internal 权限。改成普通可授予权限后立刻可用。
这与 0026/0027 的结论一致：**警告抑制不能靠 `kFlagInternal`，只能靠真正实现**。

## 三、已交付的代码

| 文件 | 内容 |
| --- | --- |
| `api/downloads/downloads_event_router.{h,cc}` | 观察 `content::DownloadManager`，维护 `id → DownloadItem`，派发 onCreated / onChanged / onErased |
| `api/downloads/downloads_api.{h,cc}` | 14 个扩展函数 + `DownloadItem → API dict` 转换 + 查询过滤 |
| `api/downloads.webidl` | 从 Chrome 156 复制（672 行），零改动 |

`onChanged` 的 delta 计算用逐字段快照对比（url / finalUrl / filename / danger /
mime / state / error / paused / canResume / totalBytes / fileSize）。

## 四、验收状态

| 方法 | 状态 |
| --- | --- |
| `search` / `erase` / `pause` / `resume` / `cancel` | ✅ 可用 |
| `show` / `showDefaultFolder` / `setShelfEnabled` / `setUiOptions` | ✅ 可用（no-op 语义已注释说明） |
| `getFileIcon` | ✅ 返回 Chrome 同款 "Icon not available." 错误 |
| `open` / `removeFile` / `acceptDanger` | ✅ 参数校验与错误文案就位 |
| **`download`** | ❌ **崩溃**（见下） |

回归：contextMenus 端到端、cookies 鉴别、权限/警告验收、单测 797/797、
typecheck 0、两个门禁全部通过。

## 五、未解决的问题：`download()` 崩溃

### 现象

`chrome.downloads.download({url})` 调用后，浏览器进程崩溃（无 FATAL 输出）。

### 已排除的假设

| 假设 | 结论 |
| --- | --- |
| `RespondLater()` 本身有问题 | 否——单独 `RespondLater()` 只是挂起（等待响应），不崩 |
| `AddRef`/`Release` 生命周期错配 | 否——函数析构埋点从未触发，崩溃时对象仍存活 |
| `manager_` 是过期指针 | 否——埋点显示缓存指针与 `GetDownloadManager()` 完全一致 |
| `DefineNetworkTrafficAnnotation` 悬垂 | 否——换成 Electron 同款 `MISSING_TRAFFIC_ANNOTATION` 仍崩 |
| 参数构造有差异 | 否——只传 `{url}` 时参数与 `Session::DownloadURL` 完全等价 |

### 关键对照

- `session.downloadURL(url)` —— **正常**
- `manager->DownloadUrl(params)` —— 崩溃

两者都调用同一个 `DownloadManager` 的同一个方法，同一份参数。差别只在
**调用栈上有一个 `ExtensionFunction`**。

### 下一步

1. 用 `--no-sandbox` / 调试器抓崩溃栈（目前 stderr 无输出，需要 Crashpad 或
   `--enable-logging=stderr --v=1`）；
2. 重点看 `DownloadManagerImpl::DownloadUrl` 对
   `DownloadUrlParameters::initiator` / `request_origin` / `isolation_info`
   的 CHECK——Chrome 的 `downloads.download()` 走
   `DownloadUrlParameters::CreateForWebContents(render_frame_host, ...)`，
   而不是裸构造函数。**这是目前最可疑的一条**：裸构造可能让某些字段为空，
   而 `DownloadItemImpl` 在创建时 CHECK 它们；
3. 若确认，改用 `CreateForWebContents(render_frame_host(), ...)` 拿到扩展页的
   帧，再 `DownloadUrl`。

## 六、`chrome.commands` 规划

`downloads` 完成后，本系列就只剩 `chrome.commands` 这条**独立缺口**：

- 清单键 `commands` 能解析，不产生警告，但 API 在 chrome 层（`chrome/browser/extensions/api/commands/`），
  不可用；
- 暴力猴声明了 8 条命令 + `_execute_action`，全部静默失效。

它与 `downloads` 的关系：**都是 chrome 层 API**，但 `commands` 更依赖
`ExtensionCommandService` + 快捷键 UI。建议顺序：`downloads` 收尾 → 评估
`commands` 的快捷键注册面（Linux/Windows 的 `accelerator` 表）→ 再决定。

`identity` 维持"永不实现"的结论。
