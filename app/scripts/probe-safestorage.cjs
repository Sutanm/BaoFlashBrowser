/* 实测：Electron 45.6.1 的 safeStorage 异步 API 能不能真正用起来。
   目的与判定见 docs/discussions/2026-12-06-password-capture-route.md §13，
   立项文档是 docs/kickoff/p2-password-vault.md。

   为什么必须先测：11-22 审计以「E39 没有异步 safeStorage」为由搁置密码功能，
   而老项目 87 线的自研 keyring（PowerShell + .NET ProtectedData 子进程）
   正是 2026-09-20 数据全毁事故的根因。如果 45 的异步 API 成立，
   整套自研后端可以退役 —— 但这是**推断**，必须实测。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-safestorage.cjs

   只测 API 行为，不写真实凭据（用的是固定假串）。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { join } = require('node:path')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const HOST = `
const { app, safeStorage } = require('electron')
app.whenReady().then(async () => {
  const out = []
  const log = (k, v) => out.push(k + '=' + v)
  const t0 = Date.now()

  try {
    log('isAsyncEncryptionAvailable', await safeStorage.isAsyncEncryptionAvailable())
    log('asyncProbeMs', Date.now() - t0)

    // 主流路径：异步加密 → 异步解密，看 shouldReEncrypt 的初值
    const plain = 'probe-secret-\\u4e2d\\u6587-123'
    const t1 = Date.now()
    const enc = await safeStorage.encryptStringAsync(plain)
    log('encryptMs', Date.now() - t1)
    log('encLen', enc && enc.length)
    log('encIsBuffer', Buffer.isBuffer(enc))

    const t2 = Date.now()
    const dec = await safeStorage.decryptStringAsync(enc)
    log('decryptMs', Date.now() - t2)
    log('decryptResult', dec && dec.result)
    log('decryptOk', dec && dec.result === plain)
    log('shouldReEncrypt', dec && dec.shouldReEncrypt)

    // 失败路径：拿一段垃圾密文解，看抛错形态（产品要区分 transient / deterministic）
    let garbageErr = 'none'
    try {
      await safeStorage.decryptStringAsync(Buffer.from('not-a-real-ciphertext'))
    } catch (e) {
      garbageErr = (e && e.message) ? String(e.message).slice(0, 120) : String(e)
    }
    log('garbageDecryptError', garbageErr)

    // 同步 API 仍然可用吗（老代码可能还在用）
    let syncOk = 'n/a'
    try {
      const se = safeStorage.encryptString(plain)
      syncOk = safeStorage.decryptString(se) === plain
    } catch (e) { syncOk = 'throw:' + String(e.message).slice(0, 60) }
    log('syncRoundTripOk', syncOk)

    // 平台后端（Linux 才有意义；Windows 应报 unknown 或不支持）
    let backend = 'n/a'
    try { backend = safeStorage.getSelectedStorageBackend() } catch (e) { backend = 'throw' }
    log('selectedBackend', backend)

    // 加密是否确定性的（同一明文两次加密是否同一密文）——
    // 产品要判断能不能用密文做去重键。
    const e2 = await safeStorage.encryptStringAsync(plain)
    log('deterministicCipher', enc.equals(e2))
  } catch (e) {
    log('FATAL', (e && e.message) ? String(e.message).slice(0, 200) : String(e))
  }

  console.log('RESULT ' + JSON.stringify(out))
  app.quit()
})

setTimeout(() => { console.log('RESULT ' + JSON.stringify(['TIMEOUT'])); process.exit(0) }, 15000)
`

async function main() {
  const dir = mkdtempSync(join(__dirname, '.probe-safe-'))
  writeFileSync(join(dir, 'main.cjs'), HOST, 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(EXE, [dir, `--user-data-dir=${join(dir, 'profile')}`], {
    stdio: ['ignore', 'pipe', 'pipe'], env
  })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  // 最多等 25 s
  for (let i = 0; i < 50; i += 1) {
    if (logs.join('').includes('RESULT')) break
    await sleep(500)
  }
  try { child.kill('SIGKILL') } catch { /* noop */ }
  for (let i = 0; i < 5; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(200) }
  }

  const text = logs.join('')
  const line = text.split('\n').find((l) => l.includes('RESULT '))
  if (!line) {
    console.error('没拿到 RESULT；原始输出尾部：')
    console.error(text.slice(-1200))
    process.exit(1)
  }
  const json = JSON.parse(line.slice(line.indexOf('RESULT ') + 7))
  console.log('\n============ safeStorage 实测 ============')
  for (const item of json) {
    const eq = item.indexOf('=')
    const k = item.slice(0, eq)
    const v = item.slice(eq + 1)
    console.log(`  ${k.padEnd(26)} ${v}`)
  }
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
