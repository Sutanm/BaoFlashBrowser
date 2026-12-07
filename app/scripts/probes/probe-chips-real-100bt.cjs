/**
 * 真实站点验证：CHIPS（分区 Cookie）能不能让 100bt 的 `canUseCookie()` 通过？
 *
 * 站点那段逻辑（照 `chrome80-issue-polyfill.js` 抄）：
 *   document.cookie = 'can_use_cookie_...=test; path=/; domain=<父域>'
 *   读回 → 读不到就判"Cookie 不可用" → 盖遮罩
 *
 * 要让它通过，shim 必须同时做两件事：
 *   ① 补 `SameSite=None; Secure; Partitioned`（否则跨站写不进去）
 *   ② 把 `domain=<父域>` 改写成**不带 Domain**（CHIPS 不接受父域）
 *
 * 关键判据不只是"ok=true"，而是**分区语义还在不在**：
 *   在同一帧里写入后，主进程存储侧应能看到它；而换一个顶层站点后读不到。
 *   本探针只验前半段（真实站点上能否写读），分区隔离另由
 *   `.tmp/probe-chips-partition.cjs` 证明。
 */
const { _electron: electron } = require('playwright')
const { join, resolve } = require('node:path')
const { mkdtemp } = require('node:fs/promises')
const { tmpdir } = require('node:os')

const APP_DIR = resolve(__dirname, '..', '..')
const EXECUTABLE = process.env.ELECTRON_EXEC_PATH
const SITE = process.env.PROBE_SITE ?? 'https://news.4399.com/aoqi/'

/** 分区版 shim：补属性 + 删掉父域 Domain。 */
const CHIPS_SHIM = `
(() => {
  const proto = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ||
                Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
  if (!proto) return 'no-descriptor'
  window.__chipsShim = true
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get() { return proto.get.call(this) },
    set(value) {
      let next = String(value)
      // ② 去掉 Domain（CHIPS 不接受父域，带父域会整条失败）
      const host = location.hostname
      next = next.replace(/;\\s*domain\\s*=\\s*[^;]+/gi, (m) => {
        const v = m.split('=')[1].trim().toLowerCase().replace(/^\\./, '')
        // 只保留与当前 host 完全一致（或不带点）的 Domain，其余删掉
        return (v === host || v === '.' + host) ? m : ''
      })
      // ① 补分区属性
      if (!/;\\s*samesite\\s*=/i.test(next)) next += '; SameSite=None'
      if (!/;\\s*secure/i.test(next)) next += '; Secure'
      if (!/;\\s*partitioned/i.test(next)) next += '; Partitioned'
      return proto.set.call(this, next)
    }
  })
  return 'installed'
})()
`

/** 站点 canUseCookie() 的等价复刻，但**保留站点原本的 domain=父域**写法。 */
const SITE_LIKE_TEST = `
(() => {
  const host = location.hostname
  const domain = host.substring(host.indexOf('.') + 1)
  const read = () => document.cookie.match(/(?:^|; )chips_probe=([^;]*)/)
  document.cookie = 'chips_probe=test; path=/; domain=' + domain
  const okWithDomain = !!read() && decodeURIComponent(read()[1]) === 'test'
  // 再试一次不带 Domain 的写法（shim 改写后的等效结果）
  document.cookie = 'chips_probe2=test; path=/'
  const okNoDomain = document.cookie.indexOf('chips_probe2=test') !== -1
  return { domain, okWithDomain, okNoDomain, cookie: document.cookie.slice(0, 160) }
})()
`

const done = (code) => { try { app.exit(code) } catch { process.exit(code) } }
setTimeout(() => { console.log('[v] 探针超时兜底'); done(2) }, 120000).unref?.()

async function main() {
  if (!EXECUTABLE) throw new Error('请先设置 ELECTRON_EXEC_PATH')
  delete process.env.ELECTRON_RUN_AS_NODE
  const profilePath = await mkdtemp(join(tmpdir(), 'bao-chips-real-'))
  const app = await electron.launch({
    executablePath: EXECUTABLE,
    args: [APP_DIR, `--user-data-dir=${profilePath}`],
    env: { ...process.env, BAO_SMOKE_TRUST_GESTURE: '0' },
    timeout: 30_000
  })

  const inFrame = (code, userGesture = false) => app.evaluate(async ({ webContents }, payload) => {
    const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
    if (!page) return { error: 'no page' }
    const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('aoqi.100bt.com'))
    if (!frame) return { error: 'no frame' }
    return frame.executeJavaScript(payload.code, payload.userGesture).catch((e) => ({ error: String(e) }))
  }, { code, userGesture })

  try {
    const shell = app.windows().find((p) => (p.url() ?? '').includes('index.html')) ??
      await app.waitForEvent('window', { predicate: (p) => (p.url() ?? '').includes('index.html'), timeout: 20_000 })
    await shell.getByRole('textbox', { name: '地址栏' }).fill(SITE)
    await shell.getByRole('textbox', { name: '地址栏' }).press('Enter')
    console.log('[v] 已导航到 ' + SITE)

    let ready = false
    for (let i = 0; i < 30 && !ready; i += 1) {
      ready = (await inFrame('typeof window.isChrome80CookieIssueUser')) === 'function'
      if (!ready) await new Promise((r) => setTimeout(r, 1000))
    }
    console.log('[v] 站点脚本就绪 = ' + ready)

    const before = await inFrame(SITE_LIKE_TEST)
    console.log('[v] 对照组（原样） = ' + JSON.stringify(before))

    const shim = await inFrame(CHIPS_SHIM)
    console.log('[v] 分区 shim = ' + JSON.stringify(shim))

    const after = await inFrame(SITE_LIKE_TEST)
    console.log('[v] 实验组（分区 shim） = ' + JSON.stringify(after))

    const verdict = await app.evaluate(async ({ webContents, session }) => {
      const page = webContents.getAllWebContents().find((wc) => (wc.getURL() ?? '').includes('4399'))
      const frame = page.mainFrame.frames.find((f) => (f.url || '').includes('aoqi.100bt.com'))
      const siteSays = await frame.executeJavaScript(
        'window.isChrome80CookieIssueUser ? window.isChrome80CookieIssueUser() : "no-fn"').catch(() => 'err')
      const stored = await session.defaultSession.cookies.get({ name: 'chips_probe2' })
      return { siteSays, stored: stored.map((c) => ({ domain: c.domain, secure: c.secure, sameSite: c.sameSite, partitionKey: c.partitionKey ?? null })) }
    })
    console.log('[v] 站点判定 = ' + JSON.stringify(verdict))

    const pass = after && after.okNoDomain === true
    console.log('[v] 结论：分区 Cookie 在真实 100bt 帧里' + (pass ? '**可写可读**' : '**仍不可用**'))
  } finally {
    await app.close().catch(() => {})
  }
}

main().then(() => done(0)).catch((error) => { console.error('[v] 失败：' + error.message); done(1) })
