import { BrowserWindow, ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { isSettingsUrl } from './internal-pages'
import { getInternalSession } from './sessions'
import { toPasswordStatusView, passwordChannels, sortPasswordEntries } from '../shared/password-ui'
import type { PasswordEntryView, PasswordOpCode, PasswordOpResult, PasswordStatusView } from '../shared/password-ui'
import type { PasswordVault } from './password-vault'
import type { ViewGateService } from './view-gate'
import type { GateStatusView, RevealOutcome } from '../shared/password-ui'

/**
 * 密码管理的 IPC（P 系列 P2-UI）。
 *
 * ## 为什么单独成文件，而不是塞进 `browser-window/ipc.ts`
 *
 * 那是外壳命令的集中注册处，任何功能都在往里面加行。密码这块**自带完整的所有权**
 * （保险库是进程级单例，不依赖任何窗口状态），独立注册反而更清楚。
 *
 * 更现实的原因：那里同时是别的功能线在改的地方，能不动就不动。
 */

/**
 * 发送者校验：**三条件**，与 `internalSender` 同构，但不依赖窗口对象。
 *
 * 1. 发送者用的是**内部页会话**（页面视图与外壳都用别的会话）；
 * 2. 是**主帧**（子帧不许调）；
 * 3. 文档 URL 是 `bao://settings`。
 *
 * 与 `internalSender` 的唯一差别：这里不校验"这个设置页属于当前窗口"。
 * 理由是密码保险库是**进程级单例**，任何窗口的设置页操作的都是同一份数据，
 * 跨窗口访问不构成越权（而设置项是分窗口广播的，所以那边必须校验）。
 */
function isSettingsSender(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  if (!frame) return false
  if (frame !== event.sender.mainFrame) return false
  try {
    if (event.sender.session !== getInternalSession()) return false
  } catch {
    return false
  }
  return isSettingsUrl(frame.url)
}

const fail = (code: PasswordOpCode): PasswordOpResult => ({ ok: false, code })
const OK: PasswordOpResult = { ok: true, code: 'ok' }

/** 把 `SaveResult`/`RevealResult` 之类的失败原因翻成稳定码。 */
function codeForReason(reason: string | undefined): PasswordOpCode {
  switch (reason) {
    case 'not-ready':
      return 'not-initialized'
    case 'invalid':
      return 'unknown-entry'
    case 'no-store':
      return 'storage-unavailable'
    case 'write-failed':
      return 'save-failed'
    case 'missing':
      return 'unknown-entry'
    default:
      return 'save-failed'
  }
}

export function registerPasswordIpc(vault: PasswordVault, gate: ViewGateService): void {
  ipcMain.handle(passwordChannels.status, (event): PasswordStatusView | null => {
    if (!isSettingsSender(event)) return null
    const snapshot = vault.snapshot()
    return toPasswordStatusView({
      status: snapshot.status,
      issue: snapshot.issue,
      initialized: snapshot.initialized,
      entryCount: snapshot.entryCount
    })
  })

  /**
   * 启用保险库（建库 = 写密钥文件）。
   *
   * **必须由用户显式触发**：这是"同意把密码存到磁盘"这个动作的唯一入口。
   * 启动期只 `loadKey()`，绝不建库。
   */
  ipcMain.handle(passwordChannels.enable, async (event): Promise<PasswordOpResult> => {
    if (!isSettingsSender(event)) return fail('forbidden-sender')
    const snapshot = await vault.initVault()
    if (snapshot.status === 'ok') return OK
    if (snapshot.status === 'blocked') return fail('blocked')
    if (snapshot.status === 'unavailable') {
      // 有 issue 说明"建过库但出问题"，与"从没建过"要分开报
      return fail(snapshot.issue ? 'blocked' : 'unavailable')
    }
    return fail('save-failed')
  })

  ipcMain.handle(passwordChannels.list, (event): PasswordEntryView[] => {
    if (!isSettingsSender(event)) return []
    const entries = vault.list().map((entry) => ({
      id: entry.id,
      host: entry.host,
      username: entry.username,
      title: entry.title,
      updatedAt: entry.updatedAt
    }))
    return sortPasswordEntries(entries)
  })

  ipcMain.handle(passwordChannels.remove, (event, id: unknown): PasswordOpResult => {
    if (!isSettingsSender(event)) return fail('forbidden-sender')
    if (typeof id !== 'string' || !id) return fail('unknown-entry')
    return vault.remove(id) ? OK : fail('unknown-entry')
  })

  ipcMain.handle(passwordChannels.clear, (event): PasswordOpResult => {
    if (!isSettingsSender(event)) return fail('forbidden-sender')
    // clearEntries **只清条目、不动密钥**（与 rebuild 的区别见 password-vault.ts）。
    // 界面上的"清空全部密码"就是这个语义：保险库仍然可用，只是没有条目了。
    const removed = vault.clearEntries()
    return removed >= 0 ? OK : fail('save-failed')
  })

  /* ---------------------------------------------------------------- *
   * 查看门禁（P3）
   * ---------------------------------------------------------------- */

  ipcMain.handle(passwordChannels.gateStage, (event, id: unknown): GateStatusView | null => {
    if (!isSettingsSender(event)) return null
    if (typeof id !== 'string' || !id) return null
    return {
      stage: gate.stageFor(id),
      // 界面按这个决定显示 Windows Hello 还是查看密码输入框
      method: gate.authMethod(),
      lockedForMs: gate.lockedForMs(),
      remainingAttempts: gate.remainingAttempts(),
      configured: gate.isConfigured()
    }
  })

  ipcMain.handle(passwordChannels.gateConfigured, (event): boolean => {
    if (!isSettingsSender(event)) return false
    return gate.isConfigured()
  })

  ipcMain.handle(passwordChannels.gateSetPassword, (event, password: unknown): { ok: boolean; code: string } => {
    if (!isSettingsSender(event)) return { ok: false, code: 'forbidden-sender' }
    if (typeof password !== 'string') return { ok: false, code: 'invalid' }
    const outcome = gate.setPassword(password)
    return outcome === 'ok' ? { ok: true, code: 'ok' } : { ok: false, code: outcome }
  })

  /**
   * **看明文的唯一入口**。
   *
   * 顺序不可变（`shared/view-gate.ts` 的 `viewGateStage`）：
   * 库可解密 → 条目存在 → 是否锁定 → 验证密码 → 才解密。
   *
   * 注意"验证"在"解密"**之前**：先拿到明文再验证，等于把明文短暂地
   * 交给了未通过验证的调用方——哪怕只有几微秒，那也是一次泄露窗口。
   */
  ipcMain.handle(passwordChannels.reveal, async (event, payload: unknown): Promise<RevealOutcome> => {
    if (!isSettingsSender(event)) return { ok: false, code: 'forbidden-sender' }
    const record = (payload ?? {}) as { id?: unknown; password?: unknown }
    if (typeof record.id !== 'string' || !record.id) return { ok: false, code: 'no-entry' }
    if (typeof record.password !== 'string') return { ok: false, code: 'denied' }

    const auth = await gate.verify(record.id, record.password)
    if (!auth.ok) {
      // 门禁的码直接透出（`denied` / `locked` / `not-configured` …），
      // 界面按码取文案；`remainingAttempts` / `lockedForMs` 一并给。
      return {
        ok: false,
        code: auth.code === 'cancelled' || auth.code === 'account-locked' || auth.code === 'backend-unavailable'
          ? 'vault-unavailable'
          : auth.code,
        remainingAttempts: auth.remainingAttempts,
        lockedForMs: auth.lockedForMs
      }
    }

    const revealed = vault.reveal(record.id)
    if (!revealed.ok || revealed.password === undefined) {
      return { ok: false, code: revealed.reason === 'missing' ? 'no-entry' : 'decrypt-failed' }
    }
    const entry = vault.list().find((item) => item.id === record.id)
    return { ok: true, password: revealed.password, username: entry?.username ?? '' }
  })

  /**
   * **A 档**：用 Windows Hello 验证后看明文。
   *
   * ## HWND 为什么由这里取，而不是让渲染层传
   *
   * `RequestVerificationForWindowAsync` 要一个 HWND 决定对话框附着在哪个窗口
   * （不传的话对话框会跑到窗口后面——Chromium 在 `authenticator_win.cc:311`
   * 也是从 browser window 取）。如果让渲染层传，页面就能指定"对话框弹到哪"，
   * 那是把主进程的一个系统级能力交给了网页。
   *
   * 所以：**从 IPC 发送者反推窗口**，渲染层连这个参数都没有（见 `GateBridge`）。
   */
  ipcMain.handle(passwordChannels.revealHello, async (event, id: unknown): Promise<RevealOutcome> => {
    if (!isSettingsSender(event)) return { ok: false, code: 'forbidden-sender' }
    if (typeof id !== 'string' || !id) return { ok: false, code: 'no-entry' }

    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed()) return { ok: false, code: 'forbidden-sender' }

    let hwnd: Buffer
    try {
      hwnd = window.getNativeWindowHandle()
    } catch {
      return { ok: false, code: 'vault-unavailable' }
    }

    const auth = await gate.verifyWithHello(id, hwnd, '查看已保存的密码')
    if (!auth.ok) {
      /*
       * Hello 的码直接透出：`cancelled`（取消/重试耗尽）、`backend-unavailable`、
       * `locked`、`not-configured`。**不会出现 `denied`**——
       * Hello 没有"口令输错"这回事，我们的失败计数也不该因此增加。
       */
      return {
        ok: false,
        code: auth.code === 'account-locked' ? 'vault-unavailable' : auth.code,
        remainingAttempts: auth.remainingAttempts,
        lockedForMs: auth.lockedForMs
      }
    }

    const revealed = vault.reveal(id)
    if (!revealed.ok || revealed.password === undefined) {
      return { ok: false, code: revealed.reason === 'missing' ? 'no-entry' : 'decrypt-failed' }
    }
    const entry = vault.list().find((item) => item.id === id)
    return { ok: true, password: revealed.password, username: entry?.username ?? '' }
  })
}

export { codeForReason }
