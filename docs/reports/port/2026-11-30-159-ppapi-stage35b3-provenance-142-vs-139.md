# 溯源：142 上游的 pepper host 侧在哪？

日期：2026-11-30
纯只读，20 分钟时间盒。生产树 `porcelain = 0` 全程未变。

---

## 0. 三个回答

> **Q1: 142 上游的 pepper host 侧在哪？**
>
> **不存在。** 上游 tag `142.0.7444.265` 里：
> - `ppapi/` 整个目录 **0 文件**
> - `content/` 下含 "pepper" 的路径 **0 个**
> - `ppapi/buildflags/buildflags.gni` `git cat-file` **失败**
>
> 最晚带 pepper 的上游 tag 是 **139.0.7258.0**（55 个 host 侧文件）。
> **140 起就没有了。**
>
> **Q2: 它的消息是怎么从 renderer 到 browser 的？**
>
> **走 139 的老路：`BrowserMessageFilter` → `PepperRendererConnection` → `OnMessageReceived` 分发。**
> 142 上游没有替代路径，因为 142 上游压根没有 pepper。
>
> **Q3: 我们恢复的 61 文件是"142 也需要"还是"142 已经不用了"？**
>
> **是"我们的 142 补丁让它需要"，不是"142 上游需要"。**
> 上游 142 一行都不要；但我们的 port patch 把 `enable_ppapi` 的 `enable_nacl` 条件去掉了，
> 于是 `enable_ppapi = true`，这 61 个文件**在我们这棵树上真的被编译并链接**了。
>
> 证据（生产树自己的产物）：
> ```
> D:\electron-build-142\cr\src\out\Rel\obj\content\browser\browser\browser_ppapi_host_impl.obj
>   175,092 B   2026/11/27 17:22:30
> D:\electron-build-142\cr\src\out\Rel\obj\content\browser\browser\pepper_renderer_connection.obj
> ```
>
> **→ 迁移方案不需要改成"照 142 的实际路径" —— 因为 142 上游没有别的路径可照。
> 我们恢复的 139 形状就是我们自己树上正在跑的东西。**

---

## 1. 时间线（这是关键）

两条删除 commit，都**不在 139 里，都在 140 里**：

| commit | 日期 | 标题 | 内容 |
|---|---|---|---|
| `dfbb32eb6cf44` | 2025-06-24 | `[pepper] Remove pepper from content/browser` | 删 68 文件，其中 **57 个在 `content/browser/renderer_host/`**（就是那 61 个的来源） |
| `ba37006a63823` | 2025-06-26 | `Remove content_enable_legacy_ipc GN arg.` | 删 `content/public/browser/browser_message_filter.{h,cc}` |

```
$ git -C <142> merge-base --is-ancestor dfbb32eb6cf44 139.0.7258.0   → False
$ git -C <142> merge-base --is-ancestor dfbb32eb6cf44 140.0.7339.0   → True
$ git -C <142> merge-base --is-ancestor ba37006a63823 139.0.7258.0   → False
$ git -C <142> merge-base --is-ancestor ba37006a63823 140.0.7339.0   → True
```

commit message 说得很直白：

> `[pepper] Remove pepper from content/browser`
> **Remove code that is no longer compiled.**
>
> `Remove content_enable_legacy_ipc GN arg.`
> **No longer needed following PPAPI deprecation.** Set buildflag to false
> until all references removed. In turn, remove references to browser_message_filter.{cc,h}

### 为什么"no longer compiled"

139 的 `ppapi/buildflags/buildflags.gni`：

```gn
enable_ppapi = enable_plugins && enable_nacl && !is_fuchsia
                  ↑                    ↑
              默认 true          这一项在 140 变 false（NaCl 移除）
```

**NaCl 一没，`enable_ppapi` 自动变 false，那 61 个文件就不再进编译集，
于是上游把它们删了。** 这不是"重构进别的地方"，是"因为不编译所以删掉"。

---

## 2. 142 里到底有几个文件？逐 tag 对照

| 上游 tag | `content/browser/renderer_host/pepper/` | `ppapi/` | `browser_message_filter.{h,cc}` |
|---|---|---|---|
| `138.0.7204.0` | **55** | 有 | 有 |
| `139.0.7258.0` | **55** | 有 | 有 |
| `140.0.7339.0` | **0** | 无 | **已删** |
| `141.0.7390.0` | **0** | 无 | 无 |
| `142.0.7444.265` | **0** | **无** | 无 |

用户提到的「142 上游是 0 文件」被证实；但**"0 文件"不等于"142 不用它"**，
因为我们的树不是 142 上游。

---

## 3. 我们的 142 树是怎么让它变"需要"的

port commit `3d64140decd5f` —— `port(142): re-apply the PPAPI Flash revival on
Chromium 142.0.7444.265 / Electron 39.8.10`：

```
1866 个文件，按目录：
  252 ppapi/proxy      ← 与 commit message 的 "ppapi/proxy 252 个文件就位" 一致
  202 ppapi/tests
  195 ppapi/cpp
  153 ppapi/c
  153 ppapi/thunk
  152 content/renderer
  144 ppapi/shared_impl
  123 ppapi/api
   86 content/browser    ← 包含那 61 个 host 侧文件
   46 ppapi/generators
   44 ppapi/native_client
   23 content/public
   22 ppapi/host
```

而 `ppapi/buildflags/buildflags.gni` 在我们树里变成：

```gn
enable_ppapi = enable_plugins && !is_fuchsia      ← 去掉了 && enable_nacl
```

**这一行就是"为什么我们的 142 能跑 Flash 而上游不能"的总开关。**
有了它，`content/browser/BUILD.gn:3700` 的 `if (enable_ppapi) { ... }` 成立，
61 个文件全部进编译集 —— 产物 `.obj` 就在 `out/Rel` 里（见 §0 证据）。

---

## 4. 那 7 个类的迁移方案要不要改？

**不改。** 理由三条：

1. **没有"142 的实际路径"可照。** 142 上游既没有 pepper host 侧，也没有替代机制 ——
   它是**整块删除**，不是重构。所以"照 142 走"这句话在 142 上没有指称对象。

2. **我们恢复的 139 形状就是生产树上正在跑的东西。** 不是"死了的 139 代码"，
   是 2026-11-27 编出来的活的 `.obj`。移植到 159 时以它为基准是**正确的**。

3. **`BrowserMessageFilter` 的删除是"降级删除"而非"功能替换"。** 对照：
   - `RenderMessageFilter` 在 139 和 142 都是 `public mojom::RenderMessageFilter`（一样）
   - 142 之后 `BrowserMessageFilter` 被删，但**没有引入等价类** —— renderer→browser
     的消息改由各 mojom 接口各自 binder 分发
   - 所以那 7 个类在 159 上的正确形态是「**拆成 mojom 接口 + 各自 binder**」，
     这个方案本来就是我上一轮给的（2–3 天），它已经是"照 142 之后 Chromium 的做法"。

**唯一要修正的措辞**：上一轮我把它叫"迁移"，更准确的说法是
「**把 legacy IPC filter 拆成 mojom 接口**」—— 这正是 Chromium 自己在 139→142
期间对其它所有 `BrowserMessageFilter` 子类做过的事，不是我们发明的。

---

## 5. 一个额外发现（值得记）

我们的 port patch 里有一处**看起来危险但实际正确**的改动：

```diff
- enable_ppapi = enable_plugins && enable_nacl && !is_fuchsia
+ enable_ppapi = enable_plugins && !is_fuchsia
```

它同时影响了 **`content/common/features.gni:23`**：

```gn
content_enable_legacy_ipc = enable_ppapi
```

也就是说：**我们不光把 pepper 打开，还把 legacy IPC 一并打开了。**
这是那 61 个文件能编译的前提（它们依赖 `IPC::SyncChannel` 等老 IPC）。

**这对 159 的意义**：159 里 `content_enable_legacy_ipc` 已随 `ba37006a63823` 删除，
`legacy IPC` 的整套（`IPC::SyncChannel` / `SyncMessageFilter` / `BrowserMessageFilter`）
都不在。所以 159 上**必须**走 mojom，没有"再打开一次 legacy IPC"这个选项 ——
除非把 139 的整套 legacy IPC 也搬回来（那才是真正的大工程）。

**这从另一个角度确认了路 A（改造）是对的。**

---

## 6. 最终回答

> **Q1: 142 上游的 pepper host 侧在哪？**
>
> **不存在。** `142.0.7444.265` 里 `ppapi/` 是 0 文件，`content/` 下 0 个 pepper 路径。
> 最后带 pepper 的上游 tag 是 **139.0.7258.0**（55 个文件）。
> 删除 commit 是 `dfbb32eb6cf44`（2025-06-24，"Remove code that is no longer compiled"），
> 因为 140 移除了 NaCl → `enable_ppapi` 自动 false → 那批代码不再编译 → 于是删掉。
>
> **Q2: 它的消息是怎么从 renderer 到 browser 的？**
>
> **142 上游没有 pepper，所以不存在这条路径。**
> 我们树上跑的是 139 的形状：`BrowserMessageFilter` → `PepperRendererConnection` →
> `OnMessageReceived` 分发 → `BrowserPpapiHostImpl`。这套在老树上**是活的**
> （`browser_ppapi_host_impl.obj` 175 KB，2026-11-27 编出来的）。
>
> **Q3: 我们恢复的 61 文件是"142 也需要"还是"142 已经不用了"？**
>
> **准确说法是第三种：142 上游完全不用，但我们的 142 补丁让它必须用。**
> 补丁把 `enable_ppapi` 的 `enable_nacl` 条件去掉了（因为 Flash 不需要 NaCl），
> 于是 `enable_ppapi = true`，61 个文件全进编译集并成功链接。
> **它既不是"142 的遗留"，也不是"142 的死代码"，而是"我们的 142 的活代码"。**
>
> **Q4: 那 7 个类的迁移方案要不要改成"照 142 的实际路径"？**
>
> **不要，因为没有可照的路径。** 142 上游是**整块删除**而非重构 ——
> `BrowserMessageFilter` 被删后没有引入等价类，renderer→browser 改走各 mojom 各自的 binder。
> 所以 159 上的正确形态仍然是「拆成 mojom 接口 + 各自 binder 注册」，
> 这正是我上一轮给的方案（2–3 天），**它本身就是"Chromium 自己在 139→142 期间
> 对所有 BrowserMessageFilter 子类做过的事"**。
>
> **结论：溯源结果支持原方案，不推翻它。**
> 唯一要改的是措辞：不是"把 139 的形状迁到 159"，而是
> 「**把 7 个 legacy IPC filter 拆成 mojom 接口**」—— 这是 Chromium 的标准演化方向。

---

## 7. 一个可能改变风险判断的发现

我们的 142 补丁同时改了：

```gn
content_enable_legacy_ipc = enable_ppapi      # content/common/features.gni:23
```

即**打开 pepper 的同时也打开了 legacy IPC**。而 159 里
`content_enable_legacy_ipc` 已随 `ba37006a63823` 一并删除。

**这意味着**：在 159 上想恢复 legacy IPC 不是"改个 flag"，而是要把
`IPC::SyncChannel` / `SyncMessageFilter` / `BrowserMessageFilter`
**整套搬回来**。我们这几轮搬的 9 个 `.cc` 只是其中一部分 —— 还有
`content/public/browser/browser_message_filter.{h,cc}`（约 300 行）+ 它在
`content/browser/renderer_host/render_message_filter` 等处的调用点。

**两条路的对比**：

| | 搬回 legacy IPC | 拆成 mojom（原方案） |
|---|---|---|
| 工作量 | 未知（要还原 140 的删除 commit，68 文件） | 2–3 天（已估） |
| 与 159 架构一致性 | 逆着 Chromium 方向 | 顺着 |
| 风险 | 删掉两年多的代码要重新激活，隐藏依赖多 | 每个接口独立，可逐个验证 |

**原方案仍然更优。** 但这个发现应该记进报告：**「搬 legacy IPC」是一个真实存在
但更贵的备选路线**，如果 mojom 改造遇到无法解决的语义问题，可以退到它。

---

## 8. 只读声明

本轮**零改动**。所有命令都是 `git log / show / ls-tree / cat-file / merge-base` 与只读的
文件检查。生产树 `porcelain = 0` 未变。
