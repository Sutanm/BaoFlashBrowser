# 156 上 Flash 字体修复是否随升级带过来：分层核对

- 日期：2026-12-06
- 状态：**已核对（结论为「三层都在」）；156 上的像素级观感未复验，本轮刻意不做**
- 起因：有人问「142 时代那个字体修复（Flash 拿不到字体名单 → 渲染成宋体，应该雅黑），
  升级到 156 之后，那修复是内核的还是 Electron 的？有没有随着升级带过来？」
- 前置：[Flash 中文文本渲染根因与修复（142）](../2026-11-27-flash-font-rendering.md) ·
  [内核迁移 156](../2026-12-05-kernel-migration-156.md) · [内核补丁记录 §0](../../kernel/README.md#0-当前运行时唯一权威数值)

---

## 1. 结论

**问题里的前提要修正一处：它不是「内核还是 Electron」的二选一，而是三层，且没有一层落在
Electron 本体。**

| 层 | 根因（142 时代定位） | 142 的修法 | 156 现状 |
| --- | --- | --- | --- |
| **A** 字体族（"宋体感"主因） | Flash 80% 的文本 `face` 为空，走宿主 `PPB_BrowserFont_Trusted` 的通用字族，由 WebPreferences 的字体映射表解析；Electron 的 `font_defaults` 把该表填成系统 UI 字体 | **应用层**：`createPageView` 里显式 `defaultFontFamily` | ✅ 原样在，且已打进成品包 |
| **B** 光栅化样式（"更黑更粗"主因） | 插件进程没有 WebView，`WebFontRenderStyle::Set*()` 永远没人调，全局量一直是默认值 | **内核补丁**（142-0009 ②）：`LowerToken()` 前 `SetupFontRenderStyle()` | ✅ 随 PPAPI 重新移植进来了 |
| **C** `PreCacheFontForFlash` 桥接 | M138 删掉整条转发链（`ppb_flash_thunk.cc` 留成空转） | **内核补丁**（142-0009 ①） | ✅ 同 B |

**为什么 A 落在应用层而不是 Electron**：Electron 的 `shell/browser/font_defaults.cc` 在 142 与
156 两棵树里**逐字节相同**（SHA-256 均为 `89353C868910BFDF…`），zh-CN 的字体资源
`locale_settings_win_zh-CN.xtb` 也**逐字节相同**：

```xml
<translation id="IDS_STANDARD_FONT_FAMILY">,Noto Sans SC,Noto Sans CJK SC,Microsoft YaHei</translation>
<translation id="IDS_SANS_SERIF_FONT_FAMILY">,Noto Sans SC,Noto Sans CJK SC,Microsoft YaHei</translation>
```

这不是「上游某版修好了，升级就带过来」的东西——它两版都是同一个值，而本机装着
`C:\Windows\Fonts\NotoSansSC-VF.ttf`，所以永远先命中 `Noto Sans SC`。**这条只能靠应用层显式覆盖，
换内核不会改变它。**

---

## 2. 逐层证据

### 2.1 A 层（应用层）

代码在 [`app/src/main/browser-window.ts:594-597`](../../../app/src/main/browser-window.ts)：

```ts
defaultFontFamily: {
  standard: 'Microsoft YaHei',
  sansSerif: 'Microsoft YaHei'
}
```

引入提交 `48a31c0 fix(flash): 对齐 Flash 中文文本的字体族与光栅化样式`（2026-11-27），
**未被 156 迁移触碰**。

**成品包里有**：`app/dist/win-preview/win-unpacked/resources/app.asar` 内 `defaultFontFamily`
出现 1 次，值为 `Microsoft YaHei`（156 打包产物，`electron-builder.config.cjs` 的 `files: ['out/**/*']`）。

**运行时实测**（现役 kernel `45.6.1`，即 `app/.runtime/win-x64/electron.exe`，
SHA-256 `03A73189…8C064`）：同一个进程里开两个窗口，一个不传 `defaultFontFamily`、一个传，
用 canvas 量同一串拉丁文本宽度：

| 窗口 | `sans-serif` | `Noto Sans SC` | `Microsoft YaHei` | 判读 |
| --- | --- | --- | --- | --- |
| 不传（模拟丢掉 A） | **129.48** | 129.48 | 135.64 | 通用字族 = Noto |
| 传了（现产品） | **135.64** | 129.48 | 135.64 | 通用字族 = 雅黑 |

即：**去掉这一项，通用字族立刻回落到 Noto；加上就是雅黑**，与 142 报告 §4 的
「删掉该项宋体观感立即复现」一致。

> **这条实测的边界**：测量跑在**渲染进程**里，证明的是
> 「`WebPreferences.defaultFontFamily` → `standard_font_family_map[kCommonScript]`」这条链路在 156 上仍然生效；
> 它**不是**在 Flash 插件进程里量的。插件进程读的是同一张表——156 树的
> `content/child/browser_font_resource_trusted.cc:176-191` 里 `PPFontDescToWebFontDesc`
> 走 `GetFontFromMap(prefs.standard_font_family_map, kCommonScript)`，而
> `content/renderer/pepper/ppapi_preferences_builder.cc:23-26` 把 WebPreferences 的四张字体表
> 直接拷进插件进程的 `ppapi::Preferences`——所以结论可迁移，但「Flash 实际取到了雅黑」
> 这一步本轮没有直接观测。
> （这两个文件在构建树 `D:\electron-build-156` 里，不在本仓库，故不挂链接。）

### 2.2 B / C 层（内核）

156 树（`D:\electron-build-156\cr\src`，HEAD `b24d26ab2e72a`）：

| 文件:行 | 内容 |
| --- | --- |
| `content/ppapi_plugin/ppapi_thread.cc:88` | `SetupFontRenderStyle()` 定义 |
| `content/ppapi_plugin/ppapi_thread.cc:405` | 在 `g_target_services->LowerToken()`（:407）**之前**调用 |
| `content/ppapi_plugin/ppapi_thread.cc:265` | `PpapiThread::PreCacheFontForFlash()` → `ChildThreadImpl::PreCacheFont()` |
| `ppapi/thunk/ppb_flash_thunk.cc:113` | `PpapiGlobals::Get()->PreCacheFontForFlash(logfontw)`（`PreLoadFontWin` 已非空转） |
| `ppapi/proxy/plugin_globals.cc:242` | `PluginGlobals::PreCacheFontForFlash()` 转发到 delegate |
| `ppapi/proxy/plugin_proxy_delegate.h:35` | 纯虚声明 |
| `ppapi/shared_impl/ppapi_globals.h:131` | 默认空实现（非插件 globals 不受影响） |
| `ppapi/thunk/ppb_flash_thunk.cc:179/197/216/234` | 四个 `&PreLoadFontWin` 函数表槽位都在 |

**来源**：不是 `git apply` 142 的 `docs/kernel/0009-ppapi-flash-font-pipeline.patch`，而是
**PPAPI 重新移植**的提交 `73eba81ae524c port(ppapi): 迁移到 Chromium 156.0.8078.129`（2026-12-05 21:27，
`content/ppapi_plugin/ppapi_thread.cc` 为 `481 insertions / 0 deletions` 整文件回归）。

这也是为什么 `runtime-manifest.json` 把 `0009-ppapi-flash-font-pipeline.patch` 登记在
**`unusedPatches`** 而不是 `patches`：那是**账目口径**（这份 .patch 不是 156 二进制的构成），
不代表修法被放弃。该字段的 `unusedPatchesNote` 第 4 类已经写明这条：

> PPAPI 三份（0001 插件路径 / 0002 进程沙箱 / 0009 字体管线）属于 **142 谱系**：它们的内容已经以
> 「重新移植」的形式进入 156，不是直接 apply 这三份 .patch。

**与 142 的等价性**：`SetupFontRenderStyle()` 函数体在两棵树里我逐行比过，**内容一致**
（142 在 `:85`，156 在 `:88`，差的只是注释块位置）。光栅化下游也没变：
`third_party/blink/renderer/platform/fonts/win/font_platform_data_win.cc` 与
`.../web_font_render_style.cc` 在 142 与 156 两棵树里**逐字节相同**——也就是说 B 的机制在
156 上不依赖上游改动，修法仍然成立。

### 2.3 二进制验证（最硬的一条）

「源码里有」不等于「装的那个 exe 里有」。现役运行时做了三级核对：

1. `app/.runtime/win-x64/electron.exe` 的 SHA-256 = `03A7318987C72695A8F520F38F75C124992E3FFDE5154587AFD3514726D5C064`
   = `D:\electron-build-156\cr\src\out\Rel\electron.exe`，且与 `runtime-manifest.json` 的
   `files` 登记一致（`npm run runtime:check` 通过）；
2. 该 exe 的 PE `CodeView` GUID / age = `2169787a15ffde744c4c44205044422e` / `1`，
   与 `out/Rel/electron.exe.pdb` 的 PDB 流头**完全相同** → 这份 PDB 就是这个 exe 的符号；
3. 该 PDB 里含以下符号：

```
?PreCacheFontForFlash@PpapiThread@content@@EEAAXPEBX@Z
?PreCacheFontForFlash@PluginGlobals@proxy@ppapi@@EEAAXPEBX@Z
?PreCacheFontForFlash@PpapiGlobals@ppapi@@UEAAXPEBX@Z
SetupFontRenderStyle                                  （ppapi_thread.obj 模块流内）
```

**判读**：带完整 B/C 的 `ppapi_thread.cc` / `plugin_globals.cc` / `ppb_flash_thunk.cc`
确实编进了这个 exe。

> **方法论备忘（会误导人的坑）**：直接对 `electron.exe` 用 `findstr` 搜
> `SetupFontRenderStyle` / `PreCacheFontForFlash` 会**全部落空**（`exit=1`）——这两个是内部
> 符号名，Release 二进制里没有字符串，只有 PDB 里有。**不要在 exe 上搜符号名来判断补丁在不在**。
> 反过来，`GetFontRenderParams` 在 exe 里搜得到，但那只是上游到处都有的名字，不能当证据。

---

## 3. 156 上**没有**做的事（诚实边界）

| 项 | 状态 |
| --- | --- |
| B 层的 12px 中文墨量 / 半调边缘像素量化对比 | **未做**。142 有这张表（[§5](../2026-11-27-flash-font-rendering.md)，修复前 8564 半调像素 → 修复后 2438，老平台 2540），156 上没重跑 |
| B 层的并排 1:1 截图肉眼比对 | **未做** |
| 插件进程侧直接观测 `PPB_BrowserFont_Trusted` 的解析结果 | **未做**（2.1 的实测在渲染进程，见该节边界说明） |
| 浏览器侧是否仍向插件进程下发 `--ppapi-subpixel-rendering-setting` / `--ppapi-antialiased-text-enabled` | **本轮未查**。`ppapi_plugin_main.cc` 的消费侧在 142/156 两版一致（都用这两个 switch 灌 `WebFontRendering::SetAntialiasedTextEnabled` / `SetLCDTextEnabled`），但下发侧没核 |
| 156 报告里对字体的记录 | **一个字都没有**。[迁移报告](../2026-12-05-kernel-migration-156.md) 的 7 个问题全是拖动/测试假设；[156 进游戏记录](2026-12-04-156-flash-ingame.md) 的三个特有缺陷是 `navigator.plugins`、上下颠倒、`skip_orb`，都不涉及字体 |

**所以本报告能说的是**：三层修复在 156 上**结构与二进制层面都在**，A 层有运行时实测，
B/C 层只有代码与符号证据，**没有 156 上的观感证据**。要补的是那张量化表，不是链路。

---

## 4. 顺带发现的两处文档问题

1. **`docs/kernel/README.md` §0 的数值过期**：该处写 `279,162,368 B / 7258143571A114C5…`，
   而现役 exe 实际是 **279,163,392 B / `03A73189…8C064`**（`runtime-manifest.json` 是对的）。
   成因应该是 2026-12-06 打进 `sharedimage-refcount`（`b24d26ab2e72a`）后重建了二进制，
   manifest 跟着改了、§0 的 `大小 / SHA-256` 那一行没回头改。
   这正好踩在文档地图 §2 那条「内核口径只看 §0 与 manifest」上——**两处已经不一致，需要对齐**。
2. **`defaultFontFamily` 只设了 `standard` 与 `sansSerif`**，`serif` / `monospace` 仍走默认。
   142 报告 §7 第 2 条已经预警过：「若出现某处字变宋体，优先怀疑 SWF 显式请求了 `_serif`」。
   156 的 zh-CN 表里 `IDS_SERIF_FONT_FAMILY` 是 `,Noto Serif SC,Noto Serif CJK SC,Simsun`，
   本机装着 `NotoSerifSC-VF.ttf` —— 也就是说**如果某个 SWF 走 serif，仍会拿到 Noto Serif**。
   这是既有缺口，不是 156 引入的回归。

---

## 5. 复现方法

**A 层运行时实测**（不需要改产品代码）：

```js
// 两个 BrowserWindow，一个传 defaultFontFamily 一个不传，量同一串拉丁文本
const c = document.createElement('canvas').getContext('2d')
c.font = '12px sans-serif'
c.measureText('Pickatang 0123 iIl1 ABC').width
// 不传 → 129.48（= Noto Sans SC）；传了 → 135.64（= Microsoft YaHei）
```

> 用**拉丁文本**量，不要用汉字：汉字等宽，`皮卡堂汉字骨直` 在任何中文正文字体下量出来都是 84，
> 四组数字完全相同，看起来像「配置无效」，实际上什么都没测到（本轮先踩了这个坑）。

**B/C 层**：

```powershell
# 1. 二进制与 PDB 同源
#    exe 的 PE CodeView GUID+age  ==  pdb 的 PDB 流头 GUID+age
# 2. PDB 里有符号（注意：不能在 exe 上搜）
cmd /c "findstr /C:PreCacheFontForFlash `"D:\electron-build-156\cr\src\out\Rel\electron.exe.pdb`""
```

---

## 6. 一句话回答

**这个修复不是 Electron 的，是「应用层一项配置 + 内核两处补丁」，三层都随 156 带过来了**——
应用层那项配置本来就不受换内核影响；内核两处随 PPAPI 重新移植（`73eba81ae524c`）进了 156，
并已用 exe↔PDB 同源 + 符号存在做过二进制级确认。**唯一的空白是 156 上没有重做 12px 中文的
像素级量化对比**，链路是通的，观感没量。
