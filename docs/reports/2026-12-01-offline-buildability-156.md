# Chromium 156 / Electron v45.3.2：离线可建性盘查

日期：2026-12-01
问题：**不开代理，能不能把 156 的树建起来？** 按依赖类型逐个核。

方法：用 `gclient_eval` 解析 156 的 `DEPS`（`156.0.8078.100`），
按 `dep_type` 分类，再用 Windows/x64 的默认 gclient 变量求值每个 `condition`。
生产树未改动。代理已清空（`git config --global` 无 proxy 项）。

---

## 0. 三句话

1. **435 个 DEPS 条目**：git 273 / CIPD 131 / GCS 31。按 Windows 条件过滤后，
   **CIPD 只要 32 个、GCS 只要 24 个**（其余是 android/chromeos/fuchsia/linux/mac 专用）。
2. **git 124 个真依赖（有 `url` 的）：118 个的 pin 在本地 `git_cache` 里 100% 命中**（逐条 `cat-file -e` 验过），
   缺 6 个，其中 **5 个在 156 的 gn/gni 里引用次数为 0**，只有 `litert` 真进编译图。
3. **`gn gen` 阶段不需要任何被缺的东西**：gn 不校验 `sources`/`include_dirs` 里的文件是否存在（已实测），
   `litert` 相关的 4 个 gn 文件里 `read_file` / `exec_script` / `action` 全为 0。
   ⇒ **建树 + `gn gen` 可以零代理完成**，网络只在 `ninja` 真编译时才可能被 litert 绊到。

---

## 1. git 依赖：124 个，118 个离线命中

用 `gclient_eval` 解析后，`deps` 里带 `url` 的是 **124 个**（不是 149——149 是文本里 `'url':` 的行数，
含重复和 vars 段）。host 分布：

| host | 数量 |
|---|---|
| chromium.googlesource.com | 115 |
| skia.googlesource.com | 2 |
| quiche / dawn / boringssl / aomedia / pdfium / swiftshader / webrtc | 各 1 |

用 `git_cache.Mirror.UrlToCacheDir()` 把每个 URL 映射成镜像目录名，检查 `D:\git_cache`：

```
total git deps          : 124
mirror dir present      : 118
mirror dir MISSING      :   6
```

对这 118 个逐个 `git --git-dir=<mirror> cat-file -e <rev>^{commit}`：

```
checked  : 118
rev FOUND: 118
rev MISSING: 0
```

**118/118，零缺失。** 这是"离线能建"最强的一条证据。

### 缺的 6 个

| 依赖 | 在 156 的 gn/gni 里被引用 | 全仓引用 | 判断 |
|---|---|---|---|
| `nlohmann_json` | **0** | 9（`.gitmodules` / `DEPS` / `OWNERS` / mediapipe WORKSPACE） | **不影响构建** |
| `sframe` | **0** | 40（同上 + riscv64 sysroot 包清单） | **不影响** |
| `disarm` | **0** | 63（同上 + `base/threading/watchdog.h` 注释） | **不影响** |
| `fadec` | **0** | 14（同上 + memory-infra 文档） | **不影响** |
| `ds_store` | **0** | 6（同上 + mac 安装脚本） | **不影响** |
| **`litert`** | **3** | 26 | **唯一真进编译图** |

`litert` 的三处：`third_party/litert/BUILD.gn`、`services/webnn/BUILD.gn`、`third_party/tflite/BUILD.gn`。
`webnn_use_litert` 在 Windows 默认 **true**，`content/browser/BUILD.gn:311` 直接 dep `//services/webnn:webnn_service`。

**注意（grep 陷阱）**：`git grep -e "third_party/$n" -- "*.gn"` 对顶层的
`third_party/litert/BUILD.gn` **不命中**，要写成 `":(glob)**/*.gn"`。我第一遍就是这么漏的。

---

## 2. gn gen 到底需不需要 litert 落地（已实测）

`third_party/litert/BUILD.gn` 里只有两处提到那个目录，都是 include 路径：

```
L69:  "$root_gen_dir/third_party/litert/src"
L101: "$root_gen_dir/third_party/litert/src"
```

而 `flatbuffer()` 模板用 `sources = [ "src/tflite/converter/schema/schema.fbs" ]` 这种相对路径。
4 个相关 gn 文件的生成期行为统计：

| 文件 | read_file | exec_script | action |
|---|---|---|---|
| `third_party/litert/BUILD.gn` | 0 | 0 | 0 |
| `services/webnn/BUILD.gn` | 0 | 0 | 0 |
| `third_party/tflite/BUILD.gn` | 0 | 0 | 0 |
| `third_party/litert/features.gni` | 0 | 0 | 0 |

**实测 gn 对不存在的 sources 是否报错**（最小树，gn 2578）：

```gn
source_set("t") { sources = [ "does_not_exist.cc" ] }
```
```
Done. Made 1 targets from 3 files in 11ms     exit 0
```

⇒ **`gn gen` 不校验源文件存在性。** 所以 `litert/src` 缺失**不会**卡住 `gn gen`。

推论：**建树 + `gn gen` 全程零代理**。`litert` 只在 `ninja` 编译
`services/webnn:webnn_service` 时才需要，那时再单独挂代理拉一次（几十 MB 级）即可。

---

## 3. CIPD：131 个条目，Windows 只要 32 个

按 Windows/x64 求值 `condition` 后：

| | 数量 |
|---|---|
| 需要拉 | **32** |
| 跳过（android/chromeos/fuchsia/ios/linux/mac） | 99 |

32 个里，**已经本地具备的**：

| 条目 | 142 树上 | 备注 |
|---|---|---|
| `buildtools/win` | ✅ 2.3 MB | 已有 |
| `third_party/ninja` | ✅ 0.6 MB | 已有 |
| `third_party/cpython3/host` | ❌ | **但我们已从 CIPD 装好**（`D:\toolchain-156\cipd\cpython3`） |
| `third_party/lzma_sdk/bin/win64` | ✅ 3.9 MB | 已有 |
| `third_party/wtl` | ✅ 1.4 MB | 已有 |

**要从 CIPD 拉的（本机没有，需代理）**：

| 条目 | 包 | 用途 |
|---|---|---|
| `third_party/siso/cipd` | `build/siso/win-amd64` | 默认 `use_siso=false`，**不用** |
| `tools/luci-go` | `infra/tools/luci/*` | 测试工具，构建不需要 |
| `tools/resultdb` | `infra/tools/result_adapter` | 测试工具 |
| `tools/skia_goldctl/win` | `skia/tools/goldctl` | 图像对比，测试才用 |
| `third_party/webview2` | `chromium/third_party/webview2` | Electron 不用 WebView2 |
| `third_party/updater/*`（10 个） | `chromium/third_party/updater/*` | Chrome 更新器，Electron 不用 |
| `third_party/enterprise_companion/*`（2 个） | 同理 | Electron 不用 |
| `third_party/screen-ai/*`（2 个） | 同理 | Electron 不用 |
| `third_party/apache-windows-arm64` | `infra/3pp/tools/httpd-php` | 测试服务器 |
| `third_party/typescript/windows-amd64` | — | 仅 devtools 前端，构建不需要 |
| `components/variations/test_data/cipd` | — | 测试数据 |

**判断：这 32 个里，真正影响 Electron 构建的实际上只有 `class=构建工具` 的那几个，
而其中 `buildtools/win`、`ninja`、`lzma_sdk`、`wtl`、`cpython3` 我们都已经有了。**
其余全是 Chrome 专属组件和测试工具。

⚠ 但 `gclient sync` 不会替你判断"Electron 要不要"——它按 `condition` 拉。
所以**真要跑 `gclient sync`，这 32 个 CIPD 会全部被尝试拉取，需要代理**（或 `--nohooks` + 手动跳过）。

---

## 4. GCS：31 个，Windows 只要 24 个

| 条目 | 关键性 | 本地 |
|---|---|---|
| `third_party/llvm-build/Release+Asserts`（24 objects） | **必需** | ✅ **已下载并校验**（`D:\toolchain-156`） |
| `third_party/rust-toolchain`（4 objects） | **必需** | ✅ **已下载并校验** |
| `third_party/llvm-libclang` | 必需 | ✅ 已下载（含在 rust-libclang） |
| `third_party/node/win` | 必需 | ✅ 142 树已有 76.8 MB |
| `third_party/node/node_modules` | 必需 | ✅ 142 树已有 56.3 MB |
| `buildtools/win-format` | 可选 | ✅ 142 树已有 |
| `js_code_coverage/node_modules` | 测试 | 无 |
| `third_party/chromium-bidi/node_modules` | 测试 | 无 |
| `blink/.../perftest_data`、`tools/perf/...`、`opus/tests/resources`、`base/tracing/test/data`、`subresource-filter-ruleset/data`、`test_fonts` | 测试数据 | 无 |
| Linux sysroot × 10 | Linux 专用 | 跳过（condition 里 `checkout_linux`） |

**GCS 直连可用**（实测 `storage.googleapis.com` 无代理 HTTP 200，8.4 秒），
而且工具链那三个大件**已经下载好了**。

---

## 5. 结论：分三个阶段看

| 阶段 | 需要代理吗 | 依据 |
|---|---|---|
| **① 建树（`git` 部分）** | **不需要** | 118/118 pin 在 `git_cache` 命中；`cache_dir` 让 gclient 跳过 fetch |
| **② `gn gen`** | **不需要** | gn 不校验源文件存在（实测）；litert 相关 gn 无 read_file/exec_script/action |
| **③ `ninja` 编译** | **只为一个仓库需要** | `third_party/litert/src`（几十 MB），其余 5 个缺的依赖不在编译图里 |

其余两个可能被绊的点，都可以规避：

- **CIPD 那 32 个**：`gclient sync` 会去拉。但真正构建必需的（gn/ninja/cpython3/clang/rust）**我们已有**。
  用 `--nohooks` 或在 `custom_deps` 里把无关项置空可以跳过。**若要让它全拉，需要代理。**
- **GCS 那 24 个**：直连可用，且大件已就位。

---

## 6. 我建议的做法

**方案：先建树并 `gn gen`，全程零代理；`ninja` 之前再决定要不要为 litert 开一次代理。**

具体：

```powershell
# 建 .gclient，把 cache_dir 指向本地镜像
# 然后：
gclient sync --nohooks -j8
# 若 CIPD 那 32 个卡住（它们会走 chrome-infra-packages.appspot.com，无代理不通）：
#   用 custom_deps 把无关项置 None，或用 --nohooks 后手工装必需项
```

**风险点（诚实说）**：`gclient sync` 会先处理 CIPD 再处理 git，CIPD 那 32 个在无代理下会逐个超时。
不是"卡死"，是"很慢 + 报错"。所以更稳的做法是**在 `.gclient` 的 `custom_deps` 里
把 32 个里不需要的显式置 `None`**，只留必要的（而必要的我们已经有了，可以全置 `None`）。

---

## 7. 复跑

```powershell
$env:TEMP\depscheck\p12.py   # 分类 435 个条目
$env:TEMP\depscheck\p13.py   # 按 Windows 变量求值 condition
$env:TEMP\depscheck\p6.py    # 逐个 cat-file 校验 118 个 git pin
```
