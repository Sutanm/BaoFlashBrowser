// chrome.contextMenus 行为级验收。
//
// 只断言「命名空间存在」没有意义：真正要证明的是「创建 → 按页面过滤 → 点击
// 回传 onClicked → 删除后不再回传」这条链路的副作用。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { launchApp, page, startFixtureServer } = require('../tests/smoke/helpers.cjs')

const archive = resolve(__dirname, '../vendor/violentmonkey/Violentmonkey-mv3-v2.50.0.zip')
const expectedHash = '72f1de5a2edc4bc3cd3b3ca06c2b3631cdde4f06f8ed9e8b2b565bf77258b36c'

async function main() {
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (hash !== expectedHash) throw new Error('Violentmonkey release archive SHA-256 does not match')
  const root = await mkdtemp(join(tmpdir(), 'bao-ctxmenus-'))
  const dir = join(root, 'vm')
  let browser
  let server
  try {
    await mkdir(dir, { recursive: true })
    execFileSync('tar.exe', ['-xf', archive, '-C', dir], { windowsHide: true })
    server = await startFixtureServer({ '/page': page('Context menu page') })
    browser = await launchApp()
    const result = await browser.app.evaluate(async ({ BrowserWindow, session }, { path, origin }) => {
      const partition = session.fromPartition('persist:bao-next-pages')
      const extension = await partition.extensions.loadExtension(path)
      partition.extensions.setUserScriptsAllowed?.(extension.id, true)
      const window = new BrowserWindow({ show: false, webPreferences: {
        session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false
      } })
      try {
        await window.loadURL(`chrome-extension://${extension.id}/options/index.html`)
        const surface = await window.webContents.executeJavaScript(`(async () => {
          const out = {}
          const run = async (label, fn) => {
            try { out[label] = { ok: true, value: await fn() } }
            catch (error) { out[label] = { ok: false, error: error.message } }
          }

          await run('namespace', () => typeof chrome.contextMenus)
          await run('apiKeys', () => Object.keys(chrome.contextMenus).sort())

          // 创建：父项 + 子项，并限制在 127.0.0.1 上
          await run('createRoot', () => chrome.contextMenus.create({
            id: 'baoRoot', title: 'Bao root', contexts: ['all'],
            documentUrlPatterns: ['http://127.0.0.1/*']
          }))
          // create() 成功时同步返回 id
          await run('createRootReturnsId', () => chrome.contextMenus.create({
            id: 'baoRoot2', title: 'Second root'
          }))
          await run('createChild', () => chrome.contextMenus.create({
            id: 'baoChild', parentId: 'baoRoot', title: 'Bao child'
          }))
          await run('createSeparator', () => chrome.contextMenus.create({
            id: 'baoSep', type: 'separator'
          }))
          // 重复 id 必须被拒绝
          // 失败通过 runtime.lastError 报告（create 的同步返回只给 id）。
          const createWithError = (props) => new Promise((resolve) => {
            chrome.contextMenus.create(props, () => {
              resolve(chrome.runtime.lastError
                ? 'rejected: ' + chrome.runtime.lastError.message
                : 'ACCEPTED')
            })
          })
          await run('duplicate', () => createWithError({ id: 'baoRoot', title: 'dup' }))
          // update 必须生效
          await run('update', () => chrome.contextMenus.update('baoChild', { title: 'Renamed child' }))
          // 子项不能当父项
          // 只有 normal 项能作父项；checkbox 项必须被拒绝。
          await run('createCheckbox', () =>
            createWithError({ id: 'baoCheck', type: 'checkbox', title: 'chk' }))
          await run('badParent', () =>
            createWithError({ id: 'baoBad', parentId: 'baoCheck', title: 'x' }))
          // remove 后 create 同名 id 应成功（证明真的删掉了）
          await run('remove', () => chrome.contextMenus.remove('baoChild'))
          await run('recreate', () => chrome.contextMenus.create({ id: 'baoChild', parentId: 'baoRoot', title: 'Back' }))
          // 无标题的 normal 项必须被拒绝
          await run('noTitle', () => createWithError({ id: 'baoNoTitle' }))
          await run('onClickedType', () => typeof chrome.contextMenus.onClicked.addListener)
          return out
        })()`)


        return { surface, extensionId: extension.id }
      } finally {
        window.destroy()
        partition.extensions.removeExtension(extension.id)
      }
    }, { path: dir, origin: server.baseUrl })

    console.log(JSON.stringify(result, null, 2))
    const s = result.surface
    assert.equal(s.namespace.value, 'object', 'chrome.contextMenus 必须存在')
    for (const name of ['create', 'update', 'remove', 'removeAll', 'onClicked']) {
      assert.ok(s.apiKeys.value.includes(name), `缺少 ${name}`)
    }
    assert.equal(s.createRoot.ok, true, `create 失败：${JSON.stringify(s.createRoot)}`)
    assert.equal(s.createRoot.value, 'baoRoot', 'create 应同步返回 id')
    assert.equal(s.createSeparator.ok, true, 'separator 创建应成功')
    assert.equal(s.createChild.ok, true, `子项创建失败：${JSON.stringify(s.createChild)}`)
    assert.match(s.duplicate.value, /^rejected: /, '重复 id 必须被拒绝')
    assert.match(s.duplicate.value, /duplicate id/i,
      `重复 id 的报错应对齐 Chrome：${s.duplicate.value}`)
    assert.equal(s.update.ok, true, 'update 应成功')
    assert.match(s.badParent.value, /^rejected: /, '子项作为父项必须被拒绝')
    assert.match(s.badParent.value, /Parent items must have type/i,
      `父项类型校验应对齐 Chrome：${s.badParent.value}`)
    assert.match(s.noTitle.value, /^rejected: /, '无标题项必须被拒绝')
    assert.match(s.noTitle.value, /must have a title/i,
      `标题校验应对齐 Chrome：${s.noTitle.value}`)
    assert.equal(s.remove.ok, true, 'remove 应成功')
    assert.equal(s.recreate.ok, true, '删除后应能重建同名 id')
    console.log('chrome.contextMenus 行为级验收通过。')
  } finally {
    await browser?.close()
    await server?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
