const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdir, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')
;(async () => {
  const root = await mkdtemp(join(tmpdir(), 'bao-tb-'))
  const dir = join(root, 'ext'); await mkdir(dir, { recursive: true })
  execFileSync('tar.exe', ['-xf', resolve('vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip'), '-C', dir], { windowsHide: true })
  let b
  try {
    b = await launchApp()
    const r = await b.app.evaluate(async ({ BrowserWindow, session }, p) => {
      const out = {}
      const pages = session.fromPartition('persist:bao-next-pages')
      const e = await pages.extensions.loadExtension(p)
      const w = new BrowserWindow({ show: false, webPreferences: { session: pages, sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${e.id}/options/index.html`)
      // 模拟暴力猴设置徽标
      await w.webContents.executeJavaScript(`
        chrome.action.setBadgeText({ text: '3' })
          .then(() => chrome.action.setBadgeBackgroundColor({ color: [255, 0, 0, 255] }))
          .then(() => chrome.action.setTitle({ title: 'VM 有 3 个脚本' }))
          .then(() => chrome.action.setIcon({ path: 'public/images/icon32b.png' }))`)
      // 直接读内核桥接（应用层 status() 就是走它）
      out.state = pages.extensions.getExtensionActionState(e.id, -1)
      return out
    }, dir)
    console.log(JSON.stringify(r.state, null, 2))
    assert.equal(r.state.badgeText, '3')
    assert.deepEqual(r.state.badgeColor, [255, 0, 0, 255])
    assert.equal(r.state.title, 'VM 有 3 个脚本')
    assert.match(r.state.iconUrl, /^data:image\/png;base64,/)
    assert.equal(r.state.isEnabled, true)
    console.log('工具栏 action 状态桥接验收通过（徽标 / 配色 / 标题 / 图标均到达应用层）。')
  } finally { try { await b?.close() } catch {}; await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
})().catch((e) => { console.error(e); process.exitCode = 1 })
