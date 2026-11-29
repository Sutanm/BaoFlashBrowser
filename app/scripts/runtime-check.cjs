const { createHash } = require('node:crypto')
const { existsSync, readFileSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')
const runtimeLayout = require('./runtime-layout.cjs')

/**
 * 本地开发环境的自检（换机器 / 重装 / 拉新分支后先跑这个）。
 *
 * 我们用的是**自编译内核**，它不在仓库里（`.runtime/` 被忽略），所以新机器上最常见的失败
 * 不是代码问题，而是「运行时缺失或来路不对」。这个脚本把结论说清楚并给出下一步命令。
 */
const root = resolve(__dirname, '..')
const manifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()
}

const problems = []
const warnings = []
const lines = []

const plugin = join(root, '.runtime', 'win-x64', 'pepflashplayer64.dll')
const runtime = join(root, '.runtime', 'win-x64', 'electron.exe')

if (!existsSync(runtime)) {
  problems.push('.runtime/win-x64/electron.exe 不存在')
} else {
  const actual = sha256(runtime)
  const expected = manifest.files['.runtime/win-x64/electron.exe']
  if (actual !== expected) {
    problems.push(`运行时内核 SHA-256 与清单不符\n  期望 ${expected}\n  实际 ${actual}`)
  } else {
    lines.push(`内核 electron.exe 匹配（${manifest.kernel?.tag ?? '未知 tag'}，${(statSync(runtime).size / 1024 / 1024).toFixed(0)} MB）`)
  }
}

for (const [file, expected] of Object.entries(manifest.files)) {
  if (file.startsWith('.runtime/')) continue
  const path = join(root, file)
  if (!existsSync(path)) {
    problems.push(`缺少随仓库文件：${file}`)
    continue
  }
  const actual = sha256(path)
  if (actual !== expected) problems.push(`SHA-256 不符：${file}`)
}

if (!existsSync(plugin)) {
  warnings.push('未检测到 pepflashplayer64.dll：原生引擎将停用（BYOP，开发时可自行放置到 .runtime/win-x64/）')
} else {
  const expected = manifest.files['.runtime/win-x64/pepflashplayer64.dll']
  const actual = sha256(plugin)
  if (expected && actual !== expected) {
    warnings.push(`插件 SHA-256 与清单不同（可能是自行准备的其他版本）\n  期望 ${expected}\n  实际 ${actual}`)
  } else {
    lines.push('PPAPI 插件匹配（原生引擎可用）')
  }
}

/**
 * 白名单自检（2026-11-28 审计 P1）。
 *
 * 本文件原来是「只检查清单里声明过的文件」，所以 `.runtime/win-x64` 里多出来的
 * `electron.exe.bak` / `electron.exe.before-0010` / 重复嵌套的 `locales/locales/`
 * 全都看不见——而它们会被整目录复制进产物与归档。
 *
 * 现在反向枚举一遍，并按「能不能一眼看懂」聚合成摘要（否则重复嵌套目录会刷 440 行）：
 * - 命中 `forbidden*`（内核备份、运行时清单、重复嵌套目录）→ **失败**，这是会污染产物的一类；
 * - 其余不在白名单的文件 → **警告**，提示要么删掉、要么显式加进 `runtime-layout.json`。
 */
const runtimeDir = join(root, '.runtime', 'win-x64')
let runtimeUnusable = !existsSync(runtime)
if (existsSync(runtimeDir)) {
  const forbidden = runtimeLayout.forbidden(runtimeDir)
  const forbiddenSet = new Set(forbidden)
  const extra = runtimeLayout.unexpected(runtimeDir).filter((rel) => !forbiddenSet.has(rel))
  const missing = runtimeLayout.missingRequired(runtimeDir)

  /** 把「嵌套目录」折叠成一行：locales/locales/（440 项）。 */
  const prefixes = (runtimeLayout.layout.forbiddenPrefixes ?? []).map((prefix) => prefix.replaceAll('\\', '/'))
  const grouped = []
  const loose = []
  for (const rel of forbidden) {
    const prefix = prefixes.find((entry) => rel.startsWith(entry))
    if (prefix) {
      const bucket = grouped.find((entry) => entry.prefix === prefix)
      if (bucket) bucket.count += 1
      else grouped.push({ prefix, count: 1 })
    } else {
      loose.push(rel)
    }
  }

  if (loose.length > 0 || grouped.length > 0) {
    const detail = [
      ...loose.slice(0, 6).map((rel) => `    ${rel}`),
      ...(loose.length > 6 ? [`    …（另有 ${loose.length - 6} 个同类文件）`] : []),
      ...grouped.map((entry) => `    ${entry.prefix}（重复嵌套目录，${entry.count} 项）`)
    ].join('\n')
    problems.push(
      `运行时目录里有 ${forbidden.length} 个不该存在的文件——它们会被整目录复制进产物与归档：\n${detail}\n` +
      '  内核备份请移到 .runtime/backup/；重复嵌套目录可直接删除。'
    )
  }
  for (const rel of missing) problems.push(`运行时缺少必需文件：${rel}`)
  if (extra.length > 0) {
    warnings.push(
      `运行时目录里有 ${extra.length} 个文件不在白名单（不会进产物，建议删掉或加进 scripts/runtime-layout.json）：\n    ` +
      extra.slice(0, 5).join('\n    ') + (extra.length > 5 ? `\n    …（另有 ${extra.length - 5} 项）` : '')
    )
  }
  if (forbidden.length === 0 && missing.length === 0) lines.push('运行时目录只有白名单文件（无内核备份/重复嵌套目录）')
}

for (const line of lines) console.log(`  ✔ ${line}`)
for (const line of warnings) console.warn(`  ! ${line}`)
for (const line of problems) console.error(`  ✘ ${line}`)

if (problems.length > 0) {
  if (runtimeUnusable) {
    console.error(`
本地运行时不可用。两种恢复方式：

A. 从已有环境的机器复制（推荐，几分钟）
   在旧机器：  Compress-Archive -Path app\\.runtime\\win-x64 -DestinationPath runtime-win-x64.zip
   在新机器：  Expand-Archive runtime-win-x64.zip -DestinationPath app\\.runtime
   然后：      npm run runtime:check

B. 自己重建内核（数小时，需要 VS BuildTools + depot_tools + 约 100GB 磁盘）
   见 docs/kernel/README.md「重建与验证」；
   组装 dist：pwsh -NoProfile -File scripts\\assemble-kernel-dist.ps1 -Out <cr\\src\\out\\Rel> -Dist <dist>
   刷新运行时：npm run runtime:prepare -- <dist>

细节见 docs/kickoff/dev-environment.md。
`)
  } else {
    console.error('\n运行时本身可用，但目录内容不合规（见上面 ✘）。修好这几项再打包；它会影响产物与归档的内容。')
  }
  process.exit(1)
}

console.log('\n本地运行时可用。下一步：npm run smoke（用例数量以 scripts/test.cjs 为准）')
