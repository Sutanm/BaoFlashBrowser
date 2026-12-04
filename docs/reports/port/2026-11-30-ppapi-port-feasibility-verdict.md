# 高版本 PPAPI 移植可行性：结论与证据（spike 收口）

- 日期：2026-11-30
- 范围：**Chromium 142 → 159 的 PPAPI 复活可行性**（不是完成移植）
- 状态：**spike 结案**。四格判据全部通过，结论可决策
- 证据：16 轮专项会话报告，全部在 `docs/reports/2026-11-29-159-*.md` / `2026-11-30-159-*.md`

---

## 0. 结论

**做。工期 9.6–14.1 天（约 2–2.8 周）到一个「能编、能链、Flash 能出帧」的 156/159 内核。**

原估 3–6 周，实测收敛到 **3–5 周区间下半段**。收敛的原因不是乐观，而是四格判据里三格拿到了实测数字、第四格把风险量化到了具体工作项。

**但有一个前提必须先说清**：这个工期**不含 Electron 层和真实出包**。那两项一次都没验过，见 §4。

---

## 1. 四格判据

判据在 spike 开始前就写死了（[提示词文档](2026-11-29-ppapi-port-spike-prompts.md) §判据 v3），
每格都用「问题 → 方法 → 数字 → 证据」四段记，不靠印象。

### 1.1 ppapi 源码有没有需要语义重写的部分

| | |
|---|---|
| **问题** | 1471 个 ppapi 文件搬到 159，哪些要理解协议后重写？ |
| **方法** | 逐 TU 编译到错误收敛 + 按「机械修 / 需重写」分类 |
| **数字** | **0 处需重写**；9 个文件 11 处机械修改（缺 include、改名、`base::Value::List`） |
| **证据** | [stage3-result](2026-11-30-159-ppapi-stage3-result.md) §0 |

关键是 **259 个 `.cc` 一行业务逻辑都没改**。这条排除了最贵的一类成本（重写协议实现）。

### 1.2 gpu 侧有没有符号级问题

| | |
|---|---|
| **问题** | Stage3D 依赖的 `SwapBuffers` / `EnableFeatureCHROMIUM` 在 159 被删，恢复后链接会不会炸？ |
| **方法** | 11 个 TU 编译 + 静态断言 + **目标文件级 `dumpbin` 符号配对** + lld-link 实际链接 |
| **数字** | 11/11 TU clean；链接 **A=0 / B=0 / ODR=0**，未定义符号 61 个**全是 `tint::`**（Go 生成物缺口） |
| **证据** | [block2](2026-11-30-159-ppapi-stage35-block2-glcommands.md)、[link-arbitration](2026-11-30-159-ppapi-stage35-link-arbitration.md) |

同时确认 **`EnableFeatureCHROMIUM` 对当前这版 Flash 是 no-op 无害**：字符串表里
`pepper3d_*` 特征名 0 命中（正对照 `GL_CHROMIUM_framebuffer_multisample` 有 2 命中）。
见 [dawn-and-enablefeature](2026-11-30-159-ppapi-stage35-dawn-and-enablefeature.md)。

### 1.3 ppapi / ipc 线有没有符号级问题

| | |
|---|---|
| **问题** | **手工恢复**的 ipc 层（313 行宏 + 200 行胶水）能不能链接？ |
| **方法** | ppapi/ipc 线链接探针，按 A/B/C/D/E 分类，**E 专指「来自我们手写层」** |
| **数字** | 首测 **A=9（全部来自 `ipc/`）→ 接线后归零，无新增**；连锁深度 1 |
| **证据** | [ppapi-v8-link](2026-11-30-159-ppapi-stage35-ppapi-v8-link.md)、[ipc-wiring](2026-11-30-159-ppapi-stage35-ipc-wiring.md) |

**那 9 个不是代码错**：`ipc_platform_file.cc` / `ipc_sync_message.cc` 一行没改就编过了，
问题是 **11 个 `.cc` 从来没被 `ipc/BUILD.gn` 引用**。
11 个里 7 个零改动编过、1 个改头文件、1 个依赖 159 已删架构件、1 个死代码、1 个 test-only。

### 1.4 host 侧结构集成可不可控

| | |
|---|---|
| **问题** | `BrowserMessageFilter` 整类被删，host 侧 7 个类要重写吗？ |
| **方法** | 逐类查 `include` 与 `class ... : public` 实证，**不按类名推断** |
| **数字** | **只有 1 个类真依赖 BMF**（`PepperRendererConnection`），且它 legacy 半边**只剩 1 条消息**；**0 个需要新建 mojom 接口** |
| **证据** | [seven-classes-triage](2026-11-30-159-ppapi-stage35b4-seven-classes-triage.md)、[provenance](2026-11-30-159-ppapi-stage35b3-provenance-142-vs-139.md) |

首编 26 TU / 3 过 / 23 败，但**只有 5 个根因、连锁深度 1、D 类（我们的问题）= 0**。
其中 17 个「B 类」是**误判**——实为生成物缺失（E），批量重生成 mojom 后消失。

### 1.5 工期重算

| 项 | 工时 |
|---|---|
| ipc 层接线（已做完大半） | 0.1 天 |
| gpu 侧（块 2） | 1 天 |
| ppapi/proxy + shared_impl | 0.5 天 |
| **host 侧** | **4–5.5 天** |
| v8 本体（未覆盖，1,137 对象） | 1–2 天 |
| 出包（Electron 层 + 链接 + 端到端） | 3–5 天 |
| **合计** | **9.6–14.1 天** |

---

## 2. 补丁账目：移植后要维护什么

这块决定了**长期成本**，比工期重要。

### 2.1 规模

| 项 | 数量 | 来源 |
|---|---|---|
| 6 个提交并集 | **1,868 文件 / ~29.2 万行** | `git diff --stat 142 tag HEAD` |
| 其中 `ipc/`+`content/`+`ppapi/` | 1,781 | — |
| 其中目录外 | 87（85 属大移植 + 2 属收尾） | — |
| **手工写的胶水** | **约 2,100 行（0.7%）** | 见下 |

### 2.2 真正手写的部分

| 文件/层 | 行数 | 性质 |
|---|---|---|
| `ipc/ipc_message_macros.h` 等 5 个头 | **+313 行手写宏** | 把 139 时代的 `IPC_MESSAGE_ROUTED` 写回去 |
| ipc 层胶水（`Send` / filter / 分发） | 约 **200 行** | 159 比 142 又多删了一层 |
| `gles2_external_framebuffer.{cc,h}` | **729 行** | **不是我们写的**——是随 NaCl 被删的上游代码，取回历史 |
| `gpu_command_buffer_traits.{h,cc}` + `_multi.h` | 217 行 | 同上，取回 |
| 14 处 GN / 工具链适配 | — | **换 159 的 CIPD 工具链后全部消失** |

**关键判断**：那 729 + 217 行是「取回上游删掉的历史代码」，不是「我们发明的」。
真正属于「我们自己维护」的只有 **313 + 200 ≈ 500 行**。

### 2.3 工具链适配清单（必须随移植一起处理）

14 处改动，归因三类：

| 类别 | 数量 | 长期成本 |
|---|---|---|
| 142 工具链 vs 159 构建脚本错配 | **13** | **零**——换 159 的 CIPD（clang 24 / rust 96a18bf5 / SDK 28000）后消失 |
| 本机环境（没装 Debugging Tools） | 1 | 与生产树同款，已有补丁 |
| 159 构建脚本自身问题 | 0 | — |
| PPAPI 移植引入 | 0 | — |

清单见 [gn-changes](2026-11-29-159-gn-changes.md)。

---

## 3. 每版本升级成本

这是「钉死 vs 跟版本」的核心数字。

### 3.1 实测

| 区间 | 移植足迹变化 |
|---|---|
| **159 → 160** | `ipc/` **1 个文件（+3 行，是 `OWNERS`）**；`ppapi/` / `content/renderer/pepper/` / `content/browser/renderer_host/pepper/` / `content/ppapi_plugin/` **全部零变化** |
| **156 → 159**（跨 3 个里程碑） | `ipc/` 8 文件 +89/−80，**但我们恢复的那 6 个文件全都不在其中**；其余四个目录零变化 |

我们改过的 content 核心文件在 159→160 之间：`plugin_service_impl.cc` / `child_process_host_impl.cc` / `browser_child_process_host_impl.cc` / `gles2_cmd_buffer_functions.txt` **全部零变化**；
`render_frame_host_impl.h` 有 4/28，但 hunk 位置**没碰到我们的三个插入锚点**。

### 3.2 判读

**上游在 143 那一轮把 legacy IPC 拆完之后，真的停手了。**

成本形态是 **O(1) 的修改量 + 每大版本一次「IPC 层考古」**：

- 修改量：常数级（159→160 是 0）
- 考古：每次升级要确认上游有没有再动我们恢复的那层。**目前看已经收敛**（159→160 只动 `OWNERS`）

**但这只有一个样本。** 160 之后（161/162）本地没有 tag，无法验证。

---

## 4. 未验证项（不能算进 2–2.8 周）

| 项 | 规模 | 为什么没验 |
|---|---|---|
| **Electron 层** | 我们自己的 6 个提交要搬到新 Electron 树 + `e sync` + 官方 204~375 个 patch | **从没建过 `electron/` 目录**（它在 chromium 的 `.gitignore` 第 231 行） |
| **v8 本体** | 1,137 对象 | `ppapi/proxy` 在 gn 上 dep 了 54 个 v8 target，但**被链接的 ppapi 代码 0 个 v8 符号引用**；`PPB_Var` 的 v8 序列化在 plugin 侧，未被覆盖 |
| **真实链接成 exe** | — | lld-link 不产 exe 是因为 Go（71 MiB）缺 → 61 个 `tint::`；GPU/ppapi 两条线的符号仲裁已完成 |
| **端到端 Flash 出帧** | — | 一次没跑过 |

**这四项加起来是 1–2 周（v8）+ 3–5 天（出包）。上面的 9.6–14.1 天已经含了它们，但含的是「估」不是「测」。**

---

## 5. 会翻转结论的条件（提前写死）

| 条件 | 后果 |
|---|---|
| **Electron 层建不起来** | 方案破产——移植到高版本走不到出包。这是最大单点风险 |
| **mojom `[Sync]` 无法等价表达那 9 条阻塞调用** | 已验等价（见 §1.4 证据），若后续发现语义偏差则 sync 改造从 2–3 天变成重设计 |
| **v8 本体编译暴露大量缺口** | 工期上调 1–2 周 |
| **上游 161/162 又动了 ipc 层** | 每次升级的考古成本从「常数」变成「每版重做」，O(1) 判据失效 |
| **per-version 升级实测超过 3 天** | 摆脱 EOL 税的意义消失，不如继续在 142 上维护 |

---

## 6. 方法论教训（这轮最可复用的产出）

**五次同类错误，五种不同形态，共同点是「统计/判断口径本身不可靠」：**

| # | 错误 | 后果 | 教训 |
|---|---|---|---|
| 1 | 脚本用 `': error:'` 匹配，漏 `': fatal error:'` | 82 文件误判成「未知失败」 | **诊断脚本要先对已知样本验证** |
| 2 | 用 `/Fo` 的**文件名**做 rsp/log key | `Buffer.obj`/`Texture.obj` 重名几十组互相覆盖，133 个对象漏统计 | **key 用完整路径** |
| 3 | `tsc.exe` 「存在」就认为可用 | 实际报 `TS2322`，缺 3pp 的 `lib.dom.d.ts` 补丁 | **文件存在 ≠ 工具能用** |
| 4 | 按类名推断依赖（`*MessageFilter` ⇒ 继承 `BrowserMessageFilter`） | 把 1 个类的问题当成 7 个，工期虚高 2 天 | **按 `include` 与 `class : public` 实证，不按名字** |
| 5 | 文件在磁盘上就认为参与了构建 | 11 个 ipc `.cc` 从未被 `BUILD.gn` 引用，9 个符号缺失 | **只有「出现在链接行的输入里」才算数** |

**「编译通过」这个证据在重放类工作里系统性失效**——已实测三次：
decoder 那 5 处 `UNDEF`、`ipc_message.cc` 缺 include、`gpu_command_buffer_traits.cc` 的
`WriteBytes(span)` 签名漂移，**全都是编译绿、符号/链接才暴露**。

所以验证必须双层：**编译 + 符号配对**，而统计工具本身要先自证。

---

## 7. 目标版本建议

| 候选 | Chromium | 对应 Electron | 本地 pin | 判断 |
|---|---|---|---|---|
| **156** | 156.0.8078.x | **v45（当前 stable）** | ✅ | **推荐** |
| 158 | 158.0.8111.0 | v46（当前 alpha 末） | ✅ | 备选：等 46 stable 发布后 |
| 159 | 159.0.8154.0 | **v47 nightly** | ✅ | **spike 用的，不建议做产品基线** |

**推荐 156**，理由：

1. 它是 **stable**，159 对应的是 nightly
2. **156→159 移植足迹零变化**（§3.1），所以 159 上做的所有适配在 156 上原样成立
3. 三条线的 chromium pin 本地都有，切版本不需要联网拉 chromium

**代价**：切过去要重编一次（约 1,271 个手工编出的对象失效），并重新验证四格判据。
但那不是「重做」，是「复跑」。

**clang 24 建议跟切版本一起做**，不要单独做：`out/Rel` 里现在有约 1,271 个对象，
`.ninja_log` 和 sccache key 都含编译器指纹，换 clang 24 要全部重编。
一次做完，避免两次失效。

---

## 8. 与既有决策的关系

- [ADR-0005](../../adr/0005-devtools-right-dock-kernel-patch.md) 里「不为它开 Modern 分支」的理由是
  「Modern = 不自建内核」。**这个前提已被实测证伪**：即使摘掉 Flash，4 份自研补丁（84 行）在
  Electron 45.5.0 上一份不少。ADR-0005 已加注更正。
- 本 spike 的结论**不改变**「钉死 142 也可行」这个选项——它只是把「移植」从「不确定的大痛」
  变成了「有数字的一次性投入 + 常数级维护」。
- 最终「做不做」仍是产品决策，取决于：**分期付 2–3 周，还是一次性付 EOL 回拣税**。

---

## 9. 相关文档

**spike 过程报告（按时间序，全部在 `docs/reports/`）**

- 提示词与判据：`2026-11-29-ppapi-port-spike-prompts.md`
- GN / 工具链改动清单：`2026-11-29-159-gn-changes.md`
- 阶段 3（ppapi 编译）：`2026-11-30-159-ppapi-stage3-result.md` + `-progress.md`
- 块 2（GL 命令）：`…-stage35-block2-glcommands.md`
- present() 链路：`…-stage35-block2b-present-chain.md`
- dawn + EnableFeature：`…-stage35-dawn-and-enablefeature.md`
- DXC + 链接尝试：`…-stage35-dxc-and-link-attempt.md`
- 集成层估算：`…-stage35-estimate.md`
- ipc 接线：`…-stage35-ipc-wiring.md`
- GPU 符号仲裁：`…-stage35-link-arbitration.md`
- ppapi/v8 线：`…-stage35-ppapi-v8-link.md`
- host 侧 + sync + BMF：`…-stage35b-host-sync-and-bmf.md`
- 接口头与 sync 语义：`…-stage35b2-headers-and-sync-semantics.md`
- 142 vs 139 溯源：`…-stage35b3-provenance-142-vs-139.md`
- 7 个类逐类triage：`…-stage35b4-seven-classes-triage.md`

**上游**

- [electron#56086](https://github.com/electron/electron/issues/56086)：docked DevTools 横滚页面（与本 spike 无关，同期产出）
