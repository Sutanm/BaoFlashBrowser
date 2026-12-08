const { statSync } = require('node:fs')
const { dirname, isAbsolute } = require('node:path')
const { kernel } = require('./scripts/runtime-manifest.json')

/**
 * 签名只在提供证书时才接入（发布门禁）。
 *
 * - 未提供证书时用 `signExecutable: false` 跳过签名，仍将图标写入 Windows EXE。
 * - 提供 `WIN_CSC_LINK`/`CSC_LINK`（electron-builder 的标准证书入口，可以是 pfx 路径或 base64）
 *   时打开签名，并允许资源编辑；`CSC_KEY_PASSWORD` 提供密码。
 */
const canSign = Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK)

module.exports = {
  appId: 'com.baoflashbrowser.next',
  electronVersion: kernel.versions.electron,
  // `vendor/` 里是版本固定的 Ruffle 运行时（见 vendor/ruffle/PROVENANCE.md），
  // 主进程按 app.getAppPath() 读取，必须打进 asar。
  // 原生插件（Windows Hello 门禁 A 档）只收 .node。
  //
  // `native/view-gate/build/` 下还有 obj/pdb/lib/vcxproj 这些中间产物，
  // 收进去只会让包变大。
  //
  // 插件用静态 CRT（/MT）编译，dumpbin /DEPENDENTS 确认只依赖系统 DLL，
  // 所以不需要额外带 vcruntime140.dll。
  //
  // 注意：原生模块**不能从 asar 里加载**（process.dlopen 要真实路径），
  // 所以下面必须配 asarUnpack；解包后落在 resources/app.asar.unpacked/ 下，
  // 主进程的加载器会显式兜底（见 src/main/native-view-gate.ts）。
  files: ['out/**/*', 'vendor/**/*', 'native/**/*.node'],
  asarUnpack: ['native/**/*.node'],
  extraResources: [{ from: 'assets/next-icon.ico', to: 'assets/next-icon.ico' }],
  // PPAPI 插件随**内核 dist 目录**进入 `win-unpacked/`（与 `BaoFlashBrowser Next.exe` 同目录），
  // `plugins.ts` 的候选路径里有 `dirname(process.execPath)`，因此不需要再复制一份到
  // `resources/`——之前用 extraResources 会让包里出现两份相同的 30MB DLL（审计 P2）。
  //
  // 许可文件必须随包（审计 P2 / 发布门禁）：NOTICE.md 说明组件与缺口，
  // licenses/ 下是 Electron 本体许可与 Chromium 第三方许可（来源见 licenses/README.md）。
  extraFiles: [
    { from: 'NOTICE.md', to: 'NOTICE.md' },
    { from: 'licenses', to: 'licenses' }
  ],
  npmRebuild: false,
  electronDist() {
    const executable = process.env.ELECTRON_EXEC_PATH
    if (!executable || !isAbsolute(executable) || !statSync(executable, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('请将 ELECTRON_EXEC_PATH 指向自编译 Electron 的绝对路径。')
    }
    return dirname(executable)
  },
  win: {
    icon: 'assets/next-icon.ico',
    // `signExecutable` 只作用于主 exe；`native/view-gate/build/Release/` 下的
    // `view_gate_win.node` 是产物里的另一个原生二进制，签名工具默认不会碰它。
    //
    // 2026-12-08 起由 `scripts/pack-win.cjs` 在打包后**单独补签**（同一份
    // WIN_CSC_LINK/CSC_LINK 证书，见 `scripts/authenticode.cjs` 的 signAuthenticode），
    // 并把每个 `.node` 的 sha256 与 Authenticode 状态写进 `manifest.json` 的
    // `nativeModules`；`scripts/release-gate.cjs` 会对实物逐个重新验签并要求清单一致
    // （审计 P2：主程序验签通过时，原生模块不能未经签名随包发布）。
    signExecutable: canSign
  }
}
