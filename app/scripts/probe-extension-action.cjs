// chrome.action.* 行为级验收。
//
// 这 13 个函数此前全是空壳：调用**成功返回**、只写一条 LOG(INFO) 就
// RespondNow(NoArguments())，什么都不做。暴力猴的脚本计数徽标、徽标配色、
// 按标签切换图标三处因此全部静默失效。
//
// 这里用**真实扩展**（暴力猴官方包）跑读写往返，确认状态真的被保存——
// 而不是「返回成功」的假象。
//
// 注意 chrome.action 的参数形状不统一：
//   setBadgeText({ text, tabId? })       —— 对象
//   getBadgeText({ tabId? })             —— 对象
//   isEnabled(tabId?)                    —— **数字**，传对象会被 JS 侧拒绝
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdir, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-action-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  execFileSync('tar.exe', ['-xf', archive, '-C', dir], { windowsHide: true })

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, extensionPath) => {
      const pages = session.fromPartition('persist:bao-next-pages')
      const extension = await pages.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pages, sandbox: true, contextIsolation: true }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        const run = (code) => win.webContents.executeJavaScript(code)
        return {
          extensionId: extension.id,
          keys: await run('Object.keys(chrome.action).sort().join(",")'),

          // 徽标文字：写入 → 读回 → 清除
          badgeSet: await run(
            "(async () => { await chrome.action.setBadgeText({ text: '7' }); return chrome.action.getBadgeText({}) })()"),
          badgeCleared: await run(
            "(async () => { await chrome.action.setBadgeText({ text: '' }); return chrome.action.getBadgeText({}) })()"),

          // 徽标配色
          colorSet: await run(
            '(async () => { await chrome.action.setBadgeBackgroundColor({ color: [255, 0, 0, 255] }); return chrome.action.getBadgeBackgroundColor({}) })()'),

          // 标题
          titleSet: await run(
            "(async () => { await chrome.action.setTitle({ title: 'VM 标题' }); return chrome.action.getTitle({}) })()"),

          // 图标：真实的暴力猴图标资源
          iconOk: await run(
            "(async () => { try { await chrome.action.setIcon({ path: 'public/images/icon32b.png' }); return 'ok' } catch (e) { return 'rej:' + e.message } })()"),
          // 不存在的路径必须**明确失败**，不能静默成功
          iconMissing: await run(
            "(async () => { try { await chrome.action.setIcon({ path: 'nope.png' }); return 'ok' } catch (e) { return 'rej:' + e.message } })()"),

          // 启用态：参数是数字
          isEnabled: await run(
            "chrome.action.isEnabled(0).then((v) => v, (e) => 'rej:' + e.message)"),

          userSettings: await run(
            "chrome.action.getUserSettings().then((v) => v, (e) => 'rej:' + e.message)")
        }
      } finally {
        if (!win.isDestroyed()) win.destroy()
      }
    }, dir)

    console.log(JSON.stringify(result, null, 2))

    assert.equal(result.keys,
      'disable,enable,getBadgeBackgroundColor,getBadgeText,getBadgeTextColor,getPopup,getTitle,getUserSettings,isEnabled,onClicked,openPopup,setBadgeBackgroundColor,setBadgeText,setBadgeTextColor,setIcon,setPopup,setTitle',
      `action 的 API 面不对：${result.keys}`)

    // 读写往返必须一致——这是「不是空壳」的核心证据
    assert.equal(result.badgeSet, '7', 'badge 文字应当被保存')
    assert.equal(result.badgeCleared, '', '空字符串应当清除 badge')

    assert.deepEqual(result.colorSet, [255, 0, 0, 255], 'badge 配色应当被保存')
    assert.equal(result.titleSet, 'VM 标题', 'title 应当被保存')

    assert.equal(result.iconOk, 'ok', '应当能设置真实的扩展图标')
    assert.match(result.iconMissing, /^rej:/,
      `不存在的图标路径必须明确失败，而不是静默成功：${result.iconMissing}`)

    assert.equal(result.isEnabled, true)
    assert.equal(result.userSettings?.isOnToolbar, true)

    console.log('chrome.action 行为级验收通过（徽标 / 配色 / 标题 / 图标 / 启用态均为真实状态）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
