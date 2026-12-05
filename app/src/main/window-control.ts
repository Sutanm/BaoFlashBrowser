import { BrowserWindow, ipcMain } from 'electron'

/**
 * 外壳窗口控制（架构 A5：窗口 chrome 自绘）。
 *
 * 主窗口用 `titleBarStyle: 'hidden'` + `titleBarOverlay`：系统画最小化/最大化/关闭三个按钮
 * （配色来自 `windowPalette`），我们不重复画按钮。但**双击标题栏最大化**是标题栏的常规语义，
 * 而 `-webkit-app-region: drag` 的这块区域在自动化里无法可靠验证，所以在渲染层显式处理，
 * 由主进程执行。
 */
type WindowAction = 'toggle-maximize' | 'minimize' | 'close' | 'drag-start' | 'drag-to' | 'drag-end'

interface WindowDragSession {
  /** 按下那一刻的尺寸：拖动期**只挪不改**（见下面的注释）。 */
  width: number
  height: number
  /** 上一次下发的左上角：同一坐标重复下发既没用，还会把窗口撑大。 */
  x: number
  y: number
}

/**
 * 整窗拖动的会话（按窗口 id）。
 *
 * 单标签时按住标签拖动 = 拖整扇窗口（Chromium 的 `TabStrip` 语义：没有可重排、可摘出的
 * 对象，手势就交给窗口移动）。
 *
 * 为什么不用 `-webkit-app-region: drag`：那个区域是在**按下那一刻**做命中测试的，给标签
 * 动态加样式不会重新开始系统 move loop。所以由外壳逐帧报点、主进程 `setBounds` ——
 * 抗抖三条与拖动期的跟随窗口同一套（`browser-window.ts` 的 `moveTo`）：
 *
 * 1. **尺寸钉死在按下那一刻**：非整数缩放（本机 150%）下 DIP ↔ 物理像素的换算不幂等，
 *    只调 `setPosition` 会每帧涨 1–2 px，窗口跟着指针越来越大；
 * 2. 坐标一律取整；
 * 3. 位置没变就不下发（窗口自己动一下就会引来一批同坐标的 `pointermove`）。
 */
const dragSessions = new Map<number, WindowDragSession>()

/** IPC 入参是 `unknown`：先按白名单收窄，拼错的动作不该落到任何 case 上。 */
function isWindowAction(action: unknown): action is WindowAction {
  return action === 'toggle-maximize' || action === 'minimize' || action === 'close' ||
    action === 'drag-start' || action === 'drag-to' || action === 'drag-end'
}

export function registerWindowControlIpc(): void {
  ipcMain.handle('bao:window-control', (event, action: unknown, payload?: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed()) return false
    if (!isWindowAction(action)) return false
    switch (action) {
      case 'toggle-maximize':
        if (window.isMaximized()) window.unmaximize()
        else window.maximize()
        return true
      case 'minimize':
        window.minimize()
        return true
      case 'close':
        window.close()
        return true
      /*
       * `drag-start` 只保留同步通道（`bao:window-control-sync`），见文件末尾的注释。
       * 保留这个 case 作为兜底：外壳若仍走异步路径，行为与同步版一致，只是原点要自己算。
       */
      case 'drag-start': {
        /*
         * 最大化时不接管：`setBounds` 对最大化窗口没有意义，而"把最大化窗口拖回去"要还原
         * 位置并重新锚定指针，那是系统 move loop 的事。外壳的标题栏空白处仍然走
         * `-webkit-app-region: drag`，那条路照常能拖（系统会自动还原）。
         */
        if (window.isMaximized() || window.isFullScreen()) return false
        const bounds = window.getBounds()
        dragSessions.set(window.id, { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y })
        // 窗口被销毁时把会话一起收掉，别让这张表跟着死窗口长。
        window.once('closed', () => { dragSessions.delete(window.id) })
        return { x: bounds.x, y: bounds.y }
      }
      case 'drag-to': {
        const session = dragSessions.get(window.id)
        if (!session) return false
        const point = payload as { x?: unknown; y?: unknown } | undefined
        const x = Math.round(Number(point?.x))
        const y = Math.round(Number(point?.y))
        if (!Number.isFinite(x) || !Number.isFinite(y)) return false
        /*
         * 直接用外壳给的绝对坐标。
         *
         * 前提是**两边坐标系一致**：外壳的 origin 必须来自 `drag-start` 回传的
         * `getBounds()` 原点，而不是 `window.screenX`（156 起两者差 7 px，
         * 见 `drag-start` 的注释）。只要外壳照做，这里就是精确的。
         */
        const nextX = x
        const nextY = y
        if (nextX === session.x && nextY === session.y) return true
        session.x = nextX
        session.y = nextY
        window.setBounds({ x: nextX, y: nextY, width: session.width, height: session.height })
        return true
      }
      case 'drag-end':
        dragSessions.delete(window.id)
        return true
      default:
        return false
    }
  })

  /**
   * `drag-start` 的**同步**版本：返回窗口原点，供外壳作为拖动的坐标系基准。
   *
   * 为什么必须同步：`pointerdown` 之后紧跟的 `pointermove` 立刻要用原点，
   * 而 `ipcRenderer.invoke` 的一次往返期间到达的 move 会全部落空——实测窗口纹丝不动
   * （测试里连发三个 move 在同一帧内完成）。每次整窗拖动只调一次，开销可忽略。
   *
   * 为什么必须由主进程给：外壳的 `window.screenX` 在 156 上不等于 `getBounds().x`
   * （无边框窗口的 screenX 报客户区原点，150% 下差 7 px）。用 screenX 当基准会让
   * 每帧下发的绝对位置整体偏 7 px——用户看到的是"窗口跟不上指针"。
   */
  ipcMain.on('bao:window-control-sync', (event, action: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed() || action !== 'drag-start') {
      event.returnValue = false
      return
    }
    if (window.isMaximized() || window.isFullScreen()) {
      event.returnValue = false
      return
    }
    const bounds = window.getBounds()
    dragSessions.set(window.id, { width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y })
    window.once('closed', () => { dragSessions.delete(window.id) })
    event.returnValue = { x: bounds.x, y: bounds.y }
  })
}
