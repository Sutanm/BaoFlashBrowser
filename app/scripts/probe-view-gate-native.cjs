/* 验证 Node-API 插件能否在**自编译 Electron 运行时**里加载并调用。

   这一步只回答一个问题：这条路走不走得通。
   如果 .node 加载失败（ABI 不匹配），整个「Windows Hello 走原生模块」方案就得换。

   验四件事：
     1. 插件能被 Electron 主进程 `require`（ABI 兼容）；
     2. 导出的两个函数都在；
     3. `checkAvailability` 能真的返回 Windows Hello 的可用性；
     4. 调用失败时走回调、不崩溃、不挂死（异步管道正确）。

   跑法：
     $env:ELECTRON_EXEC_PATH = '...\electron.exe'
     node scripts/probe-view-gate-native.cjs
*/
const { _electron } = require('playwright')
const { mkdtempSync, rmSync, existsSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const APP = resolve(__dirname, '..')
const MODULE = join(APP, 'native', 'view-gate', 'build', 'Release', 'view_gate_win.node')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** UserConsentVerifierAvailability 的枚举名（SDK 顺序，0 起）。 */

const AVAILABILITY = ['Available', 'DeviceNotPresent', 'NotConfiguredForUser', 'DisabledByPolicy', 'DeviceBusy']

async function main() {
  if (!existsSync(MODULE)) {
    console.error('插件没构建：' + MODULE)
    process.exit(1)
  }

  const profile = mkdtempSync(join(tmpdir(), 'bao-native-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE, args: [APP, `--user-data-dir=${profile}`], env, timeout: 30000
  })
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  try {
    await sleep(3500)

    const loaded = await app.evaluate(async ({ app: electronApp }, modulePath) => {
      try {
        const mod = (function () {
          if (process.mainModule && process.mainModule.require) return process.mainModule.require(modulePath)
          const M = process.getBuiltinModule('node:module')
          return M.createRequire(process.execPath)(modulePath)
        })()
        return {
          ok: true,
          keys: Object.keys(mod),
          types: Object.keys(mod).map((k) => `${k}:${typeof mod[k]}`),
          electron: process.versions.electron,
          node: process.versions.node,
          modules: process.versions.modules
        }
      } catch (error) {
        return {
          ok: false,
          error: String(error && error.message),
          electron: process.versions.electron,
          node: process.versions.node,
          modules: process.versions.modules
        }
      }
    }, MODULE)

    add('插件能被 Electron 主进程 require', loaded.ok === true,
      loaded.ok ? `exports=${loaded.keys.join(',')}` : loaded.error)
    add('导出 checkAvailability 与 verify',
      loaded.ok === true && loaded.types.includes('checkAvailability:function') && loaded.types.includes('verify:function'),
      (loaded.types ?? []).join(' '))

    if (loaded.ok) {
      console.log(`\n运行时：electron=${loaded.electron} node=${loaded.node} modules=${loaded.modules}`)

      // 可用性查询：必须走回调，不能挂死
      const availability = await app.evaluate(async ({ app: electronApp }, modulePath) => {
        const mod = (function () {
          if (process.mainModule && process.mainModule.require) return process.mainModule.require(modulePath)
          const M = process.getBuiltinModule('node:module')
          return M.createRequire(process.execPath)(modulePath)
        })()
        return await new Promise((done) => {
          const timer = setTimeout(() => done({ timedOut: true }), 8000)
          mod.checkAvailability((error, value, hr) => {
            clearTimeout(timer)
            done({ error: error ?? null, value, hr })
          })
        })
      }, MODULE)

      add('checkAvailability 有回调（不挂死）', availability?.timedOut !== true,
        JSON.stringify(availability))
      add('checkAvailability 返回合法枚举值',
        typeof availability?.value === 'number' && availability.value >= 0 && availability.value <= 4,
        `${AVAILABILITY[availability?.value] ?? '?'} (${availability?.value})`)

      /*
       * **不阻塞主线程**是这套方案的关键前提。
       *
       * Chromium 专门为此写过注释（authenticator_win.cc:371-380）：
       * 在后台线程调用会让 Hello 对话框不附着到窗口；在主线程阻塞又会让
       * 整个浏览器停摆。所以它用异步回调。
       *
       * 这里量两件事：
       *   1. `verify` 调用本身**同步返回**、不抛异常（异步已发起）；
       *   2. 发起后主线程仍能立刻干活（200ms 的定时器照常触发）。
       *
       * 不去等回调：真机上它会弹 Windows Hello 等你交互，自动化里等不到。
       */
      const nonBlocking = await app.evaluate(async ({ app: electronApp }, modulePath) => {
        const mod = (function () {
          if (process.mainModule && process.mainModule.require) return process.mainModule.require(modulePath)
          const M = process.getBuiltinModule('node:module')
          return M.createRequire(process.execPath)(modulePath)
        })()

        let threw = null
        const started = Date.now()
        try {
          mod.verify(0, 'probe', () => {})
        } catch (error) {
          threw = String(error && error.message)
        }
        const syncMs = Date.now() - started

        // 主线程还活着吗？
        const tickStart = Date.now()
        await new Promise((r) => setTimeout(r, 50))
        const tickMs = Date.now() - tickStart

        return { threw, syncMs, tickMs }
      }, MODULE)

      add('verify 同步返回、不抛异常', nonBlocking?.threw === null,
        nonBlocking?.threw ?? `sync=${nonBlocking?.syncMs}ms`)
      add('**发起验证后主线程未被阻塞**',
        typeof nonBlocking?.tickMs === 'number' && nonBlocking.tickMs < 1000,
        `定时器 ${nonBlocking?.tickMs}ms 内触发（50ms 预期）`)
    }

  } catch (error) {
    console.error('[probe] 驱动失败:', error.message)
    process.exitCode = 1
  } finally {
    await app.close().catch(() => {})
    for (let i = 0; i < 5; i += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(200) }
    }
  }

  console.log('\n============ Node-API 插件可行性 ============')
  for (const c of checks) console.log(`  ${c.name.padEnd(36)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
