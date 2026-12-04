# v45.3.2 构建成功：electron.exe 已产出并通过运行验证

日期：2026-12-01 20:20
结论：**Chromium 156.0.8078.100 + Electron v45.3.2 原版构建打通。**

---

## 0. 结果

```
[9970/9970] LINK electron.exe electron.exe.pdb
ninja: exit 0   全程失败 0 次
```

| 产物 | 值 |
|---|---|
| `out\Testing\electron.exe` | **377.7 MB** |
| `electron.exe.pdb` | 2,385.8 MB |
| SHA256 | `38FBEE3D775A8FC37F24A9032E666F88D4EAA37A249376E2C993DBB99A72B2E7` |
| 文件版本 / 产品版本 | **45.3.2 / 45.3.2** |
| `out\Testing` | 19.71 GB |
| 整棵树 | 42.44 GB |

**运行验证**（比 `--version` 更有说服力，它真的执行了 JS）：

```
$ electron.exe -p "process.versions.electron + ' | chrome ' + ... "

45.3.2 | chrome 156.0.8078.100 | node 24.22.2 | v8 15.6.75.57-electron.0
```

四个版本号全部对得上，说明 V8、Node、Chromium、Electron 四层真的跑起来了。

## 0.1 这构建的是什么

**原版 Electron，不含 PPAPI。** 依据：

```gn
# out\Testing\args.gn
import("//electron/build/args/testing.gn")
symbol_level = 1
cc_wrapper = "D:/tools/sccache/sccache.exe"
```

```
ppapi 目录                            False
content/renderer/pepper               False
content/browser/renderer_host/pepper  False
```

Chromium 156 上游已彻底删除 PPAPI，我们没在这棵树上恢复。
238 个 Electron 官方补丁是原版构建的一部分，不是我们的改动。

**这个构建的价值是"地基可行性判定"**，不是交付物：
它证明了 156 的工具链、树、补丁栈全部可用，从而让那 2–2.8 周的 PPAPI 移植**不再有前置未知**。

---

## 1. 总耗时

| 阶段 | 时间 | 边数 | 备注 |
|---|---|---|---|
| 首次 | 12:20 → 13:04（44 分） | 0 → 7,589 | **失败**：`rc.exe` 缺失（`--nohooks` 跳过的 GCS 下载） |
| 主体 | 13:08 → 17:54（4h46m） | 7,589 → 26,879 | 17:54 主动暂停（关机） |
| 恢复 | 18:27 → 20:20（1h53m） | 26,879 → 36,849 | 停机 33 分钟 |
| **合计计算时间** | **约 7 小时 23 分** | 36,849 边 | 16 并发 + sccache |

**暂停/恢复完全无损**：恢复后 ninja 自报剩余 **9,970 边**，正好等于 `36,849 − 26,879`，
已完成的 26,879 边一条都没重编。

---

## 2. 这次踩掉的全部坑（都已固化）

| # | 问题 | 根因 | 解法 |
|---|---|---|---|
| 1 | `gclient sync` 报 `Failed to remove path D:\git_cache\github.com-electron-electron` | 上次中断留下只有 `objects`+`FETCH_HEAD` 的残骸 | 删掉镜像，gclient 重建 |
| 2 | `'luci-auth' 不是内部或外部命令` | 它在 `D:\depot_tools\.cipd_bin`，不在 `src/tools/luci-go` | PATH 加 `.cipd_bin` |
| 3 | `compute_build_timestamp.py` 抛 `FileNotFoundError` | `build/util/LASTCHANGE` 缺失（`--nohooks`） | 手跑 `lastchange.py` |
| 4 | ninja 报 `DAWN_VERSION ... missing and no known rule` | 同上 | 手跑 3 个 `lastchange.py` hook |
| 5 | ninja 报 `@primer/octicons/build/build.css ... missing` | electron 的 `node_modules` 未装 | `yarn install --immutable` |
| 6 | `No supported Visual Studio can be found` | 156 只认 `%ProgramFiles%\...2022\*` 或 `vs2022_install`，我们在 `C:\BuildTools` | `set vs2022_install=C:\BuildTools` |
| 7 | `dbghelp.dll not found` | 156 把 `_CopyDebugger` 里 dbghelp 从可选改成必需 | 装 SDK 时带上了 Debugging Tools |
| 8 | `unknown type name 'FILE_INFO_BY_HANDLE_CLASS'` | `NTDDI_WIN11_BR` 在 SDK 26100 里不存在 | **装 Windows SDK 10.0.28000.0** |
| 9 | `rc.py` 里 `FileNotFoundError` | `build/toolchain/win/rc/win/rc.exe` 缺失（GCS hook `rc_win`） | 从 `chromium-browser-clang/rc` 下载 |
| 10 | ninja 报 `litert/src/.../build_config_gpu.h missing` | `custom_deps` 把 litert 关了，但它在 Windows 编译图里 | 单独 clone 到 156 的 pin |

**顺序铁律**（踩过才明白）：

```
gclient sync  →  手打 electron 补丁  →  跑生成脚本  →  yarn  →  litert  →  gn gen  →  ninja
```

**不要**指望事后 `gclient runhooks` 补全 —— 它会在 `apply_all_patches` 上失败
（补丁已应用，重复应用必然冲突），然后把后面的 hook 全跳过。

---

## 3. 最终树的状态

| 项 | 值 |
|---|---|
| 路径 | `D:\electron-build-156\cr` |
| chromium HEAD | `791c24ca1cc6d`（= 156 tag `46876a0c` + 238 个补丁提交） |
| electron HEAD | `9ee9e77181722`（= `v45.3.2`） |
| **树内自定义补丁** | **0 处**（三处桥接在装好 SDK 后已全部回退） |
| chromium 非子仓本地修改 | 0 |
| `[bao]` 注释残留 | 0 |

工具链：

```
gn      2578 (510ec7992c30)
ninja   1.12.1
clang   24.0.0git   llvmorg-24-init-7747-g62397f8b-53
rustc   1.100.0-nightly (1edd55dcf ... -2-llvmorg-24-init-7747-g62397f8b chromium)
python3 3.11.9
SDK     10.0.28000.0（含 Debugging Tools）
VS      2022 17.14 @ C:\BuildTools
```

**这棵树现在是 156 原样 + Electron 官方补丁，没有任何我们改的东西。**

---

## 4. 复现命令

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'
$env:vs2022_install='C:\BuildTools'
$env:PATH = "D:\depot_tools;D:\depot_tools\.cipd_bin;$env:PATH"
cd D:\electron-build-156\cr\src

buildtools\win\gn.exe gen out\Testing
third_party\ninja\ninja.exe -C out\Testing -j16 electron
```

暂停用 `pwsh -NoProfile -File D:\electron-build-156\pause-build.ps1`，
恢复用 `resume-build.ps1`（两个脚本已就位并验证过）。

---

## 5. 这个构建证明了什么 / 没证明什么

### 证明了

| 关卡 | 证据 |
|---|---|
| 工具链四件套与 156 的 pin 完全对齐 | gn 2578 / clang 24 / rust 1.100 / python 3.11.9，`cr_build_revision` 一字不差 |
| 238 个 Electron 补丁全部干净应用 | 逐仓 `git rev-list --count HEAD --not --remotes` 与 patch 数全等 |
| `gn gen` 可生成 36,342 个 target | 实测 |
| 依赖图完整 | `ninja -n electron` 46,770 边无缺 |
| **真的能编出来** | 36,849 边零失败，产出 377.7 MB `electron.exe` |
| **产物真的能跑** | `process.versions` 四个版本号全对 |
| 156 树不需要任何源码改动 | 三处桥接在装对 SDK 后全部回退 |

### 没证明

- **PPAPI 能在 156 上复活** —— 那是另一份 2–2.8 周的工作（142 树上是 2,432 文件 / 195 提交），一行还没写
- **我们的 Electron 层补丁（0010→0011→0012）能搬到 v45** —— 评估过需 0.5–1 天，未做
- 任何产品功能

---

## 6. 后续重建的代价

PPAPI 移植会改动：**新增 1,758 个文件、修改 673 个**（其中 228 个是头文件，会级联）。

所以第一轮重建会重编 Blink / content / gpu 的一大片，估计 **2–4 小时**。
但**不会退回 0%** —— v8、skia、angle、ffmpeg、dawn、litert 不受影响，
且这 19.71 GB 的 `out/` 和 sccache 缓存（10 GiB 上限）都会复用。

**地基只打一次。** 只有换 Electron 大版本（如 v47/159）才需要从零再来。

---

## 7. 磁盘

| 盘 | 可用 |
|---|---|
| C | 55.9 GB |
| D | **186.3 GB** |
