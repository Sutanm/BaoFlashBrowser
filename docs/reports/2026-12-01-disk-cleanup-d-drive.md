# D 盘清理清单

日期：2026-12-01
现状：`D:` 总 954 GB，已用 840 GB，**可用 112.5 GB**。
Linux 一棵树预计 60–85 GB，所以至少还要腾出 50–80 GB。

统计口径：`Get-ChildItem -Recurse`，对超长路径会小幅低估（源码树尤甚）。

---

## 0. 一览

| 层级 | 内容 | 可回收 | 风险 |
|---|---|---|---|
| **T0 零风险** | 已装 SDK 的冗余副本、已解压的原包、旧 spike 缓存 | **~2.6 GB** | 无 |
| **T1 明确可删** | 159 spike 树、旧 VS2019、临时目录 | **~26 GB** | 低，需你确认 |
| **T2 有代价** | PPAPI 测试构建、sccache 缓存 | **~20.6 GB** | 中，删了要重编 |
| **T3 不能动** | 生产树、生产 .git、git_cache、当前构建 | — | 高 |
| **T4 非工作** | VM / WPS 迁移 / 启动器 / AI / 已装软件 | ~340 GB | 你自己判断 |

与工作相关可回收合计：**约 49 GB**。

---

## T0 — 零风险，可以立刻删（~2.6 GB）

| 路径 | 大小 | 为什么安全 |
|---|---|---|
| `D:\toolchain-156\_sdk` | **1.10 GB** | Windows SDK 10.0.28000 已装到系统，这只是 `/layout` 下的安装包副本 |
| `D:\toolchain-156\_tar` | **0.46 GB** | clang/rust 的原始 tar 包，已解压并用 sha256 校验过 |
| `D:\sccache-spike` | **0.44 GB** | 159 spike 时期的旧缓存 |
| `D:\electron-build` | **0.60 GB** | 早期实验目录（`app140_*` / `af4` / `aic` / `patch-check` 等），最后修改 2026-11-29 |

```powershell
Remove-Item 'D:\toolchain-156\_sdk'   -Recurse -Force
Remove-Item 'D:\toolchain-156\_tar'   -Recurse -Force
Remove-Item 'D:\sccache-spike'        -Recurse -Force
Remove-Item 'D:\electron-build'       -Recurse -Force
```

⚠ 删 `_sdk` 前确认：`C:\Program Files (x86)\Windows Kits\10\Include\10.0.28000.0` 存在（已核实）。

---

## T1 — 明确可删，需你确认（~26 GB）

### `D:\s159` — 19.69 GB

159 spike 的树。**它不是一个独立克隆，是 `D:\electron-build-142\cr\src` 的 git worktree**：

```
D:/electron-build-142/cr/src  e0b9e9eeb4cca [bao/142-265]
D:/s159                       7fa59f2dfbb1d (detached HEAD)
```

所以**不能直接删目录**，否则 142 主仓的 `.git/worktrees` 会留垃圾。正确做法：

```powershell
git -C 'D:\electron-build-142\cr\src' worktree remove 'D:\s159' --force
git -C 'D:\electron-build-142\cr\src' worktree prune
```

内容：`out\Rel` 3.48 GB（159 的构建产物）+ 源码工作区。

**删了会失去什么**：唯一的 159 参考树。但版本决策已定为 v45（见
[版本升级可行性](port/2026-11-30-ppapi-port-feasibility-verdict.md)），159 路径已放弃。
git 对象仍在 142 主仓（它是 worktree，对象共享），**源码历史不会丢**，只是要重检一遍。

### 其余

| 路径 | 大小 | 说明 |
|---|---|---|
| `D:\bfb-electron-11` | 2.93 GB | 里面是旧 **VS2019** 安装（SDK 安装日志里看到 `VS2019INSTALL = D:\bfb-electron-11\VS2019`）。当前用 `C:\BuildTools`（VS2022 17.14），这份不再需要 |
| `D:\tmp` | 2.86 GB | 临时目录，最后修改 2026-11-30 |
| `D:\cef` | 0.50 GB | CEF 相关，2026-11-12 |

---

## T2 — 有代价，看你取舍（~20.6 GB）

### `D:\electron-build-142\cr\src\out\Testing` — 16.74 GB

这是 **PPAPI 的测试构建**：

```gn
import("//electron/build/args/testing.gn")
enable_plugins = true
symbol_level = 1
cc_wrapper = "D:/tools/sccache/sccache.exe"
```

最后修改 2026-11-23。生产用的是 `out\Rel`（14.31 GB，2026-11-30）。

**删了会失去什么**：Flash 功能的手工验证构建。重编要几小时。
**建议**：如果近期还要改 PPAPI 代码或验 Flash，**先留着**；如果只是发版用 `out\Rel`，可以删。

### `D:\sccache` — 3.86 GB

编译缓存。删了下次全量重编（当前 156 构建靠它拿到部分命中）。
**建议**：等 156 编译完再删，那时缓存价值下降。

---

## T3 — 不能动

| 路径 | 大小 | 原因 |
|---|---|---|
| `D:\electron-build-142\cr\src\out\Rel` | 14.31 GB | **生产构建**，Flash 就靠它跑 |
| `D:\electron-build-142\cr\src\.git` | 14.91 GB | 生产仓历史（195 个 PPAPI 提交 + 全部分支） |
| `D:\electron-build-142\cr\src\third_party` | 13.21 GB | 生产树依赖 |
| `D:\git_cache` | 25.42 GB | 149 个 bare 镜像，是**离线建树的唯一来源**（156 的 118/124 pin 靠它命中） |
| `D:\electron-build-156` | 26.58 GB | **正在构建**，不要碰 |
| `D:\toolchain-156\{cipd,llvm-build,rust-toolchain}` | 2.65 GB | 校验过的工具链原件 |

`D:\toolchain-156\cipd-bundle`（1.02 GB）已经 robocopy 进 156 树并带 `.cipd` 状态，
理论上可删；但重装树时它是现成缓存，**建议留着**。

---

## T4 — 非工作，你自己判断（~340 GB）

| 路径 | 大小 | 备注 |
|---|---|---|
| `D:\Program Files` | 140.77 GB | 已装软件，看有没有能卸的 |
| `D:\Program Files (x86)` | 66.27 GB | 同上 |
| `D:\VM` | 37.91 GB | 虚拟机镜像，2026-10-16 未动 |
| `D:\WPS清理大师文件迁移` | 35.26 GB | WPS 迁移过来的文件，2026-11-10 |
| `D:\java_workspace` | 35.12 GB | 本项目所在盘 |
| `D:\wsl` | 27.30 GB | **WSL 的 ext4.vhdx + Ubuntu.tar**。如果要走 WSL2 编译 Linux 版，这里是相关的；vhdx 可压缩 |
| `D:\SeerLauncher` | 21.14 GB | 启动器 |
| `D:\AI` | 15.72 GB | — |

### 顺带：WSL 已经装好了

```
* Ubuntu    Stopped    2
```

这直接影响 Linux 方案的选择——**不用额外装，现有 WSL2 就能拿来编译**（把树放在 ext4 里，不要放 `/mnt/d/`）。

---

## 5. 建议的执行顺序

1. **先做 T0**（2.6 GB，零风险）→ D 盘到 115 GB
2. **再删 `s159`**（19.69 GB，用 `worktree remove`）→ 到 135 GB
3. 需要更多再考虑 T2（`sccache` 3.86 GB 等 156 编完再删）

做完 1+2 就有 **135 GB 可用**，足够 Linux 那棵树（60–85 GB）。
`out\Testing` 那 16.74 GB **暂时别动**——它是 Flash 的验证构建。
