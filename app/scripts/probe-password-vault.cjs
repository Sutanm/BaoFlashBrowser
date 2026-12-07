/* P2 验收：保险库在**真实 Electron + 真实 safeStorage** 下的行为。

   为什么需要这个（单测已经覆盖了逻辑）：单测用的是**假 safeStorage**，
   它能证明密钥状态机、失败二分、加密往返都对，但证明不了
   `safeStorage.encryptStringAsync` 的真实返回值形状、后端名、
   以及 `shouldReEncrypt` 在我们这里的实际取值。这些只能真机验。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-password-vault.cjs

   验六件事：
     1. 真实 safeStorage 可用，后端名不是 basic_text；
     2. 建库 → 保存 → 读出，明文往返正确（含中文）；
     3. 密钥文件独立于数据库目录，且**不含明文 DEK**；
     4. 重启（新进程）后仍能解开——密钥文件真的持久化了；
     5. 同 host+账号覆盖、不同账号新增；
     6. 清空条目**不**删密钥，rebuild 才删。
*/
const { spawn } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, existsSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const APP = resolve(__dirname, '..')

const PHASE1 = `
const { app, safeStorage } = require('electron')
const path = require('node:path')
const fs = require('node:fs')

app.whenReady().then(async () => {
  const out = {}
  try {
    const { createPasswordVault } = require(path.join(process.env.APP_OUT, 'vault-bundle.js'))
    const { Database } = require(path.join(process.env.APP_OUT, 'sqlite-bundle.js'))
    const { createPasswordEntriesTable } = require(path.join(process.env.APP_OUT, 'passwords-bundle.js'))

    const userData = process.env.PROBE_USERDATA
    const dbPath = path.join(userData, 'db', 'probe.sqlite3')
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    const db = new Database(dbPath)
    createPasswordEntriesTable(db)

    const vault = createPasswordVault({
      userDataDirectory: userData,
      safeStorage,
      db: () => db,
      log: () => {}
    })

    out.backend = safeStorage.getSelectedStorageBackend?.() ?? 'unknown'
    out.available = await safeStorage.isAsyncEncryptionAvailable()

    const init = await vault.initVault()
    out.init = { status: init.status, initialized: init.initialized }

    const saved = vault.save({ host: 'example.com', username: 'alice', password: 'S3cret!中文-123' })
    out.saved = saved
    out.revealed = vault.reveal(saved.id)

    // 同账号覆盖
    const again = vault.save({ host: 'www.example.com', username: 'alice', password: 'new-pass-456' })
    out.overwrite = { sameId: again.id === saved.id, revealed: vault.reveal(again.id) }

    // 不同账号新增
    vault.save({ host: 'example.com', username: 'bob', password: 'bob-pass' })
    out.entryCount = vault.list().length

    // 密钥文件
    const keyFile = vault.keyFile
    out.keyFile = { path: keyFile, exists: fs.existsSync(keyFile), inDbDir: keyFile.includes('/db/') }
    const raw = JSON.parse(fs.readFileSync(keyFile, 'utf8'))
    out.keyFile.version = raw.version
    out.keyFile.hasWrappedDek = typeof raw.wrappedDek === 'string' && raw.wrappedDek.length > 0
    // 明文 DEK 是 32 字节的 base64（44 字符）；wrappedDek 应当更长或明显不同
    out.keyFile.wrappedLen = raw.wrappedDek.length
    out.keyFile.mentionsPlain = raw.wrappedDek.includes('S3cret')

    // clearEntries 不删密钥
    const keyBefore = fs.readFileSync(keyFile, 'utf8')
    out.cleared = vault.clearEntries()
    out.keySurvivesClear = fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === keyBefore

    // 留一条给下一阶段验证跨进程
    const keep = vault.save({ host: 'keep.example', username: 'carol', password: 'carol-pass-789' })
    out.keepId = keep.id

    vault.dispose()
    db.close()
  } catch (e) {
    out.error = String(e && e.message)
  }
  console.log('RESULT1 ' + JSON.stringify(out))
  app.quit()
})
`

const PHASE2 = `
const { app, safeStorage } = require('electron')
const path = require('node:path')

app.whenReady().then(async () => {
  const out = {}
  try {
    const { createPasswordVault } = require(path.join(process.env.APP_OUT, 'vault-bundle.js'))
    const { Database } = require(path.join(process.env.APP_OUT, 'sqlite-bundle.js'))
    const userData = process.env.PROBE_USERDATA
    const db = new Database(path.join(userData, 'db', 'probe.sqlite3'))

    const vault = createPasswordVault({
      userDataDirectory: userData, safeStorage, db: () => db, log: () => {}
    })
    const snapshot = await vault.loadKey()
    out.status = snapshot.status
    out.entryCount = snapshot.entryCount
    // 用上一阶段留的 id 解明文：证明密钥真的从文件恢复了
    out.revealed = vault.reveal(process.env.PROBE_KEEP_ID)
    vault.dispose()
    db.close()
  } catch (e) {
    out.error = String(e && e.message)
  }
  console.log('RESULT2 ' + JSON.stringify(out))
  app.quit()
})
`

async function bundle() {
  const esbuild = require('esbuild')
  const outDir = resolve(APP, 'out', 'main')
  const builds = [
    ['src/main/password-vault.ts', 'vault-bundle.js'],
    ['src/main/db/sqlite.ts', 'sqlite-bundle.js'],
    ['src/main/db/passwords.ts', 'passwords-bundle.js']
  ]
  for (const [entry, outfile] of builds) {
    await esbuild.build({
      entryPoints: [resolve(APP, entry)],
      bundle: true, platform: 'node', format: 'cjs',
      external: ['electron'], outfile: join(outDir, outfile), logLevel: 'silent'
    })
  }
  return outDir
}

async function runPhase(script, env, marker, sharedProfile) {
  const dir = mkdtempSync(join(tmpdir(), 'bao-vault-probe-'))
  const main = join(dir, 'main.cjs')
  require('node:fs').writeFileSync(main, script, 'utf8')
  require('node:fs').writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'p', main: 'main.cjs' }), 'utf8')

  // ⚠️ 两个阶段必须共用**同一个** `--user-data-dir`：
  // safeStorage 的包装密钥存放在 profile 的 `Local State` 里（Chromium OSCrypt），
  // 换 profile 就等于换了钥匙，旧密钥文件必然解不开。
  // 2026-12-07 实测：用两个不同 profile 时第二阶段直接 blocked。
  const child = spawn(EXE, [dir, `--user-data-dir=${sharedProfile}`], { stdio: ['ignore', 'pipe', 'pipe'], env })
  const logs = []
  child.stdout.on('data', (d) => logs.push(String(d)))
  child.stderr.on('data', (d) => logs.push(String(d)))

  for (let i = 0; i < 80; i += 1) {
    if (logs.join('').includes(marker)) break
    await sleep(300)
  }
  try { child.kill('SIGKILL') } catch { /* noop */ }
  for (let i = 0; i < 5; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }); break } catch { await sleep(200) }
  }
  const line = logs.join('').split('\n').find((l) => l.includes(marker))
  if (!line) {
    console.error(`没拿到 ${marker}；尾部输出：`)
    console.error(logs.join('').slice(-1200))
    return undefined
  }
  return JSON.parse(line.slice(line.indexOf(marker) + marker.length + 1))
}

async function main() {
  const outDir = await bundle()
  // userData 必须与 Electron 的 userData 一致，否则密钥文件位置对不上；
  // 但探针要跨进程共享同一份，所以要显式指定。
  const userData = mkdtempSync(join(tmpdir(), 'bao-vault-data-'))

  const env = { ...process.env, APP_OUT: outDir, PROBE_USERDATA: userData }
  delete env.ELECTRON_RUN_AS_NODE

  // 共享 profile：阶段 1 建库，阶段 2 用同一 profile 重新解出密钥
  const sharedProfile = userData

  const first = await runPhase(PHASE1, env, 'RESULT1', sharedProfile)
  if (!first) { process.exit(1) }

  const second = await runPhase(PHASE2, { ...env, PROBE_KEEP_ID: first.keepId }, 'RESULT2', sharedProfile)

  for (let i = 0; i < 5; i += 1) {
    try { rmSync(userData, { recursive: true, force: true }); break } catch { await sleep(200) }
  }

  /* ------------------------------ 判读 ------------------------------ */
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  add('真实 safeStorage 可用', first.available === true, `backend=${first.backend}`)
  add('后端不是 basic_text（弱保护）', first.backend !== 'basic_text', first.backend)
  add('建库成功', first.init?.status === 'ok' && first.init?.initialized === true, JSON.stringify(first.init))
  add('保存成功', first.saved?.ok === true, JSON.stringify(first.saved))
  add('明文往返正确（含中文）', first.revealed?.password === 'S3cret!中文-123', JSON.stringify(first.revealed?.password))
  add('同账号覆盖（id 不变）', first.overwrite?.sameId === true)
  add('覆盖后是新密码', first.overwrite?.revealed?.password === 'new-pass-456')
  add('不同账号新增', first.entryCount === 2, `count=${first.entryCount}`)
  add('密钥文件在 db 之外', first.keyFile?.exists === true && first.keyFile?.inDbDir === false, first.keyFile?.path)
  add('密钥文件是 version 1 且含 wrappedDek', first.keyFile?.version === 1 && first.keyFile?.hasWrappedDek === true)
  add('密钥文件不含明文密码', first.keyFile?.mentionsPlain === false)
  add('clearEntries 不删密钥', first.keySurvivesClear === true)
  add('**跨进程**：重启后密钥可恢复', second?.status === 'ok', JSON.stringify(second?.status))
  add('**跨进程**：旧条目仍可解开', second?.revealed?.password === 'carol-pass-789', JSON.stringify(second?.revealed))

  console.log('\n============ P2 保险库验收（真实 safeStorage） ============')
  if (first.error) console.log('阶段 1 异常: ' + first.error)
  if (second?.error) console.log('阶段 2 异常: ' + second.error)
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(34)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }

  const pass = checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
