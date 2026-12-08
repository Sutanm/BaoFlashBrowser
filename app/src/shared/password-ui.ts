/**
 * 密码管理的 UI 契约（P 系列 P2-UI）。
 *
 * 只放**通道名 + 形状 + 纯映射**：界面按码取文案、按状态取按钮，
 * 不解析任何 message（架构 §5 规则 5）。
 *
 * ## 为什么不把 `VaultStatusSnapshot` 直接给渲染层
 *
 * 快照里有 `keyFile` 这种**主进程路径**与 `backend` 这类**本机环境细节**，
 * 渲染层既不需要也不该知道。这里只挑界面真正要用的字段。
 */

import { VAULT_STATUS_TEXT, canWriteEntries, type VaultKeyIssue, type VaultKeyStatus } from './password-vault'

/** 内部设置页 ↔ 主进程的通道（只在 `bao://settings` 上可用）。 */
export const passwordChannels = {
  status: 'password:status',
  enable: 'password:enable',
  list: 'password:list',
  remove: 'password:remove',
  clear: 'password:clear',
  /** 门禁状态（能不能看、锁定多久）。 */
  gateStage: 'password:gate-stage',
  /** 是否已设置查看密码。 */
  gateConfigured: 'password:gate-configured',
  /** 设置/重设查看密码。 */
  gateSetPassword: 'password:gate-set-password',
  /**
   * 看明文。
   *
   * **必须带查看密码**——这条通道是门禁的唯一入口，不存在"绕过门禁的
   * 明文通道"。Agent 侧也不暴露（`CapabilityAction` 里没有它）。
   */
  reveal: 'password:reveal',
  /** A 档：用 Windows Hello 验证后看明文。 */
  revealHello: 'password:reveal-hello'
} as const

/** 界面上的一条（**不含明文、不含密文**）。 */
export interface PasswordEntryView {
  readonly id: string
  readonly host: string
  readonly username: string
  readonly title: string
  readonly updatedAt: number
}

/** 保险库状态投影。 */
export interface PasswordStatusView {
  readonly status: VaultKeyStatus
  readonly issue?: VaultKeyIssue
  /** 密钥文件存在且 DEK 已就绪。 */
  readonly initialized: boolean
  /** 已保存条目数。 */
  readonly entryCount: number
  /** 状态文案（已本地化，界面直接显示）。 */
  readonly text: string
  /**
   * 现在能不能「启用」。
   *
   * `blocked` / `unavailable` 时不能——启用会建新密钥文件，
   * 而 `blocked` 意味着**旧密钥还在**，此时建新库等于把旧数据彻底孤立。
   */
  readonly canEnable: boolean
  /** 现在能不能保存新密码（决定是否显示"自动保存"相关开关）。 */
  readonly canWrite: boolean
}

/** 操作结果的稳定码（界面按码决策）。 */
export type PasswordOpCode =
  | 'ok'
  | 'forbidden-sender'
  | 'not-initialized'
  | 'blocked'
  | 'unavailable'
  | 'storage-unavailable'
  | 'save-failed'
  | 'unknown-entry'

export interface PasswordOpResult {
  readonly ok: boolean
  readonly code: PasswordOpCode
}

/**
 * 这个状态下「启用」按钮该不该出现。
 *
 * 三种不该出现的情况，理由各不相同：
 * - `ok`：已经启用了，不需要再启用；
 * - `retrying`：只是暂时没连上，**已经建过库**，再启用会覆盖密钥 → 禁止；
 * - `blocked`：旧密钥还在但解不开，启用会建新库 → 把旧数据永久孤立。
 *
 * 只有「从没建过库」（`unavailable` 且无 issue）才允许启用。
 */
export function canEnableVault(input: {
  status: VaultKeyStatus
  initialized: boolean
  issue?: VaultKeyIssue
}): boolean {
  if (input.initialized) return false
  if (input.status === 'ok') return false
  // 有 issue 说明"建过库但出问题"，不是"没建过"
  if (input.issue) return false
  return input.status === 'unavailable'
}

/**
 * 把主进程快照映射成界面视图。
 *
 * **纯函数**，可以被单测钉死——尤其是 `canEnableVault` 那三条禁止条件，
 * 它们直接关系到"会不会把旧数据孤立掉"。
 */
/** 「从没启用过」的文案（与「没有密钥服务」是两件事）。 */
export const VAULT_NOT_ENABLED_TEXT = '密码保险库尚未启用。启用后可保存并自动填充密码。'

/**
 * 状态 → 文案。
 *
 * ⚠️ **`unavailable` 有歧义，必须按 `issue` 分开**（2026-12-07 探针抓到）：
 *
 * - `unavailable` + 无 issue = **从没建过库**（全新安装）→「尚未启用」；
 * - `unavailable` + `backend-untrusted` = **真没有可信密钥服务** →「已停用保存」。
 *
 * 第一版没分开，全新安装的用户会看到「这台机器没有可用的系统密钥服务」——
 * 而这台机器完全正常，只是用户还没点启用。这是**在毫无故障时告诉用户有故障**，
 * 比不显示更糟：它会让人以为功能坏了、不再去启用。
 */
export function statusTextFor(snapshot: {
  status: VaultKeyStatus
  issue?: VaultKeyIssue
  initialized: boolean
}): string {
  if (!snapshot.initialized && !snapshot.issue && snapshot.status === 'unavailable') {
    return VAULT_NOT_ENABLED_TEXT
  }
  return VAULT_STATUS_TEXT[snapshot.status]
}

export function toPasswordStatusView(snapshot: {
  status: VaultKeyStatus
  issue?: VaultKeyIssue
  initialized: boolean
  entryCount: number
}): PasswordStatusView {
  return {
    status: snapshot.status,
    issue: snapshot.issue,
    initialized: snapshot.initialized,
    entryCount: snapshot.entryCount,
    text: statusTextFor(snapshot),
    canEnable: canEnableVault(snapshot),
    canWrite: canWriteEntries(snapshot.status)
  }
}

/**
 * 条目按 host 分组后是否要先排序。
 *
 * 界面按 host 字母序、同 host 内按更新时间倒序——用户找"某个站的密码"是主要动线。
 */
export function sortPasswordEntries(entries: readonly PasswordEntryView[]): PasswordEntryView[] {
  return [...entries].sort((a, b) => {
    const hostOrder = a.host.localeCompare(b.host, 'zh-CN')
    if (hostOrder !== 0) return hostOrder
    return b.updatedAt - a.updatedAt
  })
}

/**
 * 内部设置页拿到的密码桥。
 *
 * **独立于 `baoSettings`**：密码是独立的安全边界（有自己的鉴权、自己的密钥），
 * 混进设置桥会让"设置页能做什么"变得不可枚举。同理它也不给外壳桥。
 */
export interface PasswordBridge {
  status(): Promise<PasswordStatusView | null>
  enable(): Promise<PasswordOpResult>
  list(): Promise<PasswordEntryView[]>
  remove(id: string): Promise<PasswordOpResult>
  clear(): Promise<PasswordOpResult>
}

/* ------------------------------------------------------------------ *
 * 查看门禁（P3）
 * ------------------------------------------------------------------ */

/** 门禁阶段（与 `shared/view-gate.ts` 的 `ViewGateStage` 同构，界面按码取值）。 */
export type GateStageView = 'vault-unavailable' | 'no-entry' | 'locked' | 'not-configured' | 'verify'

export interface GateStatusView {
  readonly stage: GateStageView
  /**
   * 该用哪种方式验证。
   *
   * `hello` = A 档（系统身份，用户不用另记口令）；
   * `password` = C 档（自定义查看密码）；
   * `undefined` = 两种都没有。
   */
  readonly method?: 'hello' | 'password'
  /** 剩余锁定毫秒（0 = 未锁定）。 */
  readonly lockedForMs: number
  /** 剩余尝试次数。 */
  readonly remainingAttempts: number
  /** 是否已设置查看密码。 */
  readonly configured: boolean
}

/**
 * 看明文的结果。
 *
 * **成功才带明文**，其余分支只有稳定码——界面按码取文案，不解析 message。
 */
export type RevealOutcome =
  | { readonly ok: true; readonly password: string; readonly username: string }
  | {
      readonly ok: false
      readonly code:
        | 'forbidden-sender'
        | 'vault-unavailable'
        | 'no-entry'
        | 'locked'
        | 'not-configured'
        | 'denied'
        /**
         * 用户在 Windows Hello 对话框里取消（或系统耗尽了重试）。
         *
         * **不是失败**：不进连续失败计数（见 `authCodeForHello`）。
         */
        | 'cancelled'
        /**
         * 验证通道不可用：保险库解不开，或 Windows Hello 设备不可用/被策略禁用。
         *
         * 与 `vault-unavailable` 分开：一个说"数据取不到"，一个说"验证做不了"，
         * 用户该做的动作不一样。
         */
        | 'backend-unavailable'
        | 'decrypt-failed'
      readonly remainingAttempts?: number
      readonly lockedForMs?: number
    }

export interface GateBridge {
  gateStatus(id: string): Promise<GateStatusView | null>
  setViewPassword(password: string): Promise<{ ok: boolean; code: string }>
  reveal(id: string, password: string): Promise<RevealOutcome>
  /**
   * A 档：弹 Windows Hello，通过后返回明文。
   *
   * **不传 HWND**：对话框附着哪个窗口由主进程从 IPC 发送者推断。
   * 让渲染层指定窗口句柄等于把"对话框弹到哪"交给页面。
   */
  revealWithHello(id: string): Promise<RevealOutcome>
}
