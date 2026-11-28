# DevTools 的三个"记不住"与 F12 关不掉：机制、修复与内核级例外（2026-11-28）

> 起因（用户报告，接在 [F12 入口补漏](2026-11-28-devtools-f12.md) 之后）：
> 1. DevTools 界面是英文，它到底怎么匹配浏览器语言？以后加 i18n 还跟得上吗？
> 2. F12 打开后**再按 F12 关不掉**，必须先点一下页面把焦点抢回来。
> 3. 没有持久化：换个标签页，DevTools 又是英文。
> 4. 首次打开在页面下部，改成右侧停靠后关掉重开，又回到下部。
> 5. 为什么只有页面的 DevTools？Electron 自己的 DevTools 呢？（**本轮不改**）
>
> 结论：前四条是同一类问题的不同切面——**Electron 的 DevTools 偏好是"按分区（Session）持久化"的，
> 而我们既没有读它、又一直在覆盖它**；第 2 条则是 Electron 不给 devtools 的 WebContents 发
> `before-input-event`。第 5 条登记为待办。

## 1. 机制：偏好存在哪里

Electron **没有** DevTools 偏好的公开 API（`electron.d.ts` 里没有 `setDevToolsPreference` 一类），
但它在内部把 DevTools 自己写的偏好落进**每个分区**的 `Preferences`：

```text
%APPDATA%\BaoFlashBrowser Next\Partitions\bao-next-pages\Preferences
{ "electron": { "devtools": { "preferences": {
    "currentDockState": "\"right\"", "language": "\"browserLanguage\"", ... } } } }
```

用户的真机 profile 正好是**两个分区分叉**（这也是"换个标签页又变英文"的直接原因）：

| 分区 | `language` | `currentDockState` | 表现 |
| --- | --- | --- | --- |
| `bao-next-internal`（`bao://` 内部页） | `"browserLanguage"` | `bottom` | 中文 DevTools |
| `bao-next-pages`（网页） | **没有** | `right`（用户选的，被我们覆盖） | 英文 DevTools + 一条中文提示条 |

而 DevTools 的 `language` 默认并不是"跟随系统"：Chromium 142 对中文用户**默认英文**，只弹一条
`DevTools is now available in Chinese` 的提示条让用户自己切。所以"它怎么匹配浏览器语言"的准确答案是：
**默认不匹配，靠这个分区级的 `language` 偏好；点过提示条才变成跟随（`browserLanguage`）**。

## 2. 根因与修法

| # | 现象 | 根因 | 修法 |
| --- | --- | --- | --- |
| 4 | 关掉重开又回下部 | 我们每次 `openDevTools({ mode: 'bottom' })`，把分区里的 `currentDockState` 覆盖掉 | 分区**没有**记忆时给一次下部（保持既有手感），有记忆就**不传 `mode`**，让 Electron 按记忆恢复 |
| 3 | 换标签页又变英文 | 语言偏好是分区级的，我们从不播种；网页分区永远是默认英文 | 分区从未处理过语言时，写入 `language = browserLanguage` + `disable-locale-info-bar`，并重载一次前端生效 |
| 2 | 焦点在 DevTools 里按 F12 不关 | 按键落在 DevTools 自己的 WebContents 上，Electron **不为其发** `before-input-event` | 在 DevTools 前端文档里装 keydown 捕获 → `console.log` 标记 → 主进程 `console-message` → 延后一拍关闭 |
| — | （埋点）上一条会静默失效 | `devtools-opened` 触发时 `devToolsWebContents` 还是 `null` | 轮询等它就绪再绑定（最多 1 s） |

三个细节，都是实测踩出来的：

1. **`before-input-event` 在 devtools 上不触发**。监听确实挂上了（`listenerCount === 1`），真实 F12 也进了
   前端 DOM（`domKeys: ["F12"]`），但回调一次没跑。改用前端 keydown 捕获后可行：DOM 能收到真实按键，
   `console-message` 也能到主进程（两条都单独验证过）。
2. **关闭必须延后一拍**。在 `console-message` 回调里直接 `closeDevTools()` 会销毁正在执行脚本的那个
   WebContents——实测主进程直接退出（退出码 `0xFFFF0003`）；改成 `setImmediate` 后干净关闭。
3. **语言播种必须重载一次**。DevTools 在启动时读 `language`，写偏好不即时生效（DevTools 自己切语言
   也是重载）。只在分区从未处理过语言时做，且**用户点过提示条就完全不插手**（`language` 或
   `disable-locale-info-bar` 任一存在都算已决定）。

为什么写 `browserLanguage` 而不是 `zh-CN`：它表示"跟随 Chromium 的界面语言"。将来应用做 i18n，
只要在 ready 之前按用户选择 `app.commandLine.appendSwitch('lang', …)`，DevTools 会自动跟上，
**不需要再改这里**；写死语言反而会把已经统一的选项拆成两套。这也是对问题 1 的正面回答。

## 3. 证据

### 3.1 停靠侧：`openDevTools({mode})` 在本内核的真实效果（1100×760，另有 1600×1000 复测）

| mode | 页面视口 | DevTools 公告 |
| --- | --- | --- |
| `left` | 545×673 | 已停靠至 left |
| `bottom` | 1100×373 | 已停靠至 bottom |
| `right` | 1100×673 | **已取消停靠** |
| `undocked` | 1100×673 | 已取消停靠 |
| 不带 mode | 1100×673 | 已取消停靠 |

再加一条：分区里预置 `currentDockState = left` 后**不带 mode**打开 → 恢复到左侧（545×673）。
即"不带 mode = 按记忆恢复"成立，但 **`right` 在本内核恒等于取消停靠**（加大窗口同样如此），
而用户在 DevTools 菜单里手动选右侧是能停靠的——这是 Electron/内核侧的问题，不是我们能绕的。
因此记忆是 `right` 时退回下部停靠（`console.info` 留痕），保证"面板始终是停靠的"而不是突然变成浮窗。

### 3.2 真实按键时间线（`SendKeys` 驱动真窗口，非注入）

```text
 17956 ms  OPEN    focus=5 front=5              ← 真实 F12 #1：从页面打开
 24974 ms  CLOSED  focus=4 front=null           ← 真实 F12 #2：焦点在 DevTools 里，关掉了
```

修复前同一操作是 `STILL_OPEN`；中间还复现过 0xFFFF0003 崩溃（`setImmediate` 修掉）。

### 3.3 自动化

| 用例（`app/tests/smoke/tab-ops.test.cjs`） | 断言 |
| --- | --- |
| `DevTools：F12 与 Ctrl+Shift+I 都能开关…` | 两个入口各开、关两个方向 |
| `DevTools：焦点落进 DevTools 后，F12 仍然能把它关掉` | 先断言**焦点确实进了 DevTools**（否则用例退化），再连按 F12 直到关闭；关不掉即失败 |
| `DevTools：停靠侧沿用分区偏好，界面语言跟随应用语言` | 预置 `currentDockState=left` 的 profile 启动 → F12 后页面视口变窄；关掉重开仍变窄；DevTools 文案语言与应用 locale 一致 |

**反证**：把 `togglePageDevTools()` 临时改回"永远 `mode: 'bottom'`"、并关掉语言播种，
第三条用例立刻失败并指名 `停靠侧没有沿用分区偏好：页面宽度仍是 1100（期望小于 1100）`——
说明它咬的是停靠行为本身，不是别的什么顺带通过。

前台串行连跑 3 轮 `--only=tab-ops --foreground --serial`：**4/4 通过 × 3**（12/12）。
隐藏全量 `node scripts/test.cjs smoke`：**36 个文件 / 0 失败**（127.5 s）。
同一天更早一轮隐藏全量出现过 2 条失败，都在与本次无关的既有 flake 上——
`tabs.test.cjs` 的 `Animation.finish()`（"Cannot finish Animation with an infinite target effect end"）
与 `engine-switch.test.cjs` 等 toast 超时；复跑即绿，符合 [`2026-11-25-smoke-flake.md`](2026-11-25-smoke-flake.md) 记录的既有 flake 面。

探针留档（都在 `app/scripts/`，按需手工跑）：

- `probe-devtools-behavior.cjs`：固定 profile，验证停靠偏好沿用 + 语言跟随 + 跨重启（本文 §3.2 的数据来源）；
- `probe-devtools-modes.cjs`：`openDevTools({mode})` 各值的实际停靠结果（§3.1 的矩阵，复现 `right` 例外）；
- `probe-devtools-realkeys.cjs`：真实按键时间线，需要外部 `SendKeys` 配合（验证"焦点在 DevTools 里 F12 能关"）。

## 4. 刻意没做的事

- **没有**自己存一份"DevTools 停靠侧"设置。分区偏好已经是 Electron 自己的事实源，
  再存一份就会出现"我们记的和 Electron 记的不一致"；现在只有在**没有记忆**时才由我们给初值。
- **没有**为了 `right` 去改写 `currentDockState` 或伪造停靠侧。那会把用户的选择改成一个假的记录。
- **没有**用 `globalShortcut` 兜 F12：那是系统级热键，会在别的应用里也抢 F12。
- **没有**动外壳/主进程的 DevTools 入口（用户第 5 条，明确"暂时不用改"）。

## 5. 遗留

1. **`right` 停靠不可恢复**：本内核下 `mode: 'right'` 与偏好恢复都落到"取消停靠"。
   需要在 Electron/内核侧确认（是否与 `0006-53031-detached-view-bounds` / `0008-frameless-resize-band-dpi`
   两条补丁有关）；确认前记忆为 `right` 时退回下部。登记到 [`docs/kernel/patch-candidates.md`](../kernel/patch-candidates.md) 时再复核。
2. **外壳与主进程的 DevTools 入口仍缺**（用户第 5 条）：目前只有页面视图能开。外壳/飞窗共用外壳渲染进程，
   主进程本身要走 `--inspect`，两者都需要单独设计入口与权限面。
3. **弹窗窗口（带 `features` 的 `window.open`）仍没有任何标签级快捷键**，F12 也一样，见上一份报告的遗留。
4. **语言播种的第一次打开会重载一次前端**（约 0.5–1 s）。只发生在一个分区第一次开 DevTools 时；
   要消掉它需要能"在前端加载前写偏好"的 API，Electron 目前没有。

## 6. 回填

- [`app/README.md`](../../app/README.md) 的快捷键条目补上"DevTools 语言跟随应用语言、停靠侧按分区记忆"；
- [`docs/README.md`](../README.md) reports 索引追加本文；
- 上一份报告（[F12 入口](2026-11-28-devtools-f12.md)）追加修正节指向本文。
