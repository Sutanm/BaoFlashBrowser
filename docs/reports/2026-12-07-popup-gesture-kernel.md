# B3：内核补丁 0014 让 `window.open` 手势可达

日期：2026-12-07 · 状态：**已交付、已进交付运行时、实机验收通过**
对应方案：[弹窗策略重建方案](../discussions/2026-12-07-popup-policy-plan.md) §3.2 / §7.1 / §9 B3

## 0. 一句话

把 Chromium 已经算好的 `effective_transient_activation_state` 从 `CanCreateWindow` 一路透到
`setWindowOpenHandler` 的 `details.userGesture`。**没有它，「4399 频道页 → 100bt 跨站游戏帧」这条链
永远判「无手势」**——因为 `webContents.on('input-event')` 看不到 OOPIF 里的输入。

## 1. 为什么兜底方案不够（B1 的结论）

| 输入位置 | `input-event` 是否触发 |
| --- | --- |
| 顶层文档 | ✅ `mouseDown +1` |
| 同源 iframe | ✅ `mouseDown +1` |
| **跨站 iframe** | ❌ **0** |

探针：`scripts/probes/probe-input-oopif.cjs`。根因是 `input-event` 由 `RenderWidgetHostImpl` 的 observer 链上抛
（`render_widget_host_impl.cc:2973`），而 OOPIF 有自己的 RenderWidgetHost，输入直接进渲染进程。

所以 B1 交付时，真实点击 100bt 的【开始】仍是 `已拦截（no-gesture）`——闸门本身判对了（真站点 URL、
真引擎），缺的只是手势来源。

## 2. 补丁内容

[`docs/kernel/0014-156-window-open-user-gesture.patch`](../kernel/0014-156-window-open-user-gesture.patch)
（6 文件 / +41 −6）：

| 文件 | 改动 |
| --- | --- |
| `shell/browser/electron_browser_client.cc` | `CanCreateWindow` 的 `user_gesture` 透传给 `OnWillCreateWindow` |
| `shell/browser/api/electron_api_web_contents.{h,cc}` | 形参加 `bool user_gesture`；`Emit("-will-add-new-contents", …, user_gesture)`；`OpenURLInNewWebContents` 传 `params.user_gesture` |
| `lib/browser/api/web-contents.ts` | `details.userGesture = userGesture === undefined ? undefined : !!userGesture` |
| `typings/internal-electron.d.ts` | 内部事件签名补一参 |
| `docs/api/web-contents.md` | `HandlerDetails.userGesture` 的公开文档（**生成器的输入**） |

## 3. 验证

### 3.1 通道探针（`app/scripts/probe-window-open-gesture.cjs`）

```
1) 无手势：页面自己 window.open        → userGesture=false
2) 顶层真实点击后 window.open          → userGesture=true
3) 跨站 iframe 里真实点击后 window.open → userGesture=true
结果：PASS
```

第 3 组就是 0014 的全部价值。**顺序有讲究**：transient activation 有 5 s 寿命，先点后测会把激活复用给
后面的脚本调用——第一版探针就是这样把第 2 组测成了 `true`（探针的错，不是补丁的错）。

### 3.2 实机验收（`news.4399.com/aoqi/`）

`scripts/probes/probe-4399-100bt.cjs`，CDP `Input.dispatchMouseEvent` 点 iframe 里的【开始】：

```
[main] [popup] 已拦截（no-gesture）：…/play.html?…   ← 点之前
[main] [popup] 允许（gesture）：…/play.html?…（引擎 ppapi）  ← 点之后
[probe] 窗口 1 → 2  PASS
```

### 3.3 回归

| 套件 | 结果 |
| --- | --- |
| `npm run typecheck` | ✅ |
| `test.cjs unit` | ✅ 39 文件 / 616 条 |
| `test.cjs data` | ✅ 11 条 |
| `test.cjs smoke` | ✅ 41 文件 / 0 失败（首轮 `plugin-input` 超时一次，单独复跑 3/3 稳定，判定为并发抖动） |
| `kernel:check` | ✅ 已应用 5 / 待构建 0 / 未采用 12 |
| `runtime:check` | ✅ tag 含 `+window-open-user-gesture`，exe 哈希匹配 |

## 4. 踩过的坑（两条，都值得记）

### 4.1 `electron.d.ts` 是生成物

它被 `.gitignore` 忽略、由 `create-typescript-definitions` 从 `docs/api/web-contents.md` 生成。
第一版手改 `electron.d.ts`，跑生成脚本后被覆盖；而且 doc 段一开始插到了 **`did-create-window`** 事件里，
生成出的是 `DidCreateWindowDetails.userGesture` ——编译期 `typecheck` 报
`'userGesture' does not exist in type 'HandlerDetails'` 才把它顶出来。

**正确做法**：只改 `docs/api/web-contents.md`，再 `npm run create-typescript-definitions`。

### 4.2 运行时文件被锁：不是"占用"，是**上一轮 smoke 没退出**

`Copy-Item` 报「无法在使用用户映射区域打开的文件上执行」时，先看有没有 electron 进程；这次是
**早先那轮全量 smoke 的 `scripts/test.cjs` 进程树还活着**（父进程已退出、子进程成孤儿），
13 个 electron 子进程轮番重启。清理方式：按 `ProcessId` 找到 `test.cjs` 的树，
`taskkill /PID <test.cjs> /T /F` 整棵树杀，而不是逐个杀 electron。

## 5. 账目

| 项 | 旧 | 新 |
| --- | --- | --- |
| `electron.exe` SHA-256 | `1529ED…549E464` | `2EA0E5…E1FA307` |
| 体积 | 279,168,000 B | 279,168,512 B（+512 B） |
| tag | `…+autofill-event-uplink` | `…+autofill-event-uplink+window-open-user-gesture` |
| 补丁归属 | 4 份 | 5 份 |
| 备份 | — | `.runtime/backup/electron.exe.before-0014` |

应用侧同步把 `KERNEL_EXPOSES_WINDOW_OPEN_GESTURE` 改成 `true`（`app/src/main/kernel-features.ts`），
并给 `electron-augment.d.ts` 补了 `HandlerDetails.userGesture` 的本地类型扩展（npm 依赖里的 typings
要到上游合并才有，`npm ci` 会覆盖 node_modules）。

## 6. 未做 / 留给 B2

- **拦截队列仍不存在**：现在无手势弹窗只打一行 `[popup] 已拦截（no-gesture）` 日志，用户看不到（B2）；
- **站点例外（始终允许/阻止）未接**：`decideWindowOpen` 的 `siteSetting` 恒为 `null`（B2）；
- **弹窗没有地址栏**：支付类弹窗无法核对域名（B2）；
- **`window.open` 返回值**：无 features 的路径仍是「开标签 + 返回 null」，与 Chrome 的差异写在方案 §6.3。
