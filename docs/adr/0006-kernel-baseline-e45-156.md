# ADR 0006：内核基线切换到 Electron 45.5 / Chromium 156

- 状态：**已接受并已实施**（2026-12-05）
- 决策人：项目负责人
- 关系：**取代 [ADR-0003](0003-kernel-baseline-e39-142.md)** 的「内核基线」部分；
  **延续 [ADR-0005](0005-devtools-right-dock-kernel-patch.md)** 的核心判断（DevTools 停靠必须走内核补丁），
  但把它从 142 谱系搬到 156，并**压缩为两份补丁、不再需要命令行开关**
- 依据：[内核迁移报告](../reports/2026-12-05-kernel-migration-156.md)、
  [156 进游戏记录](../reports/port/2026-12-04-156-flash-ingame.md)、
  [156 构建配置与性能实测](../reports/2026-12-05-156-build-config.md)、
  [0008 A/B 结论](../reports/2026-12-04-patch-0008-resize-band-ab.md)、
  [内核补丁记录](../kernel/README.md) §0

## 背景

ADR-0003（2026-11-23）把基线定为 Electron 39.8.10 / Chromium 142，并明确写了两条：
「144+ 不作为演进目标」「默认不以升级内核为手段」。这两条**当时是对的**——
ADR-0003 所依据的 spec §1.7 判断是"144 起 legacy IPC 整体移除，PPAPI 复活需 2–3 个月且风险高"。

后来这条判断被**实测推翻**：

1. **PPAPI 移植到 156/159 的真实成本远低于静态推断**：ppapi 源码 **0 处**需要语义重写，
   工期 9.6–14.1 天（[移植可行性结论](../reports/port/2026-11-30-ppapi-port-feasibility-verdict.md)）。
   静态评估之所以差这么远，是因为它没有看到 `ipc_sender.h` / `ipc_channel_handle.h` 的真实存亡细节。
2. **Electron 39 已 EOL**（2026-05-05 结束上游支持），安全修复只能单条回拣。
3. **「不自建内核」的 Modern 分支前提被证伪**：摘掉 Flash 后，4 份自研补丁在官方 Electron 45.5.0 上
   **一份都没少**——升级不会让补丁债消失（[ADR-0005 §Modern 分支的废弃](0005-devtools-right-dock-kernel-patch.md#modern-分支的废弃2026-11-30-裁决)）。

于是「追新版本」不再是可选项，而是**必须做的事**；问题只剩"追到哪一版、以什么方式"。

## 决策

1. **内核基线改为 Electron 45.5.0 / Chromium 156.0.8078.109**，
   内核 tag `bao-v156-ppapi-core+devtools-explicit-dock+devtools-dock-keeps-scroll`，
   基线提交 `432a0b2661`（stock 45.5.0）。
2. **PPAPI 采用「重新移植」而不是「apply 142 的补丁」**：142 的三份 PPAPI 补丁属于旧谱系，
   156 上是约 60 个文件的重做。这在账目上体现为那三份补丁登记进 `unusedPatches`
   （**不代表修法被放弃**，代表它们不是 156 二进制的一部分）。
3. **DevTools 相关补丁由三份压成两份，且不再需要命令行开关**：
   - 142 的 0010 + 0011 → `0001-156-devtools-explicit-dock-side-wins`
     （把 WCO 覆写挪进 `if (dock_state_.empty())`，显式 `mode` 直接生效；
     RTL `left` 保护结构上只作用于推断分支，不可能再被一起跳过）
   - 142 的 0012 → `0002-156-devtools-dock-keeps-page-scroll`（等价移植）
4. **`dxil.dll` 从运行时白名单移除**（见下节）。

## 为什么移除 `dxil.dll`

| | 142 | 156 |
|---|---|---|
| dxc 子仓 | `third_party/dawn/third_party/**dxc**` | `third_party/dawn/third_party/**directx-shader-compiler**` |
| `dxcompiler.dll` | v1.8.2505.0（Dawn Custom Build） | v1.9.2609.0（Dawn Custom Build） |
| `dxil.dll` | 1.44 MB，**手工放进 `out/Rel`**（树里无构建规则） | **不产出** |

`dxil.dll` 是 Microsoft 的 DXIL **签名**库（`FileDescription: DirectX Compiler - Out Of Band`），
不是 Chromium 构建产物。156 的 `dxcompiler.dll` 经 `dumpbin /DEPENDENTS` 确认只依赖
`KERNEL32/USER32/ADVAPI32/ole32/OLEAUT32`，**不 import `dxil.dll`**。

保留它会让白名单里出现一个"构建不出来、只能手工拷"的文件，违反白名单的可复现原则。

**风险与回滚**：没有 `dxil.dll` 时 DXC 生成未签名 DXIL，个别驱动可能回退保守路径。
**若 Stage3D / Flash GPU 加速出现异常，第一件事是把这一行加回 `runtime-layout.json` 并从
`app/.runtime/win-x64-142-*` 拷一份 `dxil.dll`。**

## 后果

- **补丁面缩小**：Electron 层从 142 时代的 61 行 / 3 文件，降到 156 的 **+69 −13 / 3 文件 / 2 份补丁**，
  且少一个命令行开关。0003/0004/0005/0006/0007 不再需要搬（上游已自带），0008 判删。
- **运行时换了整份**：`app/.runtime/win-x64` 现在是 156；142 整份备份在 `win-x64-142-20261205-1247`。
- **应用侧要跟上**：`--bao-devtools-dock-right` 保留但已非必需（为了回退兼容）；
  142 运行时不保留后可以删。
- **迁移本身暴露了 7 个问题**，其中 1 个是产品 bug（整窗拖动偏 7 px，因 `window.screenX`
  在 156 上不再等于 `getBounds().x`），其余 6 个是测试对 142 行为的假设失效。
  **教训：换内核时，"测试里写死的旧内核行为"是最容易被忽略的迁移成本。**
- **上游态度不变**：DevTools 右侧停靠的 WCO 覆写仍被维护者认定为 intentional
  （[#51159](https://github.com/electron/electron/issues/51159) 关闭为 `not_planned`），
  **升级不会自动解决它**，0001 必须长期维护。
