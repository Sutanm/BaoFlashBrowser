# Electron 层上游基线（stock 45.5.0）

这里放的是 **Electron 45.5.0 原版 `shell/` 的 9 个文件**，用来回答一个具体问题：

> 某份自研补丁，**是不是上游其实已经有了？**

判定方法见 [Electron 层补丁面结案 §0/§3](../../reports/port/2026-11-30-electron-layer-patch-surface.md)，
核心结论是：`git apply --check` 的退出码**不能**用来判定（正反都不可靠），唯一充分判据是
**在文件里 grep 到修复本体**，并与「打过补丁的树」逐行对照。

## 1. 为什么是这 9 个文件

它们是 12 份内核补丁里 **唯一落在 Electron 层**（而不是 Chromium 层）的载体文件：
窗口/视图（`frameless_view.cc`）、`WebContents` 与 `WebContentsView` 的 JS 绑定、
DevTools 宿主（`inspectable_web_contents*.cc`）、以及 `gin` 包装层（`wrappable*`）。

Chromium 层的补丁（PPAPI、沙箱、`skip_orb`、字体管线）不在这里——那些的基线是整棵
Chromium 树，用 `patches/*.patch` 对着 142/156 树核验。

## 2. 与 v156 工作树的实测差异（2026-12-04 比对）

对照对象：`D:\electron-build-156\cr\src\electron\shell`（Chromium 156.0.8078.109 / Electron 45.5.0，
分支 `bao/156-ppapi`）。

| 文件 | 与原版的关系 |
| --- | --- |
| `common/gin_helper/wrappable.cc` | **相同** |
| `common/gin_helper/wrappable_base.h` | **相同** |
| `browser/ui/views/frameless_view.cc` | **相同** |
| `browser/ui/inspectable_web_contents_view.cc` | **相同** |
| `browser/ui/inspectable_web_contents_view.h` | **相同** |
| `browser/api/electron_api_web_contents.h` | **相同** |
| `browser/api/electron_api_web_contents_view.cc` | **不同**：v156 树多一个 `WebContentsView::GetDraggableRegionView()`（拖拽区下沉到子视图，与补丁候选 0003 同族） |
| `browser/api/electron_api_web_contents.cc` | **不同**：v156 树在 `OnReadAvailableTypes` 里加了 `weak_this` 存活校验 + `NotifyContextMenuClosed(GURL())`（否则 Blink 的 `ContextMenuController` 会一直持有右键节点的祖先链） |
| `browser/ui/inspectable_web_contents.cc` | **不同**：DevTools 扩展 API 注入时机不同——原版走 `DidFinishNavigation` + `ExecuteJavaScriptForTests`，v156 树改走 `ReadyToCommitNavigation` + `DevToolsFrontendHost::SetupExtensionsAPI`（抢在页面脚本之前注入） |

**结论**：6 个文件原版即满足，说明这些能力上游已自带、我们不需要再打补丁；
真正需要我们维护的 Electron 层改动只有上表后 3 个文件里的 3 个 hunk。
这正是「9 份里 6 份不用搬」这条结论的原始证据。

> 反方向同样成立：拿这份基线去 diff 任何一棵树，**多出来的行就是我们自己的改动**。
> 移树（159 → 156 → 未来版本）时先做这一步，比读补丁正文快。

## 3. 使用与维护

```powershell
# 判定某个 hunk 是否已在目标版本上游
git diff --no-index -- "<目标树>\shell\browser\ui\inspectable_web_contents.cc" `
                        "docs\kernel\electron-layer\upstream-45.5.0\browser\ui\inspectable_web_contents.cc"
```

- **只读**：不要在这里改代码。它代表上游某个确定版本，改了就不再是基线。
- **随内核升级整体替换**：升到下一个 Electron 版本时，重新从该版本原版检出这 9 个文件，
  覆盖 `upstream-<版本>/` 目录并同步本文第 2 节的差异表——**不要增量修补**。
- 目录名带版本号（`upstream-45.5.0`），历史版本可按需并存，便于跨版本 A/B。

## 4. 为什么放在仓库里而不是留在构建树

构建树（`D:\electron-build-*`）是临时产物：~50 GB、130 万文件、**不是 git 仓库**，
升级或清理磁盘时随时会整棵删掉。而这 9 个文件是「某份补丁该不该存在」的**判据本身**，
一旦丢了，结论就退化成回忆。9 个文件共约 370 KB，进仓库的代价可以忽略。
