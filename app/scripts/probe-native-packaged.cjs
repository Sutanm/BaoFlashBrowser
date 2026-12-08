/* 验证打包后的产物能加载 Windows Hello 原生插件。

   验的是最要紧的三件事：
     1. `.node` 被解包到 `app.asar.unpacked`（不在 asar 里）；
     2. 产物里没有 build 中间文件（obj/pdb/lib）；
     3. 打包后的应用**真的能加载它**并调通 WinRT——以启动日志为准。

   跑法（先打一次包）：
     $env:ELECTRON_EXEC_PATH = '...\electron.exe'
     node node_modules/electron-builder/cli.js --config electron-builder.config.cjs `
       --config.directories.output=D:\tmp\native-pack-test --win --x64 --dir --publish never
     node scripts/probe-native-packaged.cjs D:\tmp\native-pack-test\win-unpacked
*/
const { _electron } = require('playwright')
const { existsSync, mkdtempSync, readdirSync, rmSync, statSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const APP_DIR = process.argv[2] || 'D:\\tmp\\native-pack-test\\win-unpacked'
const EXE = join(APP_DIR, 'BaoFlashBrowser Next.exe')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  if (!existsSync(EXE)) {
    console.error('没找到打包产物：' + EXE)
    console.error('先跑：npm run pack:win 或 electron-builder --dir')
    process.exit(1)
  }

  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  /* ---------------- 静态检查：文件落位 ---------------- */

  const unpackedRoot = join(APP_DIR, 'resources', 'app.asar.unpacked')
  const nodeModule = join(unpackedRoot, 'native', 'view-gate', 'build', 'Release', 'view_gate_win.node')

  add('.node 被解包到 app.asar.unpacked', existsSync(nodeModule),
    existsSync(nodeModule) ? `${statSync(nodeModule).size} B` : '缺失')
  add('app.asar 存在（其余代码仍在 asar 里）',
    existsSync(join(APP_DIR, 'resources', 'app.asar')))

  // 中间产物不该进包
  const junk = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (['.obj', '.pdb', '.lib', '.exp', '.vcxproj', '.iobj', '.ipdb'].includes(
        require('node:path').extname(entry.name))) junk.push(entry.name)
    }
  }
  if (existsSync(unpackedRoot)) walk(unpackedRoot)
  add('产物里没有 build 中间文件', junk.length === 0, junk.slice(0, 5).join(',') || '干净')

  /* ---------------- 运行时检查：打包后的应用能加载 ---------------- */

  const profile = mkdtempSync(join(tmpdir(), 'bao-pkg-'))
  // 打包后的 GUI 应用不写 stdout；用文件埋点读结果（见 index.ts 的说明）
  const traceFile = join(APP_DIR, '.probe-hello-trace.log')
  const env = { ...process.env, BAO_PASSWORD_TRACE: traceFile }
  try { require('node:fs').rmSync(traceFile, { force: true }) } catch { /* 忽略 */ }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE,
    // 打包后的应用自带 app.asar，**不要**再传 app 目录
    args: [`--user-data-dir=${profile}`],
    env,
    timeout: 40000
  })

  const logs = []
  app.process().stdout.on('data', (d) => logs.push(String(d)))
  app.process().stderr.on('data', (d) => logs.push(String(d)))

  try {
    await sleep(6000)
    const text = logs.join('')

    if (process.env.SHOW_LOGS === '1') {
      console.log('\n--- 主进程输出（前 4000 字） ---')
      console.log(text.slice(0, 4000) || '（空）')
      console.log('--- 结束 ---\n')
    }
    // 以文件埋点为准：stdout 在打包形态下是空的
    let helloRow
    try {
      const rows = require('node:fs').readFileSync(traceFile, 'utf8')
        .trim().split('\n').filter(Boolean).map(JSON.parse)
      helloRow = rows.find((r) => r.stage === 'view-gate.hello')
    } catch { /* 没有埋点文件 */ }

    add('打包后的应用报了 Hello 可用性', Boolean(helloRow),
      helloRow ? JSON.stringify(helloRow.availability) : '（没有埋点）')
    add('**Hello 报告为 available**', helloRow?.availability === 'available',
      helloRow ? String(helloRow.availability) : '—')

    // 外壳窗口起来了说明应用本身正常（没被原生插件拖垮）
    const shell = app.windows().find((w) => w.url().includes('out/renderer/index.html'))
    add('应用正常启动（外壳窗口在）', Boolean(shell), shell ? shell.url().slice(-32) : '没有外壳窗口')

  } catch (error) {
    console.error('[probe] 驱动失败:', error.message)
    process.exitCode = 1
  } finally {
    await app.close().catch(() => {})
    for (let i = 0; i < 5; i += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
    try { rmSync(traceFile, { force: true }) } catch { /* 忽略 */ }
  }

  console.log('\n============ 打包后原生插件验收 ============')
  for (const c of checks) console.log(`  ${c.name.padEnd(34)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
