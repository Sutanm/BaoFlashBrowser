const { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } = require('node:fs')
const { join, relative, resolve } = require('node:path')

/**
 * 自编译内核 dist 的**文件白名单**（2026-11-28 审计 P1）。
 *
 * 为什么需要它：打包（electron-builder 的 `electronDist`）与运行时归档（`runtime-export.cjs`）
 * 原先都是**整目录复制**，于是 `.runtime/win-x64` 里任何东西都会进产物——包括内核备份
 * （`electron.exe.bak` / `electron.exe.before-0010`）和一整份重复嵌套的 `locales/locales/`
 * （实测 440 个文件 / 108 MB）。而所有既有门禁都是「点名检查清单里声明过的文件」，
 * 多出来的东西天然不在检查范围内，所以永远看不见。
 *
 * 结论：**只有白名单是收敛的**。加 `exclude: '*.bak'` 只会把 `.before-0011` 留给下一轮。
 * 白名单放在 `runtime-layout.json`（入库、可 review、可 diff），本文件只做机械执行。
 *
 * 三条路共用同一份规则：
 * 1. `pack-win.cjs` → `stageInto()` 造一个**干净 staging 目录**，electron-builder 只看得到它；
 * 2. `runtime-export.cjs` → `listAllowed()` 决定归档里放什么；
 * 3. `runtime-check.cjs` → `unexpected()` / `missingRequired()` 在开发机上当场报错。
 */

const layout = require('./runtime-layout.json')

/** 所有相对路径一律用 posix 分隔符：Windows 的 `\` 会让 glob 与比较全部失效。 */
const toPosix = (path) => path.replaceAll('\\', '/')

/** 极简 glob → 正则：`*` 不跨 `/`，其余字符原样转义。只支持本项目用到的那几种形态。 */
function globToRegExp(pattern) {
  const escaped = toPosix(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replaceAll('\\*', '[^/]*')}$`)
}

const globMatchers = (layout.globs ?? []).map(globToRegExp)
const forbiddenBasenames = (layout.forbiddenBasenames ?? []).map(globToRegExp)
const forbiddenPaths = (layout.forbiddenPaths ?? []).map(toPosix)
const forbiddenPrefixes = (layout.forbiddenPrefixes ?? []).map(toPosix)

/** 该 profile 是否剔除某个文件（目前只有 public 剔 Adobe 插件）。 */
function excludedFor(profile) {
  return new Set((layout.profileExclude?.[profile] ?? []).map(toPosix))
}

/** 相对路径是否在白名单内（不看它是否真的存在）。 */
function isAllowed(rel, profile) {
  const path = toPosix(rel)
  if (excludedFor(profile).has(path)) return false
  if ((layout.files ?? []).some((entry) => toPosix(entry) === path)) return true
  return globMatchers.some((matcher) => matcher.test(path))
}

/** 递归列出目录下的所有文件（相对路径、posix 分隔符、已排序）。目录不存在时返回空数组。 */
function walk(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) visit(path)
      else out.push(toPosix(relative(dir, path)))
    }
  }
  visit(dir)
  return out.sort()
}

/** 白名单内且真实存在的文件（导出的输入、staging 的内容）。 */
function listAllowed(dir, profile = 'internal') {
  return walk(dir).filter((rel) => isAllowed(rel, profile))
}

/** 必需项缺失：`required` 的精确项 + `requiredGlobs` 至少要命中一个。 */
function missingRequired(dir, profile = 'internal') {
  const present = new Set(walk(dir).filter((rel) => isAllowed(rel, profile)))
  const missing = []
  for (const rel of layout.required ?? []) {
    if (!present.has(toPosix(rel))) missing.push(toPosix(rel))
  }
  for (const pattern of layout.requiredGlobs ?? []) {
    const matcher = globToRegExp(pattern)
    if (![...present].some((rel) => matcher.test(rel))) missing.push(pattern)
  }
  return missing
}

/** 目录里存在、但白名单没列的文件——这是 P1 的正脸，也是 `runtime-check` 该报的错。 */
function unexpected(dir, profile = 'internal') {
  return walk(dir).filter((rel) => !isAllowed(rel, profile))
}

/**
 * 命中「就算白名单写错也不该进产物」的黑名单（备份件、归档清单、重复嵌套目录）。
 *
 * 三种粒度刻意分开，别混用：
 * - `forbiddenBasenames`：任意层级都拦（`.bak` 出现在哪里都可疑）；
 * - `forbiddenPaths`：只拦**包根**那个确切路径——运行时目录里的 `README.md` 会落到包根，
 *   而 `licenses/README.md` 是合法许可文件（2026-11-28 实测：把它写进 basenames 会误报）；
 * - `forbiddenPrefixes`：整棵重复嵌套目录。
 */
function forbidden(dir) {
  const hits = []
  const pathSet = new Set(forbiddenPaths)
  for (const rel of walk(dir)) {
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    if (pathSet.has(rel)) {
      hits.push(rel)
      continue
    }
    if (forbiddenBasenames.some((matcher) => matcher.test(name))) {
      hits.push(rel)
      continue
    }
    if (forbiddenPrefixes.some((prefix) => rel.startsWith(prefix))) hits.push(rel)
  }
  return hits
}

/**
 * 造一个只有白名单文件的干净目录。
 *
 * 打包前用它顶替 `.runtime/win-x64` 传给 electron-builder：产物里物理上不存在备份件，
 * 所以不需要「打完再删」。这比事后清理强的地方是：中间态也是干净的、可审计的。
 *
 * @returns {{ files: string[], bytes: number }}
 */
function stageInto(sourceDir, destDir, profile = 'internal') {
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  const files = listAllowed(sourceDir, profile)
  let bytes = 0
  for (const rel of files) {
    const from = join(sourceDir, rel)
    const to = join(destDir, rel)
    mkdirSync(join(to, '..'), { recursive: true })
    cpSync(from, to)
    bytes += statSync(to).size
  }
  return { files, bytes }
}

/** 产物自检：返回黑名单命中（打包后的 `win-unpacked` 用）。 */
function assertClean(dir) {
  return forbidden(dir)
}

module.exports = {
  layout,
  toPosix,
  globToRegExp,
  isAllowed,
  walk,
  listAllowed,
  missingRequired,
  unexpected,
  forbidden,
  stageInto,
  assertClean
}

/**
 * `node scripts/runtime-layout.cjs --sync <dir>`：打印当前目录的草案白名单，供人工 review。
 * 只打印，不写文件——「自动同步」会让白名单变成「目录的快照」，那就又回到整目录复制了。
 */
if (require.main === module) {
  const syncIndex = process.argv.indexOf('--sync')
  const target = syncIndex >= 0 ? process.argv[syncIndex + 1] : undefined
  if (!target) {
    console.error('用法：node scripts/runtime-layout.cjs --sync <runtime-dir>')
    process.exit(1)
  }
  const root = resolve(target)
  const actual = walk(root)
  const allowed = actual.filter((rel) => isAllowed(rel, 'internal'))
  const extra = actual.filter((rel) => !isAllowed(rel, 'internal'))
  const missing = missingRequired(root, 'internal')
  console.log(`目录：${root}`)
  console.log(`白名单命中 ${allowed.length} 个文件；多余 ${extra.length} 个；缺少必需项 ${missing.length} 个`)
  const show = (title, list) => {
    if (list.length === 0) return
    console.log(`\n${title}`)
    for (const rel of list.slice(0, 20)) console.log(`  ${rel}`)
    if (list.length > 20) console.log(`  …（另有 ${list.length - 20} 项，省略）`)
  }
  show('多余（不会进产物；若确有需要，把它们加进 runtime-layout.json）：', extra)
  show('缺少：', missing)
}
