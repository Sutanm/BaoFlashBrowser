const { spawnSync } = require('node:child_process')
const { existsSync, readFileSync, readdirSync } = require('node:fs')
const { dirname, join, resolve } = require('node:path')
const { verifyAuthenticode } = require('./authenticode.cjs')

/**
 * 公开包发布门禁（2026-12-05 审计 P1）。
 *
 * 审计结论是「**已提交的版本还不能作为 M1 公开发布基线**」，原因是「成品门禁没有进发布链」：
 * `npm run check` 只跑类型检查 + 单测 + data + 应用冒烟，**没有一条会去启动真正的产物**；
 * 而 `smoke:packaged` 是独立的、想跑才跑的脚本。于是"156 已经能进游戏"这句结论，靠的是
 * 手工跑过一次成品，而不是一条可复现的门禁。
 *
 * 这个脚本把三件事串成一条命令：
 * 1. 用**公开 profile** 打包（不放松签名要求：`BAO_ALLOW_UNSIGNED_PUBLIC` 在这里被显式拒绝）；
 * 2. 复核产物自带 `manifest.json`：签名必须 `verified === true`、内核版本必须与
 *    `runtime-manifest.json` 同源、许可来源锚必须对得上；
 * 3. 在**同一份产物**上跑前台成品冒烟（`test.cjs packaged --public`）。
 *
 * 为什么第 3 步一定要 `--public`：`smoke:packaged` 会按产物自报的 profile 自选，若产物
 * 是 internal，public 用例会被跳过——那正是旧链路的漏洞（审计 P1 已记）。
 *
 * 用法：`npm run gate:release`（需要自编译运行时已就位、且提供真实签名证书）。
 */
const root = resolve(__dirname, '..')

function die(message, code = 1) {
  console.error(`\n[gate] ${message}`)
  process.exit(code)
}

if (process.env.BAO_ALLOW_UNSIGNED_PUBLIC === '1') {
  die('发布门禁不接受 BAO_ALLOW_UNSIGNED_PUBLIC=1：公开包必须真的通过 Authenticode 验证。', 2)
}
if (process.env.BAO_SKIP_RUNTIME_ROUNDTRIP === '1') {
  die('发布门禁不接受 BAO_SKIP_RUNTIME_ROUNDTRIP=1：运行时归档往返必须在链路里。', 2)
}
if (process.env.BAO_ALLOW_UNVERIFIED_RUNTIME === '1') {
  die('发布门禁不接受 BAO_ALLOW_UNVERIFIED_RUNTIME=1：内核来源必须通过哈希校验。', 2)
}
if (!process.env.WIN_CSC_LINK && !process.env.CSC_LINK) {
  die('发布门禁要求提供 WIN_CSC_LINK / CSC_LINK：未签名的公开包不是可发布产物。', 2)
}

const env = { ...process.env }
delete env.BAO_ALLOW_UNSIGNED_PUBLIC
delete env.BAO_PACK_PROFILE
delete env.BAO_SKIP_PACKAGED

function run(description, args, extraEnv = {}) {
  console.log(`\n[gate] ${description}：node ${args.join(' ')}`)
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...env, ...extraEnv }
  })
  if (result.error) die(`${description} 启动失败：${result.error.message}`)
  if (result.status !== 0) die(`${description} 失败（退出码 ${result.status}）`)
}

run('打包公开成品', ['scripts/pack-win.cjs', '--public'])

const manifestPath = join(root, 'dist', 'win-preview', 'win-unpacked', 'manifest.json')
if (!existsSync(manifestPath)) die(`产物缺少 manifest.json：${manifestPath}`)
const unpacked = dirname(manifestPath)
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const repoManifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))

/**
 * 产物里的原生二进制（2026-12-08 审计 P2）。
 *
 * 公开包包含 Windows Hello 的原生模块（`view_gate_win.node`）。旧门禁只检查
 * `manifest.executable.signature`——主程序验签成功时，原生模块仍可能未签名就发布。
 *
 * 这里**不信任清单**：直接扫产物里的 `.node`，逐个用系统 Authenticode 重新验签；
 * 同时要求清单把每一个都登记为 `verified === true`（账目与实物一致）。
 */
function findNativeModules(dir) {
  const found = []
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path, relativePath)
      else if (entry.name.toLowerCase().endsWith('.node')) found.push(relativePath)
    }
  }
  walk(dir, '')
  return found
}

const packedNative = findNativeModules(unpacked)
const declaredNative = Array.isArray(manifest.nativeModules) ? manifest.nativeModules : []

const problems = []
if (manifest.profile !== 'public') problems.push(`产物 profile 不是 public：${String(manifest.profile)}`)
if (manifest.runtimeInput?.verified !== true) problems.push('产物使用的运行时来源未通过校验')
if (manifest.executable?.signature?.verified !== true) {
  problems.push(`产物签名未通过验证：${String(manifest.executable?.signature?.status)}`)
}
// 原生模块：实物逐个验签 + 清单必须逐个登记且同样通过。
if (packedNative.length === 0) problems.push('公开产物里没有原生模块（Windows Hello 门禁会降级到 C 档）')
if (declaredNative.length === 0) problems.push('产物 manifest.json 没有登记原生模块的签名状态')
for (const relativePath of packedNative) {
  const result = verifyAuthenticode(join(unpacked, ...relativePath.split('/')))
  if (result.verified !== true) {
    problems.push(`原生模块未通过 Authenticode 验证：${relativePath}（${result.status}）`)
  }
}
for (const entry of declaredNative) {
  const file = typeof entry?.file === 'string' ? entry.file : ''
  if (!file || !packedNative.includes(file)) {
    problems.push(`清单登记的原生模块不在产物里：${file || '(缺少 file)'}`)
    continue
  }
  if (entry.signature?.verified !== true) {
    problems.push(`清单里的原生模块签名未通过：${file}（${String(entry.signature?.status)}）`)
  }
}
for (const key of ['electron', 'chromium']) {
  const expected = repoManifest.kernel?.versions?.[key]
  const actual = manifest.kernel?.versions?.[key]
  if (!expected) problems.push(`runtime-manifest.json 没有声明 kernel.versions.${key}`)
  else if (actual !== expected) problems.push(`产物内核 ${key}=${String(actual)}，清单=${expected}`)
}
if (manifest.flash?.bundled !== false) problems.push('公开产物不应随包携带 Adobe Flash')
if (problems.length > 0) {
  console.error('\n[gate] 产物复核失败：')
  for (const line of problems) console.error(`  ✘ ${line}`)
  process.exit(1)
}

run('前台成品冒烟（同一份产物）', ['scripts/test.cjs', 'packaged', '--public', '--foreground'],
  // 成品冒烟使用与本次清单相同的固定目录。
  { BAO_PACKAGED_ROOT: join(root, 'dist') })

console.log('\n[gate] 公开发布门禁通过：主程序与原生模块签名有效、内核版本同源、成品前台冒烟全绿。')
