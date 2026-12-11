# 内核补丁记录

本文记录自编译内核的构建标识、补丁与验证。156 之前的记录见 [§9 142 谱系存档](#9-142-谱系存档2026-12-05-归档)。

## 0. 当前运行时（唯一权威数值）

装机运行时是 `app/.runtime/win-x64/electron.exe`，与 [`app/scripts/runtime-manifest.json`](../../app/scripts/runtime-manifest.json) 逐项对齐（`npm run runtime:check` 校验）：

| 项 | 当前值 |
| --- | --- |
| 内核 | **Chromium 156.0.8078.129 / Electron 45.6.1 / Node.js 24.23.0** |
| 内核 tag | `bao-v156-129-ppapi-core+devtools-explicit-dock+devtools-dock-keeps-scroll+sharedimage-refcount+autofill-event-uplink+window-open-user-gesture+session-clear-zoom-levels+session-default-zoom-level+userscript+extension-cookies+extension-context-menus+extension-downloads+extension-commands+extension-identity`（与 `runtime-manifest.json` 的 `kernel.tag` 逐字相同；0031/0032 未进 tag 段） |
| 大小 / SHA-256 | 279,448,064 B / `A2666889004BF8CFEC0E2941448C3ECA65622CB2CF62E51011E3822D6D006087` |
| 构建提交 | Electron `ba7963b4b8` 基于上游 `5be310e6f2`，Chromium `b24d26ab2e72a` 基于 PPAPI 移植 `73eba81ae524c`。0017–0032 按清单记录应用到原构建树并增量编译。 |
| 已进入二进制的补丁 | **0001-156**、**0002-156**、**0003-156**、**0013-156–0032-156**（23 份，与 `runtime-manifest.json` 的 `kernel.patches` 一致）。Userscript 变更见 [M3 专项记录](../kickoff/m3-specialized-capabilities.md#userscript-平台准备)；0031/0032 的交付背景见[扩展 API 系列验收结论](../reports/2026-12-10-extension-apis-acceptance.md)。 |
| 未采用 | 142 谱系的 12 份，见 §9 |
| 插件 | `pepflashplayer64.dll` 29.0.0.171，SHA-256 `85A836F347D7B3EB06DDDA6573A70C2BC46D03F4B52FDEB4D884E2D71A20B51F`（BYOP，与内核版本无关） |

> 本页正文里出现的其余 SHA-256 是**历史构建**的标识（每条补丁落地时那一刻的产物），保留用于追溯；
> 判断"现在装的是哪个"只看本节与 `runtime-manifest.json`。
>
> **数值只有一个来源**（2026-12-05 审计 P1）：`kernel.versions` 是唯一权威。打包时会用
> `ELECTRON_RUN_AS_NODE=1 electron.exe -p process.versions` 读**二进制自己报的版本**并与它比对
> （`scripts/runtime-versions.cjs`），成品断言也从同一处取值——不再有"清单写 A、断言写 B"。

应用的 [npm 依赖](../../app/package.json)与[锁文件](../../app/package-lock.json)均锁定 Electron 45.6.1。开发、回归与打包使用与运行时清单匹配的自编译产物。切换前通过了 PPAPI 加载与输入、标签跨窗移交和两份 DevTools 补丁的定向验证。

PPAPI Flash 补丁已抽为独立抽象层。沿该层跟进新版时，主要工作是核对有变化的 API 与行为，再回归原生插件装载、沙箱、渲染和输入。应用侧的跨版本行为差异，以及独立维护的 DevTools 补丁，也需要按目标版本验证。参见 [API/IPC 移植实录](../reports/port/2026-12-04-142-to-156-api-ipc.md)与[应用迁移验证](../reports/2026-12-05-kernel-migration-156.md)。

### 0.1 142 → 156 换内核做了什么（2026-12-05）

1. **PPAPI 重新移植**（约 60 个文件，见 [`reports/port/`](../reports/port/README.md)）——不是 apply 142 的三份 .patch。
2. **DevTools 两补丁重写**为 156 版（§1/§2），比 142 时代少一份、且不再需要命令行开关。
3. **`dxil.dll` 从白名单移除**：156 不产出它，`dxcompiler.dll`（Dawn 自编译）经 `dumpbin /DEPENDENTS` 确认不依赖它。理由写在 [`runtime-layout.json`](../../app/scripts/runtime-layout.json) 的 `2026-12-05 dxil.dll 移除说明`。
4. **0008 判删**：A/B 实测 stock 45.5.0 在 150% 下四边可抓 5–7px 已达标（[报告](../reports/2026-12-04-patch-0008-resize-band-ab.md)）。

## 1. 0001-156：显式停靠侧压倒 WCO 覆写

| 项 | 值 |
|---|---|
| 补丁 | [`0001-156-devtools-explicit-dock-side-wins.patch`](0001-156-devtools-explicit-dock-side-wins.patch) |
| 目标 | `shell/browser/ui/inspectable_web_contents.cc` |
| 规模 | 1 文件 / +28 −11（含注释） |
| 内容 | 把 `IsWindowControlsOverlayEnabled()` 那段"强制 `right`/RTL `left` → `undocked`"**挪进 `if (dock_state_.empty())` 内部** |

**为什么这样写**：上游 [electron#35754](https://github.com/electron/electron/pull/35754)（2022）原本的做法就是
"显式 `mode` 优先"，后来重构把 WCO 覆写搬进了 `ShowDevTools()`，该信息丢失，逃逸口失效。
挪进 `dock_state_.empty()` 之后：显式 `mode` 直接生效，**不再需要 `--bao-devtools-dock-right`**，
且 RTL `left` 保护结构上只作用于"推断分支"，不可能再被一起跳过。

**验证**（stock 156 + 本补丁）：

| 组 | 配置 | 打开 DevTools 后页面视口 |
|---|---|---|
| A | WCO 开 + `mode:'right'` | 1100 → **545**（已停靠） |
| B | 不开 WCO | 1100 → 545 |

**回退**：`git -C .../electron apply -R <patch>`。

## 2. 0002-156：关闭停靠 DevTools 不再横滚页面

| 项 | 值 |
|---|---|
| 补丁 | [`0002-156-devtools-dock-keeps-page-scroll.patch`](0002-156-devtools-dock-keeps-page-scroll.patch) |
| 目标 | `inspectable_web_contents.cc` / `inspectable_web_contents_view.cc` / `.h` |
| 规模 | 3 文件 / +41 −2 |
| 内容 | ①`SetIsDocked` 过渡期标记 `in_dock_transition_`；②`Layout()` 过渡期不动页面矩形；③`CloseDevTools()` 隐藏 DevTools 视图时阻止焦点移交给页面；④去掉 `InspectableWebContents::CloseDevTools()` 里无条件的 `web_contents_->Focus()` |

对应上游 [electron#56086](https://github.com/electron/electron/issues/56086)（仍 open）。
根因是两条叠加：过渡期把页面撑回整窗宽一帧 + 焦点移交给页面触发 Blink 恢复上次聚焦元素。

**验证**（官方 `repro.js`，来自 [issue 材料](../reports/electron-issue-dock-scroll/repro.js)）：

```
未打补丁：scrollXAfter=430  REPRODUCED ×3
打补丁后：scrollXAfter=0    OK ×3
```

**回归门禁**：[`app/tests/smoke/devtools-dock-scroll.test.cjs`](../../app/tests/smoke/devtools-dock-scroll.test.cjs)
已改成**真负样本**（2026-12-04）——在官方内核上必红。

## 3. 0003-156 修复 Stage3D 图层重建崩溃

[`0003-156`](0003-156-shared-image-refcount-on-layer-teardown.patch) 随 Chromium 提交 `b24d26ab2e72a` 构建。卸载插件图层时释放旧图像引用，并在销毁共享图像时按实际持有者交接。前台回归覆盖 Stage3D 页面加载、卸载和再次加载。[修复与验证记录](../reports/2026-12-06-7k7k-stage3d-sharedimage-refcount.md)

## 3.1 0014-156 把 window.open 的用户手势透给应用（2026-12-07）

| 项 | 值 |
|---|---|
| 补丁 | [`0014-156-window-open-user-gesture.patch`](0014-156-window-open-user-gesture.patch) |
| 目标 | `shell/browser/api/electron_api_web_contents.{h,cc}` / `shell/browser/electron_browser_client.cc` / `lib/browser/api/web-contents.ts` / `typings/internal-electron.d.ts` / `docs/api/web-contents.md` |
| 规模 | 6 文件 / +41 −6 |
| 内容 | 把 Chromium 已经算好的 `effective_transient_activation_state` 从 `CanCreateWindow` → `OnWillCreateWindow` → `-will-add-new-contents` 一路透到 `setWindowOpenHandler` 的 `details.userGesture` |

**为什么必须走内核**：Chromium 在 `render_frame_host_impl.cc:10677` 就判定了这次窗口请求有没有用户激活，但 Electron 的
`CanCreateWindow` 没接这一参，应用侧只能靠替代判据（同站、最近输入时间窗）。**替代判据对跨站 iframe 恒失效**：
`input-event` 只覆盖顶层文档与同源子帧，OOPIF 有自己的 `RenderWidgetHost`（实测见
[`app/src/main/popup-gesture.ts`](../../app/src/main/popup-gesture.ts) 文件头）。而「4399 频道页 → 100bt 游戏帧」这条链
恰恰是跨站的。

**验证**（[`app/scripts/probe-window-open-gesture.cjs`](../../app/scripts/probe-window-open-gesture.cjs)，交付运行时上实跑）：

```
1) 无手势：页面自己 window.open      → userGesture=false  ✅
2) 顶层真实点击后 window.open        → userGesture=true   ✅
3) 跨站 iframe 里真实点击后 window.open → userGesture=true   ✅   ← 0014 的全部价值
结果：PASS
```

实机验收：`news.4399.com/aoqi/` → 点【开始】→ 窗口数 1 → 2，主进程日志从
`已拦截（no-gesture）` 变成 `允许（gesture）`（[报告](../reports/2026-12-07-popup-gesture-kernel.md)）。

**应用侧开关**：`app/src/main/kernel-features.ts` 的 `KERNEL_EXPOSES_WINDOW_OPEN_GESTURE`。
回退到不带 0014 的运行时必须同步改回 `false`，否则 `details.userGesture` 是 `undefined`，每个弹窗都会被判成无手势。

**踩坑记录**：`electron.d.ts` 是**生成物**且被 `.gitignore` 忽略，手改它会在下一次
`npm run create-typescript-definitions` 被覆盖；正确做法是改 `docs/api/web-contents.md`（生成器的输入），
再跑生成脚本。第一版补丁把 doc 段插到了 `did-create-window` 事件里（生成了错误的
`DidCreateWindowDetails.userGesture`），编译期 typecheck 才把它顶出来。

## 3.2 0015-156 暴露 `session.clearZoomLevels()`（2026-12-08）

| 项 | 值 |
|---|---|
| 补丁 | [`0015-156-session-clear-zoom-levels.patch`](0015-156-session-clear-zoom-levels.patch) |
| 目标 | `shell/browser/api/electron_api_session.{h,cc}` |
| 规模 | 2 文件 / +20 −0 |
| 内容 | 新增 `session.clearZoomLevels()`：对 session 默认 `StoragePartition` 的 `HostZoomMap` 调 `ClearZoomLevels(base::Time(), base::Time::Max())` |

**为什么必须走内核**：Chromium 的 `HostZoomMap::ClearZoomLevels()` 是「清除浏览数据 → 站点缩放」的
唯一实现，Electron 只暴露了 `webContents.setZoomLevel()`（per-WebContents）。应用侧逐标签
`setZoomLevel(0)` 清不掉**已关闭站点**残留的分区 Preferences 条目（`partition.per_host_zoom_levels`），
下次访问还会缩回去。补丁只做转发，不新增语义。

**验证**：

```
[bash] 探针（app/.runtime/win-x64/electron.exe）：
  typeof session.fromPartition('persist:…').clearZoomLevels = function
  clearZoomLevels() ok
```

应用侧：设置页「页面缩放 → 恢复所有站点缩放」→ 所有站点回到默认档（默认 100% 时同时清掉
per-host 条目）；`tests/smoke/zoom.test.cjs` 覆盖「150% → 清除 → 125% 默认档」。
**2026-12-08 起默认档由 0016 的会话级默认缩放提供**（见 §3.3）：清除后不再逐页
`setZoomLevel`，per-host 表保持为空。

## 3.3 0016-156 暴露 `session.setDefaultZoomLevel()`（2026-12-08）

| 项 | 值 |
|---|---|
| 补丁 | [`0016-156-session-default-zoom-level.patch`](0016-156-session-default-zoom-level.patch) |
| 目标 | `shell/browser/api/electron_api_session.{h,cc}` |
| 规模 | 2 文件 / +28 −0 |
| 内容 | 新增 `session.setDefaultZoomLevel(level)`：把 level 夹到 25%–500% 后，对 session 默认 `StoragePartition` 的 `HostZoomMap` 调 `SetDefaultZoomLevel(level)` |

**为什么必须走内核**：页面缩放按 host 存在 `HostZoomMap`；`webContents.setZoomLevel()` 写的是
per-host 覆盖，即使写的值等于默认档，也会在分区 Preferences 里留下一条。旧实现因此有两处
可复现缺陷（2026-12-08 审计 P2）：

1. 「恢复所有站点缩放」清空 per-host 表后又逐页 `setZoomLevel(默认档)`，把默认档写回
   **当时打开的站点**；之后改默认档，这些站点仍停在旧档；
2. 默认档 ≠ 100% 时，Electron 的 `SetZoomFactorOnNavigationIfNeeded` 在每次导航给当前
   host 写一条覆盖。

`HostZoomMap::SetDefaultZoomLevel()` 是 Chromium 自己的会话默认档：只影响没有 per-host
覆盖的页面，并顺手删掉与新默认档相同的覆盖条目。应用侧 `main/default-zoom.ts` 在启动与
「设置页写入 / 恢复默认设置 / 外壳 `set-setting`」三条路径统一走这一条更新路径。

**验证**：

```
[bash] API 探针（app/.runtime/win-x64/electron.exe；注意不能设置 ELECTRON_RUN_AS_NODE）：
  typeof session.fromPartition('persist:…').setDefaultZoomLevel = function
  setDefaultZoomLevel(log(1.25)/log(1.2)) ok
```

应用侧：`tests/smoke/zoom.test.cjs` 覆盖「默认档 125% → 清除 → 改默认档 150% → 已打开页面
跟随 → 关标签重访仍 150%」（负样本：旧实现会读到清除时写回的 125%）。

**回退**：换回不带 0016 的运行时，把 `app/src/main/kernel-features.ts` 的
`KERNEL_EXPOSES_SESSION_DEFAULT_ZOOM` 改回 `false`（代码退回逐页更新：功能可用，但
per-host 覆盖的旧缺陷回来）。

## 4. 复跑验证

0001/0002 用 `pwsh -File app/scripts/verify-156-devtools.ps1` 验（视口是否被挤窄、`scrollX` 是否为 0，任一不达 exit 1；
脚本已在**未打补丁**的 stock 156 上验证过会如实报 FAIL）。

0014 用 `electron app/scripts/probe-window-open-gesture.cjs` 验（三组场景见上）。

在 `app/` 下设置 `ELECTRON_EXEC_PATH` 指向自编译运行时后，执行 `npm run smoke:foreground -- --serial --only=flash,plugin-input,devtools-dock-scroll`，复跑 Stage3D 重载、插件输入与 DevTools 停靠。

---

# 以下为 142 谱系存档

## 9. 142 谱系存档（2026-12-05 归档）

以下内容描述的是 **142 / Electron 39.8.10** 时代的内核，已不再是当前运行时。
保留作追溯与"为什么某些做法被放弃"的依据。

### 9.0 142 运行时（历史，唯一权威已迁移）

| 项 | 当时的值 |
| --- | --- |
| 内核 tag | `bao-v142-265-ppapi-sandbox+win-ppapi-process-sandbox+e39-batch4+devtools-dock-right+rtl-left+page-scroll` |
| 大小 / SHA-256 | 232,042,496 B / `4F10510524F6476B8F01B3CB49101170B8B61D8CC7C4C2B84E7C975F283A55AA` |
| 已进入二进制的补丁 | 0001、0002、0003、0004、0006、0007、0008、0009、0010、0011、0012 |
| 未采用 | 0005（E39 不触发，原文留档） |

运行时整份备份在 `app/.runtime/win-x64-142-20261205-1247/`。

### 0.1 内核树 HEAD 与二进制的偏差（2026-11-30 补记）

`cr/src` 的 HEAD 现在是 `e0b9e9eeb4cca`，但**装机的 electron.exe 是在它之前构建的**，两个都还没进二进制：

| 提交 | 内容 | 为什么不进二进制 |
| --- | --- | --- |
| `e0b9e9eeb4cca` | `fix(ppapi)`：给 `PluginDelegateMock` / `PpapiDispatcher` 补 `PreCacheFontForFlash` 空实现 | 修的是 `//ppapi/proxy:test_support`（testonly），不链接进浏览器。已验证 `out/Rel/electron.exe` SHA-256 仍是 `4F105105…3A55AA`，所以**不需要重建、也不需要改 `runtime-manifest.json`** |

顺带记两个查这条时确认的事实：

1. **`//ppapi/proxy:test_support` 从 `ab3f164c9d704`（0009 落地）起就编不过**，只是 testonly + CI 不构建，所以一直没暴露。上面那个提交修掉的是**我们自己引入**的那条纯虚。
2. 它**仍有 2 处与本次改动无关的既有断裂**，故意不修：
   - `ppapi_proxy_test.h:90` `ResourceMessageTestSink` 是抽象类 —— `ipc/ipc_test_sink.h` 是我们从 139 时代恢复的（**142 和 159 的 tag 里都没有这个文件**），它只实现了 `Send`/`Connect`/`Close`，而 142 的 `ipc/ipc_channel.h` 有 11 个纯虚；
   - `ppapi_proxy_test.cc:72` 的 exit-time destructor，而 `out/Rel` 开着 `-Werror`。
   
   两条都在 testonly 代码里、无产品影响；哪天真要跑 ppapi 单测，那是独立任务。

## 1. 基线：页面渲染沙箱与 PPAPI 实例化（0001）

| 项 | 值 |
| --- | --- |
| 补丁 | [`0001-ppapi-renderer-plugin-path-check.patch`](0001-ppapi-renderer-plugin-path-check.patch) |
| 内核树 | `D:\electron-build-142\cr\src`，分支 `bao/142-265` |
| 提交 | `9de35f61aea60` |
| tag | `bao-v142-265-ppapi-sandbox`（回退点 `bao-v142-265-verified`） |
| 产物 | `out/Rel/electron.exe`，232,040,448 B，SHA-256 `68CF2350DAEAB2FD8906AC4FFE282B1136AC3B8A864D80C223E89070C52C8020` |
| 插件 | `pepflashplayer64.dll` 29.0.0.171，SHA-256 `85A836F347D7B3EB06DDDA6573A70C2BC46D03F4B52FDEB4D884E2D71A20B51F` |

上表记录页面渲染沙箱补丁 0001 的基线产物。当前运行时在这一基线上应用了 [Windows PPAPI 进程沙箱补丁 0002](#windows-ppapi-进程沙箱)。

## 症状

页面视图开启渲染进程沙箱（`webPreferences.sandbox: true`）时，PPAPI Flash **注册成功但不实例化**：

- `navigator.plugins` 里有 `Shockwave Flash`，`navigator.mimeTypes['application/x-shockwave-flash']` 为真；
- `<embed>` 元素拿不到插件对象（`typeof embed.PercentLoaded === 'undefined'`）；
- 没有 `ppapi` 子进程，`app.getAppMetrics()` 里没有 `Pepper Plugin`；
- 浏览器日志里连 `PpapiPluginProcessHost::Init()` 的 `Ppapi sandbox on Windows is not supported.` 都没有 —— 插件进程**从未被请求**。

关闭该视图的沙箱（`sandbox: false`，无需进程级 `--no-sandbox`）后一切正常。三组对照（`sandbox` / `--no-sandbox` 的四种组合）见 [M1 增量记录 §3](../reports/2026-11-22-m1-shell-increment.md#3-配置与沙箱已修复无例外)。

## 根因

`content/common/pepper_plugin_list.cc` 的 `ComputePluginsFromCommandLine()` 在**渲染进程**里复核插件 DLL：

```cpp
    uint64_t index_mask = 1ULL << i;
    if (!(skip_file_check_flags & index_mask)) {
      if (base::PathExists(plugin.path)) { ... }
      else { DVLOG(1) << "Plugin doesn't exist"; continue; }   // ← 静默丢弃
    }
```

Windows 渲染进程沙箱不给应用目录读权限，`base::PathExists()` 对 `pepflashplayer64.dll` 返回 false，插件被 `continue` 掉；`PepperPluginRegistry` 只剩内部 PDF 插件，`GetInfoForMimeType()` 未命中，`RenderFrameImpl::CreatePlugin()` 返回空，`<embed>` 退化成普通元素。

上游注释写明「这个检查必须在沙箱生效前跑」——那在 Linux 上成立（seccomp 在 `RenderThreadImpl::Init` 之后启用），在 Windows 上不成立（进程从启动起就在沙箱里）。旧产品（Electron 11）从未触发，是因为 Electron 11 的渲染进程默认不启用沙箱。

定位用的插桩日志（已回退）：

```text
[ppgate] HTMLPlugInElement::LoadPlugin mime=application/x-shockwave-flash allowed_to_load=1
[ppgate] HTMLPlugInElement::LoadPlugin allow_plugins=1
[ppgate] RenderFrameImpl::CreatePlugin mime=application/x-shockwave-flash
[ppgate] ComputePepperPluginList allow_command_line=1 before=1 check_file_exists=0
[ppgate] plugin path missing: D:\electron-build-142\dist\pepflashplayer64.dll     ← 根因
[ppgate] GetInfoForMimeType miss application/x-shockwave-flash list_size=1
```

## 补丁

只改 3 个文件、20 行：把「是否复核文件存在」变成显式参数，**浏览器进程仍然校验**，渲染进程只取元数据。

| 文件 | 改动 |
| --- | --- |
| `content/common/pepper_plugin_list.h` | `ComputePepperPluginList(plugins, bool check_file_exists = true)`，说明沙箱渲染进程必须传 false |
| `content/common/pepper_plugin_list.cc` | 参数透传到 `ComputePluginsFromCommandLine()`；`check_file_exists` 为 false 时跳过 `base::PathExists()` |
| `content/renderer/pepper/pepper_plugin_registry.cc` | 渲染进程初始化传 `/*check_file_exists=*/false` |

不采用应用侧 `sandbox: false` 的理由：那会把**所有**页面视图（含 Flash 这类高风险内容）的渲染进程沙箱关掉，而沙箱是浏览器的主干纵深防御；架构 §3 只允许「按证据逐项决定的沙箱例外」，不允许全局永久关闭。

## 重建与验证

```powershell
cd D:\electron-build-142\cr\src
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'      # 用本机 VS，不走 CIPD
$env:vs2022_install = 'C:\BuildTools'    # 本机 VS 不在默认路径
$env:SCCACHE_SERVER_PORT = '47999'        # 默认端口被 Windows 端口排除段占用
.\third_party\ninja\ninja.exe -C out\Rel electron

# 组装干净 dist（含插件二进制）并刷新应用运行时
pwsh -NoProfile -File D:\electron-build-142\flashprobe\assemble-dist.ps1
cd D:\java_workspace\BaoFlashBrowserNext\app
Move-Item .runtime\win-x64 .runtime\win-x64-pre-ppapi-sandbox
npm run runtime:prepare -- 'D:\electron-build-142\dist'
```

验证结果（2026-11-22）：

- 沙箱开启时插件实例化：`PercentLoaded() = 100`、`SetVariable/GetVariable` 往返 `baoValue`、`Pepper Plugin` 进程存在；
- 应用侧 `npm run smoke` **7/7**、`npm run smoke:packaged` 通过（页面视图已改回 `sandbox: true`）；
- 沙箱关闭时行为不变（对照组）。

## 回退

```powershell
cd D:\electron-build-142\cr\src
git revert --no-edit 9de35f61aea60   # 或 git checkout bao-v142-265-verified
```

回退后必须把页面视图改回 `sandbox: false`，否则 PPAPI 插件不会实例化。

## Windows PPAPI 进程沙箱

补丁 [`0002-win-ppapi-process-sandbox.patch`](0002-win-ppapi-process-sandbox.patch) 应用于 `9de35f61aea60`，构建标识为 `bao-v142-265-ppapi-sandbox+win-ppapi-process-sandbox`。
`out/Rel/electron.exe` 的 SHA-256 为 `5BB2274FA9F4FEC51DBCE4CDBCB20076B9E47B888761FEC0D6F6B74612667366`。

Chromium 在 `28df8180bb721` 移除了专用的 Windows PPAPI 沙箱类型。移植后的插件进程以 `--no-sandbox` 启动，Adobe Flash 因此可以运行初始化探测命令 `cmd.exe /c echo NOT SANDBOXED`。
补丁使用 Chromium 现有的 Windows 通用沙箱，给 Pepper 配置独立的策略。插件进程使用受限令牌、Win32k 限制和禁止派生子进程的作业限制。Flash 保留 ActionScript 所需的动态代码能力。

Windows 实测中，`app.getAppMetrics()` 报告 Pepper Plugin 的 `integrityLevel: "untrusted"` 和 `sandboxed: true`。Flash 加载、JS 桥、键盘输入、Stage3D AUTO / SOFTWARE 与**文本渲染**（[0009](0009-ppapi-flash-font-pipeline.patch)）均通过。进程及焦点监测未发现测试启动 CMD 或抢占前台。

从基线重建时，在内核树执行 `git apply D:\java_workspace\BaoFlashBrowserNext\docs\kernel\0002-win-ppapi-process-sandbox.patch`，再按上述方法构建 `out/Rel`。

## DevTools 右侧停靠（0010）

补丁 [`0010-devtools-dock-right-wco.patch`](0010-devtools-dock-right-wco.patch) 应用于
`353fb66eb0`（`…e39-batch4` 那棵树），随后又叠了
[`0011-devtools-dock-right-rtl-left.patch`](0011-devtools-dock-right-rtl-left.patch)（见下）。
构建标识 `bao-v142-265-ppapi-sandbox+win-ppapi-process-sandbox+e39-batch4+devtools-dock-right+rtl-left`。
`out/Rel/electron.exe` 大小 232,042,496 B、SHA-256 `572EB72FD74DAED6F8DA49613403078733B57DAA4A16AE5785E47A592E507CC3`
（2026-11-28 18:21 增量编译：`inspectable_web_contents.obj` + 链接；上一版只含 0010 的是 `4644E874…`，
备份在 `app/.runtime/backup/electron.exe.before-0011`）。**叠上 0012 后的产物即 §0 的
`4F105105…`（当前运行时）**。

**改什么**：`LoadCompleted()` 里那段 WCO 保护的 `right → undocked` / RTL `left → undocked`，
在命令行带 `--bao-devtools-dock-right` 时**整段**跳过。
应用启动时无条件加这个开关（见 `app/src/main/index.ts`），未打补丁的内核会忽略未知开关。

> **2026-11-28 审计更正**：这里原来写「`left → undocked` 只在 RTL 下生效，行为不变」。
> 前半句对，**后半句错**——开关加在 `if` 的**外层条件**上，所以 RTL 下 `left` 的保护也被一起
> 跳过了。本机界面是 zh-CN（LTR），跑不出来，但它确实是行为变化。
> 已由 [`0011-devtools-dock-right-rtl-left.patch`](0011-devtools-dock-right-rtl-left.patch) 修正，
> 并**已重建进当前 `electron.exe`**（把放行范围收窄到 `right` 分支，`left` 的保护照旧）。

**为什么**：主窗口是 `titleBarStyle: 'hidden'` + `titleBarOverlay`（WCO 开启），Electron 会把 DevTools 的
`right` 强制改成 `undocked`——"右侧停靠"在应用层永远拿不到，只能靠运行期 `setDockSide` 绕，
而运行期改侧会让页面顶部一块不再重绘（4399 窗口化实测：内容右边界 1060→686 CSS，
`capturePage()` 也是白的）。决策记录见 [ADR-0005](../adr/0005-devtools-right-dock-kernel-patch.md)。

**验证（2026-11-28）**：

| 检查 | 结果 |
| --- | --- |
| `openDevTools({mode:'right'})` | 停靠右侧，页面视口 1100×673 → 545×673，公告"已停靠至right"（补丁前是"已取消停靠"） |
| 应用侧 `probe-devtools-modes.cjs` | left / bottom / right 三种侧都按 `mode` 生效 |
| `node scripts/test.cjs smoke --only=tab-ops --foreground --serial` | 4/4，连跑 3 轮 12/12（含"偏好为 right 时必须真的右侧停靠"） |
| `node scripts/test.cjs smoke`（隐藏全量） | 当时 36 文件 / 0 失败（2026-11-29 复跑为 **37 文件 / 0 失败**，用例随迭代增长） |

**已知未闭环（已被 0012 收口，见下）**：侧停靠（左/右）在**窄窗口**下关闭 DevTools 后曾留下"右侧一片白"
（4399 @1100×760 实测：右/左都出现，下部停靠正常，1600×1000 + 右侧正常）。当时判断为"Chromium 的停靠/重绘"
问题，应用侧试过窗口抖动、视图隐藏/显示、缩放微抖、页面 CSS 重排、`transform` 重建合成层，**都不能修复**。

> **2026-11-28 深夜更正**：上面那段判断是**错的**。白边的真因是页面被**横向滚走**（`window.scrollX`
> 0→675），不是绘制；"应用侧手段全无效"是因为它们都没在改 `scrollX` 这个量。真正的修法在内核：
> [`0012-devtools-dock-keeps-page-scroll.patch`](0012-devtools-dock-keeps-page-scroll.patch)（见下文
> 「DevTools 停靠不再横滚页面」）。回归门禁换成 [`app/tests/smoke/devtools-dock-scroll.test.cjs`](../../app/tests/smoke/devtools-dock-scroll.test.cjs)
> （判据是 `scrollX`，已做负样本验证；早先那份按像素判的 `devtools-white-edge.test.cjs` 已删）。
> 判据演变与错误结论的留档见 [handoff §3](../reports/2026-11-28-devtools-handoff.md) 与
> [ADR-0005「后果」](../adr/0005-devtools-right-dock-kernel-patch.md)。

**账目**：`runtime-manifest.json` 的 `kernel.patches` 曾经漏记 0009（它确实在这个二进制里——
`cr/src` 的 HEAD 就是 `ab3f164c9d704 fix(ppapi): restore Flash font pipeline`）。现在有了
`npm run kernel:check`（[`app/scripts/kernel-manifest-check.cjs`](../../app/scripts/kernel-manifest-check.cjs)）：
`docs/kernel/*.patch` 的每一份都必须登记在 `patches` / `pendingPatches` / `unusedPatches` 三选一，
三者两两不相交，登记的路径必须存在。

**回退**：

```powershell
cd D:\electron-build-142\cr\src\electron
git checkout -- shell/browser/ui/inspectable_web_contents.cc
cd ..\..   # 回到 cr/src
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'; $env:PATH = "D:\depot_tools;D:\tools\sccache;$env:PATH"
.\third_party\ninja\ninja.exe -C out\Rel electron
```

应用侧同时把 `app/src/main/kernel-features.ts` 的 `KERNEL_DOCKS_DEVTOOLS_RIGHT` 改回 `false`
（否则右侧会重新变成浮窗）。

## 候选登记册（未采用的补丁）

看过但因故没落的补丁统一登记在 [`patch-candidates.md`](patch-candidates.md)：每条都写清"改什么 / 为什么没落 / 依据哪份实测 / 什么条件下再看"。
遇到窗口、视图、生命周期类问题先去那里查，不要重新调研。

## 上游回拣候选（未应用）

E39（`v39.8.10`）已结束支持，官方修复想用只能单条回拣。候选的**上游原文**归档在 [`upstream/`](upstream/README.md)（18 条，2026-11-25 取自主线），移植排期、批次划分与构建/账目步骤见 [E39 回拣实施计划](2026-11-25-e39-backport-plan.md)。

动手前先看两条硬事实：

1. 18 条里 **3 条可直接 `git apply`**（#50688、#51900 整条；#51562 只有 spec 冲突），其余需手工移植；单条只有 2–130 行。
2. `#54311` / `#54090` 要改 `patches/chromium/*`，**必须重打 Chromium 补丁集**；其余只动 `shell/`，增量编译即可。

### 已移植并进入运行时（内核 tag `…+e39-batch1`）

| 补丁 | 上游 | 内容 | 验证 |
| --- | --- | --- | --- |
| [`0003-51200-hidden-view-drag-regions.patch`](0003-51200-hidden-view-drag-regions.patch) | #51200 `c74de25` | 隐藏的 `WebContentsView` 不再把 `-webkit-app-region: drag` 区域贡献给父窗口的命中测试（+7 行；E39 用 `GetVisible()`，上游用 `view()->GetVisible()`） | `WM_NCHITTEST`：改前隐藏视图返回 `HTCAPTION(2)`，改后 `HTCLIENT(1)`，可见时仍 `HTCAPTION(2)` |
| [`0004-50688-wrappable-deferred-destruction.patch`](0004-50688-wrappable-deferred-destruction.patch) | #50688 `3f8238b` | `Wrappable` 的 `SecondWeakCallback` 改为 posted task 延迟析构（整条 apply） | 改前泄漏 20 个 `WebContentsView` 后退出报 `Invoke in DisallowJavascriptExecutionScope`（退出码 `-2147483645`），改后干净退出 `0` |
| [`0005-51900-render-process-gone-ordering.patch`](0005-51900-render-process-gone-ordering.patch) | #51900 `571d6e9` | `render-process-gone` 改在进程死亡通知之后发出（整条 apply） | **未采用**：E39 上 5 种触发均不崩，E39 缺上游所说的 CHECK 路径（v42/43 启动数据重构引入的回归）。原文保留作参考 |
| [`0006-53031-detached-view-bounds.patch`](0006-53031-detached-view-bounds.patch) | #53031 `96f3996` | 视图不在 `Widget` 里时把尺寸直接 `Resize` 给 WebContents（+20 行） | `innerWidth×innerHeight`：从未 attach 时 `[0,0]` → `[400,300]`；叠加层"先 setBounds 后 addChildView"顺序下附着前也正确。缺口：`removeChildView` 后再 setBounds 仍 stale（E39 上不再触发 Layout，产品不依赖） |
| [`0007-49959-webcontents-clone.patch`](0007-49959-webcontents-clone.patch) | #49959 `76a03e1` | 新增 `webContents.clone()`（44 行；E39 用 `Handle::ToV8()`） | **已装配但当前无消费者**：克隆体**拿不到页面 preload**（官方 E44 同样如此）→ Ruffle 不可用；PPAPI 同进程第二个实例无法实例化 → 本品页面标签无适用场景。应用侧接入已撤销，补丁保留待上游支持或 Ruffle 改为免 preload 注入 |
| [`0008-frameless-resize-band-dpi.patch`](0008-frameless-resize-band-dpi.patch) | 自研（非上游） | 无边框窗口的缩放带按设备缩放比换算：`kResizeInsideBoundsSize`（DIP）→ 物理像素 | 真实缩放三档实测：**旧内核恒 4 px**（不随 DPI 变）、**新内核 100% 4 / 150% 7 / 200% 9 px**；100% 下新旧一致（改动是恒等）；装配时冒烟 0 失败（当时 58 用例，现 70）。**⚠ 机制注释存疑（2026-11-30）**：补丁正文写"命中点按设备像素到达"，但 `DesktopWindowTreeHostWin::GetNonClientComponent` 在 142/156/159 三版里都先 `ClientToDIPPoint()` 转成 DIP 再到 `FramelessView`，Electron 也未覆盖该函数；且实测带宽只有 DIP 模型预测的一半。**效果是真的（三档数据可复现），解释是错的**——搬到 v45 前必须先做 stock v45 的 `WM_NCHITTEST` A/B 判定它是否还有必要，详见 [Electron 层补丁面 §4](../reports/port/2026-11-30-electron-layer-patch-surface.md) |
| [`0009-ppapi-flash-font-pipeline.patch`](0009-ppapi-flash-font-pipeline.patch) | 自研（补 M138 删除缺口） | 插件进程两条字体链路：① 恢复 `PpapiGlobals → PluginProxyDelegate → PluginGlobals → PpapiThread::PreCacheFontForFlash → ChildThreadImpl::PreCacheFont` 转发（`ppb_flash_thunk.cc` 的 `PreloadFontWin` 从空转改回真实调用）；② 在 `LowerToken()` 前用 `gfx::GetFontRenderParams()` 初始化 `blink::WebFontRenderStyle`（插件进程没有 WebView，这些全局量原本永远是默认值） | `PPB_BrowserFont_Trusted` 实测请求 `face='Microsoft YaHei'` 且解析正确；修复②后 12px 中文的墨量/半调边缘像素与 Chromium 87 持平（改前半调像素约为 3.4 倍）。**刻意不开 LCD**：12px 汉字 1px 笔画拆到 RGB 三通道会断笔。全量证据见 [2026-11-27-flash-font-rendering](../reports/2026-11-27-flash-font-rendering.md) |

另：`#51562`（约束后缩水）**不采用**——真实症状只在 `frame:true + setMaximumSize` 组合，产品路径不触发，
且补丁依赖 E39 不存在的 `GetRestoredFrameBorderInsets()`。两条判定过程见
[batch1-recheck.md](../evidence/probes/2026-11-25-upstream-electron-probe/batch1-recheck.md)。

### DevTools 停靠不再横滚页面（0012）

| 补丁 | 内容 | 状态 |
| --- | --- | --- |
| [`0012-devtools-dock-keeps-page-scroll.patch`](0012-devtools-dock-keeps-page-scroll.patch) | 换停靠侧是 `close-then-show`：那一次 `Layout()` 会走"DevTools 未显示"分支把页面设成**整窗宽**（实测 545→1100→545），同时隐藏带焦点的视图把焦点交给页面、Blink 恢复上次聚焦元素并横滚（4399 上 `scrollX` 0→675）。站点又普遍 `html{overflow-x:hidden}`，于是页面停在横向滚动位置，表现为"右侧一片白"。补丁：过渡期间不改页面矩形、并临时把页面视图的 `FocusBehavior` 置 `NEVER`；`InspectableWebContents::CloseDevTools()` 也不再无条件把焦点还给页面 | **已应用并重建**（SHA-256 `4F10510524F6476B8F01B3CB49101170B8B61D8CC7C4C2B84E7C975F283A55AA`）。验证：同一份本地副本 `scrollX` 停靠前/后/关闭后均为 0（负样本 0/675/675），关闭后与基线像素差 74.9%→0.3%；门禁 `app/tests/smoke/devtools-dock-scroll.test.cjs` 已做负样本验证。上游已开 [electron#56086](https://github.com/electron/electron/issues/56086)（39.8.10 与 45.5.0 均复现），合入后本补丁可删 |

### DevTools 右侧停靠的 RTL 修正（0011）

| 补丁 | 内容 | 状态 |
| --- | --- | --- |
| [`0011-devtools-dock-right-rtl-left.patch`](0011-devtools-dock-right-rtl-left.patch) | 把 `--bao-devtools-dock-right` 的放行范围从「整段 WCO 保护」收窄到「仅 `right` 分支」，保住 RTL 下 `left` 的保护 | **已应用并重建**（2026-11-28 18:21，增量编译 `inspectable_web_contents.obj` + 链接）。验证：`runtime:check` 哈希匹配；`tab-ops` 的「偏好为 right 时必须真的右侧停靠」仍通过；**RTL 行为 A/B**（`scripts/probe-devtools-rtl.cjs`）：RTL+left → 不停靠（保护生效）、RTL+right → 停靠、LTR+left → 停靠；对旧内核跑第一条得到"停靠了"（0010 的缺陷）。注意 RTL 需要 `locales/ar.pak`，缺 pak 时 `--lang` 会被静默忽略 |

回拣内核树的提交链：`bao/e39-batch4`（`a5693f61ab` → `08dac9259e` → `5faf91f967` → `c244a99d9c` → `353fb66eb0`），
之后 `bao/142-265` 线上再叠 0009→0010→0011→0012（`cr/src` HEAD = `ab3f164c9d704` 起的增量编译）。
现行产物与 tag 见本文 §0；逐批增量记录见
[batch1](../reports/2026-11-25-e39-backport-batch1.md) · [batch2](../reports/2026-11-25-e39-backport-batch2.md) · [batch3](../reports/2026-11-25-e39-backport-batch3.md) · [batch4](../reports/2026-11-25-e39-backport-batch4.md)。

旧内核整体备份在 `app/.runtime/win-x64-before-e39-batch1`（`5BB2274F…`），`runtime-manifest.json` 的 `fallbackTag` 亦指向它。回退只需换回目录并把 manifest 的 exe 哈希改回去。
`assemble-dist` → `runtime:prepare` → 更新清单。
`app/.runtime/` 下还有若干历史目录（`win-x64-before-e39-batch1`、`…-batch2-test`、`…-batch3-test`、
`win-x64-before-ppapi-process-sandbox`、`win-x64-pre-ppapi-sandbox` 等），它们是回退点，不是现行运行时；
`ELECTRON_EXEC_PATH` 只应指向 `app/.runtime/win-x64/electron.exe`。
