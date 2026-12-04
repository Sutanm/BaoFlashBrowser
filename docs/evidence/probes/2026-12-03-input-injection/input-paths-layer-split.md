# 输入注入的分层判定：三条通道分别能到哪一层

2026-12-03 · 背景：`docs/archive/2026-11-18-140-experiments.md` §八 与
`docs/discussions/2026-11-21-bfb-next-architecture.md`（自证帧"sendInputEvent 直收、H5 全过"）
给出的是相反印象。实测表明两者**不矛盾** —— 它们说的是不同的层。
运行时：39.8.10 + 0001–0012 补丁。

## 层定义

| 层 | 问题 |
| --- | --- |
| L1 | 浏览器 → 渲染进程：DOM / canvas 的监听器收到没有 |
| L2 | 渲染进程 → PPAPI 插件进程：Flash 内部收到没有（见 [flash-mouse-input](result.md)） |
| L3 | 是否构成 user activation |

## 结果（L1）

探针：`app/scripts/probe-input-paths.cjs`。页面含 `#dom`（div）、`#cv`（canvas）、`#flash`（embed）三块，
同一注入点分别打三次，每次清空记录。

| 通道 | DOM | canvas | `<embed>` 区域 |
| --- | --- | --- | --- |
| `sendInputEvent` | pointermove, mousemove, pointerdown, mousedown, **click** | 同左，全到 | pointermove, mousemove, pointerdown, mousedown，**无 click** |
| 同上 + 窗口 `blur()` | 完全一致 | 一致 | 一致 |
| CDP `Input.dispatchMouseEvent` | 与 `sendInputEvent` 完全一致 | 一致 | 一致 |

要点：

1. **`sendInputEvent` 会合成 pointer events** —— 只听 `pointerdown` 的现代 H5 canvas 游戏也能收到。
2. **窗口失焦不影响**（未测最小化/隐藏）。对 Agent 后台注入是正面结论。
3. `<embed>` 区域拿不到 `click`：capture 阶段能看到 `mousedown@flash`，说明事件到了渲染进程并命中 embed；
   但 DOM 侧不合成 `click`。**这不代表插件没收到** —— 插件内部的 `CLICK` 计数为 1，
   见 [flash-mouse-input](result.md)。
4. 不串：每次 reset 后只有命中点那个元素有记录，另两个为空。

## 附带发现：导航会替换页面视图

探针里 newtab 的 `WebContents.id` 是 2，地址栏导航到目标页后变成 4，旧 id `fromId()` 返回 `undefined`。
这条给架构文档「不得把 `webContents.id` 当作长期稳定的 Agent target」补了实测注脚。

## 附带发现：`plugin-input.test.cjs` 的点击是死代码

`app/tests/smoke/plugin-input.test.cjs:43-44` 先发 `mouseDown/mouseUp` 再发键盘，注释写"点击插件区域让它获得键盘焦点"。
实测：**完全不点击、直接发键盘，插件照样回 `65:97`**（`Keyprobe.as:16` 构造时 `stage.focus = this` 自聚焦）。
所以那两个点击对键盘用例没有作用，该用例也不构成"鼠标能进插件"的证据 —— 鼠标的正面证据是 flash-mouse-input 那条。

## 复现

```bash
cd app
ELECTRON_EXEC_PATH="D:/java_workspace/BaoFlashBrowserNext/app/.runtime/win-x64/electron.exe" \
  node scripts/probe-input-paths.cjs
```
