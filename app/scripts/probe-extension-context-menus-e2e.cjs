// chrome.contextMenus 端到端验收：创建 → 真实右键 → 取回匹配项 → 执行 → onClicked 回传。
//
// 只验证「命名空间存在」没有意义：这里走的是应用真实的那条路径——
// 内核在 HandleContextMenu 里缓存权威的 content::ContextMenuParams，
// 主进程按 WebContents 取回已过滤的项，点击时再回调内核派发 contextMenus.onClicked。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-ctxmenu-e2e-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Context menu E2E',
    version: '1.0',
    manifest_version: 3,
    permissions: ['contextMenus'],
    background: { service_worker: 'sw.js' },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'sw.js'), 'console.log("sw ready")')
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>ctx</title><body>ctx</body>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, extensionPath) => {
      const out = { steps: [] }
      const pageSession = session.fromPartition('persist:bao-next-pages')
      const extension = await pageSession.extensions.loadExtension(extensionPath)

      const win = new BrowserWindow({
        show: false,
        width: 900,
        height: 700,
        webPreferences: {
          session: pageSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      })
      try {
        // 扩展自己的页面：用来创建菜单项并挂 onClicked 监听器。
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        await win.webContents.executeJavaScript(`
          globalThis.__clicked = null
          chrome.contextMenus.onClicked.addListener((info) => {
            globalThis.__clicked = { menuItemId: info.menuItemId, tabId: info.tabId }
          })
          undefined
        `)

        const createWithError = (props) => new Promise((resolve) => {
          chrome.contextMenus.create(props, () => {
            resolve(chrome.runtime.lastError
              ? 'rejected: ' + chrome.runtime.lastError.message
              : 'ACCEPTED')
          })
        })
        // 父项 + 子项，全部限定在扩展页上（documentUrlPatterns 命中 chrome-extension://）。
        out.steps.push(['createRoot', await win.webContents.executeJavaScript(
          `new Promise((resolve) => {
             chrome.contextMenus.create({
               id: 'e2eRoot', title: 'E2E root', contexts: ['all'],
               documentUrlPatterns: ['chrome-extension://*/*']
             }, () => resolve(chrome.runtime.lastError
               ? 'rejected: ' + chrome.runtime.lastError.message : 'ACCEPTED'))
           })`)])
        out.steps.push(['createChild', await win.webContents.executeJavaScript(
          `new Promise((resolve) => {
             chrome.contextMenus.create({ id: 'e2eChild', parentId: 'e2eRoot', title: 'E2E child' },
               () => resolve(chrome.runtime.lastError
                 ? 'rejected: ' + chrome.runtime.lastError.message : 'ACCEPTED'))
           })`)])

        // 还没右键过：不应该有任何项（证明过滤不是「无脑全给」）。
        const before = pageSession.extensions.getContextMenuItems(win.webContents.id)
        out.beforeRightClick = Array.isArray(before) ? before.length : -1

        // 真实右键，触发 HandleContextMenu。
        let contextMenuFired = false
        const fired = new Promise((resolve) => {
          win.webContents.once('context-menu', () => {
            contextMenuFired = true
            resolve(true)
          })
          setTimeout(() => resolve(false), 4000)
        })
        win.webContents.sendInputEvent({ type: 'mouseDown', x: 40, y: 40, button: 'right', clickCount: 1 })
        win.webContents.sendInputEvent({ type: 'mouseUp', x: 40, y: 40, button: 'right', clickCount: 1 })
        out.contextMenuFired = await fired

        const items = pageSession.extensions.getContextMenuItems(win.webContents.id)
        out.items = (items ?? []).map((item) => ({
          id: String(item.id),
          parentId: item.parentId === undefined || item.parentId === null ? null : String(item.parentId),
          title: item.title,
          type: item.type
        }))

        // 执行子项，应把 onClicked 派发回扩展。
        pageSession.extensions.executeContextMenuCommand(win.webContents.id, 'e2eChild')
        await new Promise((resolve) => setTimeout(resolve, 400))
        out.clicked = await win.webContents.executeJavaScript('globalThis.__clicked')

        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
        pageSession.extensions.removeExtension(extension.id)
      }
    }, dir)

    console.log(JSON.stringify(result, null, 2))

    assert.deepEqual(result.steps, [['createRoot', 'ACCEPTED'], ['createChild', 'ACCEPTED']],
      `菜单项创建失败：${JSON.stringify(result.steps)}`)
    assert.equal(result.beforeRightClick, 0,
      '右键之前不应有菜单项（contexts/URL 过滤必须生效）')
    assert.equal(result.contextMenuFired, true, '真实右键必须触发 context-menu')
    const ids = result.items.map((item) => item.id)
    assert.ok(ids.includes('e2eRoot'), `缺少父项：${JSON.stringify(result.items)}`)
    assert.ok(ids.includes('e2eChild'), `缺少子项：${JSON.stringify(result.items)}`)
    const child = result.items.find((item) => item.id === 'e2eChild')
    assert.equal(child.parentId, 'e2eRoot', '子项必须带 parentId，主进程才能还原成子菜单')
    assert.ok(result.clicked, 'onClicked 未被派发')
    assert.equal(result.clicked.menuItemId, 'e2eChild',
      `onClicked 的 menuItemId 不对：${JSON.stringify(result.clicked)}`)

    console.log('chrome.contextMenus 端到端验收通过（创建 → 右键 → 取项 → 执行 → onClicked 回传）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
