# Chromium 156 / Electron v45.3.2：离线可建性盘查

日期：2026-12-01
问题：**不开代理，能不能把 156 的树建起来？** 按依赖类型逐个核。

方法：用 `gclient_eval` 解析 156 的 `DEPS`（`156.0.8078.100`），
按 `dep_type` 分类，再用 Windows/x64 的默认 gclient 变量求值每个 `condition`。
生产树未改动。代理已清空（`git config --global` 无 proxy 项）。

---

## 0. 三句话

1. **435 个 DEPS 条目**：git 124（真带 url 的）/ CIPD 131 / GCS 31。按 Windows 条件过滤后，
   **CIPD 只要 32 个、GCS 只要 24 个**（其余是 android/chromeos/fuchsia/linux/mac 专用）。
2. **git 124 个里的 118 个 pin 在本地 `git_cache` 100% 命中**（逐条 `cat-file -e` 验过），
   缺 6 个，其中 **5 个在 156 的 gn/gni 里引用次数为 0**，只有 `litert` 真进编译图。
3. **`gn gen` 阶段不需要任何缺的东西**：gn 不校验 `sources`/`include_dirs` 里的文件是否存在（已实测），
   `litert` 相关的 4 个 gn 文件里 `read_file` / `exec_script` / `action` 全为 0。

**但有一条硬约束**：`custom_deps: None` **只能禁 git 依赖，禁不掉 CIPD**
（`gclient.py:4291` 给 `CipdDependency` 传的就是 `custom_deps=None`）。
所以 `gclient sync` 建树**必须开代理**（哪怕只为那 32 个 CIPD）。
完全离线的路只有 worktree 那条（§6.1），代价是子仓版本要对齐。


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

## 5. 结论：分四个阶段看

| 阶段 | 需要代理吗 | 依据 |
|---|---|---|
| **① 建树（`git` 部分）** | **不需要** | 118/118 pin 在 `git_cache` 命中；`cache_dir` 让 gclient 跳过 fetch |
| **② 建树（`CIPD` 部分）** | **需要** | `custom_deps` 管不了 CIPD（`gclient.py:4291` 传 `custom_deps=None`），32 个包会去连 appspot |
| **③ `gn gen`** | **不需要** | gn 不校验源文件存在（实测）；litert 相关 gn 无 read_file/exec_script/action |
| **④ `ninja` 编译** | **只为一个仓库需要** | `third_party/litert/src`（几十 MB），其余 5 个缺的依赖不在编译图里 |

所以准确的说法不是"建树零代理"，而是：

> **git 那半段能零代理，CIPD 那半段不能。**

除非走 worktree 路线（§6.1）完全绕开 gclient。


---

## 6. 我建议的做法

**方案：`gclient sync` 只跑一次、开着代理跑，之后所有迭代都不再需要网络。**

理由：CIPD 那 32 个绕不过去（`custom_deps` 对 CIPD 无效），而硬要绕就得走 worktree 路线，
那要自己对齐 124 个子仓版本——s159 已经在这上面出过错（三个子仓 HEAD 与 pin 不符）。
用一次代理换一个版本全对的树，是更划算的交易。

已备好的配置（`D:\electron-build-156\cr\.gclient`，已用 `gclient root` 验证可解析，
对照写坏的配置会报 syntax error）：

```python
solutions = [{
    "name": "src/electron",
    "url":  "https://github.com/electron/electron",
    "deps_file": "DEPS",
    "managed": False,
    "custom_deps": {
        # 5 个缺镜像且 gn/gni 引用 0 次的 git 依赖
        "src/third_party/nlohmann_json/src": None,
        "src/third_party/sframe/src":        None,
        "src/third_party/disarm/src":        None,
        "src/third_party/fadec/src":         None,
        "src/third_party/ds_store/src":      None,
        # litert：gn gen 不需要、编译需要，先关掉换取建树通过，编译前单独补
        "src/third_party/litert/src":        None,
    },
    "custom_vars": {},
}]
cache_dir = 'D:\\git_cache'      # ← 让 git 侧走本地镜像，不联网
```

跑的时候（**这一条要你批准，因为要几十 GB 和几小时**）：

```powershell
$env:HTTP_PROXY='http://127.0.0.1:7890'; $env:HTTPS_PROXY='http://127.0.0.1:7890'
cd D:\electron-build-156\cr
python D:\depot_tools\gclient.py sync --nohooks -j8 --revision src/electron@v45.3.2
```

`--nohooks` 可以砍掉 hooks 阶段（pyyaml/node npm 等），我们要的东西已经手工就位。
`--revision src/electron@v45.3.2` 让 electron 落在 v45.3.2，它的 DEPS 会把 chromium 拉到
`156.0.8078.100`（已在 `electron/DEPS` 的 `chromium_version` 里确认）。

**风险点（诚实说，且这是一条硬约束）**：`gclient sync` 会先处理 CIPD 再处理 git，CIPD 那 32 个在无代理下会逐个超时。
不是"卡死"，是"很慢 + 报错"。

**而且 `custom_deps` 管不了 CIPD。** 源码为证（`gclient.py:4286-4299`）：

```python
class CipdDependency(Dependency):
    def __init__(self, ...):
        ...
        super(CipdDependency, self).__init__(
            parent=parent,
            name=name + ":" + package,
            url=url,
            managed=None,
            custom_deps=None,      # ← CIPD 依赖构造时把 custom_deps 置 None
            ...
```

对比 `DependencySettings.get_custom_deps()` 的注释：

```python
# None is a valid return value to disable a dependency.
return self.custom_deps.get(name, url)
```

⇒ **`custom_deps: None` 只能禁掉 git 依赖，禁不掉 CIPD。**
（我第一版报告写"建议在 custom_deps 里把无关 CIPD 置 None"，那是错的。）

**所以 `gclient sync` 建树必须开代理**（哪怕只为 CIPD 那一小段）。

### 6.1 那有没有完全离线的建树路？有——worktree 路线

这是 `D:\s159` 已经用过的方法，不用 gclient：

```powershell
# 1) 从 142 主仓直接 worktree 出 156（156 的 commit 已在仓内，实测 cat-file -e = True）
git -C D:\electron-build-142\cr\src worktree add D:\s156 156.0.8078.100

# 2) 124 个 git 子仓逐个从 git_cache 镜像检出到 156 的 pin
#    118 个可用（实测 118/118 命中），5 个缺的跳过（不在 gn 图里），litert 编译前再补

# 3) CIPD/GCS 产物从 142 树 + D:\toolchain-156 拷（gn/ninja/cpython3/clang/rust 都已有）

# 4) electron v45.3.2 放进 src\electron，跑 e patch / git am 打 chromium 补丁

# 5) gn gen out\Testing
```

代价与 s159 相同：**子仓版本要靠脚本逐个对齐**，漏一个就版本混搭。
s159 就是这个坑的实例——它的 `v8`/`skia`/`angle` 三个 HEAD 与 159 的 DEPS pin **不匹配**
（`v8=f96ec3d` vs pin `7e4a671`）。这个错误在编译期不会报，只在运行时表现异常。

**折中建议**：`gclient sync` 只跑一次（开代理），把 CIPD 和 git 一次性弄对；
之后所有迭代都在那棵树上做，不再需要代理。


---

## 7. 复跑

```powershell
$env:TEMP\depscheck\p12.py   # 分类 435 个条目
$env:TEMP\depscheck\p13.py   # 按 Windows 变量求值 condition
$env:TEMP\depscheck\p6.py    # 逐个 cat-file 校验 118 个 git pin
```
