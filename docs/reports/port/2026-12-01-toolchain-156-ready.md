# 工具链就位：Chromium 156 / Electron v45.3.2

日期：2026-12-01
**状态：四件套全部下载并校验完成，无需改树。**

位置：`D:\toolchain-156`（3.11 GB）

---

## 0. 结论先行

之前两轮报告里说的「clang 24 / rust 24 / cpython3 拿不到，必须改树代偿」——**在代理开着的条件下全部作废**。

- 这三个包**不是 CIPD**，是 **GCS**（`gs://chromium-browser-clang`），`curl` 直连即可。
- 下载完 `sha256` 与 156 的 DEPS 逐字节吻合。
- **156 的树一行都不用改**：clang 版本断言、rust 一致性断言、那 5 个 clang-24-only flag、
  `attribute_docs.rs` —— 全部天然成立。
- s159 那套代偿 args（`rust_sysroot_absolute` / `use_clang_modules=false` /
  `treat_warnings_as_errors=false` / `clang_version` 24→22）**在 156 上一个都不需要**。

---

## 1. 下载清单（全部 sha256 校验通过）

| 包 | 来源 | 大小 | sha256 |
|---|---|---|---|
| gn 510ec799 | **CIPD** `gn/gn/windows-amd64` | 1.3 MB | — |
| clang llvmorg-24-init-7747-g62397f8b-53 | **GCS** `chromium-browser-clang/Win/` | 51,791,080 | `a0264f61…9b8e` ✓ |
| clang-win-runtime-library（同上 subrev -53） | GCS | 2,649,844 | `05f0a2a3…20d7` ✓ |
| rust-toolchain 1edd55dc…-2-llvmorg-24 | GCS | 416,611,108 | `487387d6…5379` ✓ |
| rust-libclang 1edd55dc…-2-llvmorg-24 | GCS | 21,677,148 | `fbe99782…a096` ✓ |
| cpython3 3.11.9.chromium.38 | **CIPD** `infra/3pp/tools/cpython3/windows-amd64` | ~50 MB | — |

**关键分歧**：gn 和 cpython3 是 CIPD（走 `chrome-infra-packages.appspot.com`），
clang 和 rust 是 GCS（走 `storage.googleapis.com`）。需要代理，但**不需要 `e sync`**。

下载命令（实测可用）：

```powershell
$env:HTTP_PROXY='http://127.0.0.1:7890'; $env:HTTPS_PROXY='http://127.0.0.1:7890'
# GCS 大文件必须用 curl（Invoke-WebRequest 在 397 MB 上卡在 0 字节）
curl.exe -L --fail --retry 5 -C - -x http://127.0.0.1:7890 -o <dst> `
  "https://storage.googleapis.com/chromium-browser-clang/Win/<object_name>"
# CIPD
& 'D:\depot_tools\.cipd_client.exe' install gn/gn/windows-amd64 `
  "git_revision:510ec7992c30f172205792f190e96111a896ba8f" -root D:\toolchain-156\cipd\gn
```

---

## 2. 版本核对（这是"无需改树"的证据）

| 检查项 | 156 期望 | 实际下载值 | 结果 |
|---|---|---|---|
| `tools/clang/scripts/update.py` 的 `CLANG_REVISION` + `CLANG_SUB_REVISION` | `llvmorg-24-init-7747-g62397f8b` + `53` | `cr_build_revision` = `llvmorg-24-init-7747-g62397f8b-53` | **吻合** |
| `build/toolchain/toolchain.gni` 的 `clang_version` | `"24"` | `filter_include([cr_build_revision], ["llvmorg-24-*"])` 非空 | **断言通过** |
| `tools/rust/update_rust.py` | `RUST_REVISION=1edd55dc…`、`RUST_SUB_REVISION=2`、`CRUBIT_REVISION=a355b02d…`、`BINDGEN_REVISION=73c69d68…` | `rust-toolchain/VERSION` 三行逐字相同 | **断言通过** |
| `build/rust/std/rules/BUILD.gn` 引用的 `attribute_docs.rs` | 存在 | `rust-toolchain\lib\rustlib\src\rust\library\core\src\attribute_docs.rs` **True** | **无需 `rust_sysroot_absolute`** |
| 5 个 clang-24-only flag 在 `/WX` 下 | 通过 | 实测全部 `exit 0` | **无需摘 flag** |

那 5 个 flag 的实测（clang 24 + `/WX`）：

```
-Wno-stringop-overread                            exit=0
-Wno-unused-but-set-global                        exit=0
-Wno-unsafe-buffer-usage-in-static-sized-array    exit=0
-Wno-unused-template                              exit=0
-Wno-deprecated-builtins                          exit=0
/clang:-fdiagnostics-show-inlining-chain          exit=0
-fno-lifetime-dse                                 exit=0
```

对照：同样 7 条在本地 clang 22 上有 4 条是 `error: unknown ...`（`/WX` 下）。

**推论**：s159 的 args.gn 里那 5 条 `ENV ADAPTATION` 注释，搬到 156 时**一条都不要带**。
特别是 `treat_warnings_as_errors = false` —— 带了就等于自己把 Werror 关掉，白损失质量门禁。

---

## 3. gn 版本：510ec799 = gn **2578**（不是 2616）

上一轮我拿 2616（= 159 的 gn）验证过它能处理 156 的 `c_additional_outputs`。
现在有了 156 官方 pin，**用官方那个**：

```
D:\toolchain-156\cipd\gn\gn.exe --version  →  2578 (510ec7992c30)
```

它同样通过 `c_additional_outputs` 测试（`Done. Made 2 targets from 3 files`，exit 0）。
2616 作为备用（本地已有 `D:\gn-159-2616\gn.exe`）。

---

## 4. 落位：`install.ps1`

`D:\toolchain-156\install.ps1`，四步把工具链装进任意一棵 chromium 156 树：

```powershell
powershell -ExecutionPolicy Bypass -File D:\toolchain-156\install.ps1 -SrcRoot D:\electron-build-156\cr\src
```

落点（**全部是 156 的 DEPS 本来就会放的位置**）：

| 组件 | 目标 |
|---|---|
| gn | `<src>\buildtools\win\gn.exe` |
| clang + runtime | `<src>\third_party\llvm-build\Release+Asserts\` |
| rust + libclang | `<src>\third_party\rust-toolchain\` |
| cpython3 | `<src>\third_party\cpython3\host\` |

**已演练通过**（对假树跑，13 秒，2.65 GB 落地，四个版本号全部打印正确）。

### 4.1 两个写脚本时踩的坑（记录，省下一次）

1. **`Invoke-WebRequest` 拉 397 MB 卡死在 0 字节**（10 分钟无进展）。`curl.exe -C -` 断点续传 885 秒拉完。
2. **`Copy-Item -Recurse` 在 2.4 GB rust 树上报 `Cannot bind argument to parameter 'Path' because it is an empty string`**
   ——误导性极强的错误。真因是**脚本文件含中文注释**，`powershell.exe`（5.1）按 ANSI 读，
   把多字节字符读坏后污染了后续 token。改成**纯 ASCII + UTF-8 BOM** 后正常。
   （复制本身也换成了 `robocopy /E`，7328 个文件、最长路径 163 字符，PS5.1 的 `Copy-Item` 不擅长这个。）

---

## 5. 现在能做什么、还差什么

### 已解锁

- **`gn gen out\Testing`**：156 的 `.gn`（`script_executable = "//third_party/cpython3/host/bin/python3"`）
  **不需要改**，也不需要 `--script-executable`，只要 cpython3 落位。
  （之前的 `--script-executable` 绕法仍然有效，但不再需要。）
- **`release.gn` 的 PGO**：仍需 `build/pgo_profiles/` 下两个文件，走
  `dev-cdn-experimental.electronjs.org`。**但如果先走 `testing.gn` 就完全不需要**（源码已证：`chrome_pgo_phase` 恒 0）。

### 还差的

| 项 | 状态 |
|---|---|
| chromium 156 源码 checkout | **未做**。`D:\git_cache` 149 镜像 25.05 GB，156/159/142 commit 都在，`gclient sync` 可本地出树 |
| node v24.22.2 / nan / squirrel.mac / Mantle / ReactiveObjC | 镜像都有。**Sparkle 没有**（mac 专用，win 可跳） |
| yarn 依赖 | Berry cache 1431 zip；v45 lock 命中率未核 |
| VS 2022 + Win SDK | 已有（142 能编） |
| ninja 1.12.1 | 已有（三版 pin 相同） |

**下一步最短路径**：`gclient sync` 出一棵 156 树（几十 GB，需批准）→ `install.ps1` →
`gn gen out\Testing`。这三步走通就说明"能建"，与补丁面无关。

---

## 6. 复跑验证

```powershell
D:\toolchain-156\cipd\gn\gn.exe --version                                  # 2578 (510ec7992c30)
D:\toolchain-156\llvm-build\Release+Asserts\bin\clang-cl.exe --version     # clang 24.0.0git
D:\toolchain-156\rust-toolchain\bin\rustc.exe --version                    # 1.100.0-nightly (1edd55dcf ... -2-llvmorg-24-...)
D:\toolchain-156\cipd\cpython3\bin\python3.exe --version                   # Python 3.11.9
Get-Content D:\toolchain-156\llvm-build\Release+Asserts\cr_build_revision  # llvmorg-24-init-7747-g62397f8b-53
```
