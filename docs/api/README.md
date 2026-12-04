# 上游 API 参考快照

这里存**上游原文**，不是我们写的文档。当前只有一份：

| 文件 | 来源 | 用途 |
| --- | --- | --- |
| [`web-contents.md`](web-contents.md) | Electron 上游 `docs/api/web-contents.md`（对应 v45 线） | 外壳与内核能力层要用到的 `webContents` 事件/方法/属性全集；查「这个 API 到底在哪一版有、签名是什么」时的原始依据 |

## 为什么单独放 `docs/api/`

1. **与自研文档区分开**：`docs/` 其余部分是我们自己的结论；这里是可核对的第三方原文，
   引用时不会和「我们的判断」混淆。
2. **离线可查**：`webContents` 是我们能力层（A1）和标签控制的合同来源，断网时也要能查。

## 两条约束

- **不要修改正文。** 上游改了，就整体替换成新版本，并在上表注明版本。
- **文中的相对链接是「上游相对」的**（`../glossary.md`、`structures/rectangle.md`、`window-open.md` 等），
  指向 Electron 上游文档树里并不在本仓库的文件。这是**刻意保留**的：
  本地把它们改写成不存在或被删掉的路径，会破坏「这是上游原文」这个前提。
  [`docs/scripts/check-links.ps1`](../scripts/check-links.ps1) 对本目录**整体豁免**，
  不算断链。

## 与我们自己文档的关系

- 自研的 API/能力合同在 [`docs/kernel/README.md`](../kernel/README.md)（内核侧）与
  [`docs/agent-automation-architecture.md`](../agent-automation-architecture.md)（Agent/自动化侧）；
- 本文档目录只提供**上游事实**，不提供我们的取舍。
