import type { BrowserWindow, NavigationEntry, Rectangle, WebContents, WebContentsView } from 'electron'
import { isWebAddress } from '../address'
import type { BrowserResult, BrowserState } from '../../shared/browser'
import type { BrowserEngine, EngineSource } from '../../shared/engine'
import { tabRegistry } from '../tab-registry'
import type { createShellOverlays } from '../shell-overlays'
import { fail, nextNoticeId, safe } from './helpers'
import type { EngineAttempt, Tab } from './types'

/**
 * 两阶段引擎切换：候选视图等待「加载完成」的上限。
 *
 * 这不是成功判据（成功只认 did-finish-load），只是防止页面永远不触发加载事件时
 * 把标签卡在准备态；超时按准备失败处理，旧视图继续可用。
 */
const ENGINE_PREPARE_TIMEOUT_MS = 15_000

type EnginePrepareOutcome =
  | { status: 'prepared' }
  | { status: 'degraded'; url: string }
  | { status: 'failed'; reason: string }

interface EngineSwitchHost {
  window: BrowserWindow
  overlays: Pick<ReturnType<typeof createShellOverlays>, 'setActivePage' | 'panelVisible'>
  tabs: readonly Tab[]
  activeTab(): Tab | undefined
  state(): BrowserState
  publish(): void
  pageBounds(tab: Tab): Rectangle
  layout(): void
  createPageView(engine: BrowserEngine): WebContentsView
  navigationOf(tab: Tab): number
  bind(tab: Tab, view: WebContentsView, generation: number): void
  focusContents(contents: WebContents): void
  applyMuted(tab: Tab, view: WebContentsView): void
  revive(tab: Tab): void
}

export function createEngineSwitch({
  window, overlays, tabs, activeTab, state, publish, pageBounds, layout,
  createPageView, navigationOf, bind, focusContents, applyMuted, revive
}: EngineSwitchHost) {
  /** 两阶段引擎切换的尝试序号：只有当前尝试允许提交。 */
  let engineSequence = 0


  /**
   * 引擎切换（两阶段）：先准备候选视图并等它**真的加载完成**，成功后才提交；
   * 开始新的切换、崩溃重建、休眠、关闭或跨窗口移交都会取消未提交的候选。
   *
   * 结果语义（与文案一一对应）：
   * - `ok`：已提交。若导航栈恢复不了但已用当前地址重开，会带一条 notice（“已切换但降级”），
   *   不会声称回退；
   * - `engine-switch-failed`：**未提交**，旧视图/引擎/代际全部保持不变；
   * - `engine-switch-cancelled`：被新请求/关闭/移交取代，只清理候选。
   *
   * 不承诺恢复 POST 体、Flash 运行时内存态：这些当前接口没有可靠恢复手段。
   */
  async function switchEngine(tab: Tab, engine: BrowserEngine): Promise<BrowserResult> {
    if (tab.engine === engine) {
      // 切回当前引擎 = 取消在途候选；当前页面从未被替换。
      cancelEngineSwitch(tab)
      return { ok: true, state: state() }
    }
    // 新的切换请求取代旧准备：旧候选只清理，不提交。
    cancelEngineSwitch(tab)
    if (!tabs.includes(tab)) return fail('unknown-tab')
    if (!tab.view) revive(tab)
    const oldView = tab.view
    if (!oldView) return fail('engine-switch-failed')

    const oldContents = oldView.webContents
    const destroyed = oldContents.isDestroyed()
    const entries = destroyed ? [] : safe(() => oldContents.navigationHistory.getAllEntries(), [])
    const index = destroyed
      ? 0
      : safe(() => oldContents.navigationHistory.getActiveIndex(), Math.max(entries.length - 1, 0))
    const currentUrl = destroyed ? '' : safe(() => oldContents.getURL(), '')
    const fallbackUrl = tab.failedUrl ?? (isWebAddress(currentUrl) ? currentUrl : '')

    const attempt = createEngineAttempt(tab, engine, 'manual')
    // 准备期间旧页仍可交互：记下此刻的导航版本，提交前必须仍然一致。
    const navVersion = navigationOf(tab)
    const outcome = await Promise.race([
      prepareEngineCandidate(attempt, entries, index, fallbackUrl),
      attempt.cancelSignal
    ])

    if (outcome === 'cancelled') {
      if (tab.engineSwitch === attempt) cancelEngineSwitch(tab)
      return fail('engine-switch-cancelled')
    }
    // 准备期间可能已被新请求取代、标签被关闭/移交，旧视图被重建，或**用户在旧页上导航过**。
    const stillCurrent = tab.engineSwitch === attempt && !attempt.cancelled &&
      tabs.includes(tab) && tab.view === oldView && navigationOf(tab) === navVersion
    if (!stillCurrent) {
      if (tab.engineSwitch === attempt) cancelEngineSwitch(tab)
      if (navigationOf(tab) !== navVersion) {
        // 导航已经生效，用户看到的页面比快照新：不能拿旧栈把它换回去。
        console.error('引擎切换已取消：准备期间旧页发生了导航，提交会覆盖更新的页面。')
      }
      return fail('engine-switch-cancelled')
    }
    if (outcome.status === 'failed') {
      cancelEngineSwitch(tab)
      console.error(`引擎切换未提交（${outcome.reason}），保留原引擎与页面。`)
      return fail('engine-switch-failed')
    }

    commitEngineAttempt(tab, attempt, outcome.status === 'degraded' ? outcome.url : undefined)
    return { ok: true, state: state() }
  }

  /** 取消未提交的引擎切换：只关闭候选，已提交状态不动。 */
  function cancelEngineSwitch(tab: Tab): boolean {
    const attempt = tab.engineSwitch
    if (!attempt) return false
    tab.engineSwitch = undefined
    attempt.cancelled = true
    attempt.cancel()
    detachAttemptView(tab, attempt)
    closeView(attempt.view)
    // 候选可能正挂在窗口里：快照必须跟上去，否则工具栏会一直停在「正在切换」。
    publish()
    return true
  }

  function closeView(view: WebContentsView | undefined): void {
    const contents = view?.webContents
    if (contents && !contents.isDestroyed()) contents.close()
  }

  /** 建候选视图：按「旧代际 + 1」绑定，事件在提交前全部作废（账本代际尚未推进）。 */
  function createEngineAttempt(tab: Tab, engine: BrowserEngine, source: EngineSource): EngineAttempt {
    const view = createPageView(engine)
    const binding = tabRegistry.reserveBinding(tab.id) ?? 1
    bind(tab, view, binding)
    applyMuted(tab, view)
    let cancel = () => {}
    const cancelSignal = new Promise<'cancelled'>((resolve) => {
      cancel = () => resolve('cancelled')
    })
    const attempt: EngineAttempt = {
      token: ++engineSequence,
      engine,
      source,
      view,
      binding,
      cancelled: false,
      cancelSignal,
      cancel
    }
    tab.engineSwitch = attempt
    /**
     * **候选先挂上去，再开始加载**（2026-11-27）：切换过程必须看得见。
     *
     * 旧实现要等 `did-finish-load` 才把候选挂进窗口，于是点击到提交之间（实测 4 s，
     * 上限 15 s）界面一个字节都不变。挂载与「提交」本来是两件事：提交决定**最终留谁**
     * （失败仍原样保留旧视图），挂载只决定**用户此刻看见什么**。
     */
    syncAttemptMount(tab)
    publish()
    return attempt
  }

  /**
   * 把活动标签上在途的候选挂到窗口里（或从窗口里摘下来）。
   *
   * 只挂活动标签：非活动标签的候选看不见，挂上去只会挡住当前标签的页面。
   * 摘下来之后必须把叠加层的输入目标还给已提交视图——`setActivePage()` 换的是
   * `before-input-event` / `before-mouse-event` 的落点，不还回去 Esc 会打在一个已经
   * 不在窗口里的候选上。
   */
  function syncAttemptMount(tab: Tab): void {
    const attempt = tab.engineSwitch
    if (!attempt || window.isDestroyed()) return
    const mounted = window.contentView.children.includes(attempt.view)
    const should = activeTab() === tab
    if (should && !mounted) {
      attempt.view.setBounds(pageBounds(tab))
      attempt.view.setVisible(true)
      window.contentView.addChildView(attempt.view)
      overlays.setActivePage(attempt.view.webContents)
      return
    }
    if (!should && mounted) {
      window.contentView.removeChildView(attempt.view)
      const restore = activeTab()?.view
      if (restore) overlays.setActivePage(restore.webContents)
    }
  }

  /**
   * 卸载未提交的候选（取消/失败/关闭/移交都走这里）：旧视图从来没被销毁，摘掉候选
   * 就等于「什么都没变」。焦点只在候选自己拿着时才还回去——`navigateTab()` 也会取消
   * 切换，那时焦点该留在地址栏，不能被这里抢回页面。
   */
  function detachAttemptView(tab: Tab, attempt: EngineAttempt): void {
    const contents = attempt.view.webContents
    const hadFocus = !contents.isDestroyed() && contents.isFocused()
    if (window.contentView.children.includes(attempt.view)) window.contentView.removeChildView(attempt.view)
    if (activeTab() !== tab || !tab.view) return
    overlays.setActivePage(tab.view.webContents)
    if (hadFocus && !overlays.panelVisible()) focusContents(tab.view.webContents)
  }

  /**
   * 等候选视图**真实的加载结果**：`did-finish-load` 才算成功。
   * `did-fail-load`（非 -3）、渲染进程崩溃、销毁或超时都按失败返回。
   */
  function createLoadWaiter(contents: WebContents): {
    promise: Promise<'loaded' | 'failed'>
    cancel: () => void
  } {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let settle: (outcome: 'loaded' | 'failed') => void = () => {}
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      try {
        contents.removeListener('did-finish-load', onFinish)
        contents.removeListener('did-fail-load', onFail)
        contents.removeListener('render-process-gone', onGone)
        contents.removeListener('destroyed', onDestroyed)
      } catch {
        // 已销毁的 emitter 不再接受监听器操作。
      }
    }
    const finish = (outcome: 'loaded' | 'failed') => {
      if (done) return
      done = true
      cleanup()
      settle(outcome)
    }
    const onFinish = () => finish('loaded')
    // -3 = ERR_ABORTED：被后续导航取代，交给后续事件判断。
    const onFail = (_event: Electron.Event, code: number, _description: string, _url: string, isMainFrame: boolean) => {
      if (isMainFrame && code !== -3) finish('failed')
    }
    const onGone = () => finish('failed')
    const onDestroyed = () => finish('failed')
    const promise = new Promise<'loaded' | 'failed'>((resolve) => {
      settle = resolve
    })
    contents.on('did-finish-load', onFinish)
    contents.on('did-fail-load', onFail)
    contents.on('render-process-gone', onGone)
    contents.once('destroyed', onDestroyed)
    timer = setTimeout(() => finish('failed'), ENGINE_PREPARE_TIMEOUT_MS)
    timer.unref?.()
    return { promise, cancel: () => finish('failed') }
  }

  /** 候选“加载完成”之外再确认确实落在可承载的页面地址上（避免把空白/错误页当成功）。 */
  function candidateAddressReady(contents: WebContents): boolean {
    return isWebAddress(safe(() => contents.getURL(), ''))
  }

  /** 冒烟一次性开关：读走即删除，避免影响后续切换。 */
  function takeEngineFault(name: string): boolean {
    if (process.env[name] !== '1') return false
    delete process.env[name]
    return true
  }

  /**
   * 准备候选视图。成功只认“导航真实完成”（did-finish-load）：
   * - 有导航栈 → `restore()` 后等加载完成；
   * - `restore()` 失败 → 用当前地址重开，成功则返回 `degraded`（已提交但历史降级）；
   * - 没有可恢复地址的空白页 → 视图本身即准备完成。
   */
  async function prepareEngineCandidate(
    attempt: EngineAttempt,
    entries: NavigationEntry[],
    index: number,
    fallbackUrl: string
  ): Promise<EnginePrepareOutcome> {
    const contents = attempt.view.webContents
    const delay = Number(process.env.BAO_ENGINE_SWITCH_PREPARE_DELAY_MS ?? 0)
    if (Number.isFinite(delay) && delay > 0) await new Promise((done) => setTimeout(done, delay))
    if (attempt.cancelled) return { status: 'failed', reason: 'cancelled' }

    // 注入：让候选真实加载一个不可达地址，验证失败分支只清理候选、旧视图保持可用。
    if (takeEngineFault('BAO_ENGINE_SWITCH_FAIL')) {
      const waiter = createLoadWaiter(contents)
      void contents.loadURL('http://127.0.0.1:1/').catch(() => {})
      const outcome = await Promise.race([waiter.promise, attempt.cancelSignal])
      waiter.cancel()
      return outcome === 'loaded' ? { status: 'prepared' } : { status: 'failed', reason: 'load' }
    }

    let restoreFailed = takeEngineFault('BAO_ENGINE_SWITCH_RESTORE_FAIL')
    if (!restoreFailed && entries.length > 0) {
      const waiter = createLoadWaiter(contents)
      /**
       * `restore()` 自己可能一直不返回（审计 P2：Electron 39 没有给恢复独立的截止时间）。
       * 所以**先把调用挂上**，再和「加载完成 / 取消 / 15 s 超时」赛跑：超时后即使 `restore()`
       * 仍然挂着，切换也会结束并清掉候选，不会永久占着 `engineSwitch`（那会连带卡住休眠门禁
       * 和后续切换）。
       */
      const restoreCall = contents.navigationHistory.restore({ entries, index }).then(
        () => 'ok' as const,
        (error: unknown) => {
          // restore() 会异步拉起导航；失败时旧页面仍在，改用当前地址重开。
          console.error('引擎切换：导航栈恢复调用失败，尝试按当前地址重新打开。', error)
          return 'error' as const
        }
      )
      const first = await Promise.race([restoreCall, waiter.promise, attempt.cancelSignal])
      if (first === 'cancelled') {
        waiter.cancel()
        return { status: 'failed', reason: 'cancelled' }
      }
      if (first === 'failed') {
        waiter.cancel()
        return { status: 'failed', reason: 'restore-load' }
      }
      if (first === 'error') {
        waiter.cancel()
        restoreFailed = true
      } else {
        // 'ok'（restore 已返回）或 'loaded'（加载先完成）：都还要等加载真正结束。
        const outcome = await Promise.race([waiter.promise, attempt.cancelSignal])
        waiter.cancel()
        if (outcome === 'cancelled') return { status: 'failed', reason: 'cancelled' }
        if (outcome !== 'loaded') return { status: 'failed', reason: 'restore-load' }
        return candidateAddressReady(contents)
          ? { status: 'prepared' }
          : { status: 'failed', reason: 'restore-load' }
      }
    }

    if (attempt.cancelled) return { status: 'failed', reason: 'cancelled' }
    if (!fallbackUrl) {
      return restoreFailed ? { status: 'failed', reason: 'no-fallback' } : { status: 'prepared' }
    }
    const waiter = createLoadWaiter(contents)
    void contents.loadURL(fallbackUrl).catch(() => {})
    const outcome = await Promise.race([waiter.promise, attempt.cancelSignal])
    waiter.cancel()
    if (outcome === 'loaded' && candidateAddressReady(contents)) {
      return restoreFailed ? { status: 'degraded', url: fallbackUrl } : { status: 'prepared' }
    }
    return { status: 'failed', reason: restoreFailed ? 'fallback-load' : 'load' }
  }

  /** 提交候选：此刻才切视图、推进绑定代际、更新引擎并关闭旧视图。 */
  function commitEngineAttempt(tab: Tab, attempt: EngineAttempt, degradedUrl?: string): void {
    const previous = tab.view
    const view = attempt.view
    tab.engineSwitch = undefined
    // 提交预留代际：账本先推进（并发出 engine-committed 事件），镜像无条件跟上。
    // 注意 `commitReserved` 返回 true 才是正常路径——写成 `if (!commit) 同步镜像` 会让
    // 镜像永远停在旧代际，`live()` 从此恒为假，页面事件全部被忽略（2026-11-26 实测）。
    tabRegistry.commitReserved(tab.id, attempt.binding, 'engine-committed')
    tab.view = view
    tab.engine = attempt.engine
    tab.manualOverride = attempt.source === 'manual'
    tab.error = ''
    tab.failedUrl = undefined
    tab.notice = degradedUrl
      ? { id: nextNoticeId(), message: `已切换引擎，但导航历史未能恢复，已重新打开 ${degradedUrl}` }
      : undefined
    // 准备期间用户可能改过静音：提交时再对齐一次。
    applyMuted(tab, view)
    if (activeTab() === tab) {
      window.contentView.addChildView(view)
      overlays.setActivePage(view.webContents)
      layout()
    }
    if (previous && window.contentView.children.includes(previous)) window.contentView.removeChildView(previous)
    closeView(previous)
    if (activeTab() === tab && !overlays.panelVisible()) focusContents(view.webContents)
    publish()
  }

  return { switchEngine, cancelEngineSwitch, syncAttemptMount }
}
