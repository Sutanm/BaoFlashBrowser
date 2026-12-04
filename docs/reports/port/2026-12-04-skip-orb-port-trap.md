# 为什么 `skip_orb` 会被漏掉：一个跨层标记的移植陷阱

<!-- mirror-sync:begin -->
> **同步副本（两份都留）** — 编辑源在 `D:\port-archive` 的 `docs/skip-orb-port-trap.md`。
> 正文必须与原件逐字节相同；本说明块在比对时会被剥掉。
> 改动顺序：改 port-archive 原件 → 正文整段复制回来 → 跑
> `pwsh -File docs/scripts/check-mirrors.ps1`，应输出 OK。
> 为什么两处都留：[移植系列索引](README.md)。
<!-- mirror-sync:end -->

日期：2026-12-04
背景：156 上《美食大战老鼠》卡在 75%，最终定位为 ORB 拦截了插件的跨域
`config/*.xml`。根因是 `request_conversion.cc` 少了一行：

```cpp
dest->skip_orb = src.GetSkipOrb();
```

---

## 1. 漏的是哪一环

142 的 `skip_orb` 是一条**跨 14 个文件**的传递链，任何一环断了整条失效：

| # | 文件 | 内容 | 有无注释 |
|---|---|---|---|
| 1 | `services/network/public/mojom/url_request.mojom` | `bool skip_orb` 字段 | 无 |
| 2 | `services/network/public/cpp/resource_request.{h,cc}` | 字段 + `Equals` 比较 | 无 |
| 3 | `services/network/public/cpp/url_request_mojom_traits.{h,cc}` | mojom 序列化 | 无 |
| 4 | `services/network/prefetch_matches.cc` | `DO_FIELD(skip_orb)` | 无 |
| 5 | `services/network/url_loader.{h,cc}` | `if (is_orb_enabled && !skip_orb_)` | **有**（`【移植】`） |
| 6 | `blink/renderer/platform/loader/fetch/resource_request.{h,cc}` | `skip_orb_` 位 + 重定向复制 | 无 |
| 7 | `blink/.../fetch/url_loader/request_conversion.cc` | `dest->skip_orb = src.GetSkipOrb()` | 无 |
| 8 | `blink/public/platform/web_url_request.h` + `exported/web_url_request.cc` | `SetSkipOrb/GetSkipOrb` | 无 |
| 9 | `content/renderer/pepper/pepper_url_loader_host.cc` | `web_request.SetSkipOrb(true)` | **有**（`【移植】`） |

> 行数是 9，**文件数是 14**——第 2、3、5、6、8 行各含两个文件。
> 这个区别有实际意义：按行筛会漏掉 `.h`，而 `url_loader.h` 里的 `skip_orb_` 成员声明同样缺一不可。

**只有 5 和 9 带注释，且只有 9 提到 `pepper`。**

## 2. 三个叠加的原因

### 2.1 移植范围的筛选方式

按 `ppapi|pepper|plugin` 关键字 grep 出要移植的文件时，第 1–4、6–8 步**全部被过滤掉**——
它们只做“加字段/加序列化/加赋值”，代码里没有一个字提到 PPAPI。

剩下的第 5、9 步有注释，于是被移植了。结果：**两端都在，中间断了。**

### 2.2 编译器不会发现

`ResourceRequest::skip_orb_` 存在、getter/setter 齐全、调用处编译通过。
缺一个赋值语句只会让这个 bool **永远保持默认的 `false`**，没有任何警告。

这类“沉默的缺失”是本项目最难查的缺陷类型：功能静默降级，日志里只有下游症状。

### 2.3 症状与多个其他病因重合

`skip_orb` 失效的表现是「游戏卡在加载条」。而这个症状同样可以由：

- 资源路径拼错（`<param>` 丢失 → `nullassets/...`）
- `document.domain` 被丢弃 → 登录态传不过去
- socket 连不上
- 转发的资源 404

引起。**前面多轮排查都在这几个方向上来回绕**，每次都因为手上数据有别的解释而无法收敛。

## 3. 决定性的定位手法

最后能定位，靠的不是逐步推理，而是**一次拿到全部 URL 和状态码**：

```
ERR net::ERR_BLOCKED_BY_ORB  config/98/LogicServer.xml
ERR net::ERR_BLOCKED_BY_ORB  config/98/HallServer.xml
ERR net::ERR_BLOCKED_BY_ORB  config/Authenticate.xml
...
```

`webRequest.onErrorOccurred` 直接给出了 `net::ERR_BLOCKED_BY_ORB`，
一眼就能指到 ORB，而不是靠猜。**之前所有基于 FlashTrace 的推断都不如这一条直接。**

工具：`D:\flashsession\net-log.js`（记录 REQ / DONE / ERR / CON 四类事件）

修复前后对照：

| | 修复前 | 修复后 |
|---|---|---|
| `config/Authenticate.xml` | `ERR_BLOCKED_BY_ORB` | `200` |
| `config/98/LogicServer.xml` | `ERR_BLOCKED_BY_ORB` | `200` |
| `config/98/HallServer.xml` | `ERR_BLOCKED_BY_ORB` | `200` |
| 成功响应数 | 33 | 43 |
| ORB 拦截数 | 8+ | 1（`adobe.com/get_flash_player.gif`，无关） |

## 4. 可复用的结论

**跨层传递一个标记/一个位时，不要按关键字筛选文件，要按调用链逐环核对。**

具体做法：从**唯一调用点**（这里是 `SetSkipOrb(true)`）出发，
用 `GetSkipOrb` / `skip_orb` 全局搜索，列出**每一个出现位置**，
再逐项确认「这个文件在目标树里是否存在同样的代码」。

对 142→156 这类移植，这意味着：

```powershell
# 在 142 找到所有引用点
git -C <142> grep -n 'skip_orb' -- '*.cc' '*.h' '*.mojom'

# 在 156 逐个核对
# 缺任何一个 → 整条链断
```

**不要用「文件是否提到 ppapi」来判定要不要移植一个字段。**

## 5. 同一类风险的其他候选

按同样特征（跨层、无注释、缺了不报错）排查，还要注意：

- `is_orb_enabled` 的来源链（`URLLoaderFactoryParams`）
- `credentials_mode` / `skip_service_worker` 等**同类布尔标记**：
  它们和 `skip_orb` 在 `request_conversion.cc` 里是相邻几行，
  如果当时只补了其中一部分，剩下的可能有同样问题
- 任何「渲染侧设置 → mojom 序列化 → 网络侧读取」的字段
