// chrome.runtime.getContexts() 验收。
//
// 这条 API 曾经**能崩掉整个浏览器主进程**：Electron 从未注册
// ProcessManagerFactory，ProcessManager::Get() 返回 null，于是
// RuntimeGetContextsFunction::GetFrameContexts() 里的 CHECK 直接终止进程。
//
// 只注册工厂还不够 —— 上游 Chrome 在各类扩展视图创建时调 SetViewType，
// Electron 从来不做，GetViewType() 一律返回 kInvalid，而 getContexts 对
// kInvalid 走 DUMP_WILL_BE_NOTREACHED（release 下同样是 FATAL）。
//
// 本探针同时守住这两点：进程必须活着，且返回的上下文必须是**真实的**——
// 不是空数组那种「静默正确」的假象。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { launchApp } = require('../tests/smoke/helpers.cjs')

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'bao-runtime-contexts-'))
  const dir = join(root, 'ext')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'Runtime contexts',
    version: '1.0',
    manifest_version: 3,
    permissions: ['storage'],
    background: { service_worker: 'sw.js' },
    options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'sw.js'), 'chrome.runtime.onMessage.addListener((_m, _s, reply) => { reply(1) })')
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>runtime contexts</title>')

  let browser
  try {
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, extensionPath) => {
      const out = {}
      const pages = session.fromPartition('persist:bao-next-pages')
      const extension = await pages.extensions.loadExtension(extensionPath)
      const win = new BrowserWindow({
        show: false,
        webPreferences: { session: pages, sandbox: true, contextIsolation: true }
      })
      try {
        await win.loadURL(`chrome-extension://${extension.id}/page.html`)
        const run = (code) => win.webContents.executeJavaScript(code)
        out.extensionId = extension.id
        out.all = await run(
          'chrome.runtime.getContexts({}).then((v) => v, (e) => ({ error: e.message }))')
        out.onlyTab = await run(
          "chrome.runtime.getContexts({ contextTypes: ['TAB'] }).then((v) => v.length, (e) => e.message)")
        out.onlyPopup = await run(
          "chrome.runtime.getContexts({ contextTypes: ['POPUP'] }).then((v) => v.length, (e) => e.message)")
        // 走完一轮还活着，才说明没崩。
        out.alive = await run('1 + 1')
        return out
      } finally {
        if (!win.isDestroyed()) win.destroy()
      }
    }, dir)

    console.log(JSON.stringify(result, null, 2))

    // 1) 进程必须还活着（这是原来的崩溃点）
    assert.equal(result.alive, 2, 'getContexts 之后浏览器应当仍然存活')

    // 2) 必须返回真实的上下文，而不是空数组
    assert.ok(Array.isArray(result.all), `应返回数组：${JSON.stringify(result.all)}`)
    assert.ok(result.all.length > 0, '应当至少返回一个上下文（不能是静默空壳）')

    const types = result.all.map((context) => context.contextType)
    assert.ok(types.includes('BACKGROUND'), `应包含 service worker：${JSON.stringify(types)}`)
    assert.ok(types.includes('TAB'), `应包含扩展页：${JSON.stringify(types)}`)

    for (const context of result.all) {
      assert.ok(context.contextId, `每个上下文都应有 contextId：${JSON.stringify(context)}`)
      assert.equal(context.incognito, false)
    }

    const tab = result.all.find((context) => context.contextType === 'TAB')
    assert.match(tab.documentUrl, /^chrome-extension:\/\//,
      `TAB 上下文的 documentUrl 应当是我们的扩展页：${tab.documentUrl}`)
    assert.equal(tab.frameId, 0, '主帧的 frameId 应当是 0')

    // 3) 过滤器必须真的生效
    assert.equal(result.onlyTab, types.filter((type) => type === 'TAB').length,
      'contextTypes 过滤 TAB 的结果应与全量里 TAB 的数量一致')
    assert.equal(result.onlyPopup, 0, '没有 popup 时过滤 POPUP 应为空')

    console.log('chrome.runtime.getContexts 验收通过（不再崩溃，且返回真实上下文）。')
  } finally {
    await browser?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
