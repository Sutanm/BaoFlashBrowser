# 第三方组件与许可（内部验证包）

本包是**内部 Win x64 验证包**，不是对外发布版本。对外分发前必须逐项确认下列许可与合规事项。

以下版本对应 [仓库登记的 156 运行时](../docs/kernel/README.md#0-当前运行时唯一权威数值)。

## 随包组件

| 组件 | 版本 | 用途 | 许可 | 状态 |
| --- | --- | --- | --- | --- |
| Electron | 45.6.1（自编译） | 应用外壳与运行时 | MIT | ✅ `licenses/LICENSE.electron` 随包 |
| Chromium | 156.0.8078.129（自编译，支持 PPAPI） | 浏览器内核 | BSD-style + 大量第三方许可 | ✅ 自编译源码树生成的 `licenses/LICENSES.chromium.html` 随包。见 [许可文件来源](licenses/README.md) |
| Ruffle | 0.8.0 | Flash 模拟引擎（`vendor/ruffle/`） | MIT OR Apache-2.0 | ✅ 许可文本随包（`vendor/ruffle/LICENSE_MIT`、`LICENSE_APACHE`） |
| [Violentmonkey](https://github.com/violentmonkey/violentmonkey/releases/tag/v2.50.0) | MV3 2.50.0 | 内置用户脚本扩展 | MIT | 许可文本随包（`vendor/violentmonkey/LICENSE`） |
| Adobe Flash Player（PPAPI 插件） | 29.0.0.171 | 原生 Flash 引擎 | **Adobe 最终用户许可协议** | **BYOP**：公开包采用 BYOP，内部验证包可含插件。公开包用户自行把 `pepflashplayer64.dll` 放到 `<exe目录>\flash\`；用户没放时应用会**自动发现本机已安装的那一份**（系统 Macromed、Chrome/Chromium 的 PepperFlash 等，只读不复制），我们只负责加载本机已有文件，不提供来源与下载方式 |

## 已知缺口（对外发布门禁）

1. **代码签名**：默认构建不签名。提供 `WIN_CSC_LINK`（或 `CSC_LINK`）+ `CSC_KEY_PASSWORD`
   时 `pack:win` 会走 electron-builder 的签名流程，并在产物清单里记录签名状态；未签名时
   `manifest.json` 会明确标记 `signed: false`。对外分发前必须签名并验证签名链。
2. **内部包携带 Flash 插件**：`pack:win` 的 internal profile 会带 Adobe 二进制，仅供内部验证、**不得对外分发**；对外用 `pack:win:public`（BYOP，产物不含 Adobe 二进制）。
3. **独立复建**：内核依赖仓库外的补丁与本机环境（`docs/kernel/README.md`），独立复建与
   依赖校验尚未完成。

## 校验方式

`npm run pack:win` 会：

1. 用 `scripts/runtime-manifest.json` 校验内核 EXE、PPAPI 插件、Ruffle 和 Violentmonkey 资源的 SHA-256；
2. 检查包内 Flash 插件有且只有一份；
3. 用 **`licenses/PROVENANCE.json` 的来源锚**校验许可文件：两份文件的 SHA-256 必须与锚一致，
   锚里的内核版本必须同时等于运行时清单与**产物 EXE 实测版本**（只查"存在且非空"不算校验）；
4. 用 `ELECTRON_RUN_AS_NODE=1 electron.exe -p process.versions` 读产物自报的
   Electron / Chromium 版本，与清单逐项比对；
5. 读取代码签名状态（Authenticode 真校验）；
6. 以上检查在 `.cache/pack-staging/<profile>` 上完成。通过后把常规成品整体换进
   `dist/win-preview`。未签名公开预览仅供内部验收，单独保存到 `.cache/unsigned-public-preview`；
7. 在产物根目录写 `manifest.json`，记录组件哈希、许可与签名状态、内核 tag 以及上面的门禁清单。

公开发布请走 `npm run gate:release`：它把公开打包、产物复核与同一份签名成品的前台冒烟串起来，
并拒绝允许未签名、跳过归档往返或放宽运行时来源校验的环境选项。

若确认是有意的内核更新，需同步更新清单并在提交信息里写明新内核的来源与 tag。
