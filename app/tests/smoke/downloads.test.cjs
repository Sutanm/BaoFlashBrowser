const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { test } = require('node:test')
const { internalEval, internalUrlOf, launchAppAt, overlayEval, pressShortcut, waitFor } = require('./helpers.cjs')

async function enableSavePrompt({ app, shell }) {
  assert.equal((await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))).ok, true)
  await waitFor(() => internalUrlOf(app, 'bao://settings/'), { message: '设置页未打开' })
  const result = await internalEval(app, 'bao://settings/', 'window.baoSettings.write("download.ask-where", true)')
  assert.equal(result.snapshot.settings.downloadAskWhere, true)
}

async function watchFolderReveals(app) {
  await app.evaluate(({ shell }) => {
    globalThis.downloadFolderReveals = []
    shell.showItemInFolder = (path) => globalThis.downloadFolderReveals.push(path)
  })
  return () => app.evaluate(() => globalThis.downloadFolderReveals)
}

function inspectDownloadRow(app, name, predicate) {
  return overlayEval(app, '(() => {' +
    'const row = [...document.querySelectorAll(".download-row")]' +
    '.find((element) => element.querySelector(".download-name").textContent === ' + JSON.stringify(name) + ');' +
    'return row && (' + predicate + ')(row); })()')
}

function clickReveal(app, name) {
  return waitFor(() => inspectDownloadRow(app, name, '(row) => {' +
    'const button = row.querySelector(\'button[aria-label="在文件夹中显示"]\');' +
    'if (!button || button.disabled) return false; button.click(); return true; }'),
  { message: name + ' 没有可用的「在文件夹中显示」按钮' })
}

function clickReturnToSource(app, name) {
  return waitFor(() => inspectDownloadRow(app, name, '(row) => {' +
    'const button = [...row.querySelectorAll("button")].find((el) => el.textContent === "返回原网页");' +
    'if (!button || button.disabled) return false; button.click(); return true; }'),
  { message: name + ' 没有可用的「返回原网页」按钮' })
}

function waitForFailureText(app, name, text, action) {
  return waitFor(() => inspectDownloadRow(app, name, '(row) => {' +
    'return row.querySelector(\'[role="status"]\')?.textContent.includes(' + JSON.stringify(text) + ') && ' +
    '[...row.querySelectorAll("button")].some((button) => button.textContent === ' + JSON.stringify(action) + '); }'),
  { message: name + ' 未显示「' + text + '」和操作「' + action + '」' })
}

async function failNextFileOperation(app, partial, code, operation) {
  await app.evaluate((_electron, fixture) => {
    const fs = process.getBuiltinModule('node:fs/promises')
    const open = fs.open
    fs.open = async (path, flags, ...args) => {
      if (path !== fixture.partial || flags !== 'r+') return open(path, flags, ...args)
      fs.open = open
      const error = Object.assign(new Error('测试保存故障'), { code: fixture.code })
      if (fixture.operation === 'open') throw error
      const file = await open(path, flags, ...args)
      const write = file.write.bind(file)
      file.write = async (value, offset, length, position) => {
        await write(value, offset, Math.min(length, 256), position)
        throw error
      }
      return file
    }
  }, { partial, code, operation })
}

function browserState(shell) {
  return shell.evaluate(() => window.baoBrowser.run({ type: 'snapshot' }).then((result) => result.state))
}

function waitForSourceTab(shell, previous, url) {
  return waitFor(async () => {
    const state = await browserState(shell)
    const active = state.tabs.find(({ id }) => id === state.activeId)
    return state.tabs.length === previous.tabs.length + 1 && active?.address === url && !active.loading
  }, { message: '没有在当前窗口的新标签页打开原网页' })
}

test('网页下载保留原请求，支持飞窗控制和跨重启记录，且外壳与内部页拒绝发起下载', { timeout: 90_000 }, async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-downloads-restart-'))
  const requests = []
  let heldRequests = 0
  const payload = Buffer.alloc(128 * 1024, 'a')
  let finishTransfer
  const release = new Promise((resolve) => { finishTransfer = resolve })
  const server = createServer(async (request, response) => {
    if (request.url === '/start?view=exports') {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'download=fixture; Path=/; HttpOnly' })
      response.end('<!doctype html><meta charset="utf-8"><title>下载样本</title>' +
        '<form method="post" action="/export"><button>导出</button>' +
        '<input type="hidden" name="format" value="text"></form>' +
        '<a href="/slow">大文件</a><a href="/slow-cancel">取消样本</a>')
      return
    }
    if (request.url === '/slow' || request.url === '/slow-cancel') {
      if (request.url === '/slow-cancel') heldRequests++
      const start = Number(/^bytes=(\d+)-/.exec(request.headers.range ?? '')?.[1] ?? 0)
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="slow.txt"',
        'Accept-Ranges': 'bytes',
        'Last-Modified': 'Mon, 01 Dec 2025 00:00:00 GMT',
        'ETag': '"slow-fixture"',
        'Content-Length': payload.length - start
      }
      if (start) headers['Content-Range'] = `bytes ${start}-${payload.length - 1}/${payload.length}`
      response.writeHead(start ? 206 : 200, headers)
      const prefixEnd = Math.min(start + 16 * 1024, payload.length)
      response.write(payload.subarray(start, prefixEnd))
      if (request.url === '/slow') {
        await release
        if (!response.destroyed) response.end(payload.subarray(prefixEnd))
      }
      return
    }
    if (!['/export', '/broken-export', '/blocked'].includes(request.url)) {
      response.writeHead(404).end()
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ url: request.url, method: request.method, cookie: request.headers.cookie, body })
    if (request.url === '/broken-export') {
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="broken.txt"',
        'Content-Length': payload.length,
        Connection: 'close'
      })
      response.write(payload.subarray(0, 16 * 1024))
      setTimeout(() => response.destroy(), 500)
      return
    }
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="fixture.txt"'
    })
    response.end('authenticated export')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const pageUrl = `${base}/start?view=exports#report`
  let running
  try {
    running = await launchAppAt(profilePath)
    await enableSavePrompt(running)
    const { app, shell } = running
    const downloads = join(profilePath, 'chosen-downloads')
    await mkdir(downloads)
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(pageUrl)
    await address.press('Enter')
    await shell.getByRole('button', { name: '下载样本', exact: true }).waitFor()

    const shellUrl = shell.url()
    const attempt = (url, mode, { path, script } = {}) => running.app.evaluate(({ webContents }, request) => {
      const source = webContents.getAllWebContents().find((contents) => contents.getURL() === request.url)
      if (!source) throw new Error(`未找到下载发起视图：${request.url}`)
      const target = source.session
      target.setDownloadPath(request.downloads)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          target.removeListener('will-download', observe)
          reject(new Error(`下载未完成：${request.mode}`))
        }, 10_000)
        function observe(event, item, contents) {
          const result = {
            denied: event.defaultPrevented,
            origin: item.getInitiatorOrigin(),
            correctSource: contents?.id === source.id,
            title: item.getSaveDialogOptions().title ?? '',
            initialSavePath: item.getSavePath()
          }
          const finish = (state) => {
            clearTimeout(timer)
            resolve({ ...result, state })
          }
          if (result.denied) {
            finish('denied')
            return
          }
          if (request.mode === 'hold') {
            item.setSavePath(request.path)
            finish('started')
            return
          }
          item.once('done', (_, state) => finish(state))
          // 自动化代替原生对话框给出选择，随后由同一个 DownloadItem 写入文件。
          if (request.mode === 'accept') item.setSavePath(request.path)
          else item.cancel()
        }
        target.once('will-download', observe)
        if (request.script) void source.executeJavaScript(request.script, true).catch(() => {})
        else source.downloadURL(request.downloadUrl)
      })
    }, { url, mode, path, script, downloads, downloadUrl: `${base}/blocked` })

    const exportPath = join(downloads, 'export.txt')
    const submit = 'document.querySelector("button").click()'
    const exportResult = await attempt(pageUrl, 'accept', { path: exportPath, script: submit })
    const confirmation = { denied: false, origin: base, correctSource: true, title: '保存下载文件', initialSavePath: '' }
    assert.deepEqual(exportResult, { ...confirmation, state: 'completed' })
    assert.equal(await readFile(exportPath, 'utf8'), 'authenticated export')
    const toolbar = shell.getByRole('button', { name: '下载', exact: true })
    await waitFor(() => toolbar.locator('.download-complete-badge').isVisible(), { message: '关闭完成提醒时仍应显示完成角标' })
    assert.equal(await shell.locator('.download-completion-notice').count(), 0)
    assert.deepEqual(requests.filter((request) => request.url === '/export'), [
      { url: '/export', method: 'POST', cookie: 'download=fixture', body: 'format=text' }
    ])

    const blobAction = `(() => {
      const anchor = document.createElement('a')
      anchor.href = URL.createObjectURL(new Blob(['generated locally']))
      anchor.download = 'generated.txt'
      document.body.append(anchor)
      anchor.click()
    })()`
    const blobPath = join(downloads, 'generated.txt')
    assert.deepEqual(await attempt(pageUrl, 'accept', { path: blobPath, script: blobAction }),
      { ...confirmation, state: 'completed' })
    assert.equal(await readFile(blobPath, 'utf8'), 'generated locally')
    assert.deepEqual(await attempt(pageUrl, 'cancel', { script: submit }), { ...confirmation, state: 'cancelled' })
    assert.deepEqual(await attempt(pageUrl, 'hold', {
      path: join(downloads, 'broken.txt'),
      script: 'document.querySelector("form").action = "/broken-export"; ' + submit
    }), { ...confirmation, state: 'started' })

    const openDownloads = async () => {
      await running.shell.getByRole('button', { name: '快捷设置', exact: true }).click()
      await waitFor(() => overlayEval(running.app, `(() => {
        const button = [...document.querySelectorAll('#quick-settings button')]
          .find((candidate) => candidate.offsetWidth && candidate.textContent.trim() === '下载')
        if (!button) return false
        button.click()
        return true
      })()`), { message: '快捷设置没有打开下载飞窗' })
    }
    await openDownloads()
    await toolbar.waitFor()
    const rowHas = (filename, status) => waitFor(() => overlayEval(app, `(() => {
      const row = Array.from(document.querySelectorAll('.download-row'))
        .find(element => element.querySelector('.download-name').textContent === ${JSON.stringify(filename)})
      return row?.textContent.includes(${JSON.stringify(status)})
    })()`), { message: `${filename} 未显示「${status}」` })
    const clickAction = (filename, label) => waitFor(() => overlayEval(app, `(() => {
      const row = Array.from(document.querySelectorAll('.download-row'))
        .find(element => element.querySelector('.download-name').textContent === ${JSON.stringify(filename)})
      const button = Array.from(row?.querySelectorAll('button') ?? [])
        .find(element => element.textContent.trim() === ${JSON.stringify(label)})
      if (!button || button.disabled) return false
      button.click()
      return true
    })()`), { message: `没有可用的下载动作「${label}」` })
    await rowHas('generated.txt', '已完成')
    await waitFor(() => inspectDownloadRow(app, 'broken.txt', '(row) => /下载中断|下载失败/.test(row.textContent)'),
      { message: '截断的 POST 下载未显示中断' })

    const slowPath = join(downloads, 'slow.txt')
    const startSlow = (url, path) => attempt(pageUrl, 'hold', {
      path, script: `document.querySelector('a[href="${url}"]').click()`
    })
    assert.equal((await startSlow('/slow', slowPath)).state, 'started')
    await rowHas('slow.txt', '下载中')
    await waitFor(() => overlayEval(app, `Array.from(document.querySelectorAll('.download-row'))
      .find(row => row.querySelector('.download-name').textContent === 'slow.txt')?.querySelector('progress')?.value > 0`),
    { message: '下载没有显示已接收字节' })
    await clickAction('slow.txt', '暂停')
    await rowHas('slow.txt', '已暂停')
    await clickAction('slow.txt', '继续')
    await rowHas('slow.txt', '下载中')
    finishTransfer()
    await rowHas('slow.txt', '已完成')
    assert.deepEqual(await readFile(slowPath), payload)

    assert.equal((await startSlow('/slow-cancel', join(downloads, 'cancel.txt'))).state, 'started')
    await clickAction('cancel.txt', '取消')
    await rowHas('cancel.txt', '已取消')
    await toolbar.click()

    assert.equal(await app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
      .find((contents) => contents.getURL() === url).executeJavaScript('typeof window.baoDownloads'), pageUrl), 'undefined')

    for (const url of [pageUrl, shellUrl]) {
      assert.equal((await attempt(url, 'blocked')).denied, true, `应拒绝无网页发起来源的下载：${url}`)
    }
    const opened = await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
    assert.equal(opened.ok, true)
    const settingsUrl = await waitFor(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .map((contents) => contents.getURL()).find((url) => url === 'bao://settings/')),
    { message: '设置页没有打开' })
    assert.equal((await attempt(settingsUrl, 'blocked')).denied, true)
    assert.deepEqual((await readdir(downloads)).filter((name) => !name.startsWith('broken.txt')).sort(),
      ['export.txt', 'generated.txt', 'slow.txt'])

    const checkpoint = (name) => {
      const db = new DatabaseSync(join(profilePath, 'db', 'browser.sqlite3'), { readOnly: true })
      try {
        return db.prepare('SELECT id, state, received_bytes, total_bytes, saved_path, source_url, started_at FROM downloads WHERE name = ?').get(name)
      } finally {
        db.close()
      }
    }
    assert.equal(checkpoint('fixture.txt'), undefined, '未选择保存位置的取消记录不写入下载库')
    assert.equal((await startSlow('/slow-cancel', join(downloads, 'unfinished.txt'))).state, 'started')
    const saved = await waitFor(() => {
      const row = checkpoint('unfinished.txt')
      return row?.state === 'progressing' && row.received_bytes > 0 && row
    }, { message: '未保存进行中的下载进度' })
    const requestsBeforeRestart = heldRequests
    const exited = once(app.process(), 'exit')
    app.process().kill('SIGKILL')
    await exited
    await running.close()

    // 模拟旧版本保存的历史项。当时只保存了文件名，不能据此推断绝对路径。
    const db = new DatabaseSync(join(profilePath, 'db', 'browser.sqlite3'))
    const oldId = saved.id + 1
    try {
      db.prepare('UPDATE downloads SET saved_path = NULL WHERE name = ?').run('export.txt')
      db.prepare(`INSERT INTO downloads(id, name, source, state, received_bytes)
        VALUES (?, 'legacy.txt', ?, 'stopped', 0)`).run(oldId, new URL(base).host)
    } finally {
      db.close()
    }
    running = await launchAppAt(profilePath)
    const revealedPaths = await watchFolderReveals(running.app)

    const restored = await waitFor(() => running.shell.evaluate(() => window.baoDownloads?.list()),
      { message: '重启后无法读取下载记录' })
    assert.equal(restored.storageFailed, false)
    assert.deepEqual(restored.entries.map(({ name, state }) => [name, state]), [
      ['legacy.txt', 'stopped'], ['unfinished.txt', 'stopped'], ['cancel.txt', 'cancelled'], ['slow.txt', 'completed'],
      ['broken.txt', checkpoint('broken.txt').state], ['generated.txt', 'completed'], ['export.txt', 'completed']
    ])
    assert.ok(['stopped', 'failed'].includes(checkpoint('broken.txt').state))
    assert.deepEqual(restored.entries.find(({ id }) => id === saved.id), {
      id: saved.id, name: 'unfinished.txt', source: new URL(base).host, state: 'stopped',
      receivedBytes: saved.received_bytes, totalBytes: saved.total_bytes, startedAt: saved.started_at,
      canResume: false, canOpenSource: true, canRemove: true
    })
    assert.equal(checkpoint('unfinished.txt').state, 'stopped')
    assert.equal(checkpoint('unfinished.txt').source_url, pageUrl)
    assert.equal(checkpoint('broken.txt').source_url, pageUrl)
    assert.equal(checkpoint('unfinished.txt').saved_path, null)
    assert.equal(checkpoint('cancel.txt').saved_path, null)
    assert.equal(checkpoint('slow.txt').saved_path, slowPath)
    assert.equal(restored.entries.find(({ name }) => name === 'slow.txt').canReveal, true)
    assert.ok(!JSON.stringify(restored).includes(JSON.stringify(slowPath).slice(1, -1)), '完成路径不应暴露到飞窗')
    assert.ok(!JSON.stringify(restored).includes(pageUrl), '完整来源页地址只留在主进程')
    assert.equal(await running.shell.evaluate((id) => window.baoDownloads.control(id, 'resume'), saved.id), false)
    assert.equal(await running.shell.evaluate((path) => window.baoDownloads.reveal(path), slowPath), 'unavailable')
    assert.equal(await running.shell.evaluate((id) => window.baoDownloads.openSource(id), oldId), false)
    assert.equal(await running.shell.evaluate((url) => window.baoDownloads.openSource(url), pageUrl), false)
    await openDownloads()
    await waitFor(() => overlayEval(running.app, `(() => {
      const row = [...document.querySelectorAll('.download-row')]
        .find((element) => element.querySelector('.download-name').textContent === 'unfinished.txt')
      return row?.textContent.includes('已中断') && row.querySelector('progress')?.value > 0 &&
        [...row.querySelectorAll('.download-actions button')].map((button) => button.textContent.trim()).join() === '返回原网页'
    })()`), { message: '重启后无法续传的原生任务应显示进度和返回入口' })
    await waitFor(() => inspectDownloadRow(running.app, 'legacy.txt',
      '(row) => row.textContent.includes("已中断") && !row.querySelector(".download-actions button")'),
    { message: '没有来源页面的旧记录不应显示返回入口' })
    await clickReveal(running.app, 'slow.txt')
    await waitFor(async () => (await revealedPaths()).length === 1, { message: '未请求资源管理器选中文件' })
    assert.deepEqual(await revealedPaths(), [slowPath])
    await waitFor(() => inspectDownloadRow(running.app, 'export.txt',
      '(row) => row.textContent.includes("已完成") && [...row.querySelectorAll("button")]' +
      '.every((button) => !["在文件夹中显示", "删除文件"].includes(button.getAttribute("aria-label")))'),
    { message: '缺少保存路径的旧条目应保留，但不应提供定位按钮' })
    const movedPath = join(downloads, 'moved.txt')
    await rename(slowPath, movedPath)
    await waitFor(() => inspectDownloadRow(running.app, 'slow.txt',
      '(row) => row.textContent.includes("已移动或删除") && row.querySelector(".download-name.file-unavailable") && ' +
      '!row.querySelector(".overlay-error") && [...row.querySelectorAll("button")].every((button) => ' +
      '!["在文件夹中显示", "删除文件"].includes(button.getAttribute("aria-label")))'),
    { message: '移走文件后，飞窗应自动更新状态和操作' })
    assert.deepEqual(await revealedPaths(), [slowPath], '文件缺失时不应调用资源管理器')
    await rename(movedPath, slowPath)
    await waitFor(() => inspectDownloadRow(running.app, 'slow.txt',
      '(row) => row.textContent.includes("已完成") && !row.querySelector(".download-name.file-unavailable") && ' +
      '[...row.querySelectorAll("button")].some((button) => button.getAttribute("aria-label") === "在文件夹中显示")'),
    { message: '文件放回原路径后，飞窗应恢复原状态' })
    assert.equal(heldRequests, requestsBeforeRestart, '重启和读取记录不应重新请求文件')

    const beforeReturn = await browserState(running.shell)
    const originalRequests = requests.length
    await clickReturnToSource(running.app, 'broken.txt')
    await waitForSourceTab(running.shell, beforeReturn, pageUrl)
    await running.shell.getByRole('button', { name: '下载样本', exact: true }).waitFor()
    await running.shell.getByRole('button', { name: '下载', exact: true }).waitFor({ state: 'hidden' })
    assert.equal(requests.length, originalRequests, '打开来源页不能重新提交下载请求')
    assert.equal((await startSlow('/slow-cancel', join(downloads, 'clean-exit.txt'))).state, 'started')
    const clean = await waitFor(() => {
      const row = checkpoint('clean-exit.txt')
      return row?.state === 'progressing' && row.received_bytes > 0 && row
    }, { message: '正常退出前未保存进行中的下载进度' })
    assert.ok(clean.id > saved.id, '重启后的新下载应使用新的 ID')
    await running.close()
    const closed = checkpoint('clean-exit.txt')
    assert.equal(closed.state, 'stopped', '正常退出应直接将未完成的记录写为已中断')
    assert.ok(closed.received_bytes >= clean.received_bytes)
  } finally {
    finishTransfer()
    await running?.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('下载管理页提供直链、筛选、重试和清理，自动保存设置保护同名文件', { timeout: 90_000 }, async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-downloads-manager-'))
  const directory = join(profilePath, 'chosen')
  await mkdir(directory)
  await writeFile(join(directory, 'report.txt'), 'existing file')
  let directRequests = 0
  let pendingResponse
  const responseBody = 'verified download'
  const server = createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end('<!doctype html><title>下载管理样本</title><a id="normal" href="/normal">普通下载</a>' +
        '<a id="pending" href="/pending">进行中的下载</a>')
      return
    }
    if (request.url === '/direct.txt') {
      if (++directRequests === 1) return response.writeHead(503).end()
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': Buffer.byteLength(responseBody),
        'Accept-Ranges': 'bytes', ETag: '"direct-1"'
      }).end(responseBody)
      return
    }
    if (!['/normal', '/pending'].includes(request.url)) return response.writeHead(404).end()
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + (request.url === '/normal' ? 'report.txt' : 'pending.txt') + '"',
      'Content-Length': request.url === '/normal' ? Buffer.byteLength(responseBody) : 64 * 1024
    })
    if (request.url === '/normal') response.end(responseBody)
    else {
      pendingResponse = response
      response.write(Buffer.alloc(16 * 1024))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const sourceAddress = base + '/start'
  const downloadsUrl = 'bao://downloads/'
  const settingsUrl = 'bao://settings/'
  let running
  const evaluateDownloads = (code) => internalEval(running.app, downloadsUrl, code)
  const entries = async () => (await running.shell.evaluate(() => window.baoDownloads.list())).entries
  const waitForEntry = (name, state) => waitFor(async () => (await entries()).find((entry) => entry.name === name && entry.state === state),
    { message: name + ' 未进入 ' + state })
  const clickButton = (name) => evaluateDownloads('(() => {' +
    'const button = [...document.querySelectorAll("button")].find((el) => el.offsetWidth && el.textContent.trim() === ' + JSON.stringify(name) + ');' +
    'if (!button || button.disabled) return false; button.click(); return true; })()')
  const browserCommand = (type) => running.shell.evaluate((command) => window.baoBrowser.run({ type: command }), type)
  const currentSettingsSection = () => internalEval(running.app, settingsUrl,
    'document.querySelector(".settings-nav [aria-current=page]")?.textContent.trim()')

  try {
    running = await launchAppAt(profilePath)
    assert.equal((await browserCommand('open-settings')).ok, true)
    await waitFor(() => internalUrlOf(running.app, settingsUrl), { message: '设置页未打开' })
    const configured = await running.app.evaluate(async ({ dialog, webContents }, { settingsUrl, directory }) => {
      const original = dialog.showOpenDialog
      dialog.showOpenDialog = async (_window, options) => {
        if (!options.properties.includes('openDirectory')) throw new Error('应使用原生文件夹选择器')
        return { canceled: false, filePaths: [directory] }
      }
      try {
        const view = webContents.getAllWebContents().find((item) => item.getURL() === settingsUrl)
        return await view.executeJavaScript('window.baoSettings.chooseDownloadDirectory()')
      } finally {
        dialog.showOpenDialog = original
      }
    }, { settingsUrl, directory })
    assert.equal(configured.snapshot.downloadDirectory, directory)
    assert.equal(configured.snapshot.settings.downloadAskWhere, false)
    await internalEval(running.app, settingsUrl, '[...document.querySelectorAll(".settings-nav button")]' +
      '.find((element) => element.textContent.trim() === "下载").click()')
    await internalEval(running.app, settingsUrl, 'document.querySelector(' +
      JSON.stringify('[role="switch"][aria-label="下载完成时提醒"]') + ').click()')
    await waitFor(() => internalEval(running.app, settingsUrl, 'window.baoSettings.read().then(({ settings }) => settings.downloadCompletionNotice)'),
      { message: '下载完成提醒设置未生效' })

    await running.shell.evaluate(() => {
      window.completedDownloadsForTest = []
      window.baoOverlay.subscribe((event) => {
        if (event.type === 'download-completed') window.completedDownloadsForTest.push(event.name)
      })
    })
    // 隐藏冒烟窗口没有桌面焦点。只替代前台判定，仍由真实主进程发送完成提醒。
    await running.app.evaluate(({ BrowserWindow }) => {
      const owner = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('/out/renderer/index.html'))
      BrowserWindow.getFocusedWindow = () => owner
    })
    const address = running.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(sourceAddress)
    await address.press('Enter')
    await running.shell.getByRole('button', { name: '下载管理样本', exact: true }).waitFor()
    const startNative = (id) => running.app.evaluate(({ webContents }, { sourceAddress, id }) => {
      const source = webContents.getAllWebContents().find((item) => item.getURL() === sourceAddress)
      return source.executeJavaScript('document.getElementById(' + JSON.stringify(id) + ').click()', true)
    }, { sourceAddress, id })
    await startNative('normal')
    await waitForEntry('report (1).txt', 'completed')
    assert.equal(await readFile(join(directory, 'report (1).txt'), 'utf8'), responseBody)
    assert.equal(await readFile(join(directory, 'report.txt'), 'utf8'), 'existing file')
    await waitFor(() => running.shell.evaluate(() => window.completedDownloadsForTest.includes('report (1).txt')),
      { message: '下载完成时没有发送提醒' })
    const toolbar = running.shell.getByRole('button', { name: '下载', exact: true })
    await waitFor(async () => await toolbar.getAttribute('aria-expanded') === 'true',
      { message: '开始下载时未自动展开飞窗' })
    await waitFor(() => toolbar.locator('.download-complete-badge').isVisible(), { message: '下载完成角标未显示' })
    assert.match(await running.shell.locator('.download-completion-notice').textContent(), /report \(1\)\.txt/)
    await toolbar.click()
    await waitFor(async () => await toolbar.getAttribute('aria-expanded') === 'false', { message: '下载飞窗未收起' })
    await startNative('pending')
    const pending = await waitForEntry('pending.txt', 'progressing')
    await waitFor(async () => await toolbar.getAttribute('aria-expanded') === 'true' &&
      await toolbar.getAttribute('aria-description') === '下载中 · 25%' &&
      await toolbar.locator('.download-progress-ring').isVisible(),
    { message: '开始下载时未展示飞窗和实际进度' })
    const flyoutAction = (name, label) => overlayEval(running.app, `(() => {
      const row = [...document.querySelectorAll('.download-row')].find((item) =>
        item.querySelector('.download-name').textContent === ${JSON.stringify(name)})
      const button = [...(row?.querySelectorAll('.download-actions button') ?? [])]
        .find((candidate) => candidate.textContent === ${JSON.stringify(label)})
      if (!button || button.disabled) return false
      button.click()
      return true
    })()`)
    await waitFor(() => flyoutAction('pending.txt', '暂停'), { message: '进行中的任务缺少暂停操作' })
    await waitForEntry('pending.txt', 'paused')
    await waitFor(() => flyoutAction('pending.txt', '继续'), { message: '暂停的任务缺少继续操作' })
    await waitForEntry('pending.txt', 'progressing')
    await toolbar.click()
    pendingResponse.write(Buffer.alloc(16 * 1024))
    await waitFor(async () => await toolbar.getAttribute('aria-description') === '下载中 · 50%',
      { message: '收起下载飞窗后进度未更新' })
    assert.equal(await toolbar.getAttribute('aria-expanded'), 'false', '同一任务的进度更新不应再次展开飞窗')

    await pressShortcut(running.app, 'J', ['control'])
    await waitFor(() => internalUrlOf(running.app, downloadsUrl), { message: 'Ctrl+J 未打开管理页' })
    await waitFor(() => evaluateDownloads('Boolean(document.querySelector(".downloads-search input"))'),
      { message: '管理页未渲染' })
    await internalEval(running.app, settingsUrl, 'document.querySelector(".settings-nav button").click()')
    const beforeSettings = await browserState(running.shell)
    const existingSettingsId = beforeSettings.tabs.find(({ internal }) => internal === 'settings').id
    assert.equal(await clickButton('下载设置'), true)
    await waitFor(async () => (await browserState(running.shell)).activeId === existingSettingsId &&
      await currentSettingsSection() === '下载', { message: '未切换到现有设置标签的下载区域' })
    assert.equal((await browserState(running.shell)).tabs.length, beforeSettings.tabs.length, '不应重复打开设置标签')
    await pressShortcut(running.app, 'J', ['control'])
    const downloaded = await evaluateDownloads('window.baoDownloads.list().then(({ entries }) => entries)')
    assert.deepEqual(downloaded.map(({ name }) => name), ['pending.txt', 'report (1).txt'])
    await evaluateDownloads('(() => { const input = document.querySelector(".downloads-search input");' +
      'input.value = "REPORT"; input.dispatchEvent(new Event("input", { bubbles: true })); })()')
    await waitFor(() => evaluateDownloads('document.querySelectorAll(".download-row").length === 1 && document.body.textContent.includes("report (1).txt")'),
      { message: '按文件名搜索失败' })
    await evaluateDownloads('(() => { const select = document.querySelector(".downloads-filters select");' +
      'select.value = "active"; select.dispatchEvent(new Event("change", { bubbles: true })); })()')
    await waitFor(() => evaluateDownloads('document.body.textContent.includes("没有匹配的下载记录")'), { message: '状态筛选失败' })
    await evaluateDownloads('(() => { const input = document.querySelector(".downloads-search input"); input.value = "";' +
      'input.dispatchEvent(new Event("input", { bubbles: true })); })()')
    await waitFor(() => evaluateDownloads('document.querySelectorAll(".download-row").length === 1 && document.body.textContent.includes("pending.txt")'),
      { message: '进行中筛选未保留活动任务' })
    assert.equal(await clickButton('添加直链'), true)
    await evaluateDownloads('(() => { const input = document.querySelector("#download-address"); input.value = ' +
      JSON.stringify(base + '/direct.txt') + '; input.dispatchEvent(new Event("input", { bubbles: true })); })()')
    assert.equal(await clickButton('下载'), true)
    const failed = await waitForEntry('direct.txt', 'failed')
    assert.equal(failed.canRestart, true)
    await waitFor(() => clickButton('重新下载'), { message: '失败的直链任务没有重新下载入口' })
    const completed = await waitForEntry('direct.txt', 'completed')
    assert.notEqual(completed.id, failed.id)
    assert.equal(await readFile(join(directory, 'direct.txt'), 'utf8'), responseBody)

    assert.equal(await evaluateDownloads('(() => { const row = [...document.querySelectorAll(".download-row")]' +
      '.find((item) => item.textContent.includes("report (1).txt")); const button = row?.querySelector(\'[aria-label="移除下载记录"]\');' +
      'if (!button) return false; button.click(); return true; })()'), true)
    await waitFor(async () => !(await entries()).some(({ name }) => name === 'report (1).txt'), { message: '单条下载记录未移除' })
    assert.equal(await clickButton('清除已结束记录'), true)
    assert.equal(await clickButton('清除'), true)
    await waitFor(async () => (await entries()).length === 1, { message: '没有只清除已结束的记录' })
    assert.equal((await entries())[0].id, pending.id)
    assert.equal(await readFile(join(directory, 'report (1).txt'), 'utf8'), responseBody)
    assert.equal(await readFile(join(directory, 'direct.txt'), 'utf8'), responseBody)

    await startNative('normal')
    const trashEntry = await waitForEntry('report (2).txt', 'completed')
    const savedFile = join(directory, trashEntry.name)
    const originalFile = join(profilePath, 'original-download')
    const recycledFile = join(profilePath, 'recycled-download')
    await running.app.evaluate(({ shell }, { savedFile, recycledFile }) => {
      const { rename } = process.getBuiltinModule('node:fs/promises')
      shell.trashItem = async (path) => {
        if (path !== savedFile) throw new Error('试图回收测试文件之外的路径')
        await rename(path, recycledFile)
      }
    }, { savedFile, recycledFile })
    await rename(savedFile, originalFile)
    await writeFile(savedFile, 'x'.repeat(responseBody.length))
    assert.equal(await running.shell.evaluate((id) => window.baoDownloads.trash(id), trashEntry.id), 'changed')
    assert.equal(await readFile(savedFile, 'utf8'), 'x'.repeat(responseBody.length))
    await rm(savedFile)
    await rename(originalFile, savedFile)
    await waitFor(() => overlayEval(running.app, `(() => {
      const row = [...document.querySelectorAll('.download-row')].find((item) =>
        item.querySelector('.download-name').textContent === 'report (2).txt')
      if (!row) return false
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 55 }))
      return true
    })()`), { message: '飞窗未显示新下载的记录' })
    await waitFor(() => overlayEval(running.app, `(() => {
      const menu = document.querySelector('.download-menu:popover-open')
      const buttons = [...(menu?.querySelectorAll('button') ?? [])]
      if (!buttons.some((button) => button.textContent === '移除下载记录')) return false
      const trash = buttons.find((button) => button.textContent === '删除文件')
      if (!trash) return false
      trash.click()
      return true
    })()`), { message: '飞窗右键菜单缺少删除与移除操作' })
    await waitFor(() => overlayEval(running.app, 'Boolean(document.querySelector(".download-name.file-unavailable")) && document.body.textContent.includes("已删除")'),
      { message: '已回收的下载没有显示已删除状态' })
    await assert.rejects(readFile(savedFile), { code: 'ENOENT' })
    assert.equal(await readFile(recycledFile, 'utf8'), responseBody)

    await running.close()
    running = await launchAppAt(profilePath)
    assert.deepEqual((await entries()).map(({ id }) => id), [trashEntry.id, pending.id], '清除的记录在重启后不应出现')
    assert.equal((await entries())[0].fileTrashed, true, '回收状态应跨重启保留')
    assert.equal(await internalUrlOf(running.app, settingsUrl), null)
    await pressShortcut(running.app, 'J', ['control'])
    await waitFor(async () => await internalUrlOf(running.app, downloadsUrl) && await clickButton('下载设置'),
      { message: '管理页没有下载设置入口' })
    await waitFor(async () => await internalUrlOf(running.app, settingsUrl) && await currentSettingsSection() === '下载',
      { message: '新打开的设置页未显示下载区域' })
    const restored = await waitFor(async () => {
      if (!await internalUrlOf(running.app, settingsUrl)) return
      return internalEval(running.app, settingsUrl, 'window.baoSettings.read()')
    }, { message: '无法读取重启后的下载设置' })
    assert.equal(restored.downloadDirectory, directory)
    assert.equal(restored.settings.downloadAskWhere, false)
    assert.equal(restored.settings.downloadCompletionNotice, true)
    await running.shell.getByRole('button', { name: '快捷设置', exact: true }).click()
    await waitFor(() => overlayEval(running.app, '(() => {' +
      'const button = [...document.querySelectorAll("#quick-settings button")]' +
      '.find((el) => el.offsetWidth && el.textContent.trim() === "下载");' +
      'if (!button) return false; button.click(); return true; })()'), { message: '无法打开下载飞窗' })
    await waitFor(() => overlayEval(running.app, '(() => {' +
      'const button = document.querySelector(' + JSON.stringify('button[aria-label="打开下载管理页"]') + ');' +
      'if (!button?.offsetWidth) return false; button.click(); return true; })()'), { message: '飞窗没有管理页入口' })
    await waitFor(() => internalUrlOf(running.app, downloadsUrl), { message: '飞窗未打开管理页' })
  } finally {
    await running?.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('普通 GET 通过链接菜单下载并跨重启校验续传，异常响应保留半成品', { timeout: 120_000 }, async () => {
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-managed-downloads-'))
  const targetDir = join(profilePath, 'chosen')
  await mkdir(targetDir)
  const total = 512 * 1024
  const offset = 128 * 1024
  const payload = Buffer.alloc(total)
  for (let i = 0; i < total; i++) payload[i] = (i + (i >> 12)) % 256
  const labels = ['good', 'changed', 'ignored', 'range', 'length', 'missing', 'hard']
  const requests = []
  let unsupportedRequests = 0
  let interruptedBody = false
  const server = createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'private=page-session; Path=/; HttpOnly' })
      response.end('<!doctype html><title>续传测试</title>')
      return
    }
    if (request.url === '/file/unsupported.bin') {
      unsupportedRequests++
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('no validators')
      return
    }
    const name = /^\/file\/([a-z]+)\.bin$/.exec(request.url)?.[1]
    if (!labels.includes(name)) return response.writeHead(404).end()
    const { method, headers: { range, 'if-range': ifRange, cookie } } = request
    requests.push({ name, method, range, ifRange, cookie })
    const headers = {
      'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes',
      'Content-Length': total, ETag: '"v1"'
    }
    if (!range) {
      response.writeHead(200, headers)
      response.write(payload.subarray(0, offset))
      return
    }
    if (name === 'changed' || name === 'ignored') {
      if (name === 'changed') headers.ETag = '"v2"'
      response.writeHead(200, headers).end(Buffer.alloc(total, 42))
      return
    }
    headers['Content-Range'] = 'bytes ' + offset + '-' + (total - 1) + '/' + (name === 'range' ? total + 1 : total)
    headers['Content-Length'] = total - offset
    response.writeHead(206, headers)
    if (name === 'length' && !interruptedBody) {
      interruptedBody = true
      response.write(payload.subarray(offset, offset + 1024))
      setTimeout(() => response.destroy(), 100)
    } else response.end(payload.subarray(offset))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const pageUrl = base + '/start'
  const target = (name) => join(targetDir, name + '.bin')
  let running

  async function navigate() {
    const address = running.shell.getByRole('textbox', { name: '地址栏' })
    await address.fill(pageUrl)
    await address.press('Enter')
    await running.shell.getByRole('button', { name: '续传测试', exact: true }).waitFor()
  }

  function choose(name, link = '/file/' + name + '.bin') {
    return running.app.evaluate(({ Menu, dialog, webContents }, { pageUrl, url, destination }) => {
      const menu = Menu.buildFromTemplate
      const save = dialog.showSaveDialog
      const contents = webContents.getAllWebContents().find((view) => view.getURL() === pageUrl)
      let chosen = false
      Menu.buildFromTemplate = (items) => {
        if (items[0]?.label !== '可续传下载') return menu.call(Menu, items)
        return {
          popup: () => {
            chosen = true
            items[0].click()
          }
        }
      }
      dialog.showSaveDialog = async (_window, options) => {
        if (options.title !== '保存可续传下载') throw new Error('未调用可续传下载保存流程')
        return { canceled: false, filePath: destination }
      }
      try {
        // 只代替系统菜单及保存对话框。后续出站请求和磁盘写入由真实应用执行。
        contents.emit('context-menu', {}, { pageURL: pageUrl, frameURL: pageUrl, linkURL: url })
        return chosen
      } finally {
        Menu.buildFromTemplate = menu
        dialog.showSaveDialog = save
      }
    }, { pageUrl, url: base + link, destination: target(name) })
  }

  async function downloadRow(name) {
    const snapshot = await running.shell.evaluate(() => window.baoDownloads.list())
    assert.equal(snapshot.storageFailed, false)
    return snapshot.entries.find((entry) => entry.name === name + '.bin')
  }

  function row(name, check) {
    return waitFor(async () => {
      const entry = await downloadRow(name)
      return entry && check(entry) && entry
    }, { message: name + ' 下载未达到预期状态' })
  }

  function storedResume(id) {
    const db = new DatabaseSync(join(profilePath, 'db', 'browser.sqlite3'), { readOnly: true })
    try {
      return db.prepare('SELECT url, target, token, etag FROM download_resume WHERE id = ?').get(id)
    } finally {
      db.close()
    }
  }

  const control = (id, action) => running.shell.evaluate(({ id, action }) => window.baoDownloads.control(id, action), { id, action })
  const partial = (metadata) => join(targetDir, '.' + metadata.token + '.bao-download')
  const savedBytes = payload.subarray(0, offset)
  const fileCases = new Map()

  try {
    running = await launchAppAt(profilePath)
    await enableSavePrompt(running)
    await navigate()
    assert.equal(await choose('good', '/file/good.bin?signature=fixture'), false)
    for (const name of labels.filter((label) => label !== 'hard')) {
      assert.equal(await choose(name), true)
      const entry = await row(name, ({ state, receivedBytes }) => state === 'progressing' && receivedBytes === offset)
      const metadata = storedResume(entry.id)
      assert.equal(metadata.url, base + '/file/' + name + '.bin')
      assert.equal(metadata.etag, '"v1"')
      assert.equal(metadata.target, target(name))
      fileCases.set(name, { id: entry.id, path: partial(metadata) })
      if (name === 'changed') {
        assert.equal(await control(entry.id, 'pause'), true)
        await row(name, ({ state, canResume }) => state === 'paused' && canResume)
      }
    }
    assert.equal(requests.length, fileCases.size)
    assert.ok(requests.every(({ method, cookie, range }) => method === 'GET' && !cookie && !range))
    await running.close()
    await rm(fileCases.get('missing').path)
    assert.deepEqual(await readFile(fileCases.get('good').path), savedBytes)
    running = await launchAppAt(profilePath)
    const good = await row('good', ({ state, canResume }) => state === 'stopped' && canResume)
    assert.equal(good.id, fileCases.get('good').id)
    assert.equal(good.receivedBytes, offset)
    const missing = await row('missing', ({ state, canResume, failure }) =>
      state === 'stopped' && !canResume && failure === 'partial-missing')
    assert.equal(await control(missing.id, 'resume'), false)
    assert.equal(missing.canOpenSource, true, '可续传下载的来源页面应跨重启保留')
    assert.equal(await running.shell.evaluate((id) => window.baoDownloads.openSource(id), good.id), false)
    const beforeReturn = await browserState(running.shell)
    assert.equal(await running.shell.evaluate((id) => window.baoDownloads.openSource(id), missing.id), true)
    await waitForSourceTab(running.shell, beforeReturn, pageUrl)
    assert.equal(requests.length, fileCases.size, '重启和临时文件丢失都不应触发网络请求')

    await writeFile(target('good'), 'existing file')
    assert.equal(await control(good.id, 'resume'), true)
    await row('good', ({ state, failure, canResume }) => state === 'stopped' && failure === 'target-exists' && canResume)
    assert.equal(await readFile(target('good'), 'utf8'), 'existing file')
    assert.equal(requests.length, fileCases.size, '目标文件冲突不应触发网络请求')
    await rm(target('good'))

    // 验证工具栏飞窗里的真实「继续」按钮，而非只调用桥接方法。
    await running.shell.getByRole('button', { name: '快捷设置', exact: true }).click()
    await waitFor(() => overlayEval(running.app, '(() => {' +
      'const button = [...document.querySelectorAll("#quick-settings button")]' +
      '.find((element) => element.offsetWidth && element.textContent.trim() === "下载");' +
      'if (!button) return false; button.click(); return true; })()'),
    { message: '无法在重启后打开下载飞窗' })
    await waitForFailureText(running.app, 'missing.bin', '临时文件已丢失', '返回原网页')
    await waitForFailureText(running.app, 'good.bin', '同名文件', '继续')

    const goodPartial = fileCases.get('good').path
    for (const [code, operation, failure, message] of [
      ['EACCES', 'open', 'permission-denied', '权限不足'],
      ['ENOSPC', 'write', 'disk-full', '磁盘空间不足']
    ]) {
      await failNextFileOperation(running.app, goodPartial, code, operation)
      assert.equal(await control(good.id, 'resume'), true)
      const stopped = await row('good', (entry) => entry.state === 'stopped' && entry.failure === failure)
      assert.equal(stopped.canResume, true)
      assert.equal(stopped.receivedBytes, offset)
      assert.deepEqual(await readFile(goodPartial), savedBytes)
      await waitForFailureText(running.app, 'good.bin', message, '继续')
    }
    await waitFor(() => overlayEval(running.app, '(() => {' +
      'const row = [...document.querySelectorAll(".download-row")].find((el) => el.querySelector(".download-name").textContent === "good.bin");' +
      'const button = [...(row?.querySelectorAll("button") ?? [])].find((el) => el.textContent === "继续");' +
      'if (!button) return false; button.click(); return true; })()'),
    { message: '已中断的可续传下载没有「继续」按钮' })
    await row('good', ({ state, failure }) => state === 'completed' && !failure)
    assert.deepEqual(await readFile(target('good')), payload)
    await waitFor(() => !storedResume(good.id), { message: '完成后未清除续传信息' })
    await assert.rejects(readFile(fileCases.get('good').path), { code: 'ENOENT' })
    const revealedPaths = await watchFolderReveals(running.app)
    await clickReveal(running.app, 'good.bin')
    await waitFor(async () => (await revealedPaths()).length === 1, { message: '可续传下载未请求定位' })
    assert.deepEqual(await revealedPaths(), [target('good')])

    for (const [name, failure, text] of [
      ['changed', 'remote-changed', '服务器上的文件已变化'],
      ['ignored', 'range-unavailable', '服务器不再提供可验证的续传响应'],
      ['range', 'range-unavailable', '服务器不再提供可验证的续传响应'],
      ['length', 'network', '请检查网络连接后再试']
    ]) {
      const { id, path } = fileCases.get(name)
      assert.equal(await control(id, 'resume'), true)
      const rejected = await row(name, (entry) => entry.state === 'stopped' && entry.failure === failure)
      assert.equal(rejected.receivedBytes, offset)
      assert.deepEqual(await readFile(path), savedBytes)
      await assert.rejects(readFile(target(name)), { code: 'ENOENT' })
      if (name === 'length') {
        assert.equal(rejected.canResume, true)
        await waitFor(() => inspectDownloadRow(running.app, 'length.bin',
          '(row) => row.querySelector(".download-detail")?.textContent.includes("连接中断")'),
        { message: '响应中途断开时应显示「连接中断」' })
        await waitForFailureText(running.app, 'length.bin', text, '继续')
        assert.equal(await control(id, 'resume'), true)
        await row(name, ({ state, failure }) => state === 'completed' && !failure)
        assert.deepEqual(await readFile(target(name)), payload)
        continue
      }
      assert.equal(rejected.canResume, false)
      assert.equal(rejected.canOpenSource, true)
      await waitForFailureText(running.app, name + '.bin', text, '返回原网页')
      assert.equal(await control(id, 'resume'), false)
      if (name === 'changed') continue
      assert.equal(await control(id, 'cancel'), true)
      await row(name, ({ state, failure }) => state === 'cancelled' && !failure)
      await waitFor(() => !storedResume(id), { message: '取消后未清除续传信息' })
      await assert.rejects(readFile(path), { code: 'ENOENT' })
    }
    assert.deepEqual(requests.filter(({ range }) => range).map(({ name, method, range, ifRange, cookie }) =>
      [name, method, range, ifRange, cookie]),
    ['good', 'good', 'changed', 'ignored', 'range', 'length', 'length']
      .map((name) => [name, 'GET', 'bytes=' + offset + '-', '"v1"', undefined]))

    await navigate()
    assert.equal(await choose('hard'), true)
    const hard = await row('hard', ({ state, receivedBytes }) => state === 'progressing' && receivedBytes === offset)
    const hardPath = partial(storedResume(hard.id))
    const exited = once(running.app.process(), 'exit')
    running.app.process().kill('SIGKILL')
    await exited
    await running.close()
    assert.deepEqual(await readFile(hardPath), savedBytes)
    running = await launchAppAt(profilePath)
    const changed = await row('changed', ({ state, failure, canResume, canOpenSource }) =>
      state === 'stopped' && failure === 'remote-changed' && !canResume && canOpenSource)
    assert.equal(await control(changed.id, 'resume'), false, '重启不能重新放开已失效的旧进度')
    assert.deepEqual(await readFile(fileCases.get('changed').path), savedBytes)
    const restoredReveals = await watchFolderReveals(running.app)
    assert.equal((await row('good', ({ state, canReveal }) => state === 'completed' && canReveal)).id, good.id)
    assert.equal(await running.shell.evaluate((id) => window.baoDownloads.reveal(id), good.id), 'ok')
    assert.deepEqual(await restoredReveals(), [target('good')])
    const restored = await row('hard', ({ state, canResume }) => state === 'stopped' && canResume)
    assert.equal(restored.id, hard.id)
    assert.equal(restored.receivedBytes, offset)
    assert.equal(await control(hard.id, 'resume'), true)
    await row('hard', ({ state }) => state === 'completed')
    assert.deepEqual(await readFile(target('hard')), payload)

    await navigate()
    assert.equal(await choose('unsupported'), true)
    await row('unsupported', ({ state, failure, canOpenSource }) => state === 'failed' && failure === 'resume-unavailable' && canOpenSource)
    const beforeFailureReturn = await browserState(running.shell)
    await clickReturnToSource(running.app, 'unsupported.bin')
    await waitForSourceTab(running.shell, beforeFailureReturn, pageUrl)
    assert.equal(unsupportedRequests, 1, '打开原网页不应重新请求不支持续传的文件')
  } finally {
    await running?.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(profilePath, { recursive: true, force: true, maxRetries: 3 })
  }
})
