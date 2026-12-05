import type { WindowController } from './types'

export const controllers = new Map<number, WindowController>()

/** 设置是进程级的：一处改动后所有窗口都要重绘（主题/标题栏 overlay/默认引擎）。 */
export function refreshAllWindows(): void {
  for (const controller of controllers.values()) {
    controller.refreshSettings()
    controller.broadcastSettings()
    /**
     * 设置可能改变**外壳高度**（收藏夹横条就是第一例）：每个窗口都要重排页面视图。
     *
     * 不能只靠 `refreshSettings()`——那条路径只推内部页；外壳的投影要等下一次
     * `publish()`，横条就会"画出来了、页面还压在下面"。
     */
    controller.refreshProjection()
  }
}
