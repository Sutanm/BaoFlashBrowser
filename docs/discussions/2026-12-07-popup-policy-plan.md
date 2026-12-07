# 弹窗策略重建方案（对齐 Chromium 三层闸门）

2026-12-07 · 状态：**待裁决**（评审通过后转为 ADR-0007 并开工）
起因：`news.4399.com/aoqi/` 内嵌 `aoqi.100bt.com/play/play.html` 时，站点显示「由于你的浏览器限制…点击【开始】」的引导图，点【开始】没有任何反应。诊断见 §1；根因是我们自己的同站弹窗策略，与站点无关。

---

## 0. 一句话

把弹窗的判据从「**同站**」换成 Chromium 的「**用户手势 + 站点级开关**」，并把「拦截」从静默丢弃改成**可见队列 + 补手势重开**；顺带补上我们现在缺失的「无手势自动弹窗一律拒绝」。

---

## 1. 现状（三处偏差）

| # | 现状 | 代码 |
| --- | --- | --- |
| 1 | 判据是**同站**（协议一致 + 可注册域相同），Chromium 没有这个概念 | [`browser-window.ts:742`](../../app/src/main/browser-window.ts#L742) → [`site.ts:66`](../../app/src/shared/site.ts#L66) |
| 2 | 判定的「发起方」是**标签顶层 URL**（`contents.getURL()`），不是发起 `window.open` 的那个 frame | [`browser-window.ts:1007`](../../app/src/main/browser-window.ts#L1007) |
| 3 | 不带 `features` 的 `window.open` 一律**开标签 + deny**（返回值 null），且**不看手势** | [`browser-window.ts:736`](../../app/src/main/browser-window.ts#L736) |

后果是**两个方向都错**：

- 该放的没放：100bt（4399 频道页 → 100bt iframe → 100bt 弹窗）、银行/支付网关（银行 → 第三方网关）这类**跨站但由用户点击触发**的弹窗被静默拒绝；被拒后界面无任何提示，站点只会显示「请允许弹出窗口」，而我们没有对应的设置项，用户无从修复。
- 该拦的没拦：同站页面里，脚本**无手势**也能自动弹窗（我们的 handler 不看手势），广告/统计代码可以弹出窗口。

补充实测一：Electron 给的形态信号（`scripts/probes/probe-window-disposition.cjs`）

```
<a target=_blank>              → disposition: foreground-tab, features: ""
window.open(url)               → disposition: foreground-tab, features: ""
window.open(url,'_blank')      → disposition: foreground-tab, features: ""
window.open(url,'x','w=…,h=…') → disposition: new-window
```

即：**Electron 自己就把「无 features」当标签请求**，只有带 features 才是真弹窗；而且这两类**没有别的可区分信号**（frameName 也基本为空），所以任何「链接开标签、脚本开窗口」的策略都写不出来。

补充实测二：返回值只取决于我们 allow 还是 deny（`scripts/probes/probe-window-open-return-value.cjs`，每次换不同 frameName，避免同名窗口被复用）

```
allow + features    → 返回值非 null，原生窗口 1 → 2
deny  + features    → 返回值 null，  窗口数不变
allow + no features → 返回值非 null，原生窗口 2 → 3
deny  + no features → 返回值 null，  窗口数不变
```

结论：**句柄是我们自己 deny 掉的**，与形态无关——只要放行（allow），返回值就是真句柄、`window.opener` 也在。

---

## 2. Chromium 的做法（156 源码，四层）

源码树：`D:\electron-build-156\cr\src`。

| 层 | Chromium | 关键代码 |
| --- | --- | --- |
| ① 形态 | `is_popup \|\| !resizable` → `NEW_POPUP`，否则 `NEW_FOREGROUND_TAB` | `third_party/blink/renderer/core/loader/navigation_policy.cc:168`；`core/page/create_window.cc:230` |
| ② 硬校验 | sandbox 帧无 `allow-popups` → bad message；**用户激活**是硬条件；再问 embedder | `content/browser/renderer_host/render_frame_host_impl.cc:10666`、`:10677`、`:10699` |
| ③ 弹窗拦截 | 站点设置 `POPUPS`（默认 **BLOCK**）→ 无手势 → 拒绝；可信事件（shift-click 等）放行；Safe Browsing 滥用位 | `components/blocked_content/popup_blocker.cc:44`；默认值 `components/content_settings/core/browser/content_settings_registry.cc:138` |
| ④ 被拦之后 | 每页队列（上限 25），地址栏气泡列出 URL，用户点条目 = **补一个手势**再开 | `popup_blocker_tab_helper.cc:28`、`:110`；`chrome/browser/ui/content_settings/content_setting_bubble_model.cc:975` |

三个容易看漏的点：

1. **站点设置按「顶层 origin」查**：`chrome/browser/chrome_content_browser_client.cc:4590` 传的是 `opener_top_level_frame_url`，不是发起帧。
2. **标签也在拦截范围内**：`ConsiderForPopupBlocking` 把 `NEW_FOREGROUND_TAB` / `NEW_BACKGROUND_TAB` 一并算进去（`popup_blocker.cc:96`），所以「无手势 `window.open(url)` 开标签」在 Chrome 里同样被拦。
3. **Electron 在 ③④ 两层是空的**：`electron/shell/browser/electron_browser_client.cc:793` 的 `CanCreateWindow` 只做 `<webview>` 门控，然后直接问 JS 的 `-will-add-new-contents`（`electron/lib/browser/api/web-contents.ts:261`），`blocked_content` 零引用，也没有「被拦后补手势」的队列。

**推论**：Chromium 只把 `user_gesture` 交给 embedder（`CanCreateWindow` 的入参），Electron 没往下传——这就是我们只能拿「同站」当替代判据的原因。

---

## 3. 目标模型（我们的四层）

```
① 形态        Electron 已给（details.disposition / details.features）        不改
② 硬校验      isWebAddress + !live → 拒（沿用 context.allow）                 保留
③ 判据        手势 + 站点开关（替换同站）                                     重写
④ 被拦之后    队列 + 地址栏气泡 + 补手势重开 + 站点例外                         新增
```

### 3.1 纯函数：`decideWindowOpen()`

新文件 `app/src/main/popup-policy.ts`，**不 import electron**（照 `address.ts` 的拆法：能被独立验证的才拆）。

```ts
export type PopupDecision =
  | { action: 'tab' }
  | { action: 'popup'; reason: 'gesture' | 'site-allow' }
  | { action: 'block'; reason: 'scheme' | 'no-gesture' | 'site-block' }

export function decideWindowOpen(input: {
  url: string
  features: string
  disposition: 'default' | 'foreground-tab' | 'background-tab' | 'new-window' | 'other'
  hasPostBody: boolean
  userGesture: boolean
  siteSetting: 'allow' | 'block' | null   // 顶层 origin 的例外；null = 用默认
}): PopupDecision
```

判定顺序（**顺序即合同**，单测按顺序断言）：

1. 非 http(s) → `block/scheme`（`file:`、`about:blank`、自定义协议、带内联凭据）。
2. `siteSetting === 'allow'` → `popup/site-allow`（站点例外，跳过手势要求）。
3. `siteSetting === 'block'` → `block/site-block`。
4. `!userGesture` → `block/no-gesture`（**含无 features 的情况**，见 §6.1）。
5. 有 features 或 `hasPostBody` → `popup/gesture`（**allow，真窗口**，返回值与 `window.opener` 都是真的，见 §6.3）。
6. 其余（无 features 且有手势）→ `tab`（同窗口开新标签，`window.open` 返回 null，见 §6.3 的残留差异）。

与 Chromium 的差异只有一处，且是刻意的：**我们不用「同站」参与判定**。站点边界只剩两个用途——查站点设置（顶层 origin）、日志与队列展示（发起帧 URL）。

### 3.2 手势从哪来：内核补丁 0014（+ 兜底）

`setWindowOpenHandler` 的 `HandlerDetails` 里**没有手势**（`app/node_modules/electron/electron.d.ts` 的 `HandlerDetails`），而 Chromium 在 `render_frame_host_impl.cc:10677` 已经算好了 `effective_transient_activation_state`，只是 Electron 的 `CanCreateWindow` 没接。

**首选做法**：内核补丁 `0014-156-window-open-user-gesture.patch`，照 0013 的形状（`docs/kernel/0013-156-autofill-event-uplink.patch`）改 3 处：

| 文件 | 改动 |
| --- | --- |
| `shell/browser/api/electron_api_web_contents.{h,cc}` | `OnWillCreateWindow(..., bool user_gesture, ...)`；`Emit("-will-add-new-contents", …, userGesture)`；`OpenURLInNewWebContents` 传 `params.user_gesture` |
| `shell/browser/electron_browser_client.cc` | `CanCreateWindow` 的 `user_gesture` 透传（`OpenURLFromTab` 同） |
| `lib/browser/api/web-contents.ts` + `typings/internal-electron.d.ts` | `details.userGesture = userGesture`；内部事件签名补一参 |

**兜底（不重建内核也能先跑）**：`webContents.on('input-event')` 记录最近一次**真实输入**的时间戳，`popup-policy` 用它判「有手势」。两个约束写进实现：

- 窗口 5000 ms（对齐 Chromium 的 transient activation 寿命）；
- **一次手势只放行一个弹窗**（取用即清空），对齐 `render_frame_impl.cc:7314` 的 `ConsumeTransientUserActivation`；
- 只把 `mouseDown` / `rawKeyDown` 记为手势：实测 `input-event` 会收到 `mouseMove` / `mouseUp` / `char` / `keyUp`（`scripts/probes/probe-input-event-types.cjs`），不过滤等于把「鼠标划过页面」当激活；键盘按下的 `type` 是 **`rawKeyDown`** 不是 `keyDown`。

能力探测照 `kernel-features.ts` 的既有做法加常量 `KERNEL_EXPOSES_WINDOW_OPEN_GESTURE`，两条实现同一入口，测试两种模式都跑。

---

## 4. 站点弹窗设置（等价于 Chromium 的 `POPUPS` 内容设置）

| 项 | 决定 |
| --- | --- |
| 键 | 顶层 origin（`new URL(contents.getURL()).origin`），不是可注册域 |
| 值 | `allow` / `block`，无记录 = 默认（默认等价于 Chromium：只要手势就放行） |
| 存储 | 新表 `site_permissions(origin TEXT, permission TEXT, value TEXT, updated_at INTEGER, PRIMARY KEY(origin, permission))`，`SCHEMA_VERSION` 12 → 13（[`store.ts:37`](../../app/src/main/db/store.ts#L37)） |
| 清理 | 并入「浏览数据清理」的站点数据档（与收藏夹/历史分开，清站点数据时一并清） |
| UI | ① 地址栏弹窗气泡里的「始终允许此站点」；② 设置页「隐私、搜索和服务」新增「弹窗与重定向」（允许 / 阻止 + 例外列表，照 Edge 的分区写法） |
| 默认值 | Chromium 的默认注册值就是 `CONTENT_SETTING_BLOCK`（`content_settings_registry.cc:138`），手势例外由拦截器实现；我们照抄：**默认只挡无手势**，不挡有手势 |

---

## 5. 被拦可见 + 补手势重开

**主进程**（`browser-window.ts`）：每个标签一份队列

```ts
interface BlockedPopup { id: number; url: string; frameUrl: string; features: string; postBody?: PostBody; at: number }
const MAX_BLOCKED_POPUPS = 25   // 照 Chromium 的 kMaximumNumberOfPopups
```

- 入队：`decideWindowOpen` 返回 `block/no-gesture` 或 `block/site-block` 时；
- 清空：主帧**提交式**导航（`did-navigate`，非 same-document）时——照 `PopupBlockerTabHelper::DidFinishNavigation`。Chromium 在那里顺手禁掉 bfcache 是为了避免「恢复后队列丢失」，我们目前没有启用 bfcache，**若将来启用需复核这一条**（写进报告，不留隐性假设）；
- 出队：用户点条目 → `showPopup(id)` → 用 `action: 'allow'` 建真窗口 → 删除该条；「完成」只关闭气泡。

**引擎继承与自绘 chrome 不变**：弹窗仍走 [`browser-window.ts:751`](../../app/src/main/browser-window.ts#L751) 的 `overrideBrowserWindowOptions`（`frame:false` + `attachPopupChrome`），引擎按 opener 继承，自动化模式下 `show:false`。

**外壳**：

- 投影：`BrowserTab.blockedPopups: { id: number; host: string }[]`（只给 host，不给完整 URL，避免把长 URL 塞进投影）；
- 入口：地址栏右端、星标左侧一颗「已拦截弹窗」图标（Chromium 的 popup icon 位置），有队列时才出现；
- 面板：复用飞窗机制（`QuickView` 新增 `popup-blocked`），列出「host + 路径」「允许」「始终允许此站点」；写完设置立刻生效（`refreshAllWindows()`）。

**能力层**（A1 合同）：新增两个动作与策略

| 动作 | 目标 | 操作者 |
| --- | --- | --- |
| `popup.show` | `browser`（标签） | 全部 |
| `popup.allowSite` | `browser`（标签） | 全部 |

配套：`shared/capability.ts:104` 的动作联合、`:140` 的失败码新增 `popup-expired`（队列已被导航清空）、`capability-contract.ts:99` 的策略表；外壳命令 `BrowserCommand` 加 `{ type: 'show-popup'; id: number }` 与 `{ type: 'allow-popups'; origin: string }`（`shared/browser.ts:59`）。

---

## 6. 已拍板的三点（2026-12-07）

### 6.1 无 features 且无手势的 `window.open` —— **一起拦**

跟 Chromium 一致：无手势的窗口请求（无论有没有 features）一律进队列，不再静默开标签。代价是少数「页面加载完自动 `window.open`」的老站从「静默开一个标签」变成「什么都不发生」（进队列，用户可点开），这正是 Chrome 的表现。

### 6.2 站点设置默认值 —— **BLOCK + 手势例外**

与 Chromium 等价：默认注册值是 `BLOCK`，但拦截器把「有手势」当例外放行；站点被「始终允许」后，连无手势也放行；被「阻止」后连有手势也拦。

### 6.3 返回值语义 —— **真窗口，但不收成标签**

**弹窗就是弹窗。** 只要判定为「放行」，就走 `action: 'allow'` 让 Chromium 真建窗口——返回值是真句柄、`window.opener` 在、`w.closed` 可轮询，这与我们**今天在同站分支上已经在做的事完全一样**（[`browser-window.ts:751`](../../app/src/main/browser-window.ts#L751) 的 `overrideBrowserWindowOptions` + `attachPopupChrome`）。本方案要换的只是**闸门**，不是承载方式。

不做「把 WebContents 收成标签」：那是为了在「无 features 也 allow」的前提下保住链接开标签的观感才需要的补丁，既然无 features 继续走标签路径（§6.1），它就失去了存在理由。

**结论**：无 features **且有手势** 的那一支仍是「开标签 + 返回 null」；这条差异写进「已知限制」，不立 ADR-0008。

实测支撑（[`app/scripts/probes/probe-window-open-return-value.cjs`](../../app/scripts/probes/probe-window-open-return-value.cjs)）：`allow` 时返回值非 null 且真的多一个原生窗口；`deny` 时返回 null、窗口数不变。

**残留差异（写进已知限制，不修）**：已经用真 Chrome 158 对照确认（`scripts/probes/probe-chrome-window-vs-tab.cjs`，headless + CDP `Browser.getWindowForTarget`）：

| 触发 | Chrome 158 | 我们（改造后） |
| --- | --- | --- |
| `window.open(url,'n','width=…')` | 新窗口（windowId 变），返回非 null，`window.opener` 在 | 一致 |
| `window.open(url)` 无 features | **同窗口新标签**（windowId 不变），返回**非 null**，`window.opener` 在 | 新标签，返回 **null**，无 opener |
| `<a target=_blank>` | 同窗口新标签，返回 null 语义无关，opener 为空 | 一致 |

即：**Chrome 对无 features 的 `window.open` 也是开标签**（这点 M2 的判断是对的），差别只在它仍把真 proxy 交给页面。要补上这一格只能走「allow 之后再收成标签」，方案明确不做，写进已知限制。

---

## 7. 改动清单

### 7.1 内核

- `docs/kernel/0014-156-window-open-user-gesture.patch`（新增，约 5 文件 / +40 −10）
- `app/scripts/runtime-manifest.json`：先登记进 `pendingPatches`，导出运行时后再移进 `patches`（照 0013 的账目口径：**`patches` 的语义是「在这个二进制里」**）
- `app/src/main/kernel-features.ts`：`KERNEL_EXPOSES_WINDOW_OPEN_GESTURE`

### 7.2 应用

| 文件 | 改动 |
| --- | --- |
| `app/src/main/popup-policy.ts` | **新增**：`decideWindowOpen()` 纯函数 + 手势时间窗 |
| `app/src/main/browser-window.ts` | 重写 `guardContents` 的 handler（:731–790）；新增队列与 `showPopup()`；`did-navigate` 清队列；`input-event` 记手势 |
| `app/src/main/site-permissions.ts` | **新增**：站点弹窗设置的读写 + 缓存（主进程单写者，照 `engine_rules` 的形态） |
| `app/src/main/db/store.ts` | v13 迁移 + `readPopupRule` / `writePopupRule` / `clearPopupRules` |
| `app/src/main/storage.ts` | 投影与写入接线；清理分类接入 |
| `app/src/main/popup-chrome.ts` | 弹窗 chrome 增加**只读地址条**（域名 + 完整 URL 的 title）。现在只有拖动/最小/关闭（:38、:96），支付类弹窗无法核对域名 |
| `app/src/shared/browser.ts` | `BrowserCommand` 两条新命令；`BrowserTab.blockedPopups` |
| `app/src/shared/capability.ts` / `main/capability-contract.ts` | 两个新动作、`popup-expired` 失败码、策略表 |
| `app/src/shared/site.ts` | `isSameSite()` 不再有调用方 → 删除（`registrableDomain` 仍被 `crossdomain-rules.ts` 用），避免两套边界判定 |
| `app/src/renderer/App.vue` | 地址栏「已拦截弹窗」图标 + 状态 |
| `app/src/renderer/OverlayHost.vue` / `QuickSettings.vue` | `popup-blocked` 视图 |
| `app/src/renderer/SettingsPage.vue` | 「弹窗与重定向」分区 |
| `app/src/shared/locales/en-US.json` | 新文案（默认中文即 key，英文补译） |

### 7.3 测试

| 文件 | 内容 |
| --- | --- |
| `app/tests/unit/popup-policy.test.ts` | **新增**：6 条判定顺序 × 边界（`about:blank`、`file:`、无 features + 手势、跨站 + 手势、站点 allow、站点 block） |
| `app/tests/smoke/popup.test.cjs` | 语义改写：跨站 + 手势 → 允许真窗口；跨站 + 无手势 → 队列且不开窗；点队列条目 → 重开；「始终允许」后无手势也放行；`file:` 仍拒（:92 那条负向从「跨站」改成「非 http(s)」） |
| `app/tests/smoke/link-target.test.cjs` | 无 features + 真实点击 → 标签（不变）；无 features + **无手势** → 拒绝（新增） |
| `app/scripts/probe-window-open-gesture.cjs` | **新增**：`executeJavaScript(code)` vs `executeJavaScript(code, true)` 各一次，验证 `details.userGesture`；内核补丁前后各跑一轮 |
| `app/scripts/test-map.cjs:200` | 新文件映射：`popup-policy.ts` / `site-permissions.ts` / `db/store.ts` → `popup`（`store.ts` 已映射为全量则复核） |

### 7.4 文档

- `docs/adr/0007-popup-policy-align-chromium.md`（本方案评审通过后落成）
- `docs/reports/2026-12-07-popup-policy.md`（实施证据：探针输出、smoke 前后对比、100bt 实测截图）
- `docs/kernel/README.md` §0 + `runtime-manifest.json` 的 tag / 哈希
- `docs/README.md` §2 SSOT 新增一行（弹窗策略 → ADR-0007）
- `docs/kickoff/m1-browser-slice.md` 第 18 项、`docs/kickoff/m2-beta.md` 的「新窗口形态对齐 Chrome」行：标注**已由 ADR-0007 修订**（不改旧正文，追加注记）

---

## 8. 风险与取舍

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 放开跨站弹窗 = 广告/钓鱼 | 只有用户手势放行；无手势一律拦；站点可「阻止」 | 默认与 Chrome 一致；气泡里可直接「阻止此站点」 |
| 弹窗无地址栏 | 自绘 chrome 只有拖动/最小/关闭（`popup-chrome.ts:38`） | 本方案补只读地址条（§7.2） |
| 内核补丁需要重建 | 0014 约 5 文件 | 先上 `input-event` 兜底，补丁随下一次构建进二进制 |
| 现有用例语义翻转 | `popup.test.cjs` 现在明确断言「跨站拒绝」 | 用例改为「跨站 + 手势放行 / 无手势拒绝」，并保留非 http(s) 负向 |
| 队列上限 / 导航清空 | 照 Chromium | 常量与清理时机各一处，写进报告 |
| 自动化模式 | 弹窗必须不可见 | 现有 `hidden/background` 分支保持不变（`browser-window.ts:761`） |

---

## 9. 实施顺序（四批，每批独立可验收）

| 批次 | 内容 | 验收 |
| --- | --- | --- |
| **B1** | `popup-policy.ts` + 单测 + 手势兜底（`input-event`）；handler 接线 | `npm run typecheck`、`npx vitest run`、`node scripts/test.cjs smoke --only=popup,link-target`；手动跑 100bt 与一个跨站点击弹窗 |
| **B2** | 队列 + 地址栏气泡 + 设置页 + 能力层两动作 + 弹窗地址条 | `--only=popup,quick-settings,settings`，另加一条「队列在导航后清空」用例 |
| **B3** | 内核补丁 0014 → 重建 → manifest → 探针 → 全量冒烟 | `runtime:check`、`probe-window-open-gesture`（两种模式）、`node scripts/test.cjs smoke` |
| **B4** | ADR-0007 + 报告 + SSOT + M1/M2 注记 + `check-links.ps1` | `docs/scripts/check-links.ps1` 0 断链 |

B1 完成即可让 100bt 与银行类「点一下能开」；B2 解决「拦了不告诉用户」；B3 把判据换成内核真手势（兜底的时间窗退居二线）；B4 收口文档。

---

## 10. 裁决记录（2026-12-07）

| # | 问题 | 裁决 | 落到方案哪里 |
| --- | --- | --- | --- |
| 1 | 无手势 + 无 features 的 `window.open` | **一起拦** | §3.1 第 4 条、§6.1 |
| 2 | 站点设置默认值 | **`BLOCK` + 手势例外** | §4 默认值行、§6.2 |
| 3 | 返回值语义 | **放行即真窗口**（`action:'allow'`），**不收成标签、不立 ADR-0008**；无 features 仍走标签 + null，写进已知限制 | §3.1 第 5–6 条、§6.3 |

按 B1 → B4 开工，B1 收尾先给可跑的验收结果（`popup` / `link-target` 两个用例 + 100bt 实机截图）。
