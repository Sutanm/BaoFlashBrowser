# 0026 评审三项：sameSite / storeId / partitionKey 的鉴别结论

日期：2026-12-10
对象：[0026-156-extension-cookies.patch](../kernel/0026-156-extension-cookies.patch)（`cookies_api.cc`）
前置：[0026 交付报告](2026-12-10-cookies-delivered.md)

三条评审意见**全部成立**，其中 D3 比描述更严重。已全部按 Chrome 语义修正，
新运行时 `0C560A7E02F98DF69EC261F44B3DB330D2663CB814FD4037B0E9BC51FA9E7DDE`。
验收探针：`app/scripts/probe-cookies-conformance.cjs`。

---

## D1 sameSite 默认值：确认，已改为 UNSPECIFIED

**成立。** 我们的 `net::CookieSameSite same_site = LAX_MODE;` 且把 `kNone` 也映射成
`LAX_MODE`；Chrome（`cookies_api.cc:579-601`）默认 `UNSPECIFIED`，且 `kUnspecified`
与 `kNone`（字段缺省的哨兵值）**都**映射到 `UNSPECIFIED`。

影响比评审描述的更具体一点：Lax 与 Unspecified 在「跨站是否携带」上现代 Chromium
基本一致（Lax-by-default），真正的可观测差异是

1. **回读值不同**——脚本 `set()` 不传 `sameSite`，再 `get()` 会看到 `"lax"` 而 Chrome 是
   `"unspecified"`，依赖该字段做判断的脚本会走错分支；
2. 语义上把 Lax 固化进了存储的 cookie，而 Chrome 让默认策略在发送时决定。

已修正，实测：

```text
set({...}) 不传 sameSite  → sameSite "unspecified"   （原为 "lax"）
set({... sameSite:'lax'}) → sameSite "lax"           （显式值不受影响）
```

## D2 storeId 只有 "0"：确认但**不需要改代码**

**描述准确，影响面不成立。** 关键事实：`cookieStoreId` 是 **Firefox 独有**的
`tabs.Tab` 属性，Chromium 的 `tabs.json` 里没有它（本树实测：`electron/shell/common/
extensions/api/tabs.json` 零命中）。所以暴力猴 `sw.js` 里

```js
m = a.cookieStoreId
if (m && !u && (gr || (gr = (await browser.cookies.getAllCookieStores())[0].id.split("-")[0]), ...
```

在 Chromium 下 `a.cookieStoreId` 恒为 `undefined` → 整个容器分支是**死代码**，
`"0-default"` / `"0-container-N"` 根本不会被拼出来，也就不会到达 cookie API。

至于「拼错的值被拒」这件事本身：Chrome 对未知 storeId 同样拒绝
（`ChooseBrowserContextFromStoreId` 返回空 → `No cookie store exists with the ID`），
我们实测输出与 Chrome 文案一致：

```text
getAll({ storeId: '0-default' }) → "No cookie store exists with the ID '0-default'."
getAllCookieStores()             → [{ id: "0", tabIds: [] }]
```

**结论：容器标签在本产品不存在，`"0"` 单存储是正确建模；拒绝未知 id 是正确行为，
不需要改。** 至于「该由 `tabs.create` 报错」——`tabs.create` 在 Electron 里本就不存在
（0025 之前的刻意设计，见既有报告），报错点不在 cookie API 这一层。

## D3 partitionKey：确认，且比描述更严重 —— 已完整实现

评审指出 `getPartitionKey` 恒返回空对象。实际情况有三处问题，第三处是**安全向**的：

1. `getPartitionKey({})` 无参时**照样返回** `{partitionKey:{}}`。Chrome 直接报错
   `Either `documentId` or `tabId` must be specified.` —— 我们在凭空编造一个「该帧未分区」的答案。
2. `getAll` 用 `CookiePartitionKeyCollection::ContainsAll()`，等于**把所有分区 cookie
   都交出去**，而 Chrome 在未指定 `partitionKey` 时用的是**空集合**（只匹配未分区 cookie）。
   也就是说我们比 Chrome 宽松，脚本能看到本不该看到的跨站分区 cookie。
3. `set()` 接受 `partitionKey` 却**静默丢弃**（传 `nullopt`）——请求写分区 cookie 会得到一个
   **未分区** cookie。这是安全降级：该 cookie 从此可被任意嵌入站点读取。

（第 3 条评审没提，但属同一缺陷类，一并修了。）

### 现在的实现

严格照搬 `cookies_helpers::CookiePartitionKeyCollectionFromApiPartitionKey()` 与
`CookieMatchesPartitionKeyCollection()` 两个语义：

| 输入 | 集合 | 行为 |
| --- | --- | --- |
| 无 `partitionKey` | 空 | **只**返回未分区 cookie |
| `topLevelSite` 缺省 | `ContainsAll()` | 返回全部（含分区） |
| `topLevelSite` 为空串 | 空 | 只返回未分区 |
| 只给 `topLevelSite` | `MatchesSite(site)` | 该站点下任意祖先位的分区都匹配 |
| 给全 `topLevelSite` + `hasCrossSiteAncestor` | 精确 key | 只命中该分区 |

`getPartitionKey` 现在按 Chrome 解析 `documentId` / `tabId`(+`frameId`，缺省主帧) /
`frameId`，取 `RenderFrameHost::GetStorageKey().ToCookiePartitionKey()` 序列化后返回，
并对顶层站点与帧 URL 做 host 权限校验（Chrome 同样这么做，防止探测任意帧）。

回读侧：`CookieToApiCookie()` 现在从 `CanonicalCookie::PartitionKey()` 填
`partitionKey`，所以分区 cookie 不再被伪装成未分区 cookie。

### 实测（`probe-cookies-conformance.cjs`）

```text
set 未分区 plain            → all 无 partitionKey          → ["plain|unpart"]
set 分区 d3part@example.com  → partitionKey 回读正确
all 无 partitionKey          → 只有 ["plain|unpart"]        （分区 cookie 被正确隐藏）
all 精确 key(example.com,true) → 只有 ["d3part|https://example.com"]
all 只给 topLevelSite        → ["d3part"]
getPartitionKey({})          → 拒绝：Either `documentId` or `tabId` must be specified.
getPartitionKey({tabId:4})   → {topLevelSite:"http://127.0.0.1", hasCrossSiteAncestor:false}
getPartitionKey({tabId:999999}) → 拒绝：Invalid `tabId`.
```

### 关于「两套实现语义不一致」

评审提到应用层 CHIPS（`app/src/preload/chips-cookie.ts`，经 `page-capture-entry.ts`
挂载）与扩展侧不一致。修正后**不再不一致**：两边操作的是同一个 CookieMonster，
应用层写 `Partitioned`、扩展侧现在也能按分区键读写，并且默认视图只给未分区——
与 Chrome 的扩展语义一致。

---

## 实施细节（供复核）

- 新增 `GetElectronTabContentsById()`（`electron_extension_tab_util.{h,cc}`）：
  返回裸 `content::WebContents*`，避免 `cookies_api.cc` 引入
  `electron_api_web_contents.h` 而拖进 Node/uv 头（实测会 `uv.h not found`）。
- `cookies_api.{h,cc}` 新增 `CookiePartitionKeyCollectionFromApi()`、
  `CookiePartitionKeyFromApi()`、`CookieMatchesPartitionKeyCollection()` 三个内部助手。
- 回归：`probe-extension-cookies`（写→读→删、httpOnly）、`verify-extension-permissions`
  （0 警告）、`verify-violentmonkey-platform`、`probe-violentmonkey-settings`、
  `probe-extension-downloads-permission` 全部通过；全量冒烟见提交信息。
