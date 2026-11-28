// repro.js — run with: <path-to>/electron.exe repro.js
const { app, BrowserWindow, WebContentsView } = require('electron')

const targetUrl = process.argv[2] || 'https://www.4399.com/'

const SHELL = `<!doctype html><meta charset="utf-8">
<style>body{margin:0;background:#222;color:#eee}input{margin:8px;width:400px}</style>
<input id="addr" value="address bar">`

const READ_EXPR = [
  '({',
  '  w: innerWidth,',
  '  x: Math.round(window.scrollX),',
  '  docW: document.documentElement.scrollWidth,',
  '  active: document.activeElement ? (document.activeElement.tagName + "." + String(document.activeElement.className || "")) : ""',
  '})'
].join('\n')

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 760, show: true })
  const view = new WebContentsView()
  win.contentView.addChildView(view)
  view.setBounds({ x: 0, y: 60, width: 1100, height: 700 })   // 60px "toolbar", rest is the page

  const page = view.webContents
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SHELL))
  await page.loadURL(targetUrl)
  await wait(2500)

  // Focus lives outside the page — like a user pressing F12 from the toolbar.
  win.focus()
  win.webContents.focus()
  await wait(400)

  const read = () => page.executeJavaScript(READ_EXPR)
  const before = await read()
  console.log(`scrollXBefore=${before.x} innerWidth=${before.w} docW=${before.docW} active=${before.active}`)
  if (!(before.docW > before.w + 200)) {
    console.log('SKIP: page is not wider than the viewport')
    await app.quit()
    return
  }

  page.openDevTools({ mode: 'right' })
  await wait(2000)
  const docked = await read()
  console.log(`scrollXDocked=${docked.x} innerWidth=${docked.w} active=${docked.active}`)

  page.closeDevTools()
  await wait(1800)
  const after = await read()
  console.log(`scrollXAfter=${after.x} innerWidth=${after.w} active=${after.active}`)

  console.log(docked.x !== 0 || after.x !== 0
    ? `REPRODUCED: page scrolled horizontally (docked=${docked.x}, after=${after.x})`
    : 'OK: page kept its scroll position')
  await app.quit()
})
