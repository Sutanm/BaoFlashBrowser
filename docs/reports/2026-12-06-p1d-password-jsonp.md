# P1-d：JSONP / URL 形态的登录捕获

日期：2026-12-06 · 对应 [P 系列立项 §3.2](../kickoff/p-series-password.md#32-引擎覆盖不到的部分jsonp必须保留)

> **状态：已交付并通过验收（5/5 真实应用集成；全量检 35 单测文件 + 40 smoke 文件 0 失败）。**
> 用户裁决「必须支持老站点」，这条是 7k7k 类站点唯一的捕获通道。

## 0. 为什么必须有这条通道

一部分老站点的登录不走表单，账号密码直接拼进 URL：

```html
<script src="/Post_pay.php?username=xx&password=yy">
```

这类提交**没有表单控件、没有值变化**，引擎的 `WebAutofillClient` 完全看不到
（P1-a 探针实测：JSONP 场景零事件）。所以引擎级通道无法覆盖，只能在页面侧旁路。

## 1. 与老项目的关键差异：不劫持 window.fetch

老项目直接替换 `window.fetch` / `XMLHttpRequest.prototype` /
`HTMLImageElement.src` / `HTMLScriptElement.src`，代价是**改写页面主世界**——
站点 SDK、完整性检查、自己的防爬脚本都可能被影响。

Next 在 Ruffle 那边已确立原则（`preload/page.ts` §网络）：**不碰页面全局**。
这里沿用同一原则，主通道是**只读**的：

| 通道 | 侵入性 | 覆盖 |
| --- | --- | --- |
| **`PerformanceObserver` 观察 resource 条目** | 零（只读回调） | `<script>` / `<img>` / `fetch` / `XHR` 的 URL 都进 performance 缓冲区 |
| `XMLHttpRequest.prototype.open` 包装 | 低（保留原语义，只加 `loadend` 监听） | XHR 提交 |
| `<script src>` setter 包装 | **中**（改页面原型） | PerformanceObserver 漏掉的同步内联插入 |

第三条**默认关闭**（`installScriptSrcTap()` 在代码里保留但不调用）。
当前没有站点证明需要它；真要开应按站点白名单，而不是全局。

## 2. 验收结果

```
[password] JSONP 候选 host=127.0.0.1 user=yes pass=yes   × 3

外壳桥导航成功                              ✅
1. script.src JSONP（7k7k 形态）能捕获      ✅  loaded, 候选 +1
2. <img> 隐式 ping 能捕获                   ✅  error, 候选 +1
3. fetch 带 query 能捕获                    ✅  候选 +1
4. **不含密码的普通请求不误报**                ✅  候选 +0（应为 0）

结果：PASS  (5/5)
```

第 4 条是噪声控制：`/api/list?page=2&sort=desc` 与 `/static/app.js?v=123`
都带 `=`，但**不含密码 key**，所以不该被当成凭据。

走的是**真实应用**：真实 preload、真实 IPC、真实 sender 校验（`isPageView`）。

## 3. 安全边界

三道校验，都不信任页面：

1. **来源**：`isPageView(event.sender.id)` —— 与 Ruffle 运行时、网络 broker 同一套判据。
   外壳与内部页上报一律丢弃。
2. **解析**：凭据由**主进程自己的解析器**重新解析（`shared/password-jsonp.ts`），
   不信页面送来的任何字段。页面侧的 `looksSuspicious` 只是廉价预筛，
   错了最多多发一次 IPC，不会存错数据。
3. **归属**：host 取**主框架 URL**，不用报文里的 `pageUrl`——
   跨站子帧可以伪造 `location.href`，但拿不到主框架的地址。

另外：

- 明文只经一次 IPC 出去，**不在页面里留副本**；
- 通道在 preload 隔离世界，页面脚本读不到；
- 只认 `password` / `pwd` / `pass` 三个 key，**不认 `token` / `secret`**
  （那是会话凭据，存下来没用且危险），**不认 `p`**（会和分页参数 `p=2` 撞）。

## 4. 踩的两个坑

### 4.1 preload 建好了但没调用

第一次跑验收：导航成功、`<script>` 也 `loaded`，但**候选数为 0**，连自证日志都没有。

排查发现：`page-capture.ts` 里只导出了 `installJsonpCapture()`，**没有顶层调用**。
被当作 PPAPI 视图的 preload 挂载后，preload 跑完了、函数定义了、然后什么也没发生。

> "模块写对了、入口忘了"这类错误不报错、不警告，表现是**彻底静默**。
> 如果没有"候选数为 0"这个断言，很容易误判成 `PerformanceObserver` 不工作
> 或 IPC 通道有问题。

### 4.2 更严重的：给 Ruffle 视图装 capture 会拖垮 wasm 加载

修好入口后 JSONP 5/5 通过，但**全量检出现 5 个 Ruffle 用例失败**：

```
popup.test.cjs                         1/2
engine.test.cjs                        2/3
engine-broker.test.cjs                 0/1   Error: Ruffle 未加载跨源 SWF
ruffle-cors.test.cjs                   0/1   31 s 超时（正常 2.2 s）
tab-duplicate-ruffle.test.cjs          0/1
```

排查过程（每一步都做对照）：

1. 禁用 `page.ts` 里的 `installJsonpCapture()` 调用 → **仍然失败**
2. 回滚 PPAPI 视图的 preload 改动 → **仍然失败**
3. `git stash` 回到改动前重建 → **通过**（2.2 s），确认是我改的
4. 最终定位：**只要 `page.ts` `import` 了 `page-capture.ts` 就失败**，连调用都不需要

**真因**：`page-capture.ts` 模块顶层有 `installJsonpCapture()` 的调用，
被 import 时就会执行；而它内含 `XMLHttpRequest.prototype.open` 的包装，
在 **Ruffle 视图**里生效后拖垮了 wasm/SWF 加载。

**为什么前两步回滚无效**：我把 `import` 留着只禁用调用，
bundle 仍然把模块的顶层语句带进去了。**import 本身就是副作用。**

**修法**：把入口拆成薄文件。

| 文件 | 职责 |
| --- | --- |
| `page-capture.ts` | **零顶层副作用**，只导出 `installJsonpCapture()` / `installScriptSrcTap()` |
| `page-capture-entry.ts` | PPAPI 视图的 preload 入口，唯一职责是调用 `installJsonpCapture()` |

这样"是否安装"完全由调用方决定，模块本身永远安静。

### 4.3 真因不是「安装」，是 **preload 共享 chunk**（2026-12-07 更正）

上一版这里写的是「Ruffle 视图不装 capture」，理由是打包层面麻烦。
**那个结论是错的**，而且不该在没查到根因时下取舍。本轮重查后真相是：

> **Ruffle preload 加载失败的原因，与装不装 capture 无关，而与「preload 产物里出现
> `require("./chunks/...")`」有关。**

证据链（每一步都是对照）：

| 改动 | `page.js` 产物 | Ruffle 用例 |
| --- | --- | --- |
| 基线（只 `import 'electron'`） | 只 `require("electron")` | **通过** 3 s |
| `import` 项目内模块 + 调用 | 多出 `require("./chunks/page-capture-*.js")` | **失败** 31 s |
| `import` 但**不调用** | 无 chunk（**被 tree-shake 掉了**） | 误以为通过 |
| 用自包含模块（只 `import 'electron'`） | 只 `require("electron")` | **通过** 4.7 s |

**根因**：`page.ts` 与 `page-capture-entry.ts` 都要用同一份逻辑 →
rollup 在多入口下**必然**拆出共享 chunk → sandbox preload 加载相对路径 chunk 失败
→ preload 后半段（Ruffle 引导）不执行 → SWF 不接管。
页面本身正常、无 preload 报错，所以很难看出来。

`inlineDynamicImports` 救不了：rollup **不支持**多入口 + inline。

**修法**：`page-capture-ruffle.ts` 自成一体（只 `import 'electron'`，不共享任何项目内模块），
代价是 observer 逻辑重复约 30 行；收益是 Ruffle 视图**也能捕获 JSONP**。

该模块只装 `PerformanceObserver`（纯只读），**不装 XHR 原型包装**——
JSONP 的主要形态（`<script src>` / `<img src>`）已被覆盖，没必要在 Ruffle 视图冒险。

结果：5 个 Ruffle 用例 **11.3 s / 8 项全过**（基线 9.7 s），JSONP 仍 5/5。

> **方法论教训**：`import` 但未调用的那一次「通过」是**假阳性**——
> tree-shaking 把整个 import 去掉了，等于什么都没测。
> 判断打包影响时必须先看**产物**（`require(...)` 有没有变），不能只看源码。
> 上一版正是被这一点误导，才得出「技术上行不通」的结论。

## 5. 产物

| 位置 | 内容 |
| --- | --- |
| `app/src/shared/password-jsonp.ts` | 凭据解析纯逻辑（URL / form body / JSON） |
| `app/tests/unit/password-jsonp.test.ts` | **24 条单测** |
| `app/src/preload/page-capture.ts` | 页面侧旁路（**零顶层副作用**） |
| `app/src/preload/page-capture-entry.ts` | PPAPI 视图的 preload 入口（薄） |
| `app/src/preload/page-capture-ruffle.ts` | **Ruffle 视图专用**：自成一体、只 `import 'electron'`，避免拆出共享 chunk（见 §4.3） |
| `app/src/preload/page.ts` | Ruffle preload：调用 `installRuffleJsonpCapture()` |
| `app/src/main/password-capture.ts` | `acceptJsonpCandidate()`：三道校验后交给 `onCandidate` |
| `app/src/main/browser-window/ipc.ts` | `password:jsonp-candidate` 通道 + sender 校验 |
| `electron.vite.config.ts` | 新增 `page-capture` preload 入口（指向 entry 文件） |
| `app/src/main/browser-window.ts` | **PPAPI 视图改挂 `page-capture.js`**（原先无 preload） |
| `app/scripts/probe-password-jsonp.cjs` | 验收探针（5/5） |

### 5.1 一处需要留意的改动

**PPAPI 视图原先刻意不挂 preload**（`browser-window.ts` 注释：
「`ppapi`：原生 Flash 插件，无页面 preload」）。P1-d 给它挂了 `page-capture.js`——
因为 7k7k 这类站点默认走 PPAPI，不挂就没有捕获。

已验证这不影响插件：`smoke --only=flash` **4/4 全过**
（插件注册、JS 桥、两个 `<embed>` 实例、重载不崩溃）。

## 6. 未做

- ~~Ruffle 视图的 JSONP 捕获~~ **已完成（2026-12-07）**：见 §4.3，用自包含模块解决；
- **`installScriptSrcTap()` 默认关闭**：注入页面原型有风险，当前无站点证明需要；
- **响应体解析**：只解析请求 URL，不读响应体（可能很大，且凭据通常在请求里）；
- **与 P1-b 去重打通**：`onCandidate` 目前只打日志，JSONP 候选还没进待确认队列——
  因为还没有存储层（P2）。

## 7. 复核

```powershell
cd app
$env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'

npx vitest run tests/unit/password-jsonp.test.ts   # 24 passed
node scripts/probe-password-jsonp.cjs              # PASS 5/5
node scripts/test.cjs smoke --only=flash           # 4/4（挂 preload 不影响插件）
node scripts/test.cjs smoke --only=ruffle-cors     # 1/1（确认没拖垮 Ruffle）
```
