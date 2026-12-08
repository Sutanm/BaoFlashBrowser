import { randomUUID } from 'node:crypto'
import { decidePrompt, promptActionFor, shouldPromptSave, type PasswordSaveDecision, type PasswordSavePrompt } from '../shared/password-prompt'
import type { PasswordVault } from './password-vault'
import { trace } from './password-trace'

/**
 * 保存密码提示的**主进程侧状态**（P2-UI Phase B）。
 *
 * ## 明文只在这里
 *
 * 待确认的明文留在本模块的内存里，**不进 `BrowserState`、不进任何日志**。
 * `BrowserState` 每次广播都会序列化发给外壳渲染进程——明文进去就等于
 * 把密码复制到另一个进程，外壳被 XSS 攻破就全泄了。
 *
 * 投影（`PasswordSavePrompt`）只有 host / 账号 / 标题。
 *
 * ## 为什么会话级而不是全局队列
 *
 * 一个窗口同一时刻只显示一个提示（与崩溃恢复气泡一致）。新候选到达时**替换**旧的——
 * 保留一个队列会让用户在登录 A 站之后还要回答 B 站的提示，而那些都是几分钟前的事。
 *
 * 替换是有代价的：旧的明文被丢弃。这是刻意的——用户没来得及回答的凭据，
 * 我们**不该**无限期持有。
 */

/**
 * 待确认槽里存的东西。
 *
 * **不继承投影类型**：投影里的 `action` 是派生的（按保险库当前内容算），
 * 存进槽里就等于把一份可能过期的判断固化下来——用户在提示开着的时候
 * 去设置页删了那条，回来点「更新」就会变成"更新一条不存在的"。
 * 所以 `action` 每次投影时重算。
 */
export interface PendingSave extends Omit<PasswordSavePrompt, 'action'> {
  /** 明文。**绝不进投影、绝不落日志。** */
  readonly password: string
}

export interface PasswordSavePromptOptions {
  readonly vault: PasswordVault
  /**
   * 提示出现/消失时调用（主进程用它触发一次状态广播）。
   *
   * 不做节流：一次登录只发生一次保存提示，频率远低于导航。
   */
  readonly onChange: (prompt: PasswordSavePrompt | undefined) => void
}

export interface PasswordSavePromptService {
  /** 捕获到候选时调用。返回是否真的弹了提示。 */
  offer(input: { host: string; username: string; password: string; origin?: string; title?: string }): boolean
  /** 当前投影（无提示时为 `undefined`）。 */
  current(): PasswordSavePrompt | undefined
  /** 用户回答。`id` 不匹配时视为迟到回答，直接丢弃并返回 `false`。 */
  answer(id: string, decision: PasswordSaveDecision): boolean
  /** 清掉当前提示（导航离开、窗口关闭）。 */
  clear(): void
}

export function createPasswordSavePrompt(options: PasswordSavePromptOptions): PasswordSavePromptService {
  let pending: PendingSave | undefined

  function project(): PasswordSavePrompt | undefined {
    if (!pending) return undefined
    // 投影时**逐字段挑选**，不是展开——展开会把 password 带出去。
    return {
      id: pending.id,
      host: pending.host,
      username: pending.username,
      origin: pending.origin,
      title: pending.title,
      action: promptActionFor(options.vault.list(), { host: pending.host, username: pending.username })
    }
  }

  function publish(): void {
    options.onChange(project())
  }

  function offer(input: {
    host: string
    username: string
    password: string
    origin?: string
    title?: string
  }): boolean {
    if (!shouldPromptSave({ host: input.host, password: input.password })) {
      trace('prompt.refused', { reason: 'not-promptable', host: input.host })
      return false
    }
    // 保险库没就绪时不提示：用户点了「保存」也存不进去，那是**骗人**。
    // 这里与 `canWriteEntries` 同源判断（vault.save 自己也会再挡一次）。
    if (!options.vault.snapshot().initialized) {
      trace('prompt.refused', { reason: 'vault-not-initialized', host: input.host })
      return false
    }

    /*
     * 「存过且密码相同」→ **不弹**。
     *
     * 2026-12-07 用户实测：「相同密码还问是否需要更新密码，没必要吧」。
     * 每次都问会把"保存密码"变成噪音，久了用户闭眼点掉——那才是安全隐患。
     */
    const host = input.host.trim().toLowerCase().replace(/^www\./, '')
    const existing = options.vault.list()
    const same = existing.find((entry) => entry.host === host && entry.username === input.username)
    let existingPassword: string | undefined
    if (same) {
      const revealed = options.vault.reveal(same.id)
      existingPassword = revealed.ok ? revealed.password : undefined
    }
    const decision = decidePrompt(existing, { host, username: input.username }, existingPassword, input.password)
    if (decision === 'none') {
      trace('prompt.skipped', { reason: 'same-password', host })
      return false
    }

    pending = {
      id: `pp_${randomUUID()}`,
      host: input.host.trim().toLowerCase().replace(/^www\./, ''),
      username: input.username,
      origin: input.origin ?? '',
      title: (input.title ?? '').slice(0, 200),
      password: input.password
    }
    trace('prompt.offered', {
      id: pending.id, host: pending.host, userLen: pending.username.length, passLen: input.password.length
    })
    publish()
    return true
  }

  function current(): PasswordSavePrompt | undefined {
    return project()
  }

  function answer(id: string, decision: PasswordSaveDecision): boolean {
    if (!pending) return false
    // **迟到回答**：提示已经被新候选替换，此时用户点的是上一条的按钮。
    // 若照做，会把"用户以为在保存 A"变成"实际保存了 B"。
    if (pending.id !== id) {
      trace('prompt.stale', { asked: id, current: pending.id, decision })
      return false
    }

    const entry = pending
    pending = undefined
    trace('prompt.answered', { id, decision, host: entry.host })
    if (decision === 'save') {
      options.vault.save({
        host: entry.host,
        username: entry.username,
        password: entry.password,
        origin: entry.origin,
        title: entry.title
      })
    }
    // `dismiss` 只丢明文，不写任何东西。
    publish()
    return true
  }

  function clear(): void {
    if (!pending) return
    pending = undefined
    publish()
  }

  return { offer, current, answer, clear }
}

/**
 * 提示按钮该显示「保存」还是「更新」。
 *
 * 抽成函数是因为它要被主进程（决定投影）与测试同时用——
 * 两处各写一遍迟早会分叉。
 */
export function promptAction(vault: PasswordVault, prompt: PasswordSavePrompt): 'save' | 'update' {
  return promptActionFor(vault.list(), { host: prompt.host, username: prompt.username })
}
