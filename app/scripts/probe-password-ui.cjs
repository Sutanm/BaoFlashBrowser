/* P2-UI 验收：设置页的密码分区能真的用起来。

   验五件事（都要在**真实应用**里）：
     1. 设置页左栏出现「密码」分区；
     2. 未启用时显示「启用密码保险库」，且**不显示**条目列表；
     3. 点启用 → 保险库就绪、密钥文件真的写到磁盘；
     4. 启用后显示空列表文案（不是错误）；
     5. 状态文案来自共享表（界面不自己拼）。

   跑法：
     $env:ELECTRON_EXEC_PATH = 'D:\java_workspace\BaoFlashBrowserNext\app\.runtime\win-x64\electron.exe'
     node scripts/probe-password-ui.cjs
*/
const { _electron } = require('playwright')
const { mkdtempSync, rmSync, existsSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

const EXE = process.env.ELECTRON_EXEC_PATH
if (!EXE) { console.error('请设置 ELECTRON_EXEC_PATH'); process.exit(1) }
const APP = resolve(__dirname, '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'bao-pwui-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE

  const app = await _electron.launch({
    executablePath: EXE,
    args: [APP, `--user-data-dir=${profile}`],
    env,
    timeout: 30000
  })

  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok, detail })

  try {
    await sleep(3000)
    const shell = app.windows().find((w) => w.url().endsWith('/out/renderer/index.html'))
    if (!shell) throw new Error('没找到外壳窗口')

    // 打开设置页（走真实外壳桥）
    await shell.evaluate(async () => {
      await window.baoBrowser.run({ type: 'open-settings' })
    })
    await sleep(2500)

    const settings = app.windows().find((w) => w.url().startsWith('bao://settings'))
    if (!settings) throw new Error('设置页没打开')

    // 1) 左栏有「密码」
    const navLabels = await settings.evaluate(() =>
      Array.from(document.querySelectorAll('nav button')).map((b) => (b.textContent ?? '').trim())
    )
    add('设置页左栏有「密码」分区', navLabels.includes('密码'), navLabels.join(' / '))

    // 点进密码分区
    await settings.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('nav button'))
        .find((b) => (b.textContent ?? '').trim() === '密码')
      if (btn) btn.click()
    })
    await sleep(800)

    // 2) 未启用：有启用按钮、无条目列表
    const before = await settings.evaluate(() => ({
      hasEnable: Boolean(
        Array.from(document.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('启用密码保险库'))
      ),
      hasList: Boolean(document.querySelector('.password-list')),
      text: (document.querySelector('.password-status .lead')?.textContent ?? '').trim()
    }))
    add('未启用时显示「启用密码保险库」', before.hasEnable === true)
    add('未启用时不显示条目列表', before.hasList === false)
    add('状态文案非空', before.text.length > 0, before.text)
    // 2026-12-07 这条探针抓到过真实缺陷：全新安装显示"这台机器没有可用的系统密钥服务"，
    // 而这台机器完全正常、只是用户还没点启用。
    add('**未启用时不说"没有密钥服务"**', before.text.includes('尚未启用') &&
      !before.text.includes('没有可用的系统密钥服务'), before.text)

    // 3) 点启用
    await settings.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent ?? '').includes('启用密码保险库'))
      if (btn) btn.click()
    })
    await sleep(2000)

    const keyFile = join(profile, 'password-key.json')
    add('密钥文件已写到 userData 根（不在 db/ 下）', existsSync(keyFile), keyFile)

    // 4) 启用后：状态就绪、空列表文案
    const after = await settings.evaluate(() => ({
      hasEnable: Boolean(
        Array.from(document.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('启用密码保险库'))
      ),
      hasEmptyText: (document.body.textContent ?? '').includes('还没有保存任何密码'),
      text: (document.querySelector('.password-status .lead')?.textContent ?? '').trim()
    }))
    add('启用后「启用」按钮消失', after.hasEnable === false)
    add('启用后显示空列表文案', after.hasEmptyText === true)
    add('启用后状态文案变成可用', after.text.includes('可用'), after.text)

    // 5) **安全**：密码桥只存在于设置页。
    //    外壳是受信任 UI，但它**不该**能读密码（最小权限：外壳被 XSS 攻破时
    //    也拿不到凭据）。这里直接量两条事实。
    const shellHasBridge = await shell.evaluate(() => typeof window.baoPasswords !== 'undefined')
    add('**外壳（受信任 UI）拿不到密码桥**', shellHasBridge === false)

    const settingsHasBridge = await settings.evaluate(() => typeof window.baoPasswords !== 'undefined')
    add('设置页能拿到密码桥', settingsHasBridge === true)

  } catch (error) {
    console.error('[probe] 驱动失败:', error.message)
    process.exitCode = 1
  } finally {
    await app.close().catch(() => {})
    for (let i = 0; i < 6; i += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await sleep(250) }
    }
  }

  console.log('\n============ P2-UI 设置页验收 ============')
  for (const c of checks) {
    console.log(`  ${c.name.padEnd(36)} ${c.ok ? '✅' : '❌'}  ${c.detail ?? ''}`)
  }
  const pass = checks.length > 0 && checks.every((c) => c.ok)
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}  (${checks.filter((c) => c.ok).length}/${checks.length})`)
  process.exit(pass ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
