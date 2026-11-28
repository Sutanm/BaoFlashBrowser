/**
 * F12 / Ctrl+Shift+I → 页面视图 DevTools 的**逐次状态**探针。
 *
 * 目的：冒烟用例只给最终结论（通过/失败）。「冷跑 9.9 s、热跑 1.7 s」这种 6 倍差
 * 需要用状态序列证明那 1.7 s 里每一次按键都真的翻转了，而不是断言被短路。
 *
 * 输出的是 `isDevToolsOpened()` 的真值序列（开 → 关 → 开 → 关），两个入口各两跳。
 *
 * 用法（前台，会真开 DevTools 窗口）：
 *   $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
 *   node scripts\probe-f12-devtools.cjs
 */
const { launchApp, startFixtureServer } = require('../tests/smoke/helpers.cjs')

async function main() {
  const server = await startFixtureServer({ '/one': '<!doctype html><meta charset="utf-8"><title>one</title><h1>one</h1>' })
  const { app, shell, close } = await launchApp()
  const t0 = Date.now()
  const log = (line) => console.log(`${String(Date.now() - t0).padStart(6)} ms  ${line}`)
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(`${server.baseUrl}/one`)
    await address.press('Enter')
    await shell.getByRole('button', { name: 'one', exact: true }).waitFor({ timeout: 30_000 })
    log('页面就绪')

    const handle = await app.browserWindow(shell)
    const id = await handle.evaluate((window) => window.contentView.children
      .find((child) => child.webContents && child.webContents !== window.webContents).webContents.id)

    const send = (keyCode, modifiers = []) => app.evaluate(({ webContents }, input) => {
      webContents.fromId(input.id).sendInputEvent({ type: 'keyDown', keyCode: input.keyCode, modifiers: input.modifiers })
    }, { id, keyCode, modifiers })
    const opened = () => app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id)
      return Boolean(contents && contents.isDevToolsOpened())
    }, id)

    log(`初始 isDevToolsOpened=${await opened()}`)
    for (const [label, keyCode, modifiers] of [
      ['F12', 'F12', []],
      ['F12', 'F12', []],
      ['Ctrl+Shift+I', 'I', ['control', 'shift']],
      ['Ctrl+Shift+I', 'I', ['control', 'shift']]
    ]) {
      const before = await opened()
      await send(keyCode, modifiers)
      const deadline = Date.now() + 10_000
      let state = before
      while (Date.now() < deadline && state === before) {
        await new Promise((done) => setTimeout(done, 20))
        state = await opened()
      }
      log(`${label} → isDevToolsOpened=${state}（按前 ${before}，${state === before ? '**未翻转**' : '已翻转'}）`)
    }
  } finally {
    await close()
    await server.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
