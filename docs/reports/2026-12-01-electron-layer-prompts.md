# Electron 层可行性验证 —— 新会话提示词

> **用途**：在新会话里验证「我们的 Electron 补丁能否搬到 v45 / v47」，这是 PPAPI 移植结论的**最后一个单点风险**。
>
> **为什么开新会话**：上一个会话跑了 16 轮、写完决策文档，上下文已经接近上限。Electron 层是独立课题，不需要那些历史。

---

## 一句话背景（新会话只需要知道这些）

项目 BaoFlashBrowser Next 是自编译 Electron 39.8.10 / Chromium 142 的 Flash 浏览器。
已完成一次 16 轮 spike，结论是「PPAPI 从 142 移植到 156/159 需要 2–2.8 周，技术可行」。

**但那次 spike 只验了 Chromium 树，没验 Electron 树。**

而 Electron 层是唯一能推翻结论的东西：Chromium 编过了，Electron 建不起来，照样出不了包。

详见 `D:\java_workspace\BaoFlashBrowserNext\docs\reports\2026-11-30-ppapi-port-feasibility-verdict.md` §4。

---

## 已经查清的事实（不要再查一遍）

### Electron 树的现状

```
D:\electron-build-142\cr\src\electron      存在，是从 github.com/electron/electron clone 的
HEAD                                        353fb66eb0（我们最后一个自研提交）
.gitignore                                 含 /electron —— 所以 chromium 的 worktree 里没有它
本地 tag                                    3930 个，含 v45.3.2 和 v47.0.0-nightly.20261112
origin                                      指向 D:\electron-build-140\cr\src\electron（已不存在，无法 fetch）
```

### 我们自己的提交（要搬的就是这些）

```
353fb66eb0  fix: scale the frameless resize band by the device scale factor      ← 0008
c244a99d9c  feat: add webContents.clone() (port of electron#49959)              ← 0007
5faf91f967  fix: propagate bounds to WebContents when the view is not in a widget ← 0006
08dac9259e  fix: defer Wrappable destruction in SecondWeakCallback              ← 0004
a5693f61ab  fix: ignore draggable regions in hidden WebContentsView             ← 0003
4f2650f6a0  build: skip the npm pre-flight dependency check (local builds)
ef458dbc69  fix(gin): read the deprecated wrappable slot with both tag conventions
```

**注意：前 4 个（0003/0004/0006/0007）是「从上游回拣」的补丁**——也就是说 **v45/v47 很可能已经自带**，
不需要搬。真正要搬的是自研的部分。

### 12 份内核补丁按仓库归属

| 补丁 | 目标树 | 备注 |
|---|---|---|
| 0001, 0002, 0009 | **chromium** | ppapi 相关，spike 已验 |
| 0003, 0004, 0006, 0007 | **electron** | **上游回拣**，大概率 v45/v47 已自带 |
| 0008 | **electron** | 自研（resize band DPI） |
| 0010, 0011, 0012 | **electron** | 自研（DevTools 停靠 / 白边） |

### 我们的 electron 补丁目标文件在两版里都还在

```
                          v45.3.2   v47-nightly
electron_api_web_contents_view.cc    在        在
wrappable.cc                         在        在
frameless_view.cc                    在        在
inspectable_web_contents.cc          在        在
inspectable_web_contents_view.cc     在        在
```

### Electron 版本对照

| Electron | Chromium | 状态 | 本地 tag |
|---|---|---|---|
| v45.3.2 | **156.0.8078.100** | stable（最新 patch） | ✅ |
| v46 nightly | 158.0.8111.0 | alpha | ✅ |
| v47 nightly | 159.0.8154.0 | nightly | ✅ |

**这三个 chromium pin 本地全都有。** 所以切版本不需要联网拉 chromium。

### 官方 patches/ 目录（不是我们的东西）

```
当前工作树（v39 时代）  317 个 .patch
v45.3.2                 375 个
v47 nightly             204 个
```

**这些是 Electron 官方的，`e sync` 会自动处理，不需要我们重放。**
（上一个会话里我说过「188 个补丁要重放」，那是错的——188 是 chromium 树里 Electron 导入的提交数，
不是 electron 仓库的 patches。）

---

## 要回答的核心问题

> **把我们的 7 份 electron 侧补丁搬到 v45（stable）或 v47（nightly），需要多少工作量？**

**这是唯一的问题。** 不要扩散到「能不能出包」「要不要打包」——那些是移植阶段的事。

---

## Prompt 1 · 冷启动（只读，10 分钟）

```
我在验证「我们的 Electron 补丁能否从 v39 搬到 v45/v47」。先只读核对事实，不要动手。

## 事实（请复核，不要直接采信）

electron 仓库：D:\electron-build-142\cr\src\electron
  HEAD                      353fb66eb0
  本地 tag 含 v45.3.2 / v47.0.0-nightly.20261112
  origin 指向一个已不存在的路径（无法 fetch，但离线 checkout 可行）
  .gitignore 含 /electron，所以 chromium 的 worktree 里没有这个目录

我们的补丁分两类：
  上游回拣（v45/v47 可能已自带）：0003, 0004, 0006, 0007
  自研（必须搬）：0008, 0010, 0011, 0012

补丁文件在 D:\java_workspace\BaoFlashBrowserNext\docs\kernel\*.patch
其中 0003/0004/0006/0007 改 shell/ 下的文件，0008/0010/0011/0012 也改 shell/ 下的文件。

## 要你核对的

1. 那 4 个"上游回拣"补丁对应的上游 PR，在 v45.3.2 / v47-nightly 里是否已合入？
   方法：在 electron 仓库里查那两个 tag 的对应文件，看上游那几行改动在不在。
   最直接的办法：把我们那 4 个 .patch 直接 git apply --check 到 v45.3.2，
   如果「已经应用过」会报 already applied 类错误，那就说明不用搬。

2. 那 4 个自研补丁（0008/0010/0011/0012）在 v45.3.2 上 apply 的干净度：
   git apply --3way --check，报几成能干净应用。

3. electron 的构建前置：v45.3.2 需要什么？
   - `e sync` 会拉什么、多大？
   - 它是否也需要 CIPD（gn/ninja/clang/rust）？还是复用 chromium 那套？
   - `build/args/` 里有没有现成的 release 配置

## 输出
一张表：每个补丁 × 每个 tag（v45.3.2 / v47-nightly）的 apply 结果。
末尾一句：让我们先验哪个版本。

## 约束
- 纯只读。不要 checkout、不要 apply、不要 e sync
- 不碰 D:\electron-build-142\cr\src（chromium 生产树）
- 不联网（tag 都在本地；如果某个 tag 不在，报告出来而不是去 fetch）
```

---

## Prompt 2 · 补丁可应用性（零成本，先做这个）

```
按 Prompt 1 的结论，做补丁可应用性的实测。

## 做法

在 %TEMP% 下建一个临时 repo（不要碰生产树）：
  git -C D:\electron-build-142\cr\src\electron archive v45.3.2 | tar -x -C %TEMP%\el45
  （或 git worktree add，注意 electron 仓库自己不在 chromium 里，可以独立 worktree）

然后逐个 `git apply --3way --check`：
  docs/kernel/0003-51200-hidden-view-drag-regions.patch
  docs/kernel/0004-50688-wrappable-deferred-destruction.patch
  docs/kernel/0006-53031-detached-view-bounds.patch
  docs/kernel/0007-49959-webcontents-clone.patch
  docs/kernel/0008-frameless-resize-band-dpi.patch
  docs/kernel/0010-devtools-dock-right-wco.patch
  docs/kernel/0011-devtools-dock-right-rtl-left.patch
  docs/kernel/0012-devtools-dock-keeps-page-scroll.patch

## 分类

- already applied（上游已自带）→ 不用搬
- clean（能干净应用）→ 直接搬
- 3way（冲突可三路合并）→ 要人工看
- fail（应用不了）→ 要手工重做

## 重点

0012（DevTools 停靠不横滚）是最值得关注的：
它改了 inspectable_web_contents.cc + inspectable_web_contents_view.cc 三个地方，
而 v45 的这两个文件**结构可能已经变了**（P1.5 里查过 main 分支的差异）。

如果 0012 在 v45 上 3way 冲突，要看冲突是不是"ours 侧为空"（= 我们本来就要在这里填东西，
好办）还是"双向改动"（= 要理解语义，麻烦）。这个区分上一个会话验证过很有用。

## 输出
每个补丁一行：结果 / 冲突 hunk 数 / 冲突性质（单侧空 / 双向）
末尾：v45 上有几个补丁需要人工重做。
```

---

## Prompt 3 · 决策点（先认标准再看结果）

```
停一下。在看 Prompt 2 的结果之前，先把标准抄一遍并确认你认。

## 标准

| Prompt 2 的结果 | 判断 |
|---|---|
| 7 份里 ≥5 份 already applied 或 clean | **Electron 层不是瓶颈**，结论可以写"工期不变" |
| 3–4 份需要人工重做，且冲突是"单侧空" | **可控**，加 1–3 天 |
| ≥4 份需要理解语义重写 | **要上调工期**，可能 +1 周 |
| 0012 在 v45 上结构完全不匹配 | **风险最高**——它是最复杂的一份，要单独评估 |

然后告诉我落在哪一格，以及凭什么。

## 特别注意

不要因为"能 apply"就认为"能用"。apply 成功只说明文本匹配，
**还要看它改的那些 API 在 v45 上是否还存在**。

比如 0012 依赖 `InspectableWebContentsView::Layout(PassKey)` 和
`contents_web_view_->SetFocusBehavior()`，这些在 v45 上是否还在、签名是否变了？
```

---

## Prompt 4 · 构建前置摸底（只查不建，半天）

```
不管补丁能不能 apply，Electron 层的构建前置必须先摸清。

## 要回答

1. v45.3.2 的 `e sync` 需要拉什么？
   - 看 electron 的 DEPS / .gclient 配置
   - 估算下载量（如果远超 1 GB，这是个大问题）
2. Electron 的构建是复用 chromium 的 out/ 目录还是独立的？
3. Electron 有没有自己的 CIPD 依赖（除了 chromium 那套 gn/ninja/clang/rust）？
4. v45.3.2 的 build/args 里有没有 release 配置可用？

## 方法

只读 electron 仓库里的文件：
  DEPS
  build/args/*.gn
  docs/development/build-instructions-windows.md（如果有）
  script/*.py（看 e sync 做了什么）

## 关键约束
**不要执行 e sync**（那是几十 GB 的事，得用户批准）。
这一轮只摸清"要拉什么、多大、有没有本地缓存"。

## 输出

一张表：
  依赖 | 是否需要 | 估计大小 | 本地有没有 | 能否离线
末尾：建一次 v45 electron 大概要多久（并且说明这个数字是估的还是测的）。
```

---

## Prompt 5 · 出结论（半天）

```
写报告到 D:\java_workspace\BaoFlashBrowserNext\docs\reports\

## 必须包含

1. 8 份补丁在 v45 / v47 上的 apply 结果分类（already / clean / 3way / fail）
2. 每份需要人工重做的，估工时 + 说明是"单侧空"还是"双向"
3. 构建前置清单：要拉什么、多大、能否离线
4. **明确回答**：Electron 层给 PPAPI 移植的 9.6–14.1 天工期增加多少？
5. 会不会翻转结论（如果 Electron 层要 2 周以上，那就翻转了）
6. 建议先验 v45 还是 v47

## 诚实要求

如果发现 Electron 层的成本接近甚至超过 PPAPI 层，就明确说出来。
上一个会话的结论"2–2.8 周"是**不含 Electron 层**的，
这一轮就是在补那块，如果补出来的数字很大，结论要改。
```

---

## 给新会话的额外提醒

1. **生产树是 `D:\electron-build-142\cr\src`（chromium）**，`electron` 在其下的 `electron/` 子目录，但它是**独立的 git 仓库**。所有实验用 `%TEMP%` 或独立 worktree，不要碰生产树。
2. **可以 checkout electron 仓库的 tag 到临时目录**，因为 electron 仓库不在 chromium 的 git 里，独立操作不影响 chromium。
3. **不要执行 `e sync`**——那是几十 GB，要用户批准。
4. **不要改任何内核补丁**（`docs/kernel/*.patch`），那些是生产资产。
5. 上一个会话的完整证据链在 `docs/reports/2026-11-30-ppapi-port-feasibility-verdict.md`，需要背景时读那一份就够，不要读 14 份过程报告。
