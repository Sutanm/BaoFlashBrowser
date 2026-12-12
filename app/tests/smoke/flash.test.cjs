const assert = require('node:assert/strict')
const { resolve } = require('node:path')
const { test } = require('node:test')
const { appNativeFlashSkip, hasFlashPlugin, launchApp, startFixtureServer, waitFor } = require('./helpers.cjs')
const runtimeManifest = require('../../scripts/runtime-manifest.json')

/**
 * 沙箱断言不能只在"隐藏模式"下做（2026-12-05 审计 P2）。
 *
 * 旧写法是 `win32 && BAO_SMOKE_HIDDEN === '1'` 才断言，于是：
 * - 前台冒烟（`--foreground`，也就是真人验收走得最勤的那条）**完全没有**沙箱断言；
 * - 一旦有人只跑前台，这条 P1 门禁就等于不存在。
 *
 * 判据改成「内核清单声称打了进程沙箱补丁」：这正是 `runtime-manifest.json` 的
 * `windowsPpapiProcessSandbox` 字段的用途，与运行模式无关。
 */
const expectsProcessSandbox = process.platform === 'win32' &&
  runtimeManifest.kernel?.windowsPpapiProcessSandbox === true

test('本地 PPAPI 样本在独立测试 profile 中注册插件并保留 JS 桥', { timeout: 150_000, skip: appNativeFlashSkip() }, async (context) => {
  if (!hasFlashPlugin()) {
    // BYOP：开发环境可能没放插件。跳过并说明，避免误判成代码回归。
    context.skip('未检测到 .runtime/win-x64/pepflashplayer64.dll（BYOP）：跳过 PPAPI 用例。')
    return
  }
  const server = await startFixtureServer()
  const { app, shell, profilePath, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.waitFor()
    await address.fill(`${server.baseUrl}/flash.html`)
    await address.press('Enter')

    // 标签名来自页面 document.title，由样本在插件就绪后写入。
    const tab = shell.getByRole('button', { name: /^flash:/ })
    await tab.waitFor({ timeout: 60_000 })
    assert.equal(await tab.getAttribute('title'), 'flash:loaded bridge')

    const plugin = await app.evaluate(({ app }) =>
      app.getAppMetrics().find((metric) => metric.type === 'Pepper Plugin'))
    assert.ok(plugin, '未发现独立 PPAPI 插件进程')
    if (expectsProcessSandbox) {
      assert.equal(plugin.sandboxed, true,
        '原生 Flash 必须在 PPAPI 进程沙箱内运行（清单声明 windowsPpapiProcessSandbox=true）')
    }

    const facts = await app.evaluate(async ({ webContents }) => {
      const target = webContents.getAllWebContents().find((contents) => contents.getURL().endsWith('/flash.html'))
      if (!target) return null
      return target.executeJavaScript(`({
        plugins: Array.from(navigator.plugins, (plugin) => plugin.name),
        mime: Boolean(navigator.mimeTypes['application/x-shockwave-flash']),
        state: document.documentElement.dataset.flash,
        percent: document.getElementById('flash') ? document.getElementById('flash').PercentLoaded() : -1
      })`)
    })
    assert.ok(facts, '未找到加载 PPAPI 样本的页面视图。')
    assert.ok(facts.plugins.includes('Shockwave Flash'), `插件未注册：${JSON.stringify(facts.plugins)}`)
    assert.equal(facts.mime, true)
    assert.equal(facts.state, 'loaded bridge')
    assert.equal(facts.percent, 100)

    const pageMap = await app.evaluate(async ({ webContents }) => {
      const view = webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/flash.html'))
      await view.executeJavaScript(`(() => {
        const button = document.createElement('button');
        button.textContent = 'Flash 邻近按钮';
        document.body.prepend(button);
      })()`)
      const tab = globalThis.__baoEngineDiagnostics().flatMap(window => window.tabs).find(tab => tab.viewId === view.id)
      return (await globalThis.__baoObservePageMap(tab.id)).map
    })
    assert.ok(pageMap.entries.some(entry => entry.name === 'Flash 邻近按钮'))
    assert.ok(pageMap.coverage.surfaces.some(surface => surface.kind === 'flash' && surface.reason === 'not-structurable'))

    // 独立测试 profile：运行数据落在本次临时目录，不触碰默认用户数据。
    const userData = await app.evaluate(({ app }) => app.getPath('userData'))
    assert.equal(resolve(userData), resolve(profilePath))
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 自动发现的优先级：本机可能装着系统 Flash（自动发现能找到），但用户自己投放在
 * `<exe目录>` 的那份必须优先——否则「我明明放了指定版本，实际加载的却是另一份」。
 */
test('设置页：手动投放的插件优先于自动发现', { timeout: 120_000, skip: appNativeFlashSkip() }, async (context) => {
  if (!hasFlashPlugin()) {
    context.skip('未检测到 .runtime/win-x64/pepflashplayer64.dll（BYOP）：跳过插件来源用例。')
    return
  }
  const { app, shell, close } = await launchApp()
  try {
    await shell.evaluate(() => window.baoBrowser.run({ type: 'open-settings' }))
    const id = await waitFor(async () => app.evaluate(({ webContents }) =>
      webContents.getAllWebContents()
        .find((contents) => (contents.getURL() ?? '').startsWith('bao://settings'))?.id ?? null), {
      message: '设置页没有打开'
    })
    const read = (code) => app.evaluate(({ webContents }, payload) =>
      webContents.fromId(payload.id).executeJavaScript(payload.code), { id, code })

    const status = await read('window.baoSettings.flashStatus()')
    assert.equal(status.ready, true)
    assert.equal(status.found, true, '磁盘上应当解析到了插件')
    assert.equal(status.version, '29.0.0.171', `加载的不是投放的那份插件：${status.path}`)
    assert.notEqual(status.source, 'scan', '用户投放在 exe 同级的插件应优先于自动发现')
  } finally {
    await close()
  }
})

/**
 * 实验（2026-11-26 审计 P2）：**同一渲染进程里能否存在两个 PPAPI 实例**。
 *
 * 这是 B6「标签进程合并」的承重假设：我们此前只有 `clone()` 的**间接**证据（克隆帧与源同进程时
 * 第二个实例退化成普通元素），却据此同时否决了「复制标签」和「按站点合并进程」两条路线。
 *
 * 判据：同一页面里两个 `<embed>` 都必须实例化到 `PercentLoaded() === 100`。
 * 若成立 → 「一进程一实例」不成立，进程合并对 Flash 标签也可行；若不成立 → 硬约束得到确认。
 */
test('同页两个 <embed>：两个 PPAPI 实例都能初始化', { timeout: 180_000, skip: appNativeFlashSkip() }, async (context) => {
  if (!hasFlashPlugin()) {
    context.skip('未检测到 .runtime/win-x64/pepflashplayer64.dll（BYOP）：跳过双实例实验。')
    return
  }
  const doubleHtml = [
    '<!doctype html><meta charset="utf-8"><title>DOUBLE</title><body>',
    '<embed id="a" src="probe.swf" type="application/x-shockwave-flash" width="200" height="150">',
    '<embed id="b" src="probe.swf" type="application/x-shockwave-flash" width="200" height="150">',
    '</body>'
  ].join('')
  const server = await startFixtureServer({ '/double.html': doubleHtml })
  const { app, shell, close } = await launchApp()
  try {
    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.waitFor()
    await address.fill(`${server.baseUrl}/double.html`)
    await address.press('Enter')

    // 直接轮询两个 `<embed>` 的 `PercentLoaded()`：不借道标签标题，避免把标题更新时序
    // 混进"实例能不能起来"这个判据。
    const facts = await waitFor(async () => {
      const values = await app.evaluate(async ({ webContents }) => {
        const target = webContents.getAllWebContents().find((contents) => {
          try {
            return contents.getURL().endsWith('/double.html')
          } catch {
            return false
          }
        })
        if (!target) return null
        return target.executeJavaScript(`({
          a: (() => { try { return document.getElementById('a').PercentLoaded() } catch { return -2 } })(),
          b: (() => { try { return document.getElementById('b').PercentLoaded() } catch { return -2 } })()
        })`)
      })
      return values && values.a === 100 && values.b === 100 ? values : null
    }, { timeout: 90_000, message: '同一渲染进程里的第二个 PPAPI 实例没有初始化（单实例约束成立）' })
    assert.equal(facts.a, 100)
    assert.equal(facts.b, 100)

    // 顺带确认：两个实例共用**一个** Pepper 插件进程（操作系统进程），不是每实例一个。
    const pluginProcesses = await app.evaluate(({ app }) =>
      app.getAppMetrics().filter((metric) => metric.type === 'Pepper Plugin').length)
    assert.equal(pluginProcesses, 1, `Pepper 插件进程数应为 1，实际 ${pluginProcesses}`)
  } finally {
    await close()
    await server.close()
  }
})

/**
 * 回归：**同一标签里的 Flash 页面卸载后再次加载**，渲染进程不许崩。
 *
 * 为什么这条用例存在（2026-12-06）：
 * 156 把 `viz::TransferableResource` 从「只存 `gpu::Mailbox`」改成「持有
 * `scoped_refptr<gpu::ClientSharedImage>`」，而
 * `SharedImageInterface::DestroySharedImage(const SyncToken&, scoped_refptr<ClientSharedImage>)`
 * 的契约是「接管**最后一份**引用」（实现第一行就是
 * `CHECK(client_shared_image->HasOneRef())`）。142 时代这个前置条件天然成立，
 * 156 的 PPAPI 移植沿用时就不再成立——同一张图同时被
 * `PPB_Graphics3D_Impl::ColorBuffer::client_shared_image_` 与
 * `PepperPluginInstanceImpl::committed_texture_` 持有，旧图层一摘就踩 CHECK，
 * 渲染进程以 `EXCEPTION_BREAKPOINT`（exitCode `-2147483645`）退出。
 *
 * 用户可见症状：页面显示「页面已停止响应，点击重新加载恢复」。现场是 7k7k 皮卡堂
 * （资讯页 + 内嵌游戏 iframe + 页内跳转）；4399 那种单页跑到底的游戏验收碰不到。
 *
 * 判据必须是**二次加载**：只加载一次时 PPAPI 实例尚未销毁，缺陷不会暴露——
 * 这正是它当初能通过验收的原因。所以这里故意「加载 → 导航走 → 再加载」，
 * 并用主进程的 `render-process-gone` 与 `isCrashed()` 双重判定，不依赖页面自报。
 */
test('Flash 页面卸载后重新加载：渲染进程不得崩溃（引用计数回归）', { timeout: 180_000, skip: appNativeFlashSkip() }, async (context) => {
  if (!hasFlashPlugin()) {
    context.skip('未检测到 .runtime/win-x64/pepflashplayer64.dll（BYOP）：跳过重载回归。')
    return
  }
  /**
   * 第一次加载后要停留多久，才让 Stage3D 真正建立起上下文并出帧。
   *
   * 实测：`PercentLoaded` 1 秒内就到 100，但 Stage3D 出帧要晚得多；停留不足时
   * 导航离开无法触发 `ColorBuffer` 销毁路径（用例会假通过）。取 6 秒留足余量，
   * 前台跑一次约 15 秒，可以接受。
   */
  const STAGE3D_SETTLE_MS = 6000
  const server = await startFixtureServer({
    // 用来"离开"Flash 页的空白文档：同一个 origin，纯静态、不含插件，
    // 导航到它时渲染进程会正常拆掉上一个文档里的 PPAPI 实例与纹理图层。
    '/blank.html': '<!doctype html><meta charset="utf-8"><title>BLANK</title><body>blank'
  })
  const flashUrl = `${server.baseUrl}/stage3d.html`
  const { app, shell, close } = await launchApp()
  try {
    // 在主进程侧挂监听：崩溃可能发生在任意一次导航之后，事后再问 isCrashed()
    // 拿不到 reason/exitCode，失败信息就不足以定位。二次加载会换掉页面视图，
    // 所以这里既挂"当前已有的"，也暴露一个 attach() 供每次导航后再补挂。
    await app.evaluate(({ webContents, BrowserWindow }) => {
      globalThis.__baoGone = []
      globalThis.__baoAttach = () => {
        const hook = (wc) => {
          if (!wc || wc.isDestroyed() || wc.__baoHooked) return
          wc.__baoHooked = true
          wc.on('render-process-gone', (_event, details) => {
            /**
             * 这里必须兜住异常：崩溃之后 `getURL()` / `id` 都可能不可用，
             * 一旦抛错，监听器整体失败、`__baoGone` 永远是空数组——
             * 用例就会以"没有崩溃"通过（2026-12-06 实测踩过这个坑）。
             */
            let url = '<unavailable>'
            try { url = wc.getURL() } catch { /* 已失效 */ }
            let id = -1
            try { id = wc.id } catch { /* 已失效 */ }
            globalThis.__baoGone.push({ id, url, ...details })
          })
        }
        for (const wc of webContents.getAllWebContents()) hook(wc)
        for (const win of BrowserWindow.getAllWindows()) {
          hook(win.webContents)
          for (const child of win.contentView.children) hook(child.webContents)
        }
      }
      globalThis.__baoAttach()
    })

    const attach = () => app.evaluate(() => globalThis.__baoAttach())

    /**
     * 每次导航之后立刻检查"到目前为止有没有发生过崩溃"。
     *
     * 为什么不能只看最后那个视图（2026-12-06 实测）：崩溃确实发生在**离开**那一步，
     * 但应用随后的导航会为标签重建一个新的 WebContents——旧视图连同它的崩溃态一起
     * 被替换掉了。只断言最终视图的话，这条回归会以 `crashed=false` 通过，
     * 等于把缺陷永久放过。所以判据必须是**累积的** `render-process-gone` 列表。
     */
    const assertNoCrashYet = async (where) => {
      await attach()
      /**
       * 给 `render-process-gone` 一点到达时间再断言。
       *
       * 崩溃是在**另一个进程**里发生的，事件经 IPC 回到主进程需要时间，而
       * "导航离开"返回只代表导航动作完成，不代表崩溃通知已经送达。实测：
       * 离开后立刻读 `__baoGone` 是空数组，稍等一下才出现
       * `{"reason":"crashed","exitCode":-2147483645}`——不等就会假通过。
       */
      let crashes = []
      for (let attempt = 0; attempt < 40; attempt += 1) {
        crashes = await app.evaluate(() => globalThis.__baoGone ?? [])
        if (crashes.length > 0) break
        await new Promise((done) => setTimeout(done, 250))
      }
      assert.deepEqual(crashes, [],
        `${where}：渲染进程崩溃（156 TransferableResource 持有 ClientSharedImage 的引用计数回归）：${JSON.stringify(crashes)}`)
    }


    const address = shell.getByRole('textbox', { name: '地址栏' })
    await address.waitFor()

    const load = async (url) => {
      await address.fill(url)
      await address.press('Enter')
      await attach()
    }

    /**
     * 读某个页面视图里 Flash 的装载进度。
     *
     * 为什么用例必须等它到 100（2026-12-06 实测踩坑）：只等 URL 匹配会在**插件还没
     * 装载完**的时候就通过（实测 300ms 内就"成功"了），此时 Stage3D 上下文尚未建立、
     * 纹理图层也不存在，随后的导航自然不会触发那条销毁路径——用例会稳定地假通过。
     */
    const percentOf = async (id) => app.evaluate(async ({ webContents }, targetId) => {
      const target = webContents.fromId(targetId)
      if (!target || target.isDestroyed()) return -1
      return target.executeJavaScript(
        "(() => { try { const el = document.getElementById('flash'); return el ? el.PercentLoaded() : -2 } catch { return -3 } })()")
    }, id)

    const activePage = () => app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((window) =>
        (window.webContents.getURL() ?? '').endsWith('index.html'))
      if (!win) return null
      const view = win.contentView.children.find((child) =>
        child.webContents && /^(https?|bao):/.test(child.webContents.getURL() ?? ''))
      if (!view) return null
      const contents = view.webContents
      return { id: contents.id, url: contents.getURL(), crashed: contents.isCrashed() }
    })

    // 第一次：让 PPAPI 实例建立起来（这一次即使有缺陷通常也不崩）。
    await load(flashUrl)
    const firstPage = await waitFor(async () => {
      const page = await activePage()
      return page && page.url === flashUrl && !page.crashed ? page : null
    }, { timeout: 90_000, message: 'Flash 样本页第一次加载没有完成' })
    /**
     * 必须**真的停留一段时间**再离开（2026-12-06 实测）。
     *
     * `PercentLoaded` 不是可靠判据：实测它在 1 秒内就到 100，而那时 `Stage3D` 上下文
     * 往往还没建立、纹理图层也不存在——此时导航离开不会走到 `ColorBuffer` 的销毁路径，
     * 用例就会稳定地假通过（踩过两次：只等 URL、只等 PercentLoaded 都是假的）。
     *
     * 这里先等装载完成，再显式停留 `STAGE3D_SETTLE_MS` 让 3D 真正出帧；
     * 判据本身仍由主进程的 `render-process-gone` 给出，不依赖这个停留时长"看起来够不够"。
     */
    await waitFor(async () => ((await percentOf(firstPage.id)) === 100 ? true : null),
      { timeout: 90_000, message: '第一次加载没有等到 PercentLoaded=100' })
    await new Promise((done) => setTimeout(done, STAGE3D_SETTLE_MS))

    // 关键一步：**离开**这个文档（摘掉纹理图层、销毁 PPAPI 实例），再**回来**。
    // 修复前，第二次加载必定命中 CHECK；修复后应当照常出帧。
    //
    // 用同一台 fixture 服务器上的**另一个页面**离开，而不是 `bao://newtab`：
    // 内部页走的是 `bao://` 协议与另一套会话，地址栏填它在这里不会产生跨文档导航，
    // 也就摘不到纹理图层——那会让用例变成"什么也没发生"的空过。
    await load(`${server.baseUrl}/blank.html`)
    await waitFor(async () => {
      const page = await activePage()
      return page && page.url === `${server.baseUrl}/blank.html` ? page : null
    }, { timeout: 30_000, message: '导航离开 Flash 页失败' })
    await assertNoCrashYet('离开 Flash 页之后')

    await load(flashUrl)
    const reloaded = await waitFor(async () => {
      const page = await activePage()
      if (!page) return null
      if (page.crashed) return { crashed: true, id: page.id }
      return page.url === flashUrl ? page : null
    }, { timeout: 90_000, message: 'Flash 样本页第二次加载既没有完成也没有崩溃' })

    const gone = await app.evaluate(() => globalThis.__baoGone ?? [])
    assert.deepEqual(gone, [],
      `二次加载后渲染进程崩溃（156 TransferableResource 持有 ClientSharedImage 的引用计数回归）：${JSON.stringify(gone)}`)
    assert.equal(reloaded.crashed, false, '二次加载后标签处于崩溃态')

    // 光"没崩"还不够：必须确认插件真的重新装载起来了，否则修成白屏也会通过。
    const first = await percentOf(reloaded.id)
    await waitFor(async () => ((await percentOf(reloaded.id)) === 100 ? true : null),
      { timeout: 60_000, message: `二次加载后插件没有回到 100（首次采样 ${first}）` })
  } finally {
    await close()
    await server.close()
  }
})
