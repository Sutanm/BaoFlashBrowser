/**
 * Electron 类型的**本项目扩展**。
 *
 * 为什么需要：`autofill-event` 是内核补丁 0013 新增的 `webContents` 事件
 * （见 docs/reports/2026-12-06-p1a-autofill-uplink.md），Electron 官方的
 * `electron.d.ts` 不包含它。TS 的 `on(...)` 是字面量联合重载，
 * 所以不扩展就会报 `'autofill-event' is not assignable`。
 *
 * **扩展方式要对**：`node_modules/electron/electron.d.ts` 的 `WebContents`
 * 声明在 `declare namespace Electron { ... }` 里面（第 12 行），
 * 所以这里必须同样合并 **`Electron` namespace**，而不是
 * `declare module 'electron' { interface WebContents ... }`——后者不会命中，
 * 因为 `declare module 'electron'` 只是把 namespace 里的类型再导出一次。
 *
 * 只声明我们消费的那一个事件；不要顺手复制整张事件表，那会和上游 typings 漂移。
 */

declare namespace Electron {
  /** 内核 `api.mojom` 的 `AutofillEvent::kind` 取值（顺序即枚举值）。 */
  type KernelAutofillEventKind = 0 | 1 | 2 | 3 | 4 | 5 | 6

  /** 事件载荷：与 `electron_autofill_driver.cc` 里 `dict.Set(...)` 的键逐字对应。 */
  interface KernelAutofillEvent {
    readonly kind: KernelAutofillEventKind
    readonly fieldId: number
    readonly fieldKind: number
    readonly formChange: number
    readonly wasAutofilled: boolean
    readonly valueChanged: boolean
    readonly isMainFrame: boolean
  }

  interface WebContents {
    on(event: 'autofill-event', listener: (event: KernelAutofillEvent) => void): this
    once(event: 'autofill-event', listener: (event: KernelAutofillEvent) => void): this
    off(event: 'autofill-event', listener: (event: KernelAutofillEvent) => void): this
  }

  /**
   * 内核补丁 0014 新增的 `HandlerDetails.userGesture`
   * （见 `docs/kernel/0014-156-window-open-user-gesture.patch`）。
   *
   * 为什么不直接改 `node_modules/electron/electron.d.ts`：那是 npm 依赖，`npm ci` 会覆盖。
   * 上游一旦把这一参合入，这里就可以删掉（与 `KERNEL_EXPOSES_WINDOW_OPEN_GESTURE` 同批）。
   *
   * 语义：Chromium 在**发起帧**上算好的 `effective_transient_activation_state`。
   * 跨站（OOPIF）iframe 里点出来的弹窗同样有值——那正是 `webContents.on('input-event')`
   * 永远看不到的场景。旧运行时不带这一参时为 `undefined`，**不能当成 `false`**。
   */
  interface HandlerDetails {
    readonly userGesture?: boolean
  }

  /**
   * 内核补丁 0015 新增的 `session.clearZoomLevels()`
   * （见 `docs/kernel/0015-156-session-clear-zoom-levels.patch`）。
   *
   * 清除该 session 默认 StoragePartition 上**全部 per-host 页面缩放**——也就是 Chrome
   * 「清除浏览数据 → 站点缩放」走的同一条 `HostZoomMap::ClearZoomLevels()`。逐标签
   * `setZoomLevel(0)` 做不到这件事：关掉的站点会一直留在分区 Preferences 里。
   */
  interface Session {
    clearZoomLevels(): void
    /**
     * 内核补丁 0016 新增的 `session.setDefaultZoomLevel(level)`
     * （见 `docs/kernel/0016-156-session-default-zoom-level.patch`）。
     *
     * 会话级默认缩放：对应 Chromium `HostZoomMap::SetDefaultZoomLevel()`。只影响**没有**
     * per-host 覆盖的页面，并删掉与新默认档相同的 per-host 条目。默认缩放档是应用设置
     * （`zoom.default`），进程启动与设置变更时由 `main/default-zoom.ts` 下发。
     */
    setDefaultZoomLevel(level: number): void
  }
}
