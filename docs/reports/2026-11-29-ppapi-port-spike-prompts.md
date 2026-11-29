# 高版本 PPAPI 移植 Spike —— 新会话提示词

> 用途：在新会话里把下面几个 prompt 依次贴进去，专门做「把 PPAPI Flash 复活到高版本 Chromium」的可行性 spike。
> 每个 prompt 都是自包含的，可以单独贴。

---

## 使用顺序

| 阶段 | Prompt | 目的 | 时间盒 |
|---|---|---|---|
| 0 | Prompt 0 · 冷启动 | 让新会话读够上下文，不动手 | 10 分钟 |
| 1 | Prompt 1 · 静态对比（零成本） | 先判断墙有多高，不编译 | 半天 |
| 2 | Prompt 2 · 决策点 | 按事先定的标准决定是否继续 | — |
| 3 | Prompt 3 · 真编译 spike | 只在阶段 2 判"继续"时做 | 3-5 天 |
| 4 | Prompt 4 · 出结论 | 量化成 O(1)/O(n) 与工时 | 半天 |

**重要**：阶段 2 的判断标准必须**先看、先认**，再开始动手。否则很容易在花钱之后找理由继续。

---

## Prompt 0 · 冷启动

```
我要做一个可行性 spike：把 PPAPI Flash 复活到更高版本的 Chromium。这个会话专门做这件事，
不要改应用代码（D:\java_workspace\BaoFlashBrowserNext），也不要修改生产内核树。

先只读不写，把这些事实核对一遍，然后给我一个"我理解正确"的确认清单：

## 硬件与工具链
- Chromium 源码树：D:\electron-build-142\cr\src（Electron 树在同目录的 electron\）
- depot_tools：D:\depot_tools
- sccache：D:\tools\sccache\sccache.exe（SCCACHE_SERVER_PORT=47999）
- VS：C:\BuildTools（DEPOT_TOOLS_WIN_TOOLCHAIN=0, VS2022_INSTALL=C:\BuildTools）
- git 缓存：D:\git_cache（25.1 GB，149 个仓库，是 origin 的本地镜像）
- D 盘剩余：约 146 GB

## 当前版本状况
- 当前基线 tag：142.0.7444.265（Electron 39.8.10 / Chromium 142）
- 当前分支：bao/142-265，HEAD ab3f164c9d704 "fix(ppapi): restore Flash font pipeline in the plugin process"
- 本地仓库 **不是** shallow 克隆，完整历史 14.7 GB，并且 **已经包含 160.0.8163.0 等新版本 tag**
- 也就是说：切版本不需要重新 clone，`git checkout <tag>` 即可

## 已经验证的关键事实（请复核，不要直接采信）
我本地读过这几个 tag 的文件列表：
  142.0.7444.265：ipc_message_macros.h 有 / ipc_message_utils.h 有 / ipc_sender.h 有 / ipc_platform_file.h 有 / ipc_channel_handle.h 无
  149.0.7827.95 ：五个全无
  160.0.8163.0  ：五个全无
请用 `git cat-file -e "<tag>:<path>"` 或 `git ls-tree` 复核。

## 142 上已有的移植成果（这次要复用的资产）
- `git diff --stat 142.0.7444.52 -- ipc/ content/renderer/pepper/ ppapi/` 显示约 1642 文件 / 272,364 行
- 移植过程记录（必读，先读这两个再动手）：
  - D:\java_workspace\BaoFlashBrowserNext\docs\archive\2026-11-17-chromium140-ppapi-revival-ai-guide.md（34 KB，140 的复活指南）
  - D:\java_workspace\BaoFlashBrowserNext\docs\reports\2026-11-21-142-flash-runtime.md（47 KB，142 的完整实战报告）
  - D:\java_workspace\BaoFlashBrowserNext\docs\archive\2026-11-14-flash-port-ai-runbook.md（31 KB，最早的 138 移植 runbook）

## 本次 spike 的唯一目标
不是"跑通 Flash"。是回答一个问题：

  **每次升级的重活成本是 O(1) 还是 O(n)？**

- O(1) = 一次适配好，之后每个版本只需少量跟进（换 API 名、补 include）
- O(n) = 每个版本都要重爬一遍（整个 legacy IPC 消息体系要重写）

## 硬性约束
1. **不要碰 D:\electron-build-142\cr\src 的工作树**。它是生产内核，脏了会影响出包。
   真编译用 `git worktree` 另开目录（D 盘有空间）。
2. 不要联网拉大文件；本地 git 对象和 D:\git_cache 已经够用。
3. 每做一步都要有可复现的命令和输出记录，写到 D:\java_workspace\BaoFlashBrowserNext\docs\reports\ 下。
4. 不要修改 docs/kernel/ 下的任何补丁文件。

核对完之后，告诉我：
- 哪些事实我记错了
- 你打算怎么组织这个 spike
- 有没有我没想到的风险（尤其是 git worktree + gclient sync 的坑）

现在不要开始对比，先确认事实。
```

---

## Prompt 1 · 静态对比（零成本，先做这个）

```
开始阶段 1：纯静态对比。不要编译，不要 gclient sync，不要动工作树。

用 `git ls-tree` / `git cat-file` 直接读本地对象（已确认 160.0.8163.0 的对象在本地），
对比 142.0.7444.265 与目标版本在三块代码上的差异面。

目标版本请同时看 149.0.7827.95 和 160.0.8163.0，我想知道"墙高是否随版本变化"。

## 要产出三张表

### 表 1：legacy IPC 基础设施
对每个 tag，列出这些文件是否存在，以及存在时的行数：
  ipc/ipc_message_macros.h
  ipc/ipc_message_utils.h
  ipc/ipc_sender.h
  ipc/ipc_channel_handle.h
  ipc/ipc_platform_file.h
  ipc/ipc_message.h
  ipc/ipc_channel.h
  ipc/ipc_channel_proxy.h
另外：`ipc/BUILD.gn` 里是否还有对应的 source_set / target？142 的 `ipc/BUILD.gn` 和
160 的差多少行？

### 表 2：PPAPI 本体
  ppapi/                     目录是否存在；存在的文件数
  content/renderer/pepper/   同上
  content/browser/ppapi_plugin_process_host.cc
  content/ppapi_plugin/
  third_party/blink/public/web/web_plugin.h（Blink 侧挂载点）

### 表 3：PPAPI 依赖注入点
在 160 上，原本 142 里被 PPAPI 用到但这些基础设施已消失的东西，列出 PPAPI 需要但
160 已删的符号清单（尽力而为，例如 `IPC::Sender`、`IPC::Message`、`PlatformFileForTransit`）。
方法：在 142 的 `ppapi/proxy/*.h` 里 grep 这些符号，统计被引用次数。

## 判断
最后给我一个明确结论：
- 如果三个表显示"只是 5 个头没了，PPAPI 目录也没了，但 Blink 挂载点还在" → 墙更接近 O(1)，值得进阶段 3
- 如果显示"IPC 整个体系 + mojo 也重构了，PPAPI 的 300 条消息无对应物" → 更接近 O(n)，建议停

## 额外（重要）
顺便确认：**142 工作树里我们现在是怎么恢复这 5 个头的？**
- 是从更老的 tag 里 checkout 的？还是手写的？
- 用 `git log --oneline -- ipc/ipc_message_macros.h` 看它的历史
这个答案决定了 149/160 上能不能用同一招（如果是"从 141 checkout 一个完整文件"，
那 149 也能这么干；如果是"手工改了一堆"，那就麻烦了）。

输出写成 Markdown 表格，我要求每一个"有/无"都有对应命令的实际输出作为证据。
```

---

## Prompt 2 · 决策点（必须先认标准再看结果）

```
停一下。在你看阶段 1 的结果之前，先把判断标准抄一遍并确认：

## 预先约定的判断标准

| 阶段 1 结果 | 决定 |
| --- | --- |
| 5 个 legacy IPC 头在 142 里是"从更老的 tag 直接 checkout 的完整文件"，且 142→160 之间 IPC::Message 本体没本质变化 | **继续**，进阶段 3（真编译） |
| 头可以搬，但 PPAPI 需要的消息宏体系在 149+ 需要重写（宏生成机制变了） | **继续，但降低预期**：先只编 `ppapi/shared_impl`，不奢望 `ppapi/proxy` |
| PPAPI 依赖的 IPC 符号在 160 已无对应物（例如 Message 只剩 Pickle、无 routing） | **停止**，建议钉死 142 |

然后再告诉我阶段 1 的结论落在哪一格，以及你**为什么**这么判（要引用具体输出）。

注意：标准是"先定后看"。如果结果卡在中间，说明你需要更精确的信息才能判断，
那就明确说"信息不足"，不要硬套某一格。
```

---

## Prompt 3 · 真编译 spike（仅阶段 2 判"继续"时）

```
阶段 3：真编译。用 worktree，绝对不要动 D:\electron-build-142\cr\src 的工作树。

## 步骤
1. 开 worktree：
   cd D:\electron-build-142\cr\src
   git worktree add D:\electron-build-160 160.0.8163.0
   （先告诉我这一步会占多少磁盘、耗时多久，我确认后再执行）

2. 在 worktree 里跑 gclient sync：
   注意 .gclient 里 solution 是 src/electron（github），没有 src 本身。
   worktree 的 third_party 怎么获取？请先研究清楚：
   - gclient 是否支持在 worktree 里 sync？
   - 还是必须手工 `gclient sync` 到独立的 checkout 根（新 .gclient）？
   这一步很可能是个坑，先搞明白再动手，不要盲目跑。

3. 把 142 里恢复的 legacy IPC 文件搬过去（按阶段 1 确定的方法）。

4. 试编，按这个顺序（每步记录错误数和错误类型）：
   a. `ninja -C out/Rel ipc`              ← 先证明 IPC 层能编
   b. `ninja -C out/Rel ppapi_shared`     ← 再进一层
   c. `ninja -C out/Rel ppapi_proxy`      ← 真正的墙
   任何一步错误数超过 500，停下，记录，不要硬编。

5. 构建参数照抄 142 的 args.gn（在 D:\electron-build-142\cr\src\out\Rel\args.gn），
   关键是 enable_plugins = true。注意 160 上这个 gn arg 可能已经不存在了，需要先确认。

## 每步都要记录
- 命令
- 错误总数
- 按类型分类：缺 include / 缺符号 / 类型不匹配 / 宏未定义 / 其他
- 结论：这一类错误是"可以批量机械修"还是"需要理解语义重写"

## 禁止
- 不要试图一次编完整 electron
- 不要动生产树
- 不要在没记录的情况下连续尝试超过 3 次同类失败
```

---

## Prompt 4 · 出结论

```
阶段 4：出结论。写一份报告到
D:\java_workspace\BaoFlashBrowserNext\docs\reports\2026-11-29-ppapi-port-spike.md

必须包含：

## 1. 事实（带命令输出）
- 142 → 160 之间 legacy IPC 的实际差异
- 每个编译阶段的错误数与分类
- 实际耗时（每个阶段）

## 2. 关键判断：O(1) 还是 O(n)
给出结论和证据。如果无法判定，明确说"信息不足，还需要什么"。

## 3. 如果继续，工时估计
基于实测错误量外推，不要用"感觉"。给出：
- 乐观 / 现实 / 悲观三档
- 主要不确定性在哪

## 4. 如果停止，替代方案
- 钉死 142 的维护成本（现有 12 份补丁里，4 份是 EOL 回拣）
- 什么信号出现时应该重新考虑移植

## 5. 给下一个人的一句话
如果一年后有人接手这个项目，他需要知道的最重要的一件事是什么？

## 诚实要求
不要把"没跑通"包装成"部分成功"。如果这次 spike 就是证明了"这活太大不值得"，
那就是一个**成功的 spike**——它省钱省时间。结论要敢写。
```

---

## 附：给新会话的补充信息（可选，贴在任何 prompt 后面）

```
## 背景补充（避免你重新调研）

这个项目是 BaoFlashBrowser Next，一个基于自编译 Electron 39.8.10 / Chromium 142 的
Flash 浏览器。核心价值是复活了 PPAPI，让老 Flash 游戏能跑。

### 为什么考虑移植
- Electron 39 的 EOL 是 2026-05-05，已过期
- 现在 12 份内核补丁里，4 份是"上游已修但我们得回拣"的 EOL 税
- 实测：应用代码 22,000 行在 Electron 45.5.0 上跨 6 个大版本通过 36/40 个用例，
  唯一真回归是 window.screenX 语义变化（7px），说明应用层架构是干净的
- 但 4 份自研补丁（84 行）在 45.5.0 上全都还在（没有一份被上游修掉）

### 为什么纠结
- 移植 PPAPI 是 27 万行量级，估算 2-3 个月（未实测）
- 之前 138→140 的估算从"2-4 周"实测成"2.2 天"，差一个数量级 → 所以这次要实测
- 钉死 142 = 确定的小痛；移植 = 不确定的大痛或大收益

### 已排除的选项
- "Modern 分支"（不带 Flash 追最新内核）：已证伪，因为即使不带 Flash，
  自研补丁一份都不少，所以"Modern = 不自建内核"这个前提是假的
- 144 作为目标：144 = Electron 40，EOL 2026-06-30，落地即过期。
  而且 149 和 160 的墙一样高，所以要爬就爬最高的
```

---

## 一句话提醒（给你自己）

**这个 spike 的产出物是"一个数字"，不是"能跑的 Flash"。**

如果一周后拿到的是"错误 43 处，全是缺 include 和类型改名"，那就是个巨大的好消息。
如果拿到的是"ppapi_proxy 编不过，需要重写消息分发"，那也是好消息——**它帮你省了 3 个月。**

两种结果都值这一周。
