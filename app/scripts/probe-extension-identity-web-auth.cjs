// chrome.identity.launchWebAuthFlow 的内核侧验收。
//
// 授权窗口（B 方案）还在应用层未接，所以这里用**探针自己注册的假 handler**
// 驱动完整链路，验证内核侧的四件事：
//   1. 参数校验：非 https / interactive:false 必须干净拒绝；
//   2. 未安装 handler 时干净报错（**不能崩渲染进程**——这正是 0027 踩过的坑：
//      生成的 Params::Create 失败 → EXTENSION_FUNCTION_VALIDATE → BadMessage）；
//   3. 正常流程拿到回调 URL；
//   4. 安全：应用层返回前缀不匹配的 URL 必须被拒。
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { launchApp } = require('../tests/smoke/helpers.cjs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
;(async () => {
  const root = await mkdtemp(join(tmpdir(), 'bao-waf-'))
  const dir = join(root, 'ext'); await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    name: 'WAF', version: '1.0', manifest_version: 3,
    permissions: ['identity'], options_ui: { page: 'page.html' }
  }))
  await writeFile(join(dir, 'page.html'), '<!doctype html><title>waf</title>')
  let b
  try {
    b = await launchApp()
    const out = await b.app.evaluate(async ({ BrowserWindow, session }, p) => {
      const logs = []
      const s = session.fromPartition('persist:bao-next-pages')
      const e = await s.extensions.loadExtension(p)
      const w = new BrowserWindow({ show: false, webPreferences: { session: s, sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${e.id}/page.html`)
      const run = async (l, c) => { try { logs.push(l + ' => ' + JSON.stringify(await w.webContents.executeJavaScript(c))) } catch (err) { logs.push(l + ' ERR ' + err.message) } }
      logs.push('extId=' + e.id)
      await run('keys', `Object.keys(chrome.identity).sort().join(',')`)

      // 应用层启动时已经装好真正的授权窗口 handler（`main/extension-auth-window.ts`），
      // 所以这里先清掉，才能验证「内核侧没有 handler」时的干净报错路径。
      s.extensions.setWebAuthFlowHandler(null)

      // 未注册 handler：必须干净报错，不能崩
      await run('noHandler', `chrome.identity.launchWebAuthFlow({url:'https://example.com/a'}).then(v=>'ok:'+v, e=>'rej:'+e.message)`)
      await run('nonHttps', `chrome.identity.launchWebAuthFlow({url:'http://evil.example/x'}).then(v=>'ok', e=>'rej:'+e.message)`)
      await run('notInteractive', `chrome.identity.launchWebAuthFlow({url:'https://example.com', interactive:false}).then(v=>'ok', e=>'rej:'+e.message)`)

      // 注册一个假 handler，走完整流程
      const seen = []
      s.extensions.setWebAuthFlowHandler((requestId, authUrl, prefix) => {
        seen.push({ requestId, authUrl, prefix })
        // 模拟用户在授权页完成登录后被重定向
        setTimeout(() => s.extensions.completeWebAuthFlow(requestId, prefix + 'cb?code=abc'), 100)
      })
      await run('withHandler', `chrome.identity.launchWebAuthFlow({url:'https://provider.example/auth', interactive:true})`)
      logs.push('handlerSeen=' + JSON.stringify(seen))

      // 前缀不匹配必须被拒
      s.extensions.setWebAuthFlowHandler((requestId) => {
        setTimeout(() => s.extensions.completeWebAuthFlow(requestId, 'https://evil.example/steal'), 50)
      })
      await run('badPrefix', `chrome.identity.launchWebAuthFlow({url:'https://provider.example/auth'}).then(v=>'ok:'+v, e=>'rej:'+e.message)`)

      // 取消（空串）
      s.extensions.setWebAuthFlowHandler((requestId) => {
        setTimeout(() => s.extensions.completeWebAuthFlow(requestId, ''), 50)
      })
      await run('cancelled', `chrome.identity.launchWebAuthFlow({url:'https://provider.example/auth'}).then(v=>'ok', e=>'rej:'+e.message)`)
      return logs
    }, dir)
    console.log(out.join('\n'))

    const map = Object.fromEntries(out.filter((l) => l.includes(' => '))
      .map((l) => { const i = l.indexOf(' => '); return [l.slice(0, i), JSON.parse(l.slice(i + 4))] }))
    const id = out.find((l) => l.startsWith('extId=')).split('=')[1]
    const prefix = `https://${id}.chromiumapp.org/`

    assert.equal(map.keys, 'getRedirectURL,launchWebAuthFlow', 'API 面应为两个函数')
    assert.match(map.noHandler, /^rej:launchWebAuthFlow is not available/,
      `未安装 handler 时应干净报错而不是崩溃：${map.noHandler}`)
    assert.match(map.nonHttps, /^rej:.*only accepts https/,
      `非 https 应被拒绝：${map.nonHttps}`)
    assert.match(map.notInteractive, /^rej:.*interactive: true/,
      `interactive:false 应被拒绝：${map.notInteractive}`)
    assert.equal(map.withHandler, `${prefix}cb?code=abc`,
      `正常流程应拿到回调 URL：${map.withHandler}`)
    assert.match(map.badPrefix, /^rej:.*did not match the redirect URL/,
      `前缀不匹配必须被拒（安全）：${map.badPrefix}`)
    assert.equal(map.cancelled, 'rej:The user did not approve access.',
      `取消应报 Chrome 同款文案：${map.cancelled}`)

    console.log('chrome.identity.launchWebAuthFlow 内核侧验收通过（校验 / 崩溃修复 / 安全前缀）。')
  } catch (err) { console.log('ERR ' + err.message) }
  finally { try { await b?.close() } catch {}; await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
})()
