# Linux 构建指南（对齐 Windows 已落地的 v45 场景）

最后更新：2026-12-01
定位：**把 Windows 上已经跑通的 Chromium 156 / Electron v45.3.2 场景，在 Linux 上复现。**

Windows 侧现状见 [`2026-12-01-sdk-28000-installed.md`](2026-12-01-sdk-28000-installed.md)。
本文件是它的 Linux 对照，不是独立教程。

> 说明：本文里 Windows 侧的命令都是**实测跑通**的；
> Linux 侧的命令依据树内的脚本与文档写成（`build/install-build-deps.py`、
> `docs/linux/build_instructions.md`、`electron/docs/development/build-instructions-linux.md`），
> **尚未在 Linux 上实机验证**。每节标注了「依据」。

---

## 0. 一句话

Linux 比 Windows **少一大截工具链博弈**（没有 VS 版本、没有 Windows SDK 版本、
没有 `dbghelp`、没有 `rc.exe` 要从 GCS 补），
但**建树后的 4 类补丁工作一模一样要重来**，而且我们的产品特性一个都不跟着过去。

---

## 1. 前置：必须是 Linux 主机

Chromium 不支持从 Windows 交叉编译到 Linux。三条路：

| 方式 | 说明 | 建议 |
|---|---|---|
| **原生 Linux** | 最稳、最快 | 首选 |
| **WSL2** | 可用；注意仓库要放 Linux 文件系统（`~/`），不要放 `/mnt/d/`（大小写与 inode 性能都吃亏） | 备选 |
| **容器** | Electron 官方镜像在 [`electron/build-images`](https://github.com/electron/build-images) | CI 用 |

**不能**在 Windows 上拉一棵 Linux 树然后编——那是无效功。

---

## 2. 硬件与磁盘

依据：`docs/linux/build_instructions.md`（树内）

```
x86-64，至少 8GB RAM（强烈建议 >16GB）
至少 100GB 空闲磁盘；构建本身占 50–80GB
8GB RAM 配 ≥32GB swap；16GB RAM 配 ≥16GB swap
```

对照 Windows：我们那棵树 `src` 23.21 GB + `out\Testing` 目前 2.82 GB（还没跑完）。
Linux 带 debug info 的 `out/` 会更大，**按 150GB 预留**比较稳。

---

## 3. 系统依赖

依据：`build/install-build-deps.py`（树内）

```sh
cd src
sudo ./build/install-build-deps.sh --no-prompt
```

`install-build-deps.sh` 只是个壳，实际调 `install-build-deps.py`。

**支持的发行版**（脚本第 193-215 行硬编码）：

| 发行版 | 代号 | 状态 |
|---|---|---|
| Ubuntu 20.04 LTS | focal | EoS 2025-04（已过期） |
| Ubuntu 22.04 LTS | jammy | EoS 2027-06 |
| **Ubuntu 24.04 LTS** | **noble** | **EoS 2029-06（推荐）** |
| Ubuntu 26.04 LTS | resolute | EoS 2031-05 |
| Debian 11 (bullseye) 或更新 | — | — |

**可用开关**：

```
--syms / --no-syms              是否装调试符号
--lib32                         32 位库（编 32 位目标才要）
--android / --no-android        Android 相关
--arm / --no-arm                ARM 交叉（Electron 编 arm 目标要）
--chromeos-fonts / --no-chromeos-fonts
--nacl / --no-nacl
--backwards-compatible / --no-backwards-compatible
--no-prompt                     全部自动 yes
--quick-check                   只检查不装
--unsupported                   跳过发行版检查
```

编 x64 Electron：`--no-prompt` 就够。要编 arm 再加 `--arm`。

**Electron 额外依赖**：Chromium 的脚本不够，还要看
[`electron/build-images/tools/install-deps.sh`](https://github.com/electron/build-images/blob/main/tools/install-deps.sh)。
树内 `electron/docs/development/build-instructions-linux.md` 明确这么写。

**已知坑**（树内文档原文）：预编译 clang 在某些发行版上要找 `libtinfo.so.5`

```sh
sudo ln -s /usr/lib/libncurses.so.5 /usr/lib/libtinfo.so.5
```

---

## 4. 宿主 `python3`

第一次 `gclient sync` 之前，宿主要有一个可用的 `python3`。
原因：156 的 `.gn` 里 `script_executable` 指向
`//third_party/cpython3/host/bin/python3`，而那本身是 CIPD 包——
**先用宿主 python3 把树拉下来，之后才用树内的**。

Windows 上对应物是 `D:\depot_tools\.cipd_bin` 进 PATH。

---

## 5. 拉树（`.gclient` 模板）

Windows 上已验证可用的配置，Linux 上把路径换掉即可：

```python
solutions = [
  {
    "name"        : "src/electron",
    "url"         : "https://github.com/electron/electron",
    "deps_file"   : "DEPS",
    "managed"     : False,
    "custom_deps" : {
      # 这 5 个在 Windows 侧的 git_cache 里没有镜像，且 gn/gni 引用次数为 0，
      # 不在 156 的编译图里。Linux 上如果镜像齐全，可以全部删掉。
      "src/third_party/nlohmann_json/src" : None,
      "src/third_party/sframe/src"        : None,
      "src/third_party/disarm/src"        : None,
      "src/third_party/fadec/src"         : None,
      "src/third_party/ds_store/src"      : None,
      # litert：gn gen 不需要、编译需要。先关掉换建树通过，编译前单独补（见 §9）。
      "src/third_party/litert/src"        : None,
    },
    "custom_vars": {
      # 用完整 SHA 而不是 tag，能让 gclient 命中本地镜像、跳过 fetch
      "chromium_version": "46876a0c2df3492ed67a8846950ba6d37170b58c",
    },
  },
]
# Linux：指向本地 bare 镜像目录；没有镜像就删掉这一行走网络
cache_dir = '/mnt/git_cache'
```

**关键 pin**（与 Windows 完全一致）：

| 项 | 值 |
|---|---|
| chromium | `46876a0c2df3492ed67a8846950ba6d37170b58c` = `156.0.8078.100` |
| electron | `9ee9e7718172287d068cee397097c2d79a137eec` = `v45.3.2` |

```sh
cd <gclient 根目录>
gclient sync --nohooks -j8 --revision src/electron@9ee9e7718172287d068cee397097c2d79a137eec
```

---

## 6. `--nohooks` 省不掉的那些（Windows 血泪，Linux 同样中招）

`--nohooks` 让 sync 快很多，但**这五类东西必须手工补**，否则会在编译阶段以
「文件找不到」的形式炸出来，而且错误信息往往指向脚本内部（`subprocess.Popen` 之类），
不容易一眼看出是缺文件。

### 6.1 版本头（4 个）

```sh
cd <gclient 根目录>
python3 src/build/util/lastchange.py -o build/util/LASTCHANGE
python3 src/build/util/lastchange.py -m GPU_LISTS_VERSION --revision-id-only \
    --header src/gpu/config/gpu_lists_version.h
python3 src/build/util/lastchange.py -m SKIA_COMMIT_HASH -s src/third_party/skia \
    --header src/skia/ext/skia_commit_hash.h
python3 src/build/util/lastchange.py -m DAWN_COMMIT_HASH -s src/third_party/dawn \
    --revision src/gpu/webgpu/DAWN_VERSION --header src/gpu/webgpu/dawn_commit_hash.h
```

缺失症状：
- `build/util/LASTCHANGE.committime` 缺失 → `compute_build_timestamp.py` 抛 `FileNotFoundError`
- `gpu/webgpu/DAWN_VERSION` 缺失 → ninja 报 `missing and no known rule to make it`

### 6.2 GCS 下载的二进制

Windows 上是一共只有 2 个 hook：

| hook | 产物 | 构建是否需要 |
|---|---|---|
| `rc_win` | `build/toolchain/win/rc/win/rc.exe` | **需要**（Windows 专有，Linux 无此项） |
| `apache_win32` | `third_party/apache-win32` | 不需要（测试当 web server） |

**Linux 上 `rc` 不是问题**（无此路径）。但要留意 Linux 自己那批 GCS 依赖：

```sh
# 想看还会拉什么，把 DEPS 里 download_from_google_storage 的 hook 过一遍条件
```

排查方法（Windows 上用的，Linux 通用）：扫 DEPS 里所有
`download_from_google_storage` 的 hook，按 `host_os` 求值条件，逐个检查产物是否落地。

⚠ **不要**用「`*.sha1` 对应的文件不存在」去扫——grit 的产出（`IDS_*.png`）也有 `.sha1`，
Windows 上这一扫误报 29,545 个。

### 6.3 electron 的 chromium 补丁

```sh
cd <gclient 根目录>
python3 src/electron/script/apply_all_patches.py src/electron/patches/config.json
```

**顺序铁律**：必须在 `sync` 之后、跑别的生成脚本之前。
如果事后跑 `gclient runhooks` 想补全，它会在 `apply_all_patches` 上失败
（补丁已应用，重复应用必然冲突），然后把后面的 hook 全跳过。

补丁构成（v45.3.2，17 组）：

| 仓 | patch 数 |
|---|---|
| chromium | 238 |
| node | 58 |
| v8 | 32 |
| nan | 11 |
| angle | 9 |
| skia / dawn | 各 5 |
| ffmpeg | 4 |
| pdfium | 3 |
| boringssl / squirrel.mac / ReactiveObjC | 各 2 |
| webrtc / sqlite / libaddressinput / minigbm | 各 1 |

**验证方法**（比看日志可靠）：对每个受补丁的仓
`git rev-list --count HEAD --not --remotes`，应等于该目录的 `*.patch` 数。

### 6.4 electron 的 node_modules

```sh
cd src/electron
../third_party/node/win/node.exe .yarn/releases/yarn-4.18.0.cjs install --immutable   # Windows
node .yarn/releases/yarn-4.18.0.cjs install --immutable                                # Linux 用 host/node
```

Windows 上实测：223 包 / 326 MiB / 2 分 14 秒。

缺失症状：ninja 报
`../../electron/node_modules/@primer/octicons/build/build.css, needed by ..., missing and no known rule to make it`。

### 6.5 litert（若 §5 里把它设成 `None`）

```sh
cd src/third_party/litert/src
git clone https://chromium.googlesource.com/external/github.com/google-ai-edge/LiteRT.git .
git -c lfs.fetchexclude='*' checkout -f 4dac1538b76bc20bb7f2ba314bcc89dc57c0ee2b
```

`-c lfs.fetchexclude='*'` 很重要：LiteRT 有 LFS 对象（android 的 prebuilt `.so`），
拉 LFS 会 405 失败。Linux 上这些 prebuilt 仍然不需要。

缺失症状：ninja 报
`third_party/litert/src/litert/build_common/config/build_config_gpu.h, missing and no known rule`。

---

## 7. `gn gen`（Linux args）

Electron 的 args 预设是跨平台共用的（`electron/build/args/`）：
`all.gn` / `release.gn` / `testing.gn` / `native_tests.gn` / `ffmpeg.gn` / `pgo-*.gn`。

`testing.gn` 内容：

```gn
import("//electron/build/args/all.gn")
is_debug = false
is_component_build = false
is_component_ffmpeg = true
is_official_build = false
dcheck_always_on = true
symbol_level = 1
```

Linux 的 `args.gn`：

```gn
import("//electron/build/args/testing.gn")

# 和 Windows 一样，仅用于验证能建
symbol_level = 1
# cc_wrapper = "sccache"          # 可选；装了 sccache 再开
```

```sh
cd src
gn gen out/Testing
```

**Windows 上的对照**（这些 Linux 全都不需要）：

```powershell
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'
$env:vs2022_install='C:\BuildTools'
buildtools\win\gn.exe gen out\Testing
```

Linux 上 `gn` 由 CIPD 依赖 `src/buildtools/linux64` 提供，落在 `buildtools/linux64/gn`（Windows 侧对应 `src/buildtools/win` → `buildtools\win\gn.exe`，已实测）。

---

## 8. 编译

```sh
ninja -C out/Testing electron
```

Windows 上完整图是 **44,437 边**（`ninja -n electron` 的数），第二次跑 36,849 边。
实测速率约 2.3–3.1 边/秒，**预计 4–5 小时**（16 并发，含 sccache）。

Linux 边数会不同（少 Windows 专有目标，多 Linux 专有目标），量级接近。

---

## 9. 验证清单

建树阶段：

```sh
[ -d src/.git ]                         && echo "chromium ok"
[ -d src/electron ]                     && echo "electron ok"
git -C src/third_party/litert/src log -1 --format=%H   # 应是 4dac1538...
```

补丁阶段（应逐仓相等）：

```sh
git -C src          rev-list --count HEAD --not --remotes   # 238
git -C src/v8       rev-list --count HEAD --not --remotes   # 32
git -C src/third_party/electron_node rev-list --count HEAD --not --remotes  # 58
```

工具链阶段（应与 156 的 pin 一致）：

```sh
gn --version                                   # 2578
ninja --version                                # 1.12.1
third_party/llvm-build/Release+Asserts/bin/clang --version | head -1
cat third_party/llvm-build/Release+Asserts/cr_build_revision
# 期望 llvmorg-24-init-7747-g62397f8b-53
third_party/rust-toolchain/bin/rustc --version
# 期望 rustc 1.100.0-nightly (1edd55dcf ... -2-llvmorg-24-init-7747-g62397f8b chromium)
```

依赖图完整性（**编译前就能跑，最省时间**）：

```sh
ninja -C out/Testing -n electron
```

Windows 上这一条通过后才开始真编，末行是 `LINK electron.exe`。

---

## 10. Windows ↔ Linux 对照表

| 事项 | Windows | Linux |
|---|---|---|
| 树路径 | `D:\electron-build-156\cr` | 任意，建议 `~/v45` |
| 编译器 | clang 24（DEPS/GCS） | 同，Linux 版 |
| rust | 1.100.0-nightly（DEPS/GCS） | 同 |
| gn | CIPD `gn/gn/windows-amd64` @2578 | CIPD Linux 版 @2578 |
| ninja | CIPD @1.12.1 | 同 |
| cpython3 | CIPD `infra/3pp/tools/cpython3/windows-amd64` | Linux 版 |
| **Visual Studio** | **VS 2026 18 / `C:\BuildTools`，要 `vs2022_install`** | **无** |
| **Windows SDK** | **10.0.28000.0，要提权装** | **无**（sysroot 由 DEPS 版本化） |
| sysroot | 无 | `build/linux/debian_bullseye_amd64-sysroot`（GCS，bucket `chrome-linux-sysroot`） |
| `dbghelp.dll` / Debugging Tools | 需要（156 里是必需） | 无 |
| `rc.exe` | 从 GCS 补（`chromium-browser-clang/rc`） | 无此路径 |
| `NTDDI_WIN11_BR` 之类宏 | 存在版本陷阱 | 无 |
| 输出 | `out\Testing\electron.exe` | `out/Testing/electron` |
| 额外 PATH | `D:\depot_tools;D:\depot_tools\.cipd_bin` | `depot_tools` 即可 |

**结论：Linux 侧省掉的是表格里加粗的四行，正好是我们这两天耗时最多的部分。**

---

## 11. 不跟着过去的（重要）

这些是我们产品的 Windows 专属工作，Linux 从零开始：

| 项 | 规模 | 说明 |
|---|---|---|
| **PPAPI 复兴** | 142 树上 1,471 个文件、195 个提交 | `content/renderer/pepper` 等整块恢复 |
| **DevTools 白边内核补丁** | 小 | 与 DWM / WCO 相关 |
| `frame:false` + `thickFrame` 行为 | — | Windows 窗口管理 |
| Flash 运行时集成 | — | 我们的 PPAPI 移植只针对 Windows |

**所以 Linux 编出来是原版 Electron v45.3.2，不是我们的产品。**

它的合理用途只有两个：
1. 验证那 238 个 electron 补丁是否平台中立，顺手得到一个干净 CI 基线
2. 将来真要做 Linux 版时的起点

如果目的是「绕开 Windows 工具链的麻烦」——Linux 确实更快落地，但那意味着一份全新的平台工作量。

---

## 12. 已知风险与未验证项

| 项 | 状态 |
|---|---|
| `install-build-deps.sh` 在 noble 上实际跑通 | **未验证**（依据脚本内的发行版白名单） |
| Electron 额外依赖清单 | **未验证**（依据官方 `build-images/tools/install-deps.sh`） |
| Linux 边数与耗时 | **未验证** |
| Linux 上是否也有「`--nohooks` 漏文件」的坑 | **高度可能有**：§6.1 / 6.3 / 6.4 / 6.5 与平台无关 |
| `custom_deps` 那 5 个 git 依赖在 Linux 上删掉后是否会重新引入问题 | **未验证**（Windows 上它们不在 gn 图里） |
| litert 的 LFS 405 在 Linux 上是否同样 | **未验证**（应同样，因为是服务端行为） |

---

## 13. 附：Windows 侧完整复现命令（参照物）

```powershell
$env:HTTP_PROXY='http://127.0.0.1:7890'; $env:HTTPS_PROXY='http://127.0.0.1:7890'
$env:DEPOT_TOOLS_WIN_TOOLCHAIN='0'; $env:vs2022_install='C:\BuildTools'
$env:PATH = "D:\depot_tools;D:\depot_tools\.cipd_bin;$env:PATH"
$cr='D:\electron-build-156\cr'; $src="$cr\src"

cd $cr
python D:\depot_tools\gclient.py sync --nohooks -j8 --revision src/electron@9ee9e7718172287d068cee397097c2d79a137eec
python3 src/electron/script/apply_all_patches.py src/electron/patches/config.json
python3 src/build/util/lastchange.py -o build/util/LASTCHANGE
# ... §6.1 其余三个
cd $src\electron
"$src\third_party\node\win\node.exe" .yarn/releases/yarn-4.18.0.cjs install --immutable
# ... §6.5 litert
cd $src
buildtools\win\gn.exe gen out\Testing
third_party\ninja\ninja.exe -C out\Testing -j16 electron
```
