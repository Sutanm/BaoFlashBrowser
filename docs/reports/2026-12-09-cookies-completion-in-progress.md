# chrome.cookies 补全：进行中（未交付）的实测记录

日期：2026-12-09
前置：[四项权限的补全评估](2026-12-09-extension-permission-completion-assessment.md) ·
[权限警告报告](2026-12-09-violentmonkey-permission-warnings.md)

**状态：本页记录的是当时的卡点，现已解决并交付——见
[0026 cookies 交付报告](2026-12-10-cookies-delivered.md)。
根因是 `RespondLater()` 之后 `ExtensionFunction` 被析构，必须 `AddRef()` 自保；
另外 `GetCookieList` 需要 inclusive 的 SameSite 上下文。**

## 已完成的（真实验证过）

1. **`cookies.json` schema 在本地生成并编译通过**。这是四项补全共同的第一步，
   证明「不引入 `//chrome/browser/**` 编译子树」可行：
   - `electron/shell/common/extensions/api/cookies.json`（6 个函数 + `onChanged` + 7 个类型）
   - `BUILD.gn` 加入 `generated_json_strings` 与 `generated_api_types`
   - 产物：`gen/electron/shell/common/extensions/api/cookies.h` + `.cc`，`cookies.obj` 编译成功
2. **权限注册生效**：`electron_extensions_api_provider.cc` 加入
   `{mojom::APIPermissionID::kCookie, "cookies"}`（非内部权限）。实测清单里声明 `cookies`
   后 `chrome.permissions.getAll()` 会把它列进已授予集合。
3. **API feature 生效**：`_api_features.json` 加 `"cookies"` 条目，`gen/.../api_features.cc`
   里能看到 `{"permission:cookies"}` 依赖。
4. **函数注册生效**：`CookiesGetFunction` 等 6 个类注册进
   `ElectronExtensionsBrowserAPIProvider::RegisterExtensionFunctions`。
   `cookies_api.cc`（约 600 行）编译零警告、链接进 `electron.exe`
   （链接行确认含 `obj/electron/shell/browser/extensions/api/cookies/cookies_api.obj`）。
5. **模块级行为正确**：`chrome.cookies.getAllCookieStores()` 返回
   `[{"id":"0","tabIds":[]}]`——同步路径（`RespondNow`）完全正常。
6. **增量编译链路已打通**（这部分是净收益，值得保留为经验）：
   - `gn gen` 需要 `vs2022_install=C:\BuildTools` + `DEPOT_TOOLS_WIN_TOOLCHAIN=0`；
   - `third_party/depot_tools` 缺 `python3_bin_reldir.txt`，需指向
     `..\..\third_party\cpython3\host\bin`（`node config.gypi` 生成步骤依赖它）；
   - 自建 `source_set` 必须 `include_dirs = [ "//electron" ]`，否则 `shell/...` 形式
     的 include 解析不到；生成的 schema 头要写 `electron/shell/common/extensions/api/cookies.h`；
   - 换 `electron.exe` 前必须先删目标文件（正在映射时 `Copy-Item` 会报
     "user-mapped section open"）。

## 卡在哪：异步 mojo 回调永不返回

用文件探针（`LOG(INFO)` 在 release 构建里被剥掉，`LOG(ERROR)` 也没进 stderr，
最后落到写文件的探针）拿到确切的执行位置：

```text
Run entered                      ← Run() 确实执行了
params ok                        ← 参数解析正确
manager resolved; ctx_partition=bao-next-pages otR=0   ← CookieManager 指针非空、上下文正确
waiting for callback
（此后没有 OnGotAllCookies —— 回调永远不来）
```

已排除的原因（逐条实测）：

| 假设 | 做法 | 结果 |
| --- | --- | --- |
| 函数没注册 | 检查链接行 / 注册表 | 已注册，且 `getAllCookieStores` 能跑 |
| schema 没生效 | 生成产物 + 编译 | 生效，`getAll` 能进入 `Run()` |
| 权限门拦截 | 把 `cookies` 加回清单 | `getAll()` 仍超时（`getAllCookieStores` 不受影响） |
| API feature 依赖拦截 | 临时去掉 `permission:cookies` 依赖 | 仍超时 |
| `CloneInterface` 用法错 | 改为 Electron 原生的裸指针用法 | 仍超时 |
| mojo 回调丢失未兜底 | 加 `mojo::WrapCallbackWithDefaultInvokeIfNotRun` | 仍超时（连默认值都没触发） |
| 分区 key 集合为空 | 改用 `CookiePartitionKeyCollection::ContainsAll()` | 仍超时 |
| 只是 `RespondLater` 的问题 | 让 `getAll` 同步返回 | **成功（`ok:0`）** |

最后一条是关键判据：**同步返回正常、异步永不回包**。而同一分区上用
`session.cookies.get()`（Electron 自己的 `Cookies::Get`，同样是
`GetCookieManagerForBrowserProcess()` + `GetCookieList`）**完全正常**。

差异只剩一处结构性可疑点：Electron 的 `Cookies` 是 `gin` 包装的普通对象，
而 `ExtensionFunction` 有一条「`AddResponseTarget` / dispatcher 弱引用」的生命周期链。
`cookies.get` 在 `Run()` 里把 `GetCookieList` 发出去之后，回调既不执行、
`WrapCallbackWithDefaultInvokeIfNotRun` 的兜底也不执行——这更像是
**回调被绑到了一个在回调触发前就被丢弃的执行上下文**，而不是 CookieManager 本身没响应。

## 下一步该怎么查（留给后续）

按投入产出排序：

1. **先把 `getAllCookieStores` 那条同步路径当作对照组**，把 `GetAllCookies`
   换成**同步等价**（`cookie_manager_` 是进程内指针，理论上可直接读
   `CookieMonster`），确认数据能拿到。
2. 用 **`base::SequencedTaskRunner`** 显式把回调投回 UI 线程，绕过
   `ExtensionFunction` 的默认绑定。
3. 在回调入口加探针（文件探针已验证可用），确认是**回调没被调用**还是
   **被调用了但 `Respond()` 没送达 renderer**——这两种失败点修法完全不同，
   目前还没区分开。
4. 参考 `chrome/browser/extensions/api/cookies/cookies_api.cc` 里
   `CookiesGetFunction` 的生命周期处理（`cookies_helpers::GetCookieListFromManager`
   + `mojo::WrapCallbackWithDefaultInvokeIfNotRun` 的组合），逐字比对差异。

## 对其它三项的影响

`schema 本地生成 + 权限注册 + API feature + 函数注册 + 链接` 这五步已经验证可行，
**`contextMenus` / `downloads` 可以复用同一套脚手架**。真正的未知量收敛为一个：
**ExtensionFunction 里如何可靠地等待 mojo 异步结果**。这个点一旦打通，
其余两项的浏览器侧实现虽然工作量更大，但不再有结构性障碍。

`identity` 的结论不变：Electron 不带 Gaia/signin，不建议做。

## 已回退的改动（在 `D:\electron-build-156` 构建树里，未提交）

若要继续，下面这些文件是现成的起点（都还没进任何补丁）：

```text
electron/shell/common/extensions/api/cookies.json          (新增)
electron/shell/common/extensions/api/BUILD.gn              (+cookies 两处)
electron/shell/common/extensions/api/_api_features.json    (+cookies 条目)
electron/shell/common/extensions/electron_extensions_api_provider.cc  (+kCookie 权限)
electron/shell/browser/extensions/api/cookies/cookies_api.h    (新增，约 180 行)
electron/shell/browser/extensions/api/cookies/cookies_api.cc   (新增，约 600 行)
electron/shell/browser/extensions/api/BUILD.gn             (+source_set("cookies"))
electron/BUILD.gn                                          (+deps: api:cookies)
```

> `cookies_api.cc` 里目前还留着调试用的 `BaoProbe`（写 `D:/bao-cookie-probe.log`），
> 继续之前应当删掉。
