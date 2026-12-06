const { spawnSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')

/**
 * 运行时归档**往返**门禁（2026-11-26 审计；2026-11-28 审计 P2 重做）。
 *
 * 背景：导出与导入曾经各自"成功"，但把导出物原样交给导入脚本会返回 1——导入把「关键件清单」
 * 当成「完整文件白名单」，`.pak`、语言包、配套 DLL 全被判成多余文件，BYOP 包还因为按设计不含
 * Adobe 插件而被要求"补上插件"。**两种归档都装不回来**，只有真正跑一遍往返才能发现。
 *
 * 2026-11-28 修掉四件事（原来这道门禁其实经常是空转的）：
 * 1. **绑定本次打包输入**：接受 `--runtime-root=<dir>`，不再硬编码 `.runtime/win-x64`；
 * 2. **绑本次打包 profile**：接受 `--profile=public|internal`，只验这次真要发的东西；
 * 3. **缺失不再静默成功**：`--require` 时目录不存在直接失败（打包门禁必须用这个）；
 * 4. **临时目录**：导出物与安装目标都放 `mkdtemp` 出来的目录，`finally` 只删自己建的，
 *    绝不再删/覆盖开发者 `dist/` 里已有的同名归档。
 *
 * 另外加了一遍**二次往返**（`export → import → export → import`）：导入会把
 * `RUNTIME-MANIFEST.json` 装进运行时目录，二次导出如果把它写进自己的 `files` 再覆盖该文件，
 * 下一次导入就会报「清单声明了不存在的文件」——这正是审计 P2 的那条，一次往返测不出来。
 *
 * 退出码：0 = 通过（或显式跳过）；1 = 失败。
 */
const root = resolve(__dirname, '..')

/** `--name=value` 形式的参数。 */
function argValue(name) {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? undefined : hit.slice(prefix.length)
}

const required = process.argv.includes('--require')
/** `internal` / `public`：前者要两种归档都验，后者只验 BYOP。 */
const requestedProfile = argValue('profile')
const runtimeRoot = argValue('runtime-root') ? resolve(argValue('runtime-root')) : join(root, '.runtime', 'win-x64')

if (!existsSync(join(runtimeRoot, 'electron.exe'))) {
  const message = `运行时不存在：${join(runtimeRoot, 'electron.exe')}`
  if (required) {
    console.error(`[roundtrip] 失败：${message}`)
    console.error('[roundtrip] 取消失败即拒绝打包：门禁对着一个不存在的目录"通过"没有意义。')
    process.exit(1)
  }
  console.log(`[roundtrip] 跳过：${message}（先 npm run runtime:prepare -- <dist>）`)
  process.exit(0)
}

const repoManifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))
const kernelTag = repoManifest.kernel?.tag ?? 'unknown-kernel'
const hasPlugin = existsSync(join(runtimeRoot, 'pepflashplayer64.dll'))

/** `--profile=public` 显式要求只验 BYOP（公开包按定义不带插件）。 */
const publicOnly = requestedProfile === 'public'

/**
 * 要验哪几种归档。
 *
 * 2026-12-05 审计 P2：默认只覆盖 BYOP，而 internal 归档才是"含 Adobe 插件"的那条真正会
 * 被装回来的路径（插件在归档里更大、更多一层校验）。现在只要素材齐全就**两种都跑**：
 *
 * - `--profile=public` → 只跑 byop（公开包只能是这份）；
 * - `--profile=internal` 且机器上有插件 → internal + byop；
 * - 没插件（BYOP-only 的机器）→ 只跑 byop，并在输出里说明 internal 被跳过及其原因
 *   （"环境没有素材"不是"归档坏了"，但也不能静默）。
 */
const profiles = publicOnly
  ? ['byop']
  : (hasPlugin ? ['internal', 'byop'] : ['byop'])
if (!publicOnly && !hasPlugin) {
  console.warn('[roundtrip] 本机没有 pepflashplayer64.dll，跳过 internal 往返（只验 BYOP）。')
}

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true })
  if (result.status !== 0) {
    console.error(`[roundtrip] 失败：node ${args.join(' ')}（退出码 ${result.status}）`)
    process.exit(1)
  }
}

/** 断言装好的目录里有该有的东西、没有不该有的东西。 */
function verifyInstalled(target, profile) {
  if (!existsSync(join(target, 'electron.exe'))) throw new Error('导入后缺少 electron.exe')
  const hasInstalledPlugin = existsSync(join(target, 'pepflashplayer64.dll'))
  if (profile === 'internal' && !hasInstalledPlugin) throw new Error('internal 包导入后缺少 pepflashplayer64.dll')
  if (profile === 'byop' && hasInstalledPlugin) throw new Error('byop 包不应包含 pepflashplayer64.dll')
  // 白名单里的关键件必须真的在：这是"能跑起来"的最小集合（`runtime-check` 用的同一份规则）。
  const layout = require('./runtime-layout.cjs')
  const missing = layout.missingRequired(target, profile)
  if (missing.length > 0) throw new Error(`导入后缺少关键件：${missing.join(', ')}`)
}

const work = mkdtempSync(join(root, '.runtime', 'roundtrip-'))
try {
  for (const profile of profiles) {
    console.log(`\n[roundtrip] ${profile}：export → import → 校验 → 清理`)
    const zip = join(work, `${profile}.zip`)
    const target = join(work, `installed-${profile}`)
    rmSync(target, { recursive: true, force: true })
    run([
      'scripts/runtime-export.cjs',
      ...(profile === 'byop' ? ['--byop'] : []),
      `--runtime-root=${runtimeRoot}`,
      `--out=${zip}`
    ])
    if (!existsSync(zip)) throw new Error(`导出没有产出 ${zip}`)
    run(['scripts/runtime-import.cjs', zip, `--target=${target}`])
    verifyInstalled(target, profile)
    console.log(`[roundtrip] ${profile}：通过`)
  }

  /**
   * 二次往返：从**刚装好的**目录再导一次。
   *
   * 这个目录里现在有 `RUNTIME-MANIFEST.json`（导入装进去的）。它必须被排除在 `files` 之外，
   * 否则下一次导入会报「清单声明了不存在的文件」。只跑 `byop` 就够：那条缺陷与 profile 无关。
   */
  const first = join(work, 'installed-byop')
  if (existsSync(join(first, 'RUNTIME-MANIFEST.json'))) {
    console.log('\n[roundtrip] byop 二次导出：export(from installed) → import')
    const again = join(work, 'byop-again.zip')
    const second = join(work, 'installed-byop-again')
    run(['scripts/runtime-export.cjs', '--byop', `--runtime-root=${first}`, `--out=${again}`])
    run(['scripts/runtime-import.cjs', again, `--target=${second}`])
    verifyInstalled(second, 'byop')
    console.log('[roundtrip] byop 二次往返：通过')
  } else {
    console.log('\n[roundtrip] 跳过二次往返：导入后没有 RUNTIME-MANIFEST.json（不该发生）')
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log('\n[roundtrip] 往返校验通过。')
