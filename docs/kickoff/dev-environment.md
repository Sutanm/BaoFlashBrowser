# 开发环境搭建（换机器 / 新成员）

开发和回归使用与[运行时清单](../../app/scripts/runtime-manifest.json)匹配的自编译内核，当前版本为 **Electron 45.6.1 / Chromium 156.0.8078.129**。应用的 npm Electron 依赖也锁定在 45.6.1。构建来源和校验值见 [内核补丁记录 §0](../kernel/README.md#0-当前运行时唯一权威数值)。

新机器优先导入匹配的运行时归档，已有构建分发目录也可直接准备。需要自行编译时见 §5。

---

## 1. 需要什么

| 项 | 要求 | 实测 |
| --- | --- | --- |
| 操作系统 | Windows x64（内核产物是 win-x64） | Windows 10/11 |
| Node.js | `^24.0.0`（见 `app/package.json` 的 `engines`） | v24.18.0 |
| npm | 随 Node | 11.16.0 |
| git | — | — |
| 磁盘 | 为 npm 依赖和自编译运行时留出空间 | — |
| PPAPI 插件（可选） | 30 MB，BYOP 自备 | 29.0.0.171 |

只有"自己重建内核"才需要 Visual Studio BuildTools、depot_tools 与单独的内核构建空间。

---

## 2. 快路径：拷贝运行时（推荐）

```powershell
git clone <repo>
cd BaoFlashBrowserNext\app
npm ci
```

然后二选一拿到运行时：

**A. 从内部归档导入**（最省事，推荐）

内核运行时按内核 tag 和打包模式提供归档。发送方在已有匹配运行时的机器上执行：

```powershell
npm run runtime:export          # internal：含 PPAPI 插件（开发冒烟需要）
npm run runtime:export:byop     # byop：不含 Adobe 二进制，许可最干净
```

产物在 `app/dist/runtime-win-x64-<kernel-tag>-<profile>.zip`，连同脚本打印的
ZIP SHA-256 一起放到**私有 Release / 受限云盘**。接收方使用和 [运行时清单](../../app/scripts/runtime-manifest.json) 匹配的归档。

```powershell
npm run runtime:import -- '<已下载的运行时归档.zip>'
npm run runtime:check
```

`runtime:import` **先校验再落盘**：包内 `RUNTIME-MANIFEST.json` 记录了逐文件 SHA-256 与内核
tag。校验分三层：① 内核 `electron.exe` 与仓库清单同哈希；② 仓库清单声明过的**其它关键件**
（插件等）也必须同哈希——不能只看包内自报的清单；③ 归档内容符合
[`runtime-layout.json`](../../app/scripts/runtime-layout.json) 的白名单/黑名单（与打包、
导出共用同一份规则）。任何一层不符都会直接报错，避免"来路不对但静默能用"。已存在的运行时会被
移到 `.runtime/win-x64-previous`（`--force` 时）。

两种包的区别：

| 包 | 内含 | 冒烟结果 | 分发限制 |
| --- | --- | --- | --- |
| `internal` | 含 `pepflashplayer64.dll` | 包含 `flash` 和 `plugin-input` 回归 | 仅限内部分发（私有 Release / draft / 受限云盘） |
| `byop` | 不含 Adobe 二进制 | 缺少插件时跳过 `flash` 和 `plugin-input` | 可较自由分发；需要原生引擎时自己放插件 |

**B. 旧机器上还留着内核构建产物**（`dist` 目录）

```powershell
npm run runtime:prepare -- '<与清单匹配的 156 构建分发目录>'
```

> `runtime:prepare` 在 `app/.runtime/win-x64` 已存在时会**拒绝**执行，避免两套内核混用。
> 换内核前先把旧目录移走（`Move-Item .runtime\win-x64 .runtime\win-x64-previous`）。

（可选）放插件启用原生引擎：

```powershell
Copy-Item <你的>\pepflashplayer64.dll .runtime\win-x64\
```

最后校验并跑冒烟（当前目录为 `app/`）：

```powershell
$env:ELECTRON_EXEC_PATH = (Resolve-Path ".runtime/win-x64/electron.exe").Path
npm run runtime:check   # 校验内核与插件 SHA-256，失败会给出恢复路径
npm run smoke           # 应用后台冒烟
npm run typecheck
```

---

## 3. `npm run runtime:check` 做什么

按 [`app/scripts/runtime-manifest.json`](../../app/scripts/runtime-manifest.json) 逐项校验：

| 检查 | 失败时 |
| --- | --- |
| `.runtime/win-x64/electron.exe` 存在且 SHA-256 匹配 | 硬失败：给出「拷贝」与「重建」两条恢复路径 |
| `vendor/ruffle/*`（随仓库）哈希 | 硬失败：仓库文件被改动 |
| `pepflashplayer64.dll`（可选） | 仅告警：原生引擎停用 / 版本与清单不同 |

成功时输出内核 tag 与体积，并提示下一步跑 `npm run smoke`。

---

## 4. 日常命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | Vite 开发服务器（外壳热更新）；`dev` / `start` 会自动用 `.runtime/win-x64` 的自编译内核（`electron.vite.config.ts` 设置 `ELECTRON_EXEC_PATH`），没有运行时时才回落到官方 Electron，此时 Flash 不可用 |
| `npm run build` | typecheck + 构建 `out/` |
| `node scripts/test.cjs smoke`（推荐） | 绕过 npm 的命令壳，无窗口跑应用冒烟（临时 profile）；`npm run smoke` / `npm run smoke:bg` 保留为终端里的便捷入口 |
| `npm run smoke:foreground` | 显式前台验收，覆盖原生 PPAPI 装载与输入、最大化、全屏、指针锁、DevTools 和 Ruffle 画布输入 |
| `node scripts/test.cjs data` | 无窗口跑设置存储回归，终端可用 `npm run test:data` |
| `npm run pack:win` | 打内部验证包（带插件，仅供内部） |
| `npm run pack:win:public` | 打公开包（BYOP，不含 Adobe 二进制） |
| `node scripts/test.cjs packaged` | 无窗口验证成品的自编译内核与 Ruffle，终端可用 `npm run smoke:packaged`。旧产物需先重打包 |
| `npm run smoke:packaged -- --foreground` | 前台验证成品的原生 PPAPI，按产物 `manifest.json` 判定内部包或公开包 |
| `npm run gate:release` | **公开发布门禁**：打包 → 复核签名/内核版本/许可来源锚 → 在同一份签名成品上跑前台冒烟。缺证书或放宽签名即拒绝 |
| `npm run runtime:check` | 本地运行时自检 |
| `npm run runtime:prepare -- <dist>` | 从内核构建输出刷新运行时（启动器版本必须与清单同源，混用会拒绝） |
| `npm run runtime:export` / `runtime:export:byop` | 导出运行时 zip（internal 含插件 / byop 不含 Adobe 二进制） |
| `npm run runtime:import -- <zip>` | 校验来源（整包关键件哈希 + 白名单）后安装运行时 |

---

## 5. 慢路径：自己重建内核

编译需要对应版本的源码、Visual Studio BuildTools 和 depot_tools。按 [156 构建配置与恢复步骤](../reports/2026-12-05-156-build-config.md) 准备工具链与 GN 参数，并依据 [内核补丁记录](../kernel/README.md) 核对 PPAPI 与 DevTools 改动。

编译后，用 [运行时布局清单](../../app/scripts/runtime-layout.json) 从 `out/Rel` 组装分发目录。旧的 `assemble-kernel-dist.ps1` 使用 142 时代的文件列表，并会裁剪语言包。需要复现当前工作环境时优先用 §2 的归档。

从已组装的分发目录刷新运行时时，在仓库的 `app/` 下执行：

```powershell
npm run runtime:prepare -- '<已组装的构建分发目录>'
npm run runtime:check
```

新构建的内核哈希可能与已登记构建不同，校验会报出差异。正式切换时需要同步登记构建来源、tag 和 SHA-256，并校验实际产物。

---

## 6. 已知坑（每台新机器几乎都会踩）

| 坑 | 现象 | 解法 |
| --- | --- | --- |
| `ELECTRON_RUN_AS_NODE=1` | Playwright 报 `Process failed to launch!` | 冒烟脚本内部会删掉；手工启动前先 `Remove-Item Env:\ELECTRON_RUN_AS_NODE` |
| 未设置 `ELECTRON_EXEC_PATH` | electron-builder **静默下载官方 Electron**，成品冒烟报 `flash:timeout bridge-unavailable` | `npm run pack:win` 已兜底并校验体积；手工调用 electron-builder 时务必设置 |
| 内核 ninja 报端口被占用 | sccache 启动失败 | `$env:SCCACHE_SERVER_PORT = '47999'` |
| `No supported Visual Studio` | VS 不在默认路径 | `$env:vs2022_install = 'C:\BuildTools'` |
| 插件缺失 | 原生引擎停用，所有标签回落 Ruffle，引擎面板「Flash」档置灰 | 把 `pepflashplayer64.dll` 放到 `app/.runtime/win-x64/`（开发）或 `<exe目录>\flash\`（打包版） |
| 目录改名报「路径或设备名称」 | `Rename-Item` 对某些目录失败 | 改用 `Move-Item` |
| 解压后立刻改名报 `EPERM` | 大型归档刚解压完，杀毒/索引服务还持有文件 | `runtime:import` 已内置对瞬时占用的重试；手工脚本遇到时稍等再试 |
| `runtime:prepare` 拒绝执行 | 提示"本地运行时已准备" | 先把旧 `.runtime/win-x64` 移走，这是防混用的保护 |
| `runtime:prepare` 报启动器版本不一致 | 自编译 dist 里没有 `resources/default_app.asar`，它想用 npm Electron 的那份补 | 在 dist 里带上启动器，或安装与清单同版本的 electron；临时排查可设 `BAO_ALLOW_LAUNCHER_MISMATCH=1` |
| 冒烟需要验收原生交互 | 默认无窗口模式跳过少数依赖原生窗口或焦点的检查 | 明确需要时运行 `npm run smoke:foreground` |
| 冒烟需要验收原生 Flash | 匹配运行时清单的 Windows PPAPI 进程沙箱支持应用后台验收 | 旧内核、自定义内核和成品的原生 Flash 用前台模式验收 |
| 自动化工具弹出终端 | 外层工具启动 `npm` 时可能自行创建控制台 | 将工作目录设为 `app`，让外层工具不显示控制台并直接启动 `node scripts/test.cjs smoke` |

---

## 7. 校验清单（新机器就绪的判定）

**先设环境变量**（每个新 PowerShell 窗口都要重设；不设的话每条冒烟用例都会红）：

```powershell
# 当前目录为 app/
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
```

```powershell
npm run runtime:check   # ✔ 内核匹配（含 tag）+ ✔ 插件匹配（或明确的告警）
npm run typecheck       # 通过
npm run test:unit       # 单测通过
npm run smoke           # 冒烟回归通过
npm run pack:win        # 来源校验 + 内核版本 + 许可来源锚通过（可选，验证打包链）
npm run smoke:packaged  # 通过（可选，验证真产物）
npm run gate:release    # 公开发布前必须：签名 + 成品前台冒烟（需要证书）
```

前四项全绿即可认为开发环境就绪；**公开发布**还要求 `npm run gate:release` 全绿
（未签名、内核版本与清单不同源、许可来源锚不符都会直接拒绝，不会留下半成品）。
任何一项失败，先回到 §2 的运行时路径排查。
没有发布签名证书的开发机可以验收公开包的 BYOP 行为。下面的命令在 `app/` 中执行，预览产物保存在 `.cache/unsigned-public-preview`，分发范围限内部。

```powershell
$env:BAO_ALLOW_UNSIGNED_PUBLIC = '1'
npm run pack:win:public
Remove-Item Env:BAO_ALLOW_UNSIGNED_PUBLIC
# 打包成功后，显式选择该预览目录
$env:BAO_PACKAGED_ROOT = "$PWD\.cache\unsigned-public-preview"
npm run smoke:packaged:public -- --foreground
Remove-Item Env:BAO_PACKAGED_ROOT
```

跑测试的完整规范（按改动选范围、新增用例要登记哪两处、失败先看什么）见
[`app/README.md`](../../app/README.md#跑测试先设环境变量再选范围)。
