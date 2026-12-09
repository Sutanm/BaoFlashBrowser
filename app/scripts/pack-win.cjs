const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { dirname, join, relative, resolve } = require('node:path')
const { build } = require('./build.cjs')
const runtimeLayout = require('./runtime-layout.cjs')
const { compareWithManifest } = require('./runtime-versions.cjs')

build()

// Windows Hello 原生插件（查看门禁 A 档）必须先编译。
//
// 为什么在这里拦：它是 gitignored 的构建产物（native/<name>/build/ 整个被忽略），
// 新克隆的仓库里没有。electron-builder 配置的 files 里写了 native 下的 .node，
// 但文件不存在时 electron-builder **不会报错**，只会静默打出一个没有 A 档的包
// —— 那种"看起来成功、功能少一块"的产物最难查。
//
// 所以在这里显式失败。
function assertNativeAddon() {
  const addon = join(root, 'native', 'view-gate', 'build', 'Release', 'view_gate_win.node')
  if (existsSync(addon)) {
    const bytes = statSync(addon).size
    console.log(`[pack] Windows Hello 原生插件：${(bytes / 1024).toFixed(0)} KB`)
    return
  }
  console.error('[pack] 缺少 Windows Hello 原生插件：')
  console.error(`       ${addon}`)
  console.error('       先执行 `npm run native:build`（需要 VS 2022 生成工具 + Windows SDK）。')
  console.error('       缺了它，产物里的查看门禁会静默降级为 C 档（自定义查看密码）。')
  process.exit(1)
}

const root = resolve(__dirname, '..')
const PROFILE = process.argv.includes('--public') || process.env.BAO_PACK_PROFILE === 'public'
  ? 'public'
  : 'internal'
const unsignedPreview = PROFILE === 'public' && process.env.BAO_ALLOW_UNSIGNED_PUBLIC === '1'
const stagingName = unsignedPreview ? 'unsigned-public' : PROFILE
const dist = unsignedPreview ? join(root, '.cache', 'unsigned-public-preview') : join(root, 'dist')
mkdirSync(dist, { recursive: true })

/**
 * 常规产物输出到 `dist/win-preview`。未签名公开预览使用独立目录，避免覆盖正式产物。
 *
 * 之前每次用 `mkdtempSync` 生成 `win-preview-<随机>`，每条打包验证都留下 ~450MB，
 * 开发几天就攒到几 GB。固定目录替换同类产物，避免不断累积。
 * 历史遗留的随机目录一并清掉。
 *
 * **但产物先落在暂存目录**（2026-12-05 审计 P1）：旧实现让 electron-builder 直接写发布目录，
 * 于是"签名门禁拒绝"发生在 EXE 已经写进 `dist/win-preview/` 之后——拒绝归拒绝，一份
 * 未签名、没有本次清单的成品照样躺在发布目录里等人误用。现在所有校验都在暂存目录上做完，
 * 只有全部通过才整体移入发布目录。
 */
const output = join(dist, 'win-preview')
/**
 * 暂存目录：与成品目录同盘，让目录可以通过 `rename` 整体替换。
 * 成品冒烟使用固定路径，打包过程中的文件不会进入该路径。
 */
const stagingRoot = join(root, '.cache', 'pack-staging')
const stagingOutput = join(stagingRoot, stagingName)

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()
}

/**
 * 来源门禁（2026-11-23 审计 P2）。
 *
 * 原先只比较"所选输入与产物的 EXE 大小"，无法证明输入是我们批准的自编译内核。
 * 现在按 `scripts/runtime-manifest.json` 逐项校验 SHA-256：内核 EXE、PPAPI 插件、
 * Ruffle 运行时。任何一项不匹配即失败——除非显式设置
 * `BAO_ALLOW_UNVERIFIED_RUNTIME=1`（内核开发者换版本时用，且必须在提交信息里写明来源）。
 */
function verifyProvenance() {
  const manifestPath = join(root, 'scripts/runtime-manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const allowUnverified = process.env.BAO_ALLOW_UNVERIFIED_RUNTIME === '1'
  // 校验**实际会被打包的那份运行时**：electron-builder 从 ELECTRON_EXEC_PATH 所在目录复制，
  // 而仓库清单里的路径是 `.runtime/win-x64/...`。两者可能不是同一个目录（审计 P1）。
  const execPath = process.env.ELECTRON_EXEC_PATH ? resolve(process.env.ELECTRON_EXEC_PATH) : undefined
  const runtimeDir = execPath ? dirname(execPath) : join(root, '.runtime', 'win-x64')
  if (execPath && !existsSync(execPath)) {
    console.error(`[pack] ELECTRON_EXEC_PATH 指向不存在的文件：${execPath}`)
    process.exit(1)
  }
  const problems = []
  for (const [relative, expected] of Object.entries(manifest.files)) {
    // public 是 BYOP：运行时里本来就可以没有 Adobe 插件，产物反正会剔除。
    if (PROFILE === 'public' && relative.endsWith('pepflashplayer64.dll')) continue
    // 清单里混了两类路径：`.runtime/win-x64/...`（运行时输入，按实际目录解析）与
    // `vendor/...`（应用资源，按应用根目录解析）。
    const inRuntime = relative.startsWith('.runtime/win-x64/')
    const rel = inRuntime ? relative.slice('.runtime/win-x64/'.length) : relative
    const file = inRuntime ? join(runtimeDir, rel) : join(root, rel)
    if (!existsSync(file)) {
      problems.push(`缺少文件：${rel}`)
      continue
    }
    const actual = sha256(file)
    if (actual !== expected) problems.push(`SHA-256 不符：${rel}\n  期望 ${expected}\n  实际 ${actual}`)
  }
  let verified = true
  if (problems.length > 0) {
    const detail = problems.join('\n')
    if (allowUnverified) {
      console.warn(`[pack] 跳过来源校验（BAO_ALLOW_UNVERIFIED_RUNTIME=1）：\n${detail}`)
      verified = false
    } else {
      console.error(`[pack] 内核/插件来源校验失败（目录：${runtimeDir}）：\n${detail}\n`)
      console.error('[pack] 如果确实换了内核或插件，请更新 app/scripts/runtime-manifest.json 并在提交信息里写明来源与 tag。')
      console.error('[pack] 临时放行（不推荐）：设置 BAO_ALLOW_UNVERIFIED_RUNTIME=1。')
      process.exit(1)
    }
  } else {
    console.log(`[pack] 来源校验通过（目录 ${runtimeDir}，内核 tag ${manifest.kernel?.tag ?? '未知'}）：${Object.keys(manifest.files).length} 个文件`)
  }
  // 声明必须来自**本次实际校验的输入**：未通过校验时不能沿用仓库内核 tag。
  return { ...manifest, verified, runtimeDir }
}

const manifestSource = verifyProvenance()

/**
 * **不再**在开头删发布目录（2026-12-05 审计 P1）。
 *
 * 旧实现先 `rmSync(output)` 再打包：本次如果在中途失败（来源不符 / 往返失败 / 签名拒绝），
 * 发布目录里既没有新产物、也没有上一次那份可用产物，只留一堆历史随机目录。
 * 现在发布目录只在最后一步被整体替换（见 `publish()`），失败时它保持原样。
 */
rmSync(stagingOutput, { recursive: true, force: true })
for (const entry of readdirSync(dist, { withFileTypes: true })) {
  if (entry.isDirectory() && /^win-preview-/.test(entry.name) && entry.name !== 'win-preview') {
    rmSync(join(dist, entry.name), { recursive: true, force: true })
  }
}


const signingRequested = Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK)
if (PROFILE === 'internal' && signingRequested && process.env.BAO_ALLOW_SIGN_INTERNAL !== '1') {
  console.error('[pack] 内部包携带 Adobe Flash 插件，默认不允许签名（签名＝背书分发该二进制）。')
  console.error('[pack] 若明确知晓风险且仅用于内部审计，设置 BAO_ALLOW_SIGN_INTERNAL=1。')
  process.exit(1)
}
console.log(`[pack] profile=${PROFILE}${signingRequested ? '（已请求签名）' : ''}`)

/** 插件是 BYOP 素材：内部包需要它，公开包必须把它剔掉。 */
const runtimeDir = manifestSource.runtimeDir
const plugin = join(runtimeDir, 'pepflashplayer64.dll')
if (PROFILE === 'internal' && !existsSync(plugin)) {
  console.error(`缺少 ${plugin}，先运行 npm run runtime:prepare。`)
  process.exit(1)
}

/**
 * 发布门禁（2026-11-26 审计；2026-11-28 审计 P2 重做）：**导出物必须能被导入脚本装回来**。
 *
 * 位置和参数都是这次重做的重点：
 * - 必须放在 `PROFILE` 与 `verifyProvenance()` **之后**——否则它对着 `.runtime/win-x64`
 *   验了半天，真正要打包的却是 `ELECTRON_EXEC_PATH` 指的另一个目录；
 * - 必须把 `--runtime-root` 与 `--profile` 传下去，并带 `--require`：目录不存在时**失败**
 *   而不是"跳过并返回 0"（旧实现让这道门禁在缺运行时的机器上一直空转）；
 * - 归档落在临时目录里（脚本自己 mkdtemp），不再删/覆盖 `dist/` 里已有的同名归档。
 *
 * 慢（约 2–3 分钟，含二次往返），但比发布一个装不回来的归档便宜。
 */
if (process.env.BAO_SKIP_RUNTIME_ROUNDTRIP !== '1') {
  console.log(`[pack] 运行时归档往返校验（profile=${PROFILE}，目录 ${runtimeDir}）`)
  const roundtrip = spawnSync(process.execPath, [
    join(__dirname, 'runtime-roundtrip.cjs'),
    `--profile=${PROFILE}`,
    `--runtime-root=${runtimeDir}`,
    '--require'
  ], {
    stdio: 'inherit',
    windowsHide: true
  })
  if (roundtrip.status !== 0) {
    console.error('运行时归档往返校验失败：导出物装不回来，拒绝打包。')
    process.exit(roundtrip.status ?? 1)
  }
}

/**
 * 必须显式把 `ELECTRON_EXEC_PATH` 传给 electron-builder。
 *
 * 踩过的坑（2026-11-23）：未设置该变量时 electron-builder 会**静默下载官方 Electron**
 * 来打包，产物大小 210MB（自编译运行时 232MB），`smoke:packaged` 因此报
 * `flash:timeout bridge-unavailable`——因为官方内核没有 PPAPI 补丁。
 */
const electronExecutable = process.env.ELECTRON_EXEC_PATH ?? join(root, '.runtime', 'win-x64', 'electron.exe')
if (!existsSync(electronExecutable)) {
  console.error(`找不到自编译 Electron：${electronExecutable}，先运行 npm run runtime:prepare。`)
  process.exit(1)
}
if (dirname(resolve(electronExecutable)) !== resolve(runtimeDir)) {
  console.error(`[pack] 来源校验目录与 ELECTRON_EXEC_PATH 不是同一个：${runtimeDir} vs ${dirname(electronExecutable)}`)
  process.exit(1)
}

/**
 * 干净 staging（2026-11-28 审计 P1）。
 *
 * electron-builder 的 `electronDist` 是**整目录复制**：来源目录里有什么，产物里就有什么。
 * 于是内核备份（`electron.exe.bak` / `electron.exe.before-0010`）和一整份重复嵌套的
 * `locales/locales/`（实测 445 个文件）都会进公开包——而所有既有门禁都只检查
 * 「清单里声明过的文件」，看不见多出来的东西。
 *
 * 这里先按 `scripts/runtime-layout.json` 的白名单造一份干净目录，让 electron-builder
 * 物理上只可能看到白名单文件。产物因此**不需要事后清理**，中间态也是可审计的。
 *
 * 注意：staging 路径只通过 spawnSync 的 `env` 传下去，**不能**写回 `process.env`——
 * `verifyProvenance()` 是读 `process.env.ELECTRON_EXEC_PATH` 决定校验哪个目录的。
 */
const staging = join(root, '.cache', 'runtime-staging', stagingName)
const staged = runtimeLayout.stageInto(runtimeDir, staging, PROFILE)
const stagedMissing = runtimeLayout.missingRequired(staging, PROFILE)
if (stagedMissing.length > 0) {
  console.error(`[pack] 白名单必需的运行时文件缺失：\n${stagedMissing.join('\n')}`)
  console.error('[pack] 检查 scripts/runtime-layout.json 与 .runtime 目录；换内核后新增的文件要显式加进白名单。')
  process.exit(1)
}
const stagedExecutable = join(staging, 'electron.exe')
if (!existsSync(stagedExecutable)) {
  console.error(`[pack] staging 里没有 electron.exe：${staging}`)
  process.exit(1)
}
// 体积先记下来：打包结束后 staging 就被删了（见 spawnSync 之后）。
const stagedSize = statSync(stagedExecutable).size
console.log(`[pack] 干净 staging：${staged.files.length} 个文件 / ${(staged.bytes / 1024 / 1024).toFixed(0)} MB（目录 ${staging}）`)
const dropped = runtimeLayout.unexpected(runtimeDir, PROFILE)
if (dropped.length > 0) {
  // 只提示不失败：开发机上有备份件是正常流程（见 docs/reports/2026-11-28-devtools-handoff.md §2）。
  // 真要它失败请跑 `npm run runtime:check`。
  console.warn(`[pack] 来源目录里 ${dropped.length} 个文件不在白名单，已被排除（不会进产物）：${dropped.slice(0, 5).join(', ')}${dropped.length > 5 ? ' …' : ''}`)
}

assertNativeAddon()

const result = spawnSync(process.execPath, [
  require.resolve('electron-builder/cli.js'),
  '--config', 'electron-builder.config.cjs',
  // **写暂存目录**：发布目录只在全部校验通过之后才被替换（见文件头与末尾的 `publish()`）。
  `--config.directories.output=${stagingOutput}`,
  '--win', '--x64', '--dir', '--publish', 'never'
], {
  cwd: root,
  stdio: 'inherit',
  // 隐藏宿主里跑时不要弹出控制台窗口。
  windowsHide: true,
  // 只把 staging 路径传下去（见上面的注释：不能写回 process.env）。
  env: { ...process.env, ELECTRON_EXEC_PATH: stagedExecutable }
})

// 打包读完即弃：staging 有 400+ MB，留着没有价值，删掉免得磁盘上多一份运行时。
rmSync(staging, { recursive: true, force: true })

if (result.error) throw result.error
process.exitCode = result.status ?? 1
if (result.status !== 0) process.exit()

/** 产物自检：内核来源、插件唯一性、许可文件、白名单黑名单。 */
const unpacked = join(stagingOutput, 'win-unpacked')
const packaged = join(unpacked, 'BaoFlashBrowser Next.exe')
const runtimeSize = stagedSize
const packagedSize = statSync(packaged).size
// PE 资源写入会让产物与运行时差几十字节到几 KB；差到 MB 级说明换了内核。
// 签名/资源编辑会改变 PE 体积，有证书时放宽到 1MB。
const sizeTolerance = process.env.WIN_CSC_LINK || process.env.CSC_LINK ? 1024 * 1024 : 128 * 1024
if (Math.abs(packagedSize - runtimeSize) > sizeTolerance) {
  console.error(
    `打包产物不是自编译内核：运行时 ${runtimeSize} 字节，产物 ${packagedSize} 字节。` +
    ' 请确认 ELECTRON_EXEC_PATH 指向自编译 Electron。'
  )
  process.exit(1)
}

/**
 * 白名单黑名单闸（2026-11-28 审计 P1）：产物里**不允许**出现内核备份、运行时清单、
 * 重复嵌套目录。staging 已经让这些文件进不来，所以这里是第二道闸——它同时防住
 * 「白名单被放宽」与「electron-builder 自己带进来」两种情况。
 */
const junk = runtimeLayout.assertClean(unpacked)
if (junk.length > 0) {
  console.error(`产物包含不该发布的东西：\n${junk.join('\n')}`)
  console.error('检查 scripts/runtime-layout.json 的 forbidden* 与 staging 流程。')
  process.exit(1)
}

const pluginCopies = []
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (entry.name === 'pepflashplayer64.dll') pluginCopies.push(path)
  }
}
walk(unpacked)
if (PROFILE === 'public') {
  // BYOP：公开包不带任何 Adobe 二进制。现在插件在 staging 阶段就被剔掉了，所以这里
  // 期望**零份**；仍然是删除 + 清零断言两步，防的是「白名单或 profileExclude 被改错」。
  for (const copy of pluginCopies) rmSync(copy, { force: true })
  const leftover = []
  const rescan = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) rescan(path)
      else if (entry.name === 'pepflashplayer64.dll') leftover.push(path)
    }
  }
  rescan(unpacked)
  if (leftover.length > 0) {
    console.error(`公开包仍包含 Flash 插件：\n${leftover.join('\n')}`)
    process.exit(1)
  }
  console.log('[pack] 公开包已剔除 Flash 插件（BYOP：由用户自行放到 <exe目录>\\flash\\）')
} else {
  if (pluginCopies.length !== 1) {
    console.error(`包内 Flash 插件应有且只有一份，实际 ${pluginCopies.length} 份：\n${pluginCopies.join('\n')}`)
    process.exit(1)
  }
  if (sha256(pluginCopies[0]) !== sha256(plugin)) {
    console.error('包内 Flash 插件与来源文件不一致。')
    process.exit(1)
  }
}

const notice = join(unpacked, 'NOTICE.md')
if (!existsSync(notice)) {
  console.error('包内缺少 NOTICE.md（第三方组件与许可说明）。')
  process.exit(1)
}

/**
 * 许可文件：**按来源锚校验，不是"存在且非空"**（2026-12-05 审计 P1）。
 *
 * 旧实现只查 `size > 0`，于是「142 的 Chromium credits 打进了 156 的包」这件事完全看不见
 * ——那正是上一轮的实际产物。现在 `licenses/PROVENANCE.json` 记着两份文件的 SHA-256 与
 * 它们所属的内核版本，这里三条一起核：
 * 1. 文件哈希与来源锚一致（文件确实是锚里那份，不是被随手替换的近似物）；
 * 2. 来源锚声明的内核版本与 `runtime-manifest.json` 的 `kernel.versions` 一致；
 * 3. 来源锚声明的内核版本与**这次实际打包的二进制**报出来的版本一致（`runtime-versions`）。
 */
function verifyLicenses(unpackedDir, expectedVersions, actualVersions) {
  const problems = []
  const provenancePath = join(root, 'licenses', 'PROVENANCE.json')
  if (!existsSync(provenancePath)) {
    problems.push('缺少 licenses/PROVENANCE.json：许可文件没有来源锚，无法证明它属于当前内核')
    return problems
  }
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'))
  const anchored = provenance?.kernel?.versions
  if (!anchored || typeof anchored !== 'object') {
    problems.push('licenses/PROVENANCE.json 没有 kernel.versions')
  } else if (expectedVersions) {
    if (anchored.electron !== expectedVersions.electron || anchored.chromium !== expectedVersions.chromium) {
      problems.push(
        '许可来源锚与运行时清单的内核版本不一致：' +
        `锚 ${String(anchored.electron)}/${String(anchored.chromium)}，` +
        `清单 ${String(expectedVersions.electron)}/${String(expectedVersions.chromium)}`
      )
    }
  }
  if (actualVersions && anchored) {
    if (anchored.electron !== actualVersions.electron || anchored.chromium !== actualVersions.chromium) {
      problems.push(
        '许可来源锚与**实际打包的二进制**版本不一致（许可不是这个内核的）：' +
        `锚 ${String(anchored.electron)}/${String(anchored.chromium)}，` +
        `实测 ${actualVersions.electron}/${actualVersions.chromium}`
      )
    }
  }
  for (const [name, entry] of Object.entries(provenance.files ?? {})) {
    const packed = join(unpackedDir, 'licenses', name)
    if (!existsSync(packed) || statSync(packed).size === 0) {
      problems.push(`包内缺少许可文件：licenses/${name}`)
      continue
    }
    const expected = String(entry.sha256 ?? '').toUpperCase()
    if (!expected) {
      problems.push(`licenses/PROVENANCE.json 没有声明 ${name} 的 sha256`)
      continue
    }
    const actual = sha256(packed)
    if (actual !== expected) problems.push(`许可文件与来源锚不符：licenses/${name}\n  期望 ${expected}\n  实际 ${actual}`)
  }
  return problems
}

/** 产物里实际运行的那些文件报出的版本（E45.6.1 / Chromium 156.0.8078.129）。 */
const packedVersions = compareWithManifest(packaged, manifestSource)
if (!packedVersions.ok) {
  console.error(`[pack] 产物版本校验失败：\n${packedVersions.problems.map((line) => `  ✘ ${line}`).join('\n')}`)
  console.error('[pack] 版本只有一处权威：runtime-manifest.json 的 kernel.versions。换内核时三处（清单、启动器、成品断言）必须同源。')
  process.exit(1)
}
console.log(`[pack] 产物版本校验通过：Electron ${packedVersions.actual.electron} / Chromium ${packedVersions.actual.chromium}`)

const licenseProblems = verifyLicenses(unpacked, manifestSource.kernel?.versions, packedVersions.actual)
if (licenseProblems.length > 0) {
  console.error(`[pack] 许可文件校验失败：\n${licenseProblems.map((line) => `  ✘ ${line}`).join('\n')}`)
  console.error('[pack] 换内核后要重新生成 licenses/ 下的文件，并同步 licenses/PROVENANCE.json 与 runtime-manifest.json。')
  process.exit(1)
}

/**
 * 代码签名状态（发布门禁）——**真校验**，不是「有没有证书表」。
 *
 * 旧实现只解析 PE 证书目录大小，把「有签名块」当成「签名有效」；审计用系统检查证明那不等价
 * （本轮公开包实际是 NotSigned）。现在走 scripts/authenticode.cjs：
 * signtool → PowerShell Get-AuthenticodeSignature → 都不可用时只报「无法验证」。
 */
const { verifyAuthenticode, signAuthenticode } = require('./authenticode.cjs')

function signatureStatus(exe) {
  const result = verifyAuthenticode(exe)
  return {
    signed: result.signed,
    verified: result.verified,
    status: result.verified ? 'Valid' : result.status,
    signer: result.signer,
    tool: result.tool
  }
}
const signature = signatureStatus(packaged)

/**
 * 产物里的原生二进制（`.node`）——Windows Hello 门禁 A 档的插件
 * （2026-12-08 审计 P2）。
 *
 * `electron-builder` 的 `win.signExecutable` **只签主 exe**，`asarUnpack` 出来的
 * `native/view-gate/build/Release/view_gate_win.node` 不会被碰。旧门禁只看
 * `manifest.executable.signature`，于是主程序验签通过时，这个原生模块仍可能未签名
 * 随包发布——公开包必须对**每一个**原生二进制单独验签。
 */
function findNativeModules(dir) {
  const found = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.toLowerCase().endsWith('.node')) found.push(path)
    }
  }
  walk(dir)
  return found
}

const nativeFiles = findNativeModules(unpacked)
if (nativeFiles.length === 0) {
  console.error('产物里没有原生模块（native/**/*.node）：Windows Hello 查看门禁会降级到 C 档。')
  console.error('检查 electron-builder.config.cjs 的 files/asarUnpack 与 native/view-gate 构建产物。')
  process.exit(1)
}
/**
 * 提供证书时用**同一份证书**补签原生模块；未提供证书时保持原样，
 * 但下面的清单会把真实签名状态记下来（不会因为主 exe 签了就谎报）。
 */
if (signingRequested) {
  for (const file of nativeFiles) {
    const result = signAuthenticode(file)
    if (!result.ok) {
      console.error(`[pack] 原生模块签名失败：${relative(unpacked, file)}（${result.reason}）`)
      if (result.output) console.error(result.output)
      process.exit(1)
    }
    console.log(`[pack] 已签名原生模块：${relative(unpacked, file)}`)
  }
}
const nativeModules = nativeFiles.map((file) => ({
  file: relative(unpacked, file).split('\\').join('/'),
  bytes: statSync(file).size,
  sha256: sha256(file),
  signature: signatureStatus(file)
}))
const unverifiedNative = nativeModules.filter((entry) => entry.signature.verified !== true)
if (PROFILE === 'public' && !unsignedPreview && unverifiedNative.length > 0) {
  console.error('[pack] 公开包的原生模块未通过 Authenticode 验证，拒绝产出：')
  for (const entry of unverifiedNative) console.error(`  ✘ ${entry.file}（${entry.signature.status}）`)
  console.error('[pack] 原生模块必须单独签名：提供有效证书后 pack-win 会自动补签并验签。')
  process.exit(1)
}
/**
 * 公开包必须**真的签名有效**才允许产出（2026-11-28 审计）。
 *
 * 旧实现只把 `Authenticode=NotSigned` 写进 `manifest.releaseBlockers` 然后照样成功退出，
 * 于是「功能 smoke 全绿」很容易被读成「可以发布」——而实际产物根本没有签名。
 * 发布门禁的意义就在于：不满足条件时**构建失败**，而不是留下一条谁都不会去读的清单文字。
 *
 * 内部预览（`BAO_ALLOW_UNSIGNED_PUBLIC=1`）仍然放行，但会继续把这一条写进 releaseBlockers。
 */
if (PROFILE === 'public' && signature.verified !== true && !unsignedPreview) {
  console.error(`[pack] 公开包未通过 Authenticode 验证（${signature.status}），拒绝产出。`)
  console.error('[pack] 提供 WIN_CSC_LINK / CSC_LINK 并确保证书链完整有效；')
  console.error('[pack] 仅供内部预览时可设置 BAO_ALLOW_UNSIGNED_PUBLIC=1（产物仍会标注 releaseBlockers）。')
  process.exit(1)
}
const manifest = {
  product: 'BaoFlashBrowser Next',
  profile: PROFILE,
  smokeHiddenSupported: true,
  kernel: manifestSource.verified ? manifestSource.kernel : { ...manifestSource.kernel, tag: String(manifestSource.kernel?.tag ?? 'unknown') + '(unverified)' },
  runtimeInput: { dir: manifestSource.runtimeDir, verified: manifestSource.verified },
  generatedAt: new Date().toISOString(),
  executable: {
    name: 'BaoFlashBrowser Next.exe',
    bytes: packagedSize,
    runtimeBytes: runtimeSize,
    signature
  },
  /**
   * 产物里的原生二进制（2026-12-08 审计 P2）：与主 exe 一样单独记录 sha256 与
   * Authenticode 状态。公开发布门禁（`scripts/release-gate.cjs`）会验**清单 + 实物**。
   */
  nativeModules,
  components: {
    electron: '.runtime/win-x64/electron.exe',
    ruffle: Object.entries(manifestSource.files)
      .filter(([file]) => file.startsWith('vendor/ruffle/'))
      .map(([file, hash]) => ({ file: file.replace('vendor/ruffle/', ''), sha256: hash })),
    violentmonkey: Object.entries(manifestSource.files)
      .filter(([file]) => file.startsWith('vendor/violentmonkey/'))
      .map(([file, hash]) => ({ file, sha256: hash }))
  },
  flash: PROFILE === 'public'
    ? {
        bundled: false,
        mode: 'byop',
        hint: '把 pepflashplayer64.dll 放到 <exe目录>\\flash\\ 后重启；本产品不随包分发 Flash'
      }
    : { bundled: true, file: 'pepflashplayer64.dll', sha256: sha256(pluginCopies[0]) },
  licenses: {
    notice: 'NOTICE.md',
    electron: 'licenses/LICENSE.electron',
    chromium: 'licenses/LICENSES.chromium.html',
    chromiumNote: '由当前自编译内核源码树的 Chromium credits 生成',
    ruffle: ['vendor/ruffle/LICENSE_MIT', 'vendor/ruffle/LICENSE_APACHE'],
    violentmonkey: 'vendor/violentmonkey/LICENSE'
  },
  releaseBlockers: [
    '代码签名未完成（未提供 WIN_CSC_LINK / CSC_LINK）',
    ...(unverifiedNative.length > 0
      ? [`原生模块代码签名未验证：${unverifiedNative.map((entry) => entry.file).join(', ')}`]
      : []),
    ...(PROFILE === 'internal'
      ? ['内部包携带 Adobe Flash 插件：仅限内部验证，不得对外分发']
      : []),
    '独立复建与依赖校验未完成'
    // 只有**验证通过**（链 + 签名完整）才算关掉这一项；「有证书表」不够。
  ].filter((item) => !(item.startsWith('代码签名') && signature.verified === true))
}
writeFileSync(join(unpacked, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')

/**
 * 发布：把暂存产物整体换进发布目录（2026-12-05 审计 P1）。
 *
 * 顺序刻意如此：
 * 1. 之前的每一步（来源、往返、白名单、插件、许可、签名、清单）**都对着暂存目录**；
 * 2. 只有全部通过才走到这里——所以"拒绝发布"不会再在 `dist/win-preview/` 里留下半成品；
 * 3. 换目录用 `rename`（同盘、原子）：要么是完整的旧产物，要么是完整的新产物，
 *    不存在"复制到一半"的中间态被成品冒烟捡走。
 */
/**
 * 目录改名，对"刚被写满、还被扫描进程短暂持有"的瞬时占用重试。
 *
 * 实测（2026-12-05）：electron-builder 刚写完 464 个文件 / 479 MB 的 `win-unpacked`，
 * 紧接着 `rename` 到发布目录会偶发 `EPERM`（杀毒/索引服务还在扫那棵新树）。这**不是**
 * 权限问题也不是跨盘问题——同一进程稍后再试就成功。旧实现直接抛，于是"打包成功但产物
 * 没进发布目录"看起来像门禁失败。
 *
 * 只对 `EPERM` / `EBUSY` / `EACCES` 重试，别的错误立刻抛：不要用重试掩盖真正的失败。
 */
function renameWithRetry(from, to, attempts = 20) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      lastError = error
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150 + attempt * 50)
    }
  }
  throw lastError
}

function publish() {
  mkdirSync(dist, { recursive: true })
  const previous = join(dist, `win-preview-previous-${Date.now()}`)
  const hadPrevious = existsSync(output)
  if (hadPrevious) renameWithRetry(output, previous)
  try {
    renameWithRetry(stagingOutput, output)
  } catch (error) {
    if (hadPrevious) {
      try { renameWithRetry(previous, output) } catch { /* 尽力恢复，下面的提示足够定位 */ }
    }
    throw error
  }
  if (hadPrevious) rmSync(previous, { recursive: true, force: true })
}
/**
 * 发布前的最后读数（必须在 `publish()` **之前**取）。
 *
 * 为什么：publish 会把暂存目录整体 rename 走，之后任何对着
 * `.cache/pack-staging/...` 读文件的操作都会 ENOENT（2026-12-05 实测踩到：日志里
 * 算插件哈希用的是暂存路径，结果打包成功后崩在最后一行日志上）。
 */
const pluginDigest = PROFILE === 'public' ? '' : sha256(pluginCopies[0])
publish()

const published = join(output, 'win-unpacked', 'BaoFlashBrowser Next.exe')
console.log('Win x64 验证版：', published)
console.log(`profile=${PROFILE}；内核校验：运行时 ${runtimeSize} 字节 / 产物 ${packagedSize} 字节`)
if (PROFILE === 'public') {
  console.log('Flash：未随包（BYOP），用户放到 <exe目录>\\flash\\pepflashplayer64.dll')
} else {
  console.log(`Flash：1 份，SHA-256 ${pluginDigest.slice(0, 16)}…（仅限内部验证）`)
}
console.log('许可：NOTICE.md + licenses/ 已随包（来源锚校验通过）')
console.log(`[pack] 签名状态：${signature.status}${signature.signed ? '' : '（发布门禁）'}`)
console.log(
  PROFILE === 'public'
    ? '[pack] 产物不含 Adobe 二进制（BYOP），许可证齐全；产物清单见 manifest.json。'
    : '[pack] 内部包携带 Adobe Flash 插件：仅限内部验证，不得对外分发；产物清单见 manifest.json。'
)
