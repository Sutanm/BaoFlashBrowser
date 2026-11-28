// Self-contained reproduction for:
//   "Closing docked DevTools horizontally scrolls the inspected page"
//
// Run with:  <path-to>/electron.exe repro.js
//
// Expected after the fix:  scrollXAfter=0  and  OK
// Actual on unpatched:     scrollXAfter!=0  and  REPRODUCED
//
// Three conditions are required (each one alone is not enough):
//
//   1. When the dock happens, focus must be OUTSIDE the page (on the shell /
//      toolbar). Otherwise hiding the focused DevTools view has no focus to hand
//      over to the page.
//   2. The page must hold an element that Blink remembers but that is not
//      currently focused. `el.focus(); el.blur()` produces exactly that:
//      after `blur()` document.activeElement is <body> again, yet Blink keeps
//      the element as `previouslyFocusedElement`.
//   3. That element must sit outside the *narrowed* viewport, and the page must
//      declare `html { overflow-x: hidden }`, so restoring focus has to scroll
//      horizontally while the user gets no scrollbar to scroll back.
const { app, BrowserWindow, WebContentsView } = require('electron')

const SHELL = `<!doctype html><meta charset="utf-8"><title>shell</title>
<style>body{margin:0;font:14px sans-serif;background:#222;color:#eee}input{margin:8px;width:400px}</style>
<input id="addr" value="address bar">`

const PAGE = `<!doctype html><meta charset="utf-8"><title>page</title>
<style>
  html, body { margin: 0; padding: 0; overflow-x: hidden; }
  #wide { width: 1800px; height: 40px; background: #0a7; }
  #spacer { height: 200px; }
  #target { position: absolute; left: 1150px; top: 100px; width: 380px; height: 80px; background: #06c; }
</style>
<div id="wide"></div>
<div id="spacer"></div>
<a id="target" href="#" tabindex="0">remembered element</a>`

const READ_EXPR = [
  '({',
  '  w: innerWidth,',
  '  x: Math.round(window.scrollX),',
  '  widest: Math.round((document.getElementById("wide") || { getBoundingClientRect: () => ({ width: 0 }) }).getBoundingClientRect().width),',
  '  active: document.activeElement ? (document.activeElement.tagName + "#" + (document.activeElement.id || document.activeElement.className || "")) : ""',
  '})'
].join('\n')

// Let Blink remember #target while keeping both focus and scroll position clean.
// focus() itself calls scrollIntoView, hence the blur() + scrollTo(0, 0) after it.
const ARM_EXPR = [
  '(() => {',
  '  const el = document.getElementById("target")',
  '  el.focus()',
  '  el.blur()',
  '  window.scrollTo(0, 0)',
  '  return document.activeElement.tagName',
  '})()'
].join('\n')

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 760, show: true })
  const view = new WebContentsView()
  win.contentView.addChildView(view)
  // Top 60px is the "toolbar", the rest is the inspected page.
  view.setBounds({ x: 0, y: 60, width: 1100, height: 700 })

  const page = view.webContents
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SHELL))
  await page.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE))
  await wait(600)

  await page.executeJavaScript(ARM_EXPR)
  await wait(200)

  // Focus the shell: the user pressed F12 from the toolbar.
  win.focus()
  win.webContents.focus()
  await wait(400)

  const read = () => page.executeJavaScript(READ_EXPR)
  const before = await read()
  console.log(`scrollXBefore=${before.x} innerWidth=${before.w} widest=${before.widest} active=${before.active}`)
  if (before.x !== 0) {
    console.log(`SKIP: baseline is not clean (scrollX=${before.x})`)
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
}).catch((error) => {
  console.error('failed:', error)
  app.exit(1)
})
