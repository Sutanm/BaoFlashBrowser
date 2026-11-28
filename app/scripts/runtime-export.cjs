const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')
const runtimeLayout = require('./runtime-layout.cjs')

/**
 * 导出自编译内核运行时，供其它机器搭建开发环境。
 *
 * 两种包（差异只在于是否带 Adobe 插件）：
 * - `--internal`（默认）：**含** `pepflashplayer64.dll`。开发环境跑 `npm run smoke` 需要它
 *   （`flash`、`plugin-input` 两条 PPAPI 用例），与 `pack:win` 的 internal profile 定位一致。
 *   **只能在私有仓库 / draft release / 受限云盘内部分发。**
 * - `--byop`：不含 Adobe 二进制，许可最干净；没有插件时那两条用例会跳过并说明原因。
 */
const root = resolve(__dirname, '..')
const mode = process.argv.includes('--byop') ? 'byop' : 'internal'

/** `--name=value` 形式的参数（只用于脚本间传递，不给终端用户记）。 */
function argValue(name) {
  const prefix = `--${name}=`
  const hit = process.argv.find((arg) => arg.startsWith(prefix))
  return hit === undefined ? undefined : hit.slice(prefix.length)
}

/**
 * `--runtime-root=<dir>` / `--out=<zip>`：往返门禁与二次导出用。
 *
 * 默认值保持原样（`.runtime/win-x64` → `dist/runtime-win-x64-<tag>-<mode>.zip`），
 * 所以手工用法不受影响。门禁**必须**能指定输入与输出，否则它校验的不是本次要发布的东西，
 * 而且会把开发者已经导出的同名归档删掉（2026-11-28 审计 P2）。
 */
const runtime = argValue('runtime-root') ? resolve(argValue('runtime-root')) : join(root, '.runtime', 'win-x64')
const outOption = argValue('out')
const plugin = join(runtime, 'pepflashplayer64.dll')

if (!existsSync(join(runtime, 'electron.exe'))) {
  console.error(`缺少 ${join(runtime, 'electron.exe')}：先按 docs/kickoff/dev-environment.md 准备运行时。`)
  process.exit(1)
}
if (mode === 'internal' && !existsSync(plugin)) {
  console.error(`internal 包需要 ${plugin}（BYOP 插件请自行放到该目录）。`)
  console.error('若只想要不含 Adobe 二进制的包，用 --byop。')
  process.exit(1)
}

const repoManifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))
const kernelTag = repoManifest.kernel?.tag ?? 'unknown-kernel'

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()
}

/**
 * 归档内容 = **白名单**（`scripts/runtime-layout.json`），不是整个目录。
 *
 * 2026-11-28 审计 P1：原先 `walk()` 遍历整个 `.runtime/win-x64`，于是内核备份
 * （`electron.exe.bak` / `electron.exe.before-0010`）与重复嵌套的 `locales/locales/`
 * （440 个文件 / 108 MB）全都进了归档。白名单同时解决了「归档体积」与「来路可解释」。
 *
 * 顺带把 `RUNTIME-MANIFEST.json` 挡在外面（它本来也不在白名单里）：否则二次导出会把它
 * 按**旧内容**写进 `files` 再覆盖该文件，下一次导入就会报「清单声明了不存在的文件」
 * （审计 P2，见 `runtime-import.cjs` 的校验顺序）。
 */
const profile = mode === 'byop' ? 'public' : 'internal'
const allowed = runtimeLayout.listAllowed(runtime, profile)

/** 导出前再对一遍仓库清单：来源不对的运行时不该被做成"可分发的归档"。 */
const problems = []
for (const rel of allowed) {
  const key = `.runtime/win-x64/${rel}`
  const expected = repoManifest.files?.[key]
  if (!expected) continue
  const actual = sha256(join(runtime, rel))
  if (actual !== expected) problems.push(`${rel}\n  期望 ${expected}\n  实际 ${actual}`)
}
if (problems.length > 0) {
  console.error('运行时与仓库清单不一致，拒绝导出：')
  for (const line of problems) console.error(`  ✘ ${line}`)
  console.error('换内核/插件后请更新 app/scripts/runtime-manifest.json 并在提交信息里写明来源。')
  process.exit(1)
}

const files = {}
for (const rel of allowed) files[rel] = sha256(join(runtime, rel))
const skipped = mode === 'byop' && existsSync(plugin) ? ['pepflashplayer64.dll'] : []
const dropped = runtimeLayout.unexpected(runtime, profile)
if (dropped.length > 0) {
  console.warn(`[export] 运行时目录里有 ${dropped.length} 个文件不在白名单，未进归档：${dropped.slice(0, 5).join(', ')}${dropped.length > 5 ? ' …' : ''}`)
}

const staging = mkdtempSync(join(root, '.runtime', 'export-'))
try {
  // 逐文件复制白名单内容：不再整目录 cpSync，归档里物理上只有该有的东西。
  for (const rel of allowed) {
    const to = join(staging, rel)
    mkdirSync(join(to, '..'), { recursive: true })
    cpSync(join(runtime, rel), to)
  }
  const manifest = {
    product: 'BaoFlashBrowser Next · 开发运行时',
    profile: mode,
    internalOnly: mode === 'internal',
    kernel: repoManifest.kernel,
    exportedAt: new Date().toISOString(),
    exportedFrom: process.env.COMPUTERNAME ?? 'unknown',
    node: process.version,
    files,
    note: mode === 'internal'
      ? '含 Adobe Flash Player 二进制（BYOP 插件的内部副本）。仅限内部分发，不得公开上传。'
      : '不含 Adobe 二进制；把 pepflashplayer64.dll 放到 .runtime/win-x64/ 后 PPAPI 用例才会运行。'
  }
  require('node:fs').writeFileSync(join(staging, 'RUNTIME-MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8')

  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  const zip = outOption ? resolve(outOption) : join(dist, `runtime-win-x64-${kernelTag}-${mode}.zip`)
  mkdirSync(join(zip, '..'), { recursive: true })
  rmSync(zip, { force: true })

  // Windows 自带 Compress-Archive（项目只在 Windows 上构建）
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const result = spawnSync(powershell, [
    '-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path '${join(staging, '*').replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal`
  ], { stdio: 'inherit', windowsHide: true })
  if (result.status !== 0) {
    console.error('压缩失败。')
    process.exit(1)
  }

  const sizeMb = (statSync(zip).size / 1024 / 1024).toFixed(0)
  console.log('')
  console.log(`已导出：${zip}`)
  console.log(`  包类型：${mode}${mode === 'internal' ? '（含 Adobe 插件，仅限内部分发）' : '（不含 Adobe 二进制）'}`)
  console.log(`  内核：${kernelTag}（${repoManifest.kernel?.commit ?? '未知 commit'}）`)
  console.log(`  文件：${Object.keys(files).length} 个，${sizeMb} MB${skipped.length ? `；排除 ${skipped.join(', ')}` : ''}`)
  console.log(`  ZIP SHA-256：${sha256(zip)}`)
  console.log('')
  console.log('发布与取用见 docs/kickoff/dev-environment.md §2；对方用：')
  console.log(`  npm run runtime:import -- <下载到的 zip>`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
