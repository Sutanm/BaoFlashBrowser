const { existsSync, readdirSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

/**
 * 内核补丁账目自检（2026-11-28 审计 P2）。
 *
 * 背景：`scripts/runtime-manifest.json` 里那份 `patches` 曾经漏记 0009——而 0009 确实在交付的
 * `electron.exe` 里。清单对二进制的哈希是诚实的，对「这个二进制由哪些补丁构成」却不诚实，
 * 于是内核不可复现：拿着清单重建，得到的不是同一个东西。
 *
 * 这个脚本把账目钉死成四条可执行规则：
 * 1. `docs/kernel/*.patch` 里的**每一份**补丁都必须被登记（`patches` / `pendingPatches` /
 *    `unusedPatches` 三选一）。新增补丁忘了登记 → 失败。
 * 2. 三个清单**两两不相交**：一份补丁不能既"已应用"又"待构建"。
 * 3. 登记过的路径必须真实存在（防止改名/删文件后清单指向空气）。
 * 4. `kernel.patch`（构建标识里那一条）必须落在 `patches` 里。
 *
 * 它只读仓库，不碰内核树，也不判断「补丁内容对不对」——那需要重建才能回答。
 */
const root = resolve(__dirname, '..')
/**
 * 补丁路径是**仓库根**相对的（`docs/kernel/...` 与 `app/` 平级），不是 `app/` 相对。
 * 清单里 `.runtime/win-x64/...` 与 `vendor/...` 才是 app 相对——两类路径混在一份清单里，
 * 这个区别必须写清楚，否则校验会全部指向空气。
 */
const repoRoot = resolve(root, '..')
const manifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))
const kernel = manifest.kernel ?? {}
const problems = []

const normalize = (entry) => String(entry).replaceAll('\\', '/')
const toSet = (list, label) => {
  const set = new Set()
  for (const entry of list ?? []) {
    const path = normalize(entry)
    if (set.has(path)) problems.push(`${label} 里有重复项：${path}`)
    set.add(path)
  }
  return set
}

const applied = toSet(kernel.patches, 'patches')
const pending = toSet(kernel.pendingPatches, 'pendingPatches')
const unused = toSet(kernel.unusedPatches, 'unusedPatches')

// 2. 两两不相交
for (const [leftName, left, rightName, right] of [
  ['patches', applied, 'pendingPatches', pending],
  ['patches', applied, 'unusedPatches', unused],
  ['pendingPatches', pending, 'unusedPatches', unused]
]) {
  for (const path of left) {
    if (right.has(path)) problems.push(`${path} 同时出现在 ${leftName} 与 ${rightName}`)
  }
}

// 3. 登记的路径都要存在
for (const [label, set] of [['patches', applied], ['pendingPatches', pending], ['unusedPatches', unused]]) {
  for (const path of set) {
    if (!existsSync(join(repoRoot, path))) problems.push(`${label} 指向不存在的文件：${path}`)
  }
}

// 1. 目录里的补丁都要登记
const patchDir = join(repoRoot, 'docs', 'kernel')
const files = existsSync(patchDir)
  ? readdirSync(patchDir).filter((name) => name.endsWith('.patch')).map((name) => `docs/kernel/${name}`)
  : []
for (const file of files) {
  if (!applied.has(file) && !pending.has(file) && !unused.has(file)) {
    problems.push(`${file} 没有登记：请加进 kernel.patches / pendingPatches / unusedPatches 之一（并写明来源）`)
  }
}

// 4. 构建标识里的那一条必须已应用
if (kernel.patch) {
  const primary = normalize(kernel.patch)
  if (!applied.has(primary)) problems.push(`kernel.patch（构建标识用的补丁）不在 patches 里：${primary}`)
  if (pending.has(primary)) problems.push(`kernel.patch 是"待构建"状态，但 tag 声称它已经生效：${primary}`)
}

if (problems.length > 0) {
  console.error('内核补丁账目不一致：')
  for (const line of problems) console.error(`  ✘ ${line}`)
  console.error('\n账目规则见 app/scripts/kernel-manifest-check.cjs 的文件头。')
  process.exit(1)
}

console.log(`内核补丁账目一致：已应用 ${applied.size} 份、待构建 ${pending.size} 份、未采用 ${unused.size} 份；` +
  `目录内共 ${files.length} 份 .patch。`)
if (pending.size > 0) {
  console.warn(`  ! 待构建：${[...pending].join(', ')}`)
  console.warn('    这些补丁**不在**当前 electron.exe 里；重建内核后要移进 patches 并更新 files 里的 exe 哈希。')
}
