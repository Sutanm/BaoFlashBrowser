# v45.3.2 树已建成，编译卡在 Windows SDK 10.0.28000.0

日期：2026-12-01
`gclient sync` 跑完后一路推进到编译，最后一个未收敛的依赖是 **Windows SDK 版本**。

树：**`D:\electron-build-156\cr`**

---

## 0. 结论

| 阶段 | 结果 |
|---|---|
| `gclient sync --nohooks` | **成功**（23.21 GB / 1,177,203 文件 / 约 40 分钟） |
| electron v45.3.2 的 chromium 补丁 | **全部应用**（chromium 238 提交 + 各子仓 15 组） |
| `gn gen out\Testing` | **成功**（36,342 targets / 5,111 files / 66 秒） |
| `ninja -n electron`（依赖图完整性） | **成功**（46,770 边，末行 `LINK electron.exe`） |
| **实际编译** | **失败** —— `NTDDI_WIN11_BR` 未定义 |

**编译失败是 Windows SDK 版本不够，不是树或工具链的问题。**

---

## 1. 树的状态

```
D:\electron-build-156\cr          23.21 GB / 1,177,203 文件
  src\  chromium HEAD = 791c24ca1cc6d  (= 156 tag 46876a0c + 238 个补丁提交)
        156 tag       = 46876a0c2df3492ed67a8846950ba6d37170b58c
  src\electron  HEAD   = 9ee9e77181722  (= v45.3.2)
  src\out\Testing      = 0.49 GB（gn 产物）
```

补丁应用核对（目录里的 patch 数 = 该仓新增提交数）：

| 仓 | patch | 新增提交 |
|---|---|---|
| chromium | 238 | 238 ✅ |
| v8 | 32 | 32 ✅ |
| node | 58 | 58 ✅ |
| angle | 9 | 9 ✅ |
| skia | 5 | 5 ✅ |
| dawn | 5 | 5 ✅ |
| ffmpeg | 4 | 4 ✅ |
| pdfium | 3 | 3 ✅ |
| boringssl | 2 | 2 ✅ |
| nan | 11 | 11 ✅ |
| squirrel.mac + ReactiveObjC | 2 + 2 | 2 + 2 ✅ |
| sqlite / libaddressinput | 1 / 1 | 1 / 1 ✅ |
| webrtc | 1 | 7（webrtc 自身的 patch ref 机制，非异常） |
| minigbm | 1 | — （`checkout_linux`，Windows 不拉，无需） |

工具链（全部与 156 的 pin 一致）：

```
gn      2578 (510ec7992c30)
ninja   1.12.1
clang   24.0.0git  cr_build_revision = llvmorg-24-init-7747-g62397f8b-53
rustc   1.100.0-nightly (1edd55dcf ... -2-llvmorg-24-init-7747-g62397f8b chromium)
python3 3.11.9
```

---

## 2. 过程中解决的 5 个问题（都记下来，重跑时会遇到）

### 2.1 `git_cache` 里的 electron 镜像残骸
第一次 sync 报 `Exception: Failed to remove path D:\git_cache\github.com-electron-electron`。
那个镜像只有 `objects` + `FETCH_HEAD`，缺 `HEAD`/`config`/`refs`——上次中断留下的。
删掉后 gclient 重建即可。

### 2.2 `luci-auth` 不在 PATH
GCS 依赖下载走 `luci-auth`，报
`'luci-auth' 不是内部或外部命令`。它不在 `src/tools/luci-go`（那里是 cas/isolate/swarming），
而在 **`D:\depot_tools\.cipd_bin\luci-auth.exe`**。
修法：把 `D:\depot_tools\.cipd_bin` 加进 PATH。

### 2.3 `--nohooks` 省了时间，也省掉了生成文件
`gclient sync --nohooks` 跳过了 hooks，于是：
- `build/util/LASTCHANGE` / `LASTCHANGE.committime` 缺失 → `compute_build_timestamp.py` 失败
  修法：`python3 build/util/lastchange.py -o build/util/LASTCHANGE`
- `gpu/webgpu/DAWN_VERSION`、`gpu/webgpu/dawn_commit_hash.h`、
  `gpu/config/gpu_lists_version.h`、`skia/ext/skia_commit_hash.h` 缺失
  修法：手跑 DEPS 里那 3 条 `lastchange.py`（命令见 §5）
- electron 的 `node_modules` 缺失 → ninja 报
  `@primer/octicons/build/build.css ... missing and no known rule`
  修法：`node .yarn/releases/yarn-4.18.0.cjs install --immutable`（2 分 14 秒，223 包 / 326 MiB）
- electron 的 chromium 补丁未应用 → 手跑
  `python3 src/electron/script/apply_all_patches.py src/electron/patches/config.json`

**注意**：后来跑 `gclient runhooks` 想补全，反而在 `apply_all_patches` 上失败
（补丁已应用，重复应用必然冲突）。所以**顺序必须是：先 sync，再手打补丁，再跑生成脚本**，
不要指望 `runhooks` 一次搞定。

### 2.4 VS 检测不到
`gn gen` 报 `No supported Visual Studio can be found`。
156 的 `vs_toolchain.py` 只认 `%ProgramFiles%\Microsoft Visual Studio\2022\{...}\`
或 `vs2022_install` 环境变量。我们的 VS 在 `C:\BuildTools`，
所以要 `set vs2022_install=C:\BuildTools`。

### 2.5 `copy_dlls` 要 Debugging Tools
报 `dbghelp.dll not found in "C:\Program Files (x86)\Windows Kits\10\Debuggers\x64\dbghelp.dll"`。
142 的 `_CopyDebugger` 里 `dbghelp.dll` 标的是**可选**（`True`），156 改成了**必需**（`False`）。
本机没装 "Debugging Tools for Windows"，所以桥成可选（回落系统 dbghelp）。

---

## 3. 树内打过的 3 处补丁（必须记录，否则重跑会丢）

| 文件 | 改动 | 原因 |
|---|---|---|
| `build/vs_toolchain.py:63` | `SDK_VERSION = '10.0.28000.0'` → `'10.0.26100.0'` | 本机没有 28000 |
| `build/vs_toolchain.py:502` | `('dbghelp.dll', False)` → `True` | 没装 Debugging Tools |
| `build/toolchain/win/setup_toolchain.py:25` | `SDK_VERSION` 同步改成 `'10.0.26100.0'` | 同上 |

三处都带 `# [bao]` 注释。

---

## 4. 真正的卡点：Windows SDK 10.0.28000.0

编译第一个 TU 就失败：

```
C:\Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\um\fileapi.h(1081,10):
error: unknown type name 'FILE_INFO_BY_HANDLE_CLASS'
```

根因链条（已逐环验证）：

1. chromium 为所有 Windows TU 定义 `-DNTDDI_VERSION=NTDDI_WIN11_BR`
   （`build/config/win/BUILD.gn:308`）
2. `NTDDI_WIN11_BR` 这个常量**在 SDK 10.0.26100.0 的 `sdkddkver.h` 里不存在**
   （26100 里最高是 `NTDDI_WIN11_GE 0x0A000010`）
3. 于是 `#if (NTDDI_VERSION >= NTDDI_LONGHORN)` 展开成 `#if (0 >= 0x06000000)` → 假
4. `minwinbase.h` 跳过 `FILE_INFO_BY_HANDLE_CLASS` 的 typedef
5. `fileapi.h` 用它 → 未定义类型

**所以 SDK 26100 桥不过去。** 这不是"能凑合"的问题：所有 Windows TU 都会撞。

两条路：

| 方案 | 代价 |
|---|---|
| **A. 装 Windows SDK 10.0.28000.0** | 系统级改动，下载数 GB，可能需要重启；之后 `vs_toolchain.py` 的 `SDK_VERSION` 要改回 28000.0 |
| **B. 把 `NTDDI_WIN11_BR` 桥成 `NTDDI_WIN11_GE`** | 1 行改动；但把目标 API 级别降到 SDK 26100 的最高档，156 若用到 post-GE API 会编不过或行为不同 |

**建议 A。** 理由：B 改的是"目标 Windows 版本"，和 `SDK_VERSION` 那种纯路径桥接不是一个性质——
它会影响 `_WIN32_WINNT` 之外的 API 可见性，属于语义改动。

---

## 5. 复现命令（从 sync 到 dry-run）

```powershell
$env:HTTP_PROXY='http://127.0.0.1:7890'; $env:HTTPS_PROXY='http://127.0.0.1:7890'
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'
$env:PATH = "D:\depot_tools;D:\depot_tools\.cipd_bin;$env:PATH"
$cr='D:\electron-build-156\cr'; $src="$cr\src"

# 1) sync
cd $cr
python D:\depot_tools\gclient.py sync --nohooks -j8 --revision src/electron@9ee9e7718172287d068cee397097c2d79a137eec

# 2) 补 CIPD bundle（可选；sync 已从网上下过一遍）
robocopy D:\toolchain-156\cipd-bundle $cr /E /NFL /NDL /NJH /NJS /NP

# 3) 打 electron 的 chromium 补丁
python3 src/electron/script/apply_all_patches.py src/electron/patches/config.json

# 4) 生成版本头
python3 src/build/util/lastchange.py -o build/util/LASTCHANGE
python3 src/build/util/lastchange.py -m GPU_LISTS_VERSION --revision-id-only --header src/gpu/config/gpu_lists_version.h
python3 src/build/util/lastchange.py -m SKIA_COMMIT_HASH -s src/third_party/skia --header src/skia/ext/skia_commit_hash.h
python3 src/build/util/lastchange.py -m DAWN_COMMIT_HASH -s src/third_party/dawn --revision src/gpu/webgpu/DAWN_VERSION --header src/gpu/webgpu/dawn_commit_hash.h

# 5) electron 的 node_modules
cd $src\electron
"$src\third_party\node\win\node.exe" .yarn/releases/yarn-4.18.0.cjs install --immutable

# 6) litert（156 的编译图需要，被 custom_deps 关掉了，要单独补）
cd $src\third_party\litert\src
git clone https://chromium.googlesource.com/external/github.com/google-ai-edge/LiteRT.git .
git -c lfs.fetchexclude='*' checkout -f 4dac1538b76bc20bb7f2ba314bcc89dc57c0ee2b

# 7) gn gen
cd $src
buildtools\win\gn.exe gen out\Testing

# 8) 依赖图完整性
third_party\ninja\ninja.exe -C out\Testing -n electron
```

---

## 6. 下一步

需要你决定：**装 SDK 10.0.28000.0（方案 A）**，还是**降 `NTDDI_WIN11_BR`（方案 B）**。

装的话我需要知道：允许我下载安装 Windows SDK 吗？它改的是系统级组件。
