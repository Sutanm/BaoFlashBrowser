# 密码自动捕获/填充：路线调研（内核信号 vs CDP vs JS 策略）

2026-12-06 · 讨论稿。承接 M3 立项前的技术选型：**密码功能「必须要有」，但 CDP Hub 排在 M3**，因此需要先回答「捕获/填充能否不依赖 CDP」。

> 本文是**过程存档**（[文档地图 §1](../README.md#1-文档分类)），不含已裁决结论。改造方案、探针计划与待裁决项见 §8–§11。
> 所有源码引用取自本机 156 树 `D:\electron-build-156\cr\src`，行号可复核。

---

## 1. 结论速览

| # | 结论 | 性质 |
| --- | --- | --- |
| 1 | 老项目的八条 JS 策略不是「笨」，是**在 Electron 11 的 JS 层只能那么做** | 【事实】见 §3 |
| 2 | 自编译内核里，Blink 的 `WebAutofillClient` 已由 Electron 挂到**每一个 RenderFrame** 上；引擎级信号**页面 JS 看不见、也拦不住** | 【事实】§4.1–§4.3 |
| 3 | Electron 只 override 了 23 个虚函数里的 9 个，且**全部服务于 datalist 下拉**；密码相关的六个**一个都没实现** | 【事实】§4.5 |
| 4 | **不能**直接搬 `components/password_manager`：该组件在 156 树里存在，但**没有编进 Electron 构建** | 【事实】§5 |
| 5 | 存在第三条路：**内核补丁把 autofill 回调转发到浏览器进程**，不占 debugger、不等 `did-stop-loading`、覆盖 OOPIF | 【推断】§6，需探针确认 |
| 6 | 即使走内核路线，**JSONP 登录（7k7k 形态）仍需一条 JS/URL 通道**——这是唯一不可替代的策略 | 【事实】§7 |

**一句话**：密码捕获与 CDP Hub **可以解耦**；解耦的代价是改动内核，收益是拿到老项目拿不到的东西（OOPIF、加载期捕获、不可屏蔽）。

---

## 2. 问题陈述

用户的诉求是明确的：**自动捕获 + 自动填充必须有**。

约束来自项目排期，而非技术：

- M2 的剩余范围（[m2-beta §3](../kickoff/m2-beta.md#3-剩余范围)）**不含密码**；
- M3 的候选工作流只有 A2–A6，密码只出现在「历史范围」一句里，且要求「按专项安全和兼容性评审推进」；
- **CDP Hub 是 A2，排在 M3 第一个**。

老项目把捕获建在 CDP 上（`Runtime.addBinding` + `Runtime.evaluate`）。照搬就意味着：**密码功能依赖 A2 先落地**。而 A2 什么时候做完、做完之后 debugger 的仲裁语义是否能容纳「常驻捕获」，都是未知数。

所以真正要回答的问题是：

> 在**不动用 debugger**（或至少不依赖 Hub 仲裁）的前提下，能不能做到「比老项目更好」的捕获与填充？

§4 的回答是：能，而且入口已经在引擎里。

---

## 3. 老项目为什么写成那样（不是笨）

`BaoFlashBrowser` 的捕获脚本（`src/main/modules/password-capture-script.ts`，375 行）里有八条并行策略，其中五条**改写页面主世界**：

| 行 | 改写对象 |
| --- | --- |
| 177–190 | `window.fetch` |
| 193–210 | `XMLHttpRequest.prototype.open/send` |
| 213–227 | `HTMLFormElement.prototype.submit` |
| 230–242 | `navigator.sendBeacon` |
| 321–338 | `HTMLScriptElement.prototype.src`（setter 重定义） |
| 357–373 | `HTMLImageElement.prototype.src` |

（行号按 `src/main/modules/password-capture-script.ts`，全文 375 行。）

**这不是设计缺陷，是层级决定的。** Electron 11 的应用层只有这些入口：

1. **主世界注入**：只有 `webContents.executeJavaScript` 和 preload → 都跑在 JS 里，与页面脚本同层；
2. **表单提交**：JS 层没有「提交发生了」的可靠信号，只能 hook 所有可能的出口；
3. **什么时候能注入**：老项目按 `Runtime.executionContextCreated` 逐 context 注入，因此绑死在 CDP 上；
4. **等什么时机**：`dom-ready` → `did-finish-load` → `did-stop-loading` 三事件兜底（`docs/modules/05-password-vault.md` §6）。

第 4 条的代价写在它自己的文档里（§6）：

> 2026-11-10 真机：7k7k 这类广告密集页连 `did-finish-load` 都会被拖住几十秒，只等 load 的话，用户在加载期间完成登录就完全不会被捕获
> （日志里 23 秒内没有任何 `setupCapture`，而用户已经登完）。

也就是说：**老项目不是不知道怎么做得更好，而是 JS 层没有更好的位置。**

---

## 4. 决定性发现：引擎层已经在渲染进程里了

### 4.1 每个 frame 都实例化了一个 autofill agent

`electron/shell/renderer/renderer_client_base.cc:364`：

```cpp
void RendererClientBase::RenderFrameCreated(content::RenderFrame* render_frame) {
#if defined(TOOLKIT_VIEWS)
  new AutofillAgent(render_frame,
                    render_frame->GetAssociatedInterfaceRegistry());
#endif
```

**每一个 RenderFrame 创建时都会 new 一个**——主框架、同站子帧、跨站子帧（OOPIF）都在这个路径上。

### 4.2 它注册成了 Blink 的 autofill client

`electron/shell/renderer/electron_autofill_agent.cc:58-61`：

```cpp
AutofillAgent::AutofillAgent(content::RenderFrame* frame,
                             blink::AssociatedInterfaceRegistry* registry)
    : content::RenderFrameObserver(frame) {
  render_frame()->GetWebFrame()->SetAutofillClient(this);
  ...
```

这行是全部的关键：**引擎把这一帧的表单事件回调交给了 Electron。**

### 4.3 那个接口给了什么

`third_party/blink/public/web/web_autofill_client.h`，**23 个虚函数**。与密码场景直接相关的：

| 回调 | Blink 触发点（`chrome_client_impl.cc`） | 老项目对应物 |
| --- | --- | --- |
| `TextFieldValueChanged` | 用户编辑文本框 | 策略 A（`input` 监听） |
| `TextFieldCleared` | 文本被清空/整体替换 | 策略 B（500ms 轮询） |
| **`PasswordFieldReset`** | `:1561` 密码框被置空 | 策略 B 的「被清空」**精确版** |
| **`DidChangeFormRelatedElementDynamically`** | `:1302` add/remove/reassociate/**hide** | preload 的 MutationObserver |
| **`JavaScriptSetValue`** | `:1444` 带 `old_value` / `was_autofilled` / `value_changed` | 策略 A 的「脚本赋值不派发 input」 |
| **`AjaxSucceeded`** | `:1439` | 策略 D（fetch/XHR hook） |
| `DidReceiveLeftMouseDownOrGestureTapInNode` | `:1321` | 策略 G（click 监听） |
| `UserGestureObserved` | 加载后首次用户交互 | 无（靠 `isTrusted` 猜） |

### 4.4 关键性质：页面 JS 拦不住

这三处都**没有「是否被页面阻止」的分支**（`chrome_client_impl.cc:1302/1444/1561` 已逐行核对）。

并且 `DidReceiveLeftPointerDownBeforeDispatch` 的头文件注释明写：

> Called immediately before initiating DOM dispatch for a left pointerdown/mousedown event. This is called exactly once per event for the innermost hit-tested node (`target_node`) **before DOM event propagation begins or webpage JavaScript event listeners execute**.

也就是说这是**引擎 → 嵌入方**的通道，不在页面的事件系统里。页面可以 `stopPropagation`、可以劫持 `addEventListener`、可以重定义 `fetch`——**这些都对它无效**。

**这一条直接消掉了老项目一次真实事故的根因**：2026-09-21 为了兜底「站点可能劫持 addEventListener」，捕获脚本自造同源 iframe 取"干净 API"，结果因为注入按"新上下文创建"触发而自我递归——实测 `script loaded` 71 次（69 个是自造的空帧）、页面栈溢出 57 次（`password-capture-diagnosis-2026-09-22.md` §2.4）。有了引擎信号，**那个兜底从一开始就不需要**。

### 4.5 但 Electron 把能力空转了

`electron/shell/common/api/api.mojom` 里，autofill 两个接口的完整定义是：

```mojom
interface ElectronAutofillAgent {
  AcceptDataListSuggestion(mojo_base.mojom.String16 value);
};

interface ElectronAutofillDriver {
  ShowAutofillPopup(gfx.mojom.RectF bounds, array<mojo_base.mojom.String16> values,
                    array<mojo_base.mojom.String16> labels);
  HideAutofillPopup();
};
```
`electron_autofill_agent.h` 里 override 了 9 个虚函数（`electron_autofill_agent.h:43-73`），**全部服务于 datalist 下拉**：滚动/焦点变化时收起弹窗、`TextFieldValueChanged`/`DidReceiveKeyDown`/`OpenTextDataListChooser`/`DataListOptionsChanged` 时弹 datalist 建议、`AcceptDataListSuggestion` 时写回。

密码相关的六个（§4.3 加粗那几行）**一个都没实现**，全部走基类的默认空实现。

Electron 官方只测了 datalist：`electron/spec/autofill.spec.ts` 三条用例全是 `<datalist>` 键盘选择，且文件末尾注明 OOPIF 的 datalist 情况也没测（`sendInputEvent` 打不进子帧的 RenderWidgetHost）。

**结论：管道已经铺好、通到每个 frame，但里面流动的只有 datalist 建议。**

---

## 5. 一个必须避开的陷阱：`components/password_manager` 没有编进 Electron

看到 §4 容易产生的错误推论是「那直接把 Chromium 的 password manager 搬过来」。

实测核对（156 树）：

| 检查项 | 结果 |
| --- | --- |
| `components/password_manager/` 在树里 | ✅ 存在（`core/ content/ ios/ services/` 四层） |
| `electron/BUILD.gn` 引用它 | ❌ **零引用**（只有 `components/os_crypt/common:keychain_password_mac`，那是 safeStorage 的后端） |
| `electron/build/electron_paks.gni` 引用 | 仅 autofill 的**资源 pak**（`autofill_address_rewriter_resources` 等） |
| `electron/shell/` 下任何 `.gn` 引用 `password_manager` | ❌ 零 |

那个组件的依赖面是 Chrome 层（`ChromePasswordManagerClient`、sync、prefs、`PasswordStore`），搬进 Electron 等于搬半个浏览器。

> **但这不是坏消息。** 需要的是「信号」，不是「Chrome 的密码管理器」。信号已经通过 `WebAutofillClient` 到达渲染进程了（§4.1–4.2），缺的只是**把它转发出渲染进程**。这两件事的成本差一个数量级。

---

## 6. 三条路线对比

| | ① 老项目路线（JS 八策略） | ② CDP + `Target.setAutoAttach` | ③ **内核补丁转发 autofill 回调** |
| --- | --- | --- | --- |
| 依赖 CDP Hub（A2/M3） | **是** | **是**（常驻 attach） | **否** |
| 占用 `webContents.debugger` | 是（每标签常驻） | 是 | **否** |
| 页面 JS 可屏蔽 | **是** | 否 | 否 |
| 跨站 OOPIF 覆盖 | **否**（老项目长期缺陷，探针 56 固定） | 可能，需探针 | 每个 RenderFrame 都挂，**推断可行** |
| 必须等 `did-stop-loading` | **是**（7k7k 卡 30 s） | 否 | 否 |
| 知道「值被 JS 改写」 | 靠轮询猜 | 否 | `JavaScriptSetValue` 直给 `old_value` |
| 填充方式 | 手工 `SetNativeValue` + 派发 `input`/`change` + `_valueTracker` 回滚 | 同左 | `WebInputElement::SetAutofillValue`（原生，且正确设置 `was_autofilled`） |
| 工作量 | 大（8 策略 + 轮询 + 各兜底） | 中（但被 A2 阻塞） | 中（改 4 处） |
| 新增维护面 | 应用层 | 应用层 | 内核补丁（第 13 个） |

### 为什么路线 ② 也解决不了排期问题

即使用 `Target.setAutoAttach({flatten:true})` 拿到 OOPIF session（这是老项目自己标记的「E39 待验证机会」，`docs/modules/05-password-vault.md` §6），它**依然是 CDP**：

1. 仍然要抢唯一的那条 `webContents.debugger` 连接 → **必须进 Hub 的仲裁**；
2. 而 Hub 的仲裁语义（SSOT §D4「单物理连接、多逻辑消费者」）目前**还没有代码**；
3. 于是「密码捕获」会变成 A2 的**第一个消费者**，A2 的设计被一个急需交付的功能倒逼——顺序反了。

路线 ③ 不需要动 debugger，因此**和 A2 完全解耦**：A2 该什么时候做就什么时候做。

---

## 7. 引擎覆盖不到的部分：JSONP（必须保留一条 JS 通道）

引擎信号的前提是「有表单控件、有值变化」。**7k7k 的登录不是这种形态**：

- 提交方式是动态插入 `<script src=".../Post_pay.php?username=xx&password=yy">`（JSONP）；
- 密码**没有进入 DOM 的密码框**，或者进去后被立即清空；
- 代码证据：`password-capture-script.ts:321-338` 重定义 `HTMLScriptElement.prototype.src` setter，`tryReportFromUrl` 从 query 里按 `password/pwd/pass` 取值（`password-capture-params.ts:25`）。

**所以路线 ③ 必须保留一条补丁策略**：

| 保留项 | 位置 | 理由 |
| --- | --- | --- |
| `HTMLScriptElement.src` / `HTMLImageElement.src` / `fetch` / `XHR` / `sendBeacon` 的 URL 与 body 解析 | **preload**（`contextBridge.executeInMainWorld`） | 引擎拿不到；但**不需要 CDP** |

Next 的 Ruffle 已经在用这条通道（`app/src/preload/page.ts:90` 的 `executeInMainWorld`），基础设施是现成的。

> **注意**：这是本方案里唯一「改写页面主世界」的部分，代价必须显式承认（§9）。

---

## 8. 推荐路线 ③ 的改动清单（未实施）

以下基于 156 树实测，**不是设计草案的空想**。

### 8.1 通道方向（易错点）

现有两个接口的方向是**反的**，别搞混：

| 接口 | 方向 | 证据 |
| --- | --- | --- |
| `ElectronAutofillAgent` | 浏览器 → 渲染 | 浏览器调 `AcceptDataListSuggestion` |
| `ElectronAutofillDriver` | **渲染 → 浏览器** | `electron_autofill_agent.cc:240-247`，渲染进程 `GetRemoteAssociatedInterfaces()->GetInterface(&autofill_driver_)` |

所以**新的上行事件必须加在 `ElectronAutofillDriver` 上**——它已经是一个「渲染调浏览器」的通道，浏览器侧的实现是 `AutofillDriver`（`electron_autofill_driver.h`），由 `AutofillDriverFactory` 按 `RenderFrameHost` 持有（`electron_autofill_driver_factory.cc:62` `DriverForFrame`，每 frame 一个）。

### 8.2 四处改动

| # | 文件 | 改动 |
| --- | --- | --- |
| 1 | `shell/common/api/api.mojom` | `ElectronAutofillDriver` 增加 `NotifyAutofillEvent(AutofillEvent)`（单向） |
| 2 | `shell/renderer/electron_autofill_agent.{h,cc}` | override 六个回调 → 组 `AutofillEvent` → 调 driver |
| 3 | `shell/browser/electron_autofill_driver.{h,cc}` | 收到后转成 `webContents` 可用的事件（供应用层消费） |
| 4 | 应用层 `app/src/main/` | 新增 `password-capture` 消费者 + 填充通道 |

### 8.3 提议的 mojom 形状（草案）

```mojom
enum AutofillEventKind {
  kPasswordFieldChanged,
  kPasswordFieldCleared,
  kFormDynamicallyChanged,
  kJavaScriptSetValue,
  kAjaxSucceeded,
  kUserGesture,
};

struct AutofillEvent {
  AutofillEventKind kind;
  uint32 field_id;          // 渲染进程内稳定的字段身份（不是 CSS 选择器）
  string field_type;        // "password" | "username" | "unknown"
  bool was_autofilled;
  bool value_changed;
  bool has_old_value;       // 只报「有没有变」，不传值
};
```

**刻意不含 `value` 字段**——理由见 §8.4。

### 8.4 明文上行的两种策略

密码框的明文只有渲染进程知道，这是绕不开的。两个选项：

| 策略 | 做法 | 评价 |
| --- | --- | --- |
| (a) **事件不含值，确认时再取** | 平时只上行「哪个字段、什么事件」；用户点「保存」时才让渲染进程读一次值、单次上行 | **推荐**。平时零明文传输；符合 SSOT §15「明文只经一次 IPC 出」 |
| (b) 渲染进程缓存明文，随提交事件上行 | 值变化时缓存，提交信号到达时一起发 | 老项目的做法（`_rawPass` + 5 分钟 TTL）。每个提交都传一次明文，窗口更大 |

对照老项目实际实现（`password-capture.ts:107`）：pending credential 是**模块级全局 Map**，含明文，TTL 5 分钟，上限 50 条。策略 (a) 比它少一个「常驻进程内存里的明文池」。

---

## 9. 风险与代价（不粉饰）

| # | 代价 | 说明 |
| --- | --- | --- |
| 1 | 内核补丁从 12 个变 13 个 | 但改动面小于 PPAPI 移植一个量级；升级 45.6→46 要重新对一次（`kernel/electron-layer/` 的 A/B 基线流程现成） |
| 2 | `#if defined(TOOLKIT_VIEWS)` 门控 | AutofillAgent 只在不带窗口平台编译。Windows 无影响；将来做 headless 形态要重评 |
| 3 | mojom 改动加深内核分叉 | 同上，属可管理成本 |
| 4 | **§7 的 preload 补丁仍需改写页面主世界** | `fetch`/`XHR`/`script.src` hook 的副作用（影响站点 SDK、完整性检查）不因走内核而消失。这是**唯一**残留的「老项目式」妥协 |
| 5 | 六个回调的真实触发条件**未实测** | 静态阅读无法确认 `AjaxSucceeded` 在哪些路径触发、OOPIF 的 associated interface 是否照常绑定 —— 这正是 §10 探针要回答的 |

**关于第 4 条的自省**：既然内核能提供大部分信号，那 §7 剩下的那条 preload hook 是否值得保留，取决于「7k7k 这类 JSONP 站点还算不算目标用户」。这是个**产品问题**，不是技术问题——记入待裁决（§11 第 4 条）。

---

## 10. 探针计划（立项前必须先做）

**只打日志、不改架构**，在现有 156 树上加临时日志，验证六个回调的真实触发：

| # | 站点/夹具 | 形态 | 要验证的回调 |
| --- | --- | --- | --- |
| P-1 | 4399 登录表单 | 标准 `<form>` + submit | `TextFieldValueChanged`、`PasswordFieldReset` |
| P-2 | 7k7k JSONP | 动态 `<script src="...password=...">` | **预期全部不触发**（验证 §7 的结论） |
| P-3 | 某个 SPA 登录 | fetch 提交、无表单元素 | `AjaxSucceeded` |
| P-4 | 跨站 iframe 登录页 | OOPIF | 回调是否从子 frame 到达；associated interface 是否绑定 |
| P-5 | 「先插入后显示」登录层（7k7k `#union`） | `display:none` → `show()` | `DidChangeFormRelatedElementDynamically(kHide)` 是否覆盖 |

**判据**：若 P-1/P-3/P-4/P-5 均触发 → 路线 ③ 成立，密码功能可**独立立项、不绑定 M3**。若 P-4 失败（OOPIF 不绑定）→ 仍需 CDP 兜底，但主流程仍走内核。

---

## 11. 待裁决

| # | 问题 | 影响 | 结论 |
| --- | --- | --- | --- |
| 1 | 接受「密码捕获要改内核」吗？ | 接受=解除 M3 依赖；不接受=CDP Hub 成为密码功能的硬前置 | **已裁决（2026-12-06）：接受改内核** |
| 2 | 明文上行策略 (a) 还是 (b)？ | (a) 零常驻明文池；(b) 实现更简单 | **(a)**，见 §8.4 |
| 3 | 密码功能进 M2、M3，还是独立立项？ | M2 退出条件里没有它；M3 的 A2–A6 也没有它 | **独立 P 系列**（P1 捕获+填充 / P2 保险库 / P3 门禁），避免阶段口径分裂 |
| 4 | 还支不支持 JSONP 老站点（7k7k）？ | 支持=保留 §7 的主世界 hook；不支持=放弃这类站点 | **已裁决（2026-12-06）：必须支持老站点**，§7 的 preload 通道保留 |
| 5 | 保险库进 SQLite 还是独立文件？ | 混入业务库会让迁移失败波及密码数据 | 沿用 11-21 讨论稿的结论：密文条目 SQLite、wrap key 与 view-guard 独立 |

> **实施时机（2026-12-06 用户裁决）**：探针可随时做；**产品实现等 M2 阶段性开发完毕后再落**。
> 探针已完成，见[实证报告](../reports/2026-12-06-autofill-signal-probe.md)。

---

## 12. 与既有文档的关系

| 文档 | 关系 |
| --- | --- |
| [`m3-specialized-capabilities.md`](../kickoff/m3-specialized-capabilities.md) | 密码在「历史范围」里，要求专项评审；本文是那份评审的输入之一 |
| [Agent/自动化 SSOT §15](../agent-automation-architecture.md) | 硬边界「Agent 无密码明文读取能力，只能触发受控 autofill」；路线 ③ 不改变这条 |
| [11-21 讨论稿 §C4](../discussions/2026-11-21-bfb-next-architecture.md) | 老项目 87 线的密码库设计（DEK/wrap key/view-gate），本文沿用其**约束**、否定其**载体** |
| [11-22 架构审计 C4](../discussions/2026-11-22-bfb-next-architecture-audit.md) | 曾以「E39 无异步 safeStorage」为由暂缓密码。**该前提已消失**（见 §13） |
| [`kernel/README.md`](../kernel/README.md) | 若采纳路线 ③，新补丁按 0013 编号登记 |

---

## 13. 附带更正：一条已过期的前提

11-22 审计把密码功能搁置的理由是「**E39 没有异步 safeStorage**，直接照稿实现会在目标版本上失败」。

现在内核是 Electron 45.6.1。本机 `app/node_modules/electron/electron.d.ts` 实测：

| 行 | 声明 |
| --- | --- |
| 12814 | `decryptStringAsync(encrypted: Buffer): Promise<Electron.DecryptStringAsyncReturnValue>` |
| 12828 | `encryptStringAsync(plainText: string): Promise<Buffer>` |
| 12859 | `isAsyncEncryptionAvailable(): Promise<boolean>` |
| 12808–12811 | `DecryptStringAsyncReturnValue.shouldReEncrypt` —— 密钥轮换/安全级别变化信号 |
| 12867–12871 | 同步 `isEncryptionAvailable()` 已标 `@deprecated` |

也就是说：**异步 API 在，`shouldReEncrypt` 正好对应老项目那套 transient/deterministic 二分**（老项目为此写了 4 种退避 + 状态机，`password-vault-failure-2026-09-20.md` 的 K1–K4）。

**推论**：老项目自研的 `keyring-win-dpapi.ts`（PowerShell 子进程 + .NET `ProtectedData`）可以整套退役——而那个子进程正是 09-20 事故「启动风暴中探测超时 → 判定后端失配 → 销毁唯一 wrap key」的根因。

> 但这只是**类型声明的证据**，不等于运行时行为已验证。实际后端强度、主线程耗时、`shouldReEncrypt` 的触发条件仍需实测，记入 P2 的前置探针。

---

## 14. 复核方式

本文的源码断言都可以在本机复核：

```powershell
$r = 'D:\electron-build-156\cr\src'

# §4.1 每个 frame 建 agent
Select-String "$r\electron\shell\renderer\renderer_client_base.cc" -Pattern 'new AutofillAgent'

# §4.2 注册成 autofill client
Select-String "$r\electron\shell\renderer\electron_autofill_agent.cc" -Pattern 'SetAutofillClient'

# §4.3 回调触发点
Select-String "$r\third_party\blink\renderer\core\page\chrome_client_impl.cc" `
  -Pattern 'DidChangeFormRelatedElementDynamically|JavaScriptSetValue|PasswordFieldReset|AjaxSucceeded'

# §5 password_manager 没进构建
Select-String "$r\electron\BUILD.gn" -Pattern 'password'
Get-ChildItem "$r\electron\shell" -Recurse -Filter '*.gn' |
  Select-String -Pattern 'password_manager'    # 预期零结果

# §4.5 autofill 只做了 datalist
Get-Content "$r\electron\spec\autofill.spec.ts"
```

---

## 15. 下一步

1. ~~本文落库后，按 [文档地图 §5](../README.md#5-新增与编号规则) 规则在 `docs/README.md §7.4` 登记索引~~（已登记）；
2. 待裁决项（§11）第 1、4 条**已定**；第 2、3、5 条见结论列；
3. **探针已完成（2026-12-06）**：内核侧
   [`docs/evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch`](../evidence/probes/2026-12-06-autofill-signals/autofill-signals.patch)，
   实测见[实证报告](../reports/2026-12-06-autofill-signal-probe.md)。
   六回调矩阵 2/6 已证、4/6 未验证；
4. **产品实现等 M2 阶段性开发完毕后再落**（用户裁决 2026-12-06）。
