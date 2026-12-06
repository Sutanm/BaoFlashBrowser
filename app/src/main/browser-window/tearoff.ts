import type { BrowserCommand, BrowserResult, TabDropZone } from '../../shared/browser'
import type { TabGroup } from '../../shared/tab-groups'
import { activityLeases } from '../activity-lease'
import { tabRegistry } from '../tab-registry'
import { fail } from './helpers'
import type { BrowserWindowOptions, Tab, WindowController } from './types'

export function createTabTransfer(createBrowserWindow: (options: BrowserWindowOptions) => Promise<WindowController>) {
  /**
   * 目标窗没建成、且无处可回挂时的确定性清理。
   *
   * 只关 WebContents、释放租约并断开宿主，不写撤销栈：标签的页面已经不可用/没有窗口
   * 可承载，留一条「撤销关闭」只会恢复出空白。任何一步都不依赖源窗口仍然存在。
   */
  function discardDetachedTab(tab: Tab): void {
    // 标签已没有窗口可承载：账本先注销（它不会再被任何窗口列出），代际推进只剩
    // 「作废在飞事件」的意义，所以仍然保留。
    tabRegistry.close(tab.id)
    tab.host = undefined
    activityLeases.releaseTab(tab.id)
    const view = tab.view
    tab.view = undefined
    tab.discarded = true
    // 页面可能已经被外部销毁（此时 `view.webContents` 取不到）：只关还活着的那一个。
    const contents = view?.webContents
    if (contents && !contents.isDestroyed()) contents.close()
  }

  /**
   * 把标签拖出窗口（架构 §3「拖出窗口」、审计 §3 跨窗口移交）。
   *
   * 同一 WebContents 换宿主，页面状态与插件内存态保留。目标窗口初始化是异步的，等待期间
   * 源窗口可能被排序、改固定甚至关闭，所以失败分支必须显式区分：
   * - 源窗口还能接收标签 → 按**当前**固定分组回挂；
   * - 源窗口已关闭 / 页面已失效 → 清理 WebContents 与租约，绝不回挂到已销毁窗口。
   */
  async function tearOffTab(
    source: WindowController,
    command: Extract<BrowserCommand, { type: 'tearoff' }>
  ): Promise<BrowserResult> {
    if (!source.isAlive()) return fail('window-closed')
    /**
     * 最后一个标签不给拖出（产品决定，2026-11-28）。
     *
     * Chromium 允许：它会连源窗口一起关掉。但那等于"一次误拖搬走整扇窗口"，与"拖标签"的
     * 预期不符；要新窗口走窗口动作（文件菜单/新窗口命令），不要把窗口的最后一块内容变成
     * 拖拽的副作用。
     */
    if (source.tabCount() <= 1) return fail('tearoff-last-tab')
    const size = source.transferSize()
    /**
     * 落点分区由外壳给（见 `TabDropZone`）：标签栏要排序、外壳要取消，这两种都不该开新窗。
     *
     * 以前只看"释放点在不在窗口矩形内"就静默返回 `ok`：最大化时窗口铺满工作区，
     * 于是"拖到页面上想拖出"永远被吞掉，界面表现为"松手复原"。
     */
    if (command.zone === 'tabs' || command.zone === 'chrome') return fail('tearoff-zone')
    if (!command.zone) {
      // 没有分区信息的调用方（脚本/测试）：沿用旧判据，落在本窗口内就不处理。
      const frame = source.bounds()
      const inside = command.screenX >= frame.x && command.screenX < frame.x + frame.width &&
        command.screenY >= frame.y && command.screenY < frame.y + frame.height
      if (inside) return { ok: true, state: source.snapshot() }
    }

    const detached = source.detachTab(command.id)
    if (!detached) return fail('unknown-tab')
    const tab = detached.tab
    const originalGroup = tab.group

    try {
      await createBrowserWindow({
        shellUrl: source.shellUrl,
        flash: source.flash,
        adopt: tab,
        adoptIndex: detached.index,
        // 窗口矩形是整数 DIP：小数会被截断，150% 缩放下与物理像素取整方向可能相反。
        x: Math.round(command.screenX),
        y: Math.round(command.screenY),
        width: size.width,
        height: size.height
      })
    } catch (error) {
      // 显式失败分支：先判断源窗口此刻还能不能接回这个标签。
      if (!source.isAlive()) {
        discardDetachedTab(tab)
        console.error('跨窗口移动失败，原窗口已关闭，标签已清理。', error)
        return fail('tearoff-source-closed')
      }
      /**
       * 休眠标签**本来就没有视图**：这不是"页面丢了"，而是"要重建"。按失效处理会直接丢掉
       * 用户的标签（连同租约与会话），2026-11-26 审计就是这条。回挂时不要唤醒它。
       */
      tab.group = originalGroup
      if (tab.discarded && !tab.view) {
        source.adoptTab(tab, detached.index, { wake: false, preserveGroup: true })
        console.error('跨窗口移动失败，标签处于休眠态，按元数据退回原窗口。', error)
        return fail('tearoff-failed')
      }
      // `view.webContents` 在页面被外部销毁后可能已经取不到：一律按「页面已失效」处理。
      const contents = tab.view?.webContents
      if (!contents || contents.isDestroyed()) {
        discardDetachedTab(tab)
        console.error('跨窗口移动失败，被移交页面已失效，标签已清理。', error)
        return fail('tearoff-page-lost')
      }
      // 回挂按源窗口**当前**的分组落位（adoptTab 内部夹取），不使用旧索引硬插。
      source.adoptTab(tab, detached.index, { preserveGroup: true })
      console.error('跨窗口移动失败，标签已退回原窗口。', error)
      return fail('tearoff-failed')
    }

    // 成功路径同样要防「源窗口在等待期间已经关闭」：`closeWindow()` 对已销毁窗口是空操作。
    if (source.isAlive() && source.isEmpty()) source.closeWindow()
    return { ok: true, state: source.snapshot() }
  }

  /**
   * 拖动期"跟随窗口"（Chromium 的 detach 语义，`tab_drag_controller.cc:1492`
   * `DetachIntoNewBrowserAndRunMoveLoop`）。
   *
   * 时序：外壳的拖动反馈发现落点分区离开标签栏带（`content`/`outside`）→
   * `drag-follow:detach` 把标签摘到一个新窗口 → 之后每次 `pointermove` 上报 `move`，
   * 窗口跟着指针走 → 松手 `drop`（落在标签栏带就回挂源窗口，否则窗口就地留下）或 `cancel`。
   *
   * 为什么由渲染层上报位置、而不是主进程 16ms 轮询 `screen.getCursorScreenPoint()`：
   * 指针捕获本来就在源窗口的外壳上，`pointermove` 是现成的；轮询要多一个定时器，
   * 而且在合成事件（冒烟）里会跑到真实光标的位置上去，测试就不确定了。
   *
   * 与 Chromium 的差异：Chromium 用系统级 move loop 拖窗口，Electron 没有这个 API，
   * 只能"渲染层报点 + `setBounds`"。抗抖按老项目的三条经验来：尺寸在建窗时钉死、
   * 坐标一律取整、位置没变就不下发（三条都在 `moveTo` 里）。
   */
  interface DragFollowSession {
    follow: WindowController
    source: WindowController
    tabId: number
    /** 取消时要回到源窗口的原位置。 */
    sourceIndex: number
    originalGroup?: TabGroup
    /**
     * 摘出去之前它是不是源窗口的活动标签。
     *
     * 回挂不能一律把它选上：Chromium 里拖出的是后台标签时，原位回来的它仍然在后台，
     * 活动标签还是原来那个。`detachTab` 在摘掉活动标签时会顺手选一个邻居，所以这件事
     * 必须在这里记下来，回挂时再还原。
     */
    wasActive: boolean
    /** 指针在跟随窗口里的锚点（贴着它的标签栏，像"手里捏着"）。 */
    offsetX: number
    offsetY: number
  }

  const DRAG_FOLLOW_OFFSET = { x: 160, y: 20 }

  /**
   * 拖动期跟随的诊断日志（`BAO_TEAROFF_TRACE=1`）。
   *
   * 这条链路只有在真机上用**系统级**输入才跑得出来（合成指针事件不会让窗口跟着指针走），
   * 而它出问题时几乎无法从外部观测：窗口在动、标签在换宿主、外壳可能已经重载过一遍。
   * 把相位写出来，事后才能对齐"什么时候摘的、跟随窗口建没建起来、什么时候回的"。
   */
  function traceDragFollow(line: string): void {
    if (!process.env.BAO_TEAROFF_TRACE) return
    console.log(`[drag-follow] ${Date.now()} ${line}`)
  }

  let dragFollow: DragFollowSession | undefined
  /**
   * `detach` 正在建窗（`createBrowserWindow` 是异步的），此时松手可能先到。
   *
   * 渲染层一次 `pointermove` 触发 detach、紧接一次 `pointerup` 触发 drop，是真实会发生的
   * 快拖。不接住的话：drop 找不到会话 → 空操作，随后建好的跟随窗口没人收尾，变成
   * 一个"永远跟着光标、无法结束"的孤儿窗口。
   *
   * 记的是**这次手势的归属**而不是一个裸布尔：建窗期间先到的 move/drop/cancel 也必须校验来源，
   * 否则别的窗口一次 `pointercancel` 就能把这次拖出取消掉（2026-11-28 审计 P1）。
   */
  let dragFollowStarting: { source: WindowController; tabId: number } | undefined
  /** 建窗期间先到的收尾意图：`'cancel'` 或落点分区。 */
  let dragFollowPending: TabDropZone | 'cancel' | undefined
  /**
   * 建窗期间最后报来的一次指针位置。
   *
   * 建跟随窗口要几百毫秒（外壳文档加载；并发跑冒烟时更久），这段时间渲染层还在不停上报
   * `move`。丢掉它们，窗口就会先出现在"摘出那一刻"的锚点上、等下一次 move 才被拽过去——
   * 一次可见的跳；要是用户恰好停在那儿不动，它就**永远**差着那一截。
   */
  let dragFollowPendingMove: { screenX: number; screenY: number } | undefined

  /** 取走建窗期间攒下的最后一次指针位置（取走即清空）。 */
  function takePendingMove(): { screenX: number; screenY: number } | undefined {
    const pending = dragFollowPendingMove
    dragFollowPendingMove = undefined
    return pending
  }

  function stopDragFollow(): DragFollowSession | undefined {
    const session = dragFollow
    if (!session) return undefined
    dragFollow = undefined
    session.follow.setTopmost(false)
    return session
  }

  /**
   * 标签回源窗口原位并关掉跟随窗口（取消 / 拖回标签栏）。
   *
   * 源窗口已经不在（用户拖到一半把它关掉了）时**就地把标签留在跟随窗口**：没有"原位"可回，
   * 而把它当成"没人要"清掉等于替用户删标签。
   */
  function revertDragFollow(session: DragFollowSession): void {
    traceDragFollow(`revert tab=${session.tabId} sourceAlive=${session.source.isAlive()}`)
    // 源窗口已经没了：没有"原位"可回，就地把标签留在跟随窗口里。
    if (!session.source.isAlive()) return
    const detached = session.follow.isAlive() ? session.follow.detachTab(session.tabId) : undefined
    if (detached) {
      // 按源窗口**当前**的分组落位：拖动期间可能有别的标签被固定/关闭。
      detached.tab.group = session.originalGroup
      session.source.adoptTab(detached.tab, session.sourceIndex, { activate: session.wasActive, preserveGroup: true })
    }
    session.follow.closeWindow()
  }

  /**
   * 结束跟随：`'cancel'` 或落在标签栏带/壳层上 → 标签回源窗口原位；
   * 其余 → 窗口就地落定（只关掉置顶）。
   *
   * 落定时若源窗口已经被摘空（拖出的是它的最后一个标签），按合同把源窗口关掉：Chromium
   * 的浏览器窗口不会以"零标签"的形态留在桌面上（见
   * `docs/reports/2026-11-22-m1-shell-increment.md` §3「拖出最后一个标签时原窗口关闭」）。
   * **松手之前不关**——否则"拖出去又拖回来"就没有原位可回了（`tearOffTab` 那条同步路径
   * 没有回挂的可能，所以它可以立刻关）。
   */
  function finishDragFollow(cancel: 'cancel' | undefined, zone: TabDropZone | undefined): void {
    dragFollowPendingMove = undefined
    const session = stopDragFollow()
    if (!session) {
      traceDragFollow(`finish without session cancel=${cancel ?? '-'} zone=${zone ?? '-'}`)
      return
    }
    traceDragFollow(`finish tab=${session.tabId} cancel=${cancel ?? '-'} zone=${zone ?? '-'}`)
    if (cancel === 'cancel' || zone === 'tabs' || zone === 'chrome') {
      revertDragFollow(session)
      return
    }
    // 拖出的是源窗口的最后一个标签：窗口不留"零标签"形态，就地关掉。
    if (session.source.isAlive() && session.source.isEmpty()) {
      traceDragFollow(`close empty source of tab=${session.tabId}`)
      session.source.closeWindow()
    }
  }

  async function runDragFollow(
    source: WindowController,
    command: {
      phase: 'detach' | 'move' | 'drop' | 'cancel'
      id: number
      screenX: number
      screenY: number
      zone?: TabDropZone
    }
  ): Promise<BrowserResult> {
    /**
     * 所有相位都回**发起窗口**的状态。
     *
     * 手势发生在源窗口的外壳上，它拿到返回值就会当成自己的投影套用（外壳 `store.run`）；
     * 回跟随窗口的快照等于把另一个窗口的标签表塞进源窗口的标签栏（两个窗口各有一份独立
     * 的 `revision`，谁大谁生效）。
     */
    const reply = (): BrowserResult => ({ ok: true, state: source.snapshot() })
    if (command.phase === 'detach') {
      // 只允许一个会话：重复 detach 说明渲染层状态机坏了，直接拒绝而不是再建一个窗口。
      if (dragFollow || dragFollowStarting) {
        traceDragFollow(`detach rejected id=${command.id} (session already ${dragFollow ? 'live' : 'starting'})`)
        return fail('invalid-command')
      }
      // 同一个手势里另一个标签可能刚被关掉：到这一刻窗口只剩它，就不要再摘出去。
      if (source.tabCount() <= 1) {
        traceDragFollow(`detach refused tab=${command.id} (last tab in window)`)
        return fail('tearoff-last-tab')
      }
      dragFollowStarting = { source, tabId: command.id }
      dragFollowPending = undefined
      dragFollowPendingMove = undefined
      const wasActive = source.snapshot().activeId === command.id
      const detached = source.detachTab(command.id)
      if (!detached) {
        dragFollowStarting = undefined
        traceDragFollow(`detach unknown tab=${command.id}`)
        return fail('unknown-tab')
      }
      traceDragFollow(`detach tab=${command.id} at=${command.screenX},${command.screenY} wasActive=${wasActive}`)
      const size = source.transferSize()
      const originalGroup = detached.tab.group
      /**
       * 建窗成功没有？catch 必须能区分两种失败（2026-11-28 审计 P1）：
       *
       * - `follow === undefined`：**建窗失败**，标签没地方去 → 按 `tearOffTab` 已有的三分支回挂/清理；
       * - `follow !== undefined`：**建窗成功但收尾失败**（`setTopmost`/`moveTo` 撞上刚被销毁的窗口）。
       *   此时标签**已经在跟随窗口里**（`createBrowserWindow` 的 adopt 已完成），再回挂会让同一个
       *   `Tab` 同时属于两个控制器，而跟随窗口关闭时已经注销过账本 → 源窗口出现僵尸标签。
       */
      let follow: WindowController | undefined
      try {
        follow = await createBrowserWindow({
          shellUrl: source.shellUrl,
          flash: source.flash,
          adopt: detached.tab,
          adoptIndex: 0,
          // 跟随窗口从出现到松手每一帧都在跟手：坐标原样落，只夹尺寸（见 `placeWindow`）。
          anchored: true,
          x: Math.round(command.screenX - DRAG_FOLLOW_OFFSET.x),
          y: Math.round(command.screenY - DRAG_FOLLOW_OFFSET.y),
          width: size.width,
          height: size.height
        })
        // 拖动期间必须压在最上层：源窗口的 focusActive 会把它盖住（老项目的教训）。
        follow.setTopmost(true)
        traceDragFollow(`follow ready tab=${detached.tab.id} bounds=${JSON.stringify(follow.bounds())}`)
        /**
         * 建窗期间源窗口没了：**不装会话**，跟随窗口就地成为这个标签的新家
         * （与 `finishDragFollow` 的落定语义一致）。装会话等于把一个已销毁的源窗口记进
         * 手势归属里，后面的 move/drop 只会白跑，窗口还会一直置顶（2026-11-28 审计 P1）。
         */
        if (!source.isAlive()) {
          dragFollowStarting = undefined
          dragFollowPending = undefined
          dragFollowPendingMove = undefined
          follow.setTopmost(false)
          traceDragFollow(`source gone while starting tab=${detached.tab.id}; follow window keeps the tab`)
          return reply()
        }
        // 建窗期间攒下的指针位置：先让窗口落到"此刻的指针"，再交给主循环跟手。
        const pendingMove = takePendingMove()
        if (pendingMove) {
          follow.moveTo(pendingMove.screenX - DRAG_FOLLOW_OFFSET.x, pendingMove.screenY - DRAG_FOLLOW_OFFSET.y)
        }
        dragFollow = {
          follow,
          source,
          tabId: detached.tab.id,
          sourceIndex: detached.index,
          originalGroup,
          wasActive,
          offsetX: DRAG_FOLLOW_OFFSET.x,
          offsetY: DRAG_FOLLOW_OFFSET.y
        }
        dragFollowStarting = undefined
        // 建窗期间就松手了：立刻把这次收尾补上，别留一个没人管的窗口。
        if (dragFollowPending !== undefined) {
          const pending = dragFollowPending
          dragFollowPending = undefined
          finishDragFollow(pending === 'cancel' ? 'cancel' : undefined, pending === 'cancel' ? undefined : pending)
        }
        return reply()
      } catch (error) {
        dragFollowStarting = undefined
        dragFollowPending = undefined
        dragFollowPendingMove = undefined
        /**
         * 建窗已成功、只是收尾失败：标签已经在跟随窗口里，就把它**就地留下**（等价于落定）。
         * 此时会话可能还没装上（`dragFollow` 仍为空），`stopDragFollow()` 是空操作也没关系。
         */
        if (follow) {
          stopDragFollow()
          traceDragFollow(`dispose after adopt tab=${detached.tab.id} sourceAlive=${source.isAlive()}`)
          console.error('拖动期收尾失败，标签已留在跟随窗口。', error)
          return reply()
        }
        /**
         * 建窗失败。这里必须和 `tearOffTab`（`tearoff` 同步路径）用**同一套**三分支：
         * 源窗口还能收就回挂；收不了就显式销毁，绝不"跳过回挂"了事——那条路径会同时漏掉
         * WebContents、租约与账本条目，用户看到的是「拖出去，标签没了」。
         */
        if (!source.isAlive()) {
          discardDetachedTab(detached.tab)
          console.error('拖动期建跟随窗口失败，原窗口已关闭，标签已清理。', error)
          return fail('tearoff-source-closed')
        }
        detached.tab.group = originalGroup
        if (detached.tab.discarded && !detached.tab.view) {
          source.adoptTab(detached.tab, detached.index, { wake: false, preserveGroup: true })
          console.error('拖动期建跟随窗口失败，标签处于休眠态，按元数据退回原窗口。', error)
          return fail('tearoff-failed')
        }
        const lostContents = detached.tab.view?.webContents
        if (!lostContents || lostContents.isDestroyed()) {
          discardDetachedTab(detached.tab)
          console.error('拖动期建跟随窗口失败，被移交页面已失效，标签已清理。', error)
          return fail('tearoff-page-lost')
        }
        source.adoptTab(detached.tab, detached.index, { preserveGroup: true })
        console.error('拖动期建跟随窗口失败，标签已退回原窗口。', error)
        return fail('tearoff-failed')
      }
    }

    /**
     * 会话归属校验（2026-11-28 审计 P1）。
     *
     * `dragFollow` 是**进程级**状态，而 move/drop/cancel 来自各窗口自己的渲染层。不校验的话，
     * 窗口 B 的一次 `pointermove` 会移动窗口 A 的跟随窗口，一次 `pointercancel` 会把 A 的会话
     * 直接结束掉（还会把标签回挂到 A）。按 `(source, tabId)` 认领，对不上的**静默忽略**：
     * 这不是错误，只是别人的手势。
     */
    const session = dragFollow
    if (session && (session.source !== source || session.tabId !== command.id)) {
      traceDragFollow(`${command.phase} ignored tab=${command.id} (session belongs to tab=${session.tabId})`)
      return reply()
    }
    if (!session) {
      /*
       * 建窗还没完成：把"这一刻的状态"记下来，建好后立刻补上。
       * - `move`：只留最后一次坐标（窗口建好要落在当前指针位置上，见 `dragFollowPendingMove`）；
       * - `drop` / `cancel`：留收尾意图（快拖时松手会先于建窗到达）。
       *
       * 同样要校验手势归属：建窗期间别的窗口的 drop/cancel 不该改动这次拖出。
       */
      if (dragFollowStarting) {
        if (dragFollowStarting.source !== source || dragFollowStarting.tabId !== command.id) {
          traceDragFollow(`${command.phase} ignored while starting tab=${command.id} (starting tab=${dragFollowStarting.tabId})`)
          return reply()
        }
        if (command.phase === 'move') {
          dragFollowPendingMove = { screenX: command.screenX, screenY: command.screenY }
        } else {
          traceDragFollow(`pending ${command.phase} zone=${command.zone ?? '-'} while starting`)
          dragFollowPending = command.phase === 'cancel' ? 'cancel' : (command.zone ?? 'outside')
        }
      } else if (command.phase !== 'move') {
        traceDragFollow(`${command.phase} without session tab=${command.id}`)
      }
      return reply()
    }

    if (command.phase === 'move') {
      session.follow.moveTo(command.screenX - session.offsetX, command.screenY - session.offsetY)
      return reply()
    }

    finishDragFollow(command.phase === 'cancel' ? 'cancel' : undefined, command.zone)
    return reply()
  }

  function onSourceClosed(controller: WindowController): void {
    /**
     * 拖动中源窗口消失：跟随窗口**留下**（Chromium 同语义，没有"原位"可回），但会话必须清掉
     * 并取消置顶（2026-11-28 审计 P1）。留着会同时坏三件事：一个永远置顶、无法结束的孤儿窗口；
     * `dragFollow` 永久非空，之后所有合法拖出都被 `invalid-command` 拒掉；别的窗口事件还能
     * 操作这个僵尸会话。
     *
     * 建窗还在飞的那一段不在这里处理——`runDragFollow` 在 `await` 之后会看到
     * `source.isAlive() === false` 并就地收尾（见那里的注释）。
     */
    if (dragFollow?.source === controller) {
      const session = stopDragFollow()
      traceDragFollow(`source window closed during follow tab=${session?.tabId ?? '-'}; follow window keeps the tab`)
    }
  }

  /**
   * 跟随窗口先关（2026-12-05 审计 P2）。
   *
   * 拖动中用户把跟随窗口关掉（或它崩溃/被系统销毁）时，`pointerup` / `pointercancel`
   * 可能再也不会到达：渲染层那份手势状态随窗口一起没了。只处理源窗口的话，`dragFollow`
   * 会永久非空——之后**任何**一次合法拖出都被 `invalid-command` 拒掉，用户体感是
   * "拖出功能坏了，重启才好"。
   *
   * 语义：窗口没了，标签也就没了（它的标签属于那个窗口），所以**不回挂**、只清会话。
   * 建窗还在飞的那一段不在这里处理：`runDragFollow` 的 `catch` 会按建窗失败分支收尾。
   */
  function onFollowClosed(controller: WindowController): void {
    if (dragFollow?.follow !== controller) return
    const session = stopDragFollow()
    traceDragFollow(`follow window closed during follow tab=${session?.tabId ?? '-'}; session cleared`)
  }

  /** 任一窗口关闭：源窗口与跟随窗口两种归属都要收尾（两条语义不同，别合并）。 */
  function onWindowClosed(controller: WindowController): void {
    onSourceClosed(controller)
    onFollowClosed(controller)
  }

  function diagnostics() {
    return dragFollow === undefined
      ? null
      : {
          tabId: dragFollow.tabId,
          sourceAlive: dragFollow.source.isAlive(),
          starting: dragFollowStarting !== undefined
        }
  }

  return { tearOffTab, runDragFollow, onSourceClosed, onWindowClosed, traceDragFollow, diagnostics }
}

/**
 * 冒烟专用故障注入，只作用于**跨窗口接管**（`options.adopt`）：
 *
 * - `BAO_TEAROFF_INIT_DELAY_MS`：把目标窗口初始化拖长，给「等待期间源窗口排序 / 改固定 /
 *   关闭」留出确定的时间窗，避免测试靠猜时序；
 * - `BAO_TEAROFF_INIT_FAIL=1`：初始化直接失败（一次性消费，避免影响后续窗口）。
 *
 * 不用真实故障或超时来碰运气；生产环境不设置这两个变量时行为完全不变。
 */
export async function injectAdoptFault(options: BrowserWindowOptions): Promise<void> {
  if (!options.adopt) return
  const delay = Number(process.env.BAO_TEAROFF_INIT_DELAY_MS ?? 0)
  if (Number.isFinite(delay) && delay > 0) await new Promise((done) => setTimeout(done, delay))
  if (process.env.BAO_TEAROFF_INIT_FAIL === '1') {
    delete process.env.BAO_TEAROFF_INIT_FAIL
    throw new Error('注入：目标窗口初始化失败')
  }
}
