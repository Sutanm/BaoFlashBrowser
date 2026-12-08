/**
 * 密码保险库的**纯逻辑层**（P 系列 P2）。
 *
 * 这里只放判断，不放 I/O 也不放加密——那些在 `main/password-vault.ts`。
 * 拆开的理由与 P1-b/P1-c 一致：密钥状态机是**事故换来的语义**，
 * 必须能被单测钉死，而不是只能靠真机回归。
 *
 * ## 三条铁律的来源
 *
 * 老项目 2026-09-20 事故：DPAPI 探测在启动风暴中超时 → 被判定为"后端失配"
 * → 代码执行"解不开就轮换" → **唯一的 wrap key 被销毁** → DEK 再也解不出来
 * → 保存/填充/查看三个功能同时失效，且**永久**（不是当次会话）。
 *
 * 三条铁律就是那次事故的直接防护：
 *   1. 读路径零破坏：读失败只保留、不修改、不轮换；
 *   2. 失败二分：transient 退避重试，deterministic 停下等用户；
 *   3. 唯一销毁路径：`REBUILD` 确认词。
 */

/* ------------------------------------------------------------------ *
 * 密钥状态
 * ------------------------------------------------------------------ */

/**
 * 密钥可用状态。
 *
 * - `ok`：DEK 已在内存，可读写；
 * - `retrying`：瞬时失败，正在退避重试；**数据完好**，只是这次没拿到钥匙；
 * - `blocked`：确定性失败，需要用户决策；**数据完好**，只是我们解不开；
 * - `unavailable`：没有可信密钥后端（如 Linux `basic_text`），**默认停用保存**。
 */
export type VaultKeyStatus = 'ok' | 'retrying' | 'blocked' | 'unavailable'

/**
 * 失败原因。**分类是这张表的核心**——分错就会重演 09-20。
 */
export type VaultKeyIssue =
  /** 后端暂时不可用（app 还没 ready、DPAPI 忙）。**瞬时** */
  | 'backend-unavailable'
  /** 没有可信后端（Linux basic_text / 无 keyring）。**不可用** */
  | 'backend-untrusted'
  /** 操作超时。**瞬时** */
  | 'timeout'
  /** 读文件失败（占用、权限、IO）。**瞬时** */
  | 'read-failed'
  /** 解密失败：密文/密钥对不上。**确定性** */
  | 'decrypt-failed'
  /** 本地文件损坏（不是合法密文）。**确定性** */
  | 'corrupt-local'
  /** 解出来的密钥长度不对。**确定性** */
  | 'key-length-mismatch'

/** 哪些原因是瞬时的（可以退避重试）。 */
const TRANSIENT_ISSUES: ReadonlySet<VaultKeyIssue> = new Set<VaultKeyIssue>([
  'backend-unavailable',
  'timeout',
  'read-failed'
])

/** 哪些原因是确定性的（重试没有意义，必须等用户）。 */
const DETERMINISTIC_ISSUES: ReadonlySet<VaultKeyIssue> = new Set<VaultKeyIssue>([
  'decrypt-failed',
  'corrupt-local',
  'key-length-mismatch'
])

export function isTransientIssue(issue: VaultKeyIssue): boolean {
  return TRANSIENT_ISSUES.has(issue)
}

export function isDeterministicIssue(issue: VaultKeyIssue): boolean {
  return DETERMINISTIC_ISSUES.has(issue)
}

/**
 * 失败原因 → 状态。
 *
 * **`unavailable` 不是"失败"，是"这台机器不该存密码"**：
 * 按 11-22 审计的裁决，没有可信密钥后端时默认停用保存，
 * 而不是拿弱保护硬存（老项目 C′ 档就是弱保护，只在用户明确接受时才用）。
 */
export function statusForIssue(issue: VaultKeyIssue): VaultKeyStatus {
  if (issue === 'backend-untrusted') return 'unavailable'
  return isTransientIssue(issue) ? 'retrying' : 'blocked'
}

/**
 * 重试退避（毫秒）。0 表示立即重试一次。
 *
 * 与老项目 K1–K4 同构：0 / 3 s / 10 s / 30 s。
 * 注意**有限**——退避用尽后停在 `retrying` 等下一次用户动作触发，
 * 不做无限自旋（那会把启动风暴放大成持续负载）。
 */
export const RETRY_DELAYS_MS = [0, 3_000, 10_000, 30_000] as const

/** 第 `attempt` 次（0 基）重试的延迟；用尽返回 `undefined`。 */
export function retryDelayMs(attempt: number): number | undefined {
  if (!Number.isInteger(attempt) || attempt < 0) return undefined
  return RETRY_DELAYS_MS[attempt]
}

/** 这个状态还需不需要后台重试。 */
export function shouldKeepRetrying(status: VaultKeyStatus): boolean {
  return status === 'retrying'
}

/**
 * 这个状态下能不能**读**（解密条目去填充）。
 *
 * `blocked` / `unavailable` 都读不了——但**数据都还在**，这是关键区别。
 */
export function canReadEntries(status: VaultKeyStatus): boolean {
  return status === 'ok'
}

/**
 * 这个状态下能不能**写**（保存新捕获的凭据）。
 *
 * 只有 `ok` 能写。`retrying` 期间不能写：那时 DEK 没拿到，
 * 写进去的条目会和现有条目用不同的钥匙加密，等于制造一份解不开的数据。
 */
export function canWriteEntries(status: VaultKeyStatus): boolean {
  return status === 'ok'
}

/* ------------------------------------------------------------------ *
 * 销毁路径
 * ------------------------------------------------------------------ */

/**
 * 重建保险库的确认词。
 *
 * **这是整个模块唯一允许销毁密钥材料的产品路径**（09-20 事故的直接教训：
 * 不能有任何"解不开就重建"的自动逻辑）。
 */
export const REBUILD_CONFIRM_WORD = 'REBUILD'

export function confirmsRebuild(input: unknown): boolean {
  return input === REBUILD_CONFIRM_WORD
}

/**
 * 该不该因为"读失败"去动密钥文件。
 *
 * **永远返回 false**。这个函数存在的唯一目的，是把 09-20 的那行逻辑
 * 变成一个可以被断言的反例——任何人想加"解不开就轮换"，先看这里。
 */
export function shouldRotateKeyOnReadFailure(_issue: VaultKeyIssue): boolean {
  return false
}

/* ------------------------------------------------------------------ *
 * 条目
 * ------------------------------------------------------------------ */

/** 一条已保存的凭据（**不含明文**——明文只在主进程按需解密，不进这个形状）。 */
export interface VaultEntryMeta {
  readonly id: string
  /** 归一化后的 host（去 `www.`、小写）。 */
  readonly host: string
  readonly username: string
  /** 保存时的完整 origin（`pickCredentialFor` 按它做来源精确匹配）。 */
  readonly origin: string
  /** 保存时的页面标题，仅用于展示。 */
  readonly title: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** 去重键：`host + username`。 */
export interface VaultKey {
  readonly host: string
  readonly username: string
}

/**
 * host 归一化。
 *
 * 与 P1-b 的 `normalizeCaptureHost` **必须一致**——两处不一致会让
 * "捕获时算出的键"与"保存后查到的条目"对不上，表现为永远提示保存。
 *
 * 为什么不做可注册域折叠：密码按 host 存是浏览器通行做法
 * （Chrome 的 `signon_realm` 精确到 origin）；折叠会让不同子域的账号互相覆盖。
 */
export function normalizeVaultHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
}

/** 条目的合法性校验。返回 `undefined` 表示可以存。 */
export type VaultEntryProblem =
  | 'empty-host'
  | 'empty-password'
  | 'password-too-long'
  | 'username-too-long'
  | 'host-too-long'

/** 密码长度上限：老项目没有限制，但 8 KiB 足够容纳任何真实密码/长短语。 */
export const MAX_PASSWORD_LENGTH = 8 * 1024
/** 账号名上限。 */
export const MAX_USERNAME_LENGTH = 512
/** host 上限（DNS 名义上限 253，留余量）。 */
export const MAX_HOST_LENGTH = 1_024

export function validateVaultEntry(input: {
  host: string
  username: string
  password: string
}): VaultEntryProblem | undefined {
  const host = normalizeVaultHost(input.host)
  if (!host) return 'empty-host'
  if (host.length > MAX_HOST_LENGTH) return 'host-too-long'
  if (!input.password) return 'empty-password'
  if (input.password.length > MAX_PASSWORD_LENGTH) return 'password-too-long'
  if (input.username.length > MAX_USERNAME_LENGTH) return 'username-too-long'
  return undefined
}

/**
 * 保存时该新增还是更新已有条目。
 *
 * 与 P1-b 的 `dedupeCapture` 判定一致：同 host + 同账号 → 覆盖；
 * 否则新增。**不看密码内容**——`deterministicCipher=false` 意味着
 * 同一明文两次加密的密文不同，密文不能当去重键。
 */
export type VaultUpsertAction = 'insert' | 'update'

export function upsertActionFor(
  existing: readonly VaultEntryMeta[],
  key: VaultKey
): { action: VaultUpsertAction; id?: string } {
  const host = normalizeVaultHost(key.host)
  const hit = existing.find(
    (entry) => normalizeVaultHost(entry.host) === host && entry.username === key.username
  )
  return hit ? { action: 'update', id: hit.id } : { action: 'insert' }
}

/* ------------------------------------------------------------------ *
 * 密钥文件形状
 * ------------------------------------------------------------------ */

/**
 * 密钥文件（独立于数据库）里存的形状。
 *
 * 为什么独立文件：与密文分离是主流做法（Chrome 的 `Local State` 同理）——
 * 数据库可能被备份/同步/导出，而密钥不该跟着走。
 *
 * `wrappedDek` 是 `safeStorage.encryptStringAsync` 的产物（base64）。
 * 我们**不自己实现**"OS 级包装"，那正是 09-20 事故里自研 keyring 的位置。
 */
export interface VaultKeyFile {
  /** 格式版本，便于将来换载体。 */
  readonly version: 1
  /** base64(safeStorage 加密后的 DEK)。 */
  readonly wrappedDek: string
  /**
   * 产出这个 wrappedDek 的后端标识（诊断用）。
   *
   * 与老项目的 `keyEncBackend` 亲和标签同构：后端变了就说明
   * 密钥可能解不开，要**停下**而不是重试。
   */
  readonly backend?: string
  readonly createdAt: number
}

/** 这个密钥文件形状是否可信（只做结构校验，不试解密）。 */
export function isVaultKeyFile(value: unknown): value is VaultKeyFile {
  if (!value || typeof value !== 'object') return false
  const file = value as Record<string, unknown>
  if (file.version !== 1) return false
  if (typeof file.wrappedDek !== 'string' || !file.wrappedDek) return false
  if (typeof file.createdAt !== 'number' || !Number.isFinite(file.createdAt)) return false
  if (file.backend !== undefined && typeof file.backend !== 'string') return false
  return true
}

/* ------------------------------------------------------------------ *
 * 用户可见的状态文案（按码取，不解析 message）
 * ------------------------------------------------------------------ */

/**
 * 状态 → 一句话说明。
 *
 * 规则同架构 §5：**界面按码取文案，不解析错误 message**。
 * 所以每个状态都必须有稳定的码和文案，且文案要如实说明"数据还在"。
 */
export const VAULT_STATUS_TEXT: Record<VaultKeyStatus, string> = {
  ok: '密码保险库可用。',
  retrying: '正在重新连接系统密钥服务。已保存的密码没有丢失，稍后会自动重试。',
  blocked: '无法解开密码保险库。已保存的数据仍然保留，需要你决定如何处理。',
  unavailable: '这台机器没有可用的系统密钥服务，已停用密码保存。'
}
