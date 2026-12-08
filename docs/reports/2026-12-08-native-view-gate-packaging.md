# 打包：Windows Hello 原生插件进产物

日期：2026-12-08 · 承接 [可行性验证](2026-12-08-native-view-gate-feasibility.md)

> **结论：已解决。** `npm run pack:win` 出一份内部包，
> 产物里的应用**能加载原生插件并报出 `available`**（真机成品验收 6/6）。

## 0. 打包要解决的三个问题

| 问题 | 结论 |
| --- | --- |
| 原生模块能不能进 asar？ | **不能**，`process.dlopen` 要真实路径 → 用 `asarUnpack` |
| 要不要带 VC++ 运行时？ | **不用**，插件是静态 CRT（`/MT`），只依赖系统 DLL |
| 忘记编译插件会怎样？ | 不拦会**静默**打出没有 A 档的包 → 已加显式失败 |

## 1. 依赖：不需要额外 DLL

`dumpbin /DEPENDENTS view_gate_win.node`：

```
Image has the following dependencies:
    KERNEL32.dll
    ole32.dll
    api-ms-win-core-winrt-string-l1-1-0.dll
    api-ms-win-core-winrt-l1-1-0.dll
    api-ms-win-core-sysinfo-l1-1-0.dll
    api-ms-win-core-memory-l1-1-0.dll
    api-ms-win-core-libraryloader-l1-2-0.dll
```

**全部是系统 DLL**，没有 `vcruntime140.dll` / `msvcp140.dll`。

原因：node-gyp 给 Release 配的是 `MultiThreaded`（**静态 CRT `/MT`**），
不是默认以为的 `/MD`。我此前在报告里担心的"用户机器可能没有 VC++ 运行时"
**不成立**。

代价是每个插件各带一份 CRT（体积 158 KB），对我们这个量级完全可接受。

## 2. 配置改动

`electron-builder.config.cjs`：

```js
files: ['out/**/*', 'vendor/**/*', 'native/**/*.node'],
asarUnpack: ['native/**/*.node'],
```

三个决定：

1. **只收 `.node`**：`native/view-gate/build/` 下还有 `obj/pdb/lib/vcxproj`
   等中间产物，全收进来只会让包变大。实测解包目录里**只有那一个文件**。
2. **必须 `asarUnpack`**：原生模块不能从 asar 里 `dlopen`。
3. 其余代码仍在 `app.asar` 里（未改动既有结构）。

## 3. 加载器：`src/main/native-view-gate.ts`

职责只有"把 `.node` 找出来并加载"，判定逻辑仍留在 `view-gate.ts`。

两套候选路径：

| 场景 | `app.getAppPath()` | `.node` 实际位置 |
| --- | --- | --- |
| 开发 | `<repo>/app` | `<repo>/app/native/view-gate/build/Release/` |
| 打包后 | `.../resources/app.asar` | `.../resources/app.asar.unpacked/native/...` |

先试 asar 的逻辑路径（Electron 的 asar 层会重定向到 `.unpacked`），
再试**显式的 `.unpacked` 物理路径**作为兜底——
「asar 重定向对 `process.dlopen` 是否生效」这件事值得留一条退路。

**加载失败返回 `undefined`，不抛**：插件缺失（非 Windows / 还没编译 / 产物没带）
时门禁应降级到 C 档，而不是让应用起不来。

## 4. pack 脚本的守卫

`scripts/pack-win.cjs` 里加了 `assertNativeAddon()`，缺插件时**直接失败**并给出指令：

```
[pack] 缺少 Windows Hello 原生插件：
       <repo>\app\native\view-gate\build\Release\view_gate_win.node
       先执行 `npm run native:build`（需要 VS 2022 生成工具 + Windows SDK）。
       缺了它，产物里的查看门禁会静默降级为 C 档（自定义查看密码）。
```

为什么必须拦：`native/*/build/` 是 **gitignored** 的构建产物，新克隆的仓库里没有；
而 `electron-builder` 的 `files` 里写了 glob，**文件不存在时它不报错**，
只会打出一个"看起来成功、功能少一块"的包。那种产物最难查。

## 5. 探针踩到的坑：打包后的 GUI 应用不写 stdout

第一次验成品时，断言是"启动日志里应该出现 Hello 可用性"——结果**读到的 stdout 是空的**，
看起来像插件没加载。

实际原因：**打包后的 Windows GUI 应用没有控制台**，`console.info` 写不出去
（开发时用 `args [appDir]` 跑同一个 exe 是能看到的，所以这个差异很容易漏）。

修法：让启动日志**同时写文件埋点**（复用已有的 `BAO_PASSWORD_TRACE` 通道），
探针改读文件。两种形态都能验：

```ts
console.info(`[view-gate] Windows Hello 可用性：${availability ?? '不可用…'}`)
trace('view-gate.hello', { availability: availability ?? 'unavailable' })
```

> 这条如果不改，成品验收会一直是假红——而"假红"久了就会被当成已知失败忽略掉。

## 6. 验收

### 6.1 成品验收（`probe-native-packaged.cjs`）

对着**真实 `dist/win-preview/win-unpacked`** 跑：

```
.node 被解包到 app.asar.unpacked       ✅  158720 B
app.asar 存在（其余代码仍在 asar 里）         ✅
产物里没有 build 中间文件                   ✅  干净
打包后的应用报了 Hello 可用性                 ✅  "available"
**Hello 报告为 available**            ✅  available
应用正常启动（外壳窗口在）                      ✅  app.asar/out/renderer/index.html

结果：PASS (6/6)
```

### 6.2 完整 `pack:win`

```
[pack] 来源校验通过（内核 tag …+window-open-user-gesture）：5 个文件
[pack] 干净 staging：464 个文件 / 479 MB
[pack] Windows Hello 原生插件：155 KB
[pack] 产物版本校验通过：Electron 45.6.1 / Chromium 156.0.8078.129
[pack] 签名状态：NotSigned（发布门禁）
```

既有的来源校验、往返校验、白名单闸、签名门禁全部照旧通过。

## 7. 产物体积

| 项 | 大小 |
| --- | --- |
| `view_gate_win.node` | 158,720 B（约 155 KB） |
| 解包目录总文件数 | 1 |

相对 479 MB 的运行时，可以忽略。

## 8. 仍未做

1. **接线到 `view-gate.ts` 做 A 档**：现在只加了启动日志，用户查看密码仍然走 C 档；
2. **二级降级** `CredUIPromptForWindowsCredentials`（Win10 且 Hello 不可用）；
3. ~~**公开包签名是否覆盖 `.node`**~~ —— **已修（2026-12-08 审计 P2）**。

   审计指出：公开包包含 Windows Hello 的原生模块，而门禁只检查
   `manifest.executable.signature`——主程序验签成功时，`.node` 仍可能未签名随包发布。

   现在：
   - `pack-win.cjs` 在打包后枚举产物里的 `.node`，提供证书时用**同一份证书**
     （`scripts/authenticode.cjs` 的 `signAuthenticode`）补签，并把每个模块的
     `file` / `bytes` / `sha256` / Authenticode 状态写进 `manifest.json` 的 `nativeModules`；
   - 公开包若仍有未验证的原生模块直接**拒绝产出**；
   - `scripts/release-gate.cjs` **不信任清单**：扫产物里的 `.node` 逐个重新验签，
     并要求清单逐个登记且 `verified === true`；`releaseBlockers` 也会显式列出未验证项。

   这条修复同时关掉了原先"清单谎报已签名"的账目漏洞。

## 9. 复核

```powershell
cd app
npm run native:build     # 编译插件（需要 VS 2022 + Windows SDK）
npm run pack:win         # 完整打包

node scripts/probe-native-packaged.cjs dist/win-preview/win-unpacked   # PASS 6/6
```
