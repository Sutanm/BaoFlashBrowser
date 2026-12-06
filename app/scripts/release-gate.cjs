const { spawnSync } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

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
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const repoManifest = JSON.parse(readFileSync(join(root, 'scripts', 'runtime-manifest.json'), 'utf8'))

const problems = []
if (manifest.profile !== 'public') problems.push(`产物 profile 不是 public：${String(manifest.profile)}`)
if (manifest.runtimeInput?.verified !== true) problems.push('产物使用的运行时来源未通过校验')
if (manifest.executable?.signature?.verified !== true) {
  problems.push(`产物签名未通过验证：${String(manifest.executable?.signature?.status)}`)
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

console.log('\n[gate] 公开发布门禁通过：签名有效、内核版本同源、成品前台冒烟全绿。')
