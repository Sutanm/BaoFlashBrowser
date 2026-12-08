import { pbkdf2, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  MAX_VIEW_FAILURES,
  VIEW_LOCK_MS,
  VIEW_PBKDF2_ITERATIONS,
  computeFailOutcome,
  countsAsFailure,
  isViewLocked,
  validateViewPassword,
  viewGateStage,
  authCodeForHello,
  preferredAuthMethod,
  type ViewAuthCode,
  type ViewAuthResult,
  type ViewGateStage,
  type ViewAuthMethod,
  type ViewPasswordProblem
} from '../shared/view-gate'
import type { PasswordVault } from './password-vault'
import { trace } from './password-trace'

/**
 * 查看门禁（P 系列 P3）。
 *
 * ## 它保护什么
 *
 * 「看明文」这个动作——保险库里的密码本身是加密的，但应用能解开；
 * 门禁是给"解开"这一步加一道**用户在场证明**。
 *
 * ## 两种通道
 *
 * - **C 档（默认，跨平台）**：用户自定义查看密码，PBKDF2-HMAC-SHA256 250k；
 * - **A 档（Windows）**：系统凭据对话框 + `LogonUser`，明文不进本进程。
 *   A 档要走 PowerShell 子进程调 Win32（老项目已验证的方案），本轮**不做**——
 *   理由见报告 §未做：它需要一套 120 秒预算的子进程纪律，而那段代码正是
 *   2026-09-20 事故的超时来源，仓促接进来风险大于收益。
 *
 * ## 失败计数为什么独立存储
 *
 * 不能放进业务库：`resetAll` / 清浏览数据会把它一起清掉，
 * 那样"重置一下"就能绕过锁定。所以单独一个文件，且**只有验证逻辑读写它**。
 */

/** C 档的凭据文件形状。 */
interface ViewAuthFile {
  readonly version: 1
  /** base64(salt)。 */
  readonly salt: string
  /** base64(PBKDF2 派生密钥)。 */
  readonly hash: string
  readonly iterations: number
  readonly createdAt: number
}

/** 失败计数文件形状（与凭据分开：清密码不该顺带解锁）。 */
interface ViewLockFile {
  readonly version: 1
  readonly failCount: number
  /** 锁定到期时刻（毫秒）；`null` 表示未锁定。 */
  readonly lockedUntil: number | null
}

export const VIEW_AUTH_FILE = 'view-auth.json'
export const VIEW_LOCK_FILE = 'view-lock.json'

const SALT_BYTES = 16
const KEY_BYTES = 32

export interface ViewGateOptions {
  readonly userDataDirectory: string
  readonly vault: PasswordVault
  readonly now?: () => number
  readonly log?: (message: string, error?: unknown) => void
  /**
   * Windows Hello 是否可用（**同步**读缓存）。
   *
   * 阶段判定发生在 IPC handler 里，不能等异步探测；启动时探一次并缓存
   * （`native-view-gate.ts` 的 `helloAvailableNow()`）。
   * 不传 = A 档不可用，全部走 C 档。
   */
  readonly helloAvailable?: () => boolean
  /**
   * 弹 Windows Hello 让用户验证。
   *
   * 注入而不是直接 import：单测里可以给一个假实现，不必真弹系统对话框。
   */
  readonly helloVerify?: (hwnd: Buffer | number, message: string) => Promise<{ verified: boolean; result: string }>
}

export interface ViewGateService {
  /** 现在处于哪一阶段（界面据此决定显示什么）。 */
  stageFor(entryId: string): ViewGateStage
  /** 是否已设置查看密码。 */
  isConfigured(): boolean
  /** 设置/重设查看密码。 */
  setPassword(password: string): ViewPasswordProblem | 'ok'
  /** 用查看密码验证（C 档）。`entryId` 只用于判定顺序，不参与密码校验。 */
  verify(entryId: string, password: string): Promise<ViewAuthResult>
  /**
   * 用 Windows Hello 验证（A 档）。
   *
   * `hwnd` 必须由**主进程**从 `BrowserWindow.fromWebContents(sender)` 取，
   * 绝不接受渲染层传来的值（那等于让页面指定对话框弹到哪）。
   */
  verifyWithHello(entryId: string, hwnd: Buffer | number, message: string): Promise<ViewAuthResult>
  /** 现在该用哪种方式验证；`undefined` = 两种都没有。 */
  authMethod(): ViewAuthMethod | undefined
  /** 剩余锁定毫秒（0 = 未锁定）。 */
  lockedForMs(): number
  /** 剩余尝试次数。 */
  remainingAttempts(): number
}

export function createViewGate(options: ViewGateOptions): ViewGateService {
  const log = options.log ?? ((message: string, error?: unknown) => console.warn(message, error))
  const now = options.now ?? (() => Date.now())
  const authFile = join(options.userDataDirectory, VIEW_AUTH_FILE)
  const lockFile = join(options.userDataDirectory, VIEW_LOCK_FILE)

  function readJson<T>(path: string): T | undefined {
    if (!existsSync(path)) return undefined
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T
    } catch (error) {
      // **不删、不改**：读失败只表示这次读不到。与保险库的"读路径零破坏"同一条纪律。
      log('[view-gate] 读取失败（不改动文件）', error)
      return undefined
    }
  }

  function writeAtomic(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.tmp-${process.pid}`
    writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temp, path)
    } catch (error) {
      try {
        unlinkSync(temp)
      } catch {
        /* 清理失败不影响主流程 */
      }
      throw error
    }
  }

  function readAuth(): ViewAuthFile | undefined {
    const file = readJson<ViewAuthFile>(authFile)
    if (!file || file.version !== 1) return undefined
    if (typeof file.salt !== 'string' || typeof file.hash !== 'string') return undefined
    return file
  }

  function readLock(): ViewLockFile {
    const file = readJson<ViewLockFile>(lockFile)
    if (!file || file.version !== 1 || typeof file.failCount !== 'number') {
      return { version: 1, failCount: 0, lockedUntil: null }
    }
    return file
  }

  function writeLock(failCount: number, lockedUntil: number | null): void {
    try {
      writeAtomic(lockFile, { version: 1, failCount, lockedUntil })
    } catch (error) {
      // 写不进去时**宁可继续锁着**（锁定判定用的是内存里的值），
      // 也不能因为 IO 失败就放行。
      log('[view-gate] 失败计数写入失败', error)
    }
  }

  function lockedForMs(): number {
    return isViewLocked(readLock().lockedUntil, now()).lockedForMs
  }

  function remainingAttempts(): number {
    const lock = readLock()
    if (isViewLocked(lock.lockedUntil, now()).locked) return 0
    return Math.max(0, MAX_VIEW_FAILURES - lock.failCount)
  }

  function isConfigured(): boolean {
    return readAuth() !== undefined
  }

  function setPassword(password: string): ViewPasswordProblem | 'ok' {
    const problem = validateViewPassword(password)
    if (problem) return problem
    const salt = randomBytes(SALT_BYTES)
    const hash = deriveKeySync(password, salt)
    writeAtomic(authFile, {
      version: 1,
      salt: salt.toString('base64'),
      hash: hash.toString('base64'),
      iterations: VIEW_PBKDF2_ITERATIONS,
      createdAt: now()
    })
    // 设置新密码后清空失败计数：否则用户改完密码还要等锁定结束
    writeLock(0, null)
    return 'ok'
  }

  function stageFor(entryId: string): ViewGateStage {
    const snapshot = options.vault.snapshot()
    const entryExists = options.vault.list().some((entry) => entry.id === entryId)
    return viewGateStage({
      vaultReady: snapshot.status === 'ok',
      entryExists,
      locked: isViewLocked(readLock().lockedUntil, now()).locked,
      configured: isConfigured(),
      helloAvailable: helloReady()
    })
  }

  async function verify(entryId: string, password: string): Promise<ViewAuthResult> {
    // **判定顺序固定**（见 `viewGateStage`）：先看能不能看，再谈验证。
    const stage = stageFor(entryId)
    trace('gate.verify', { id: entryId, stage })
    if (stage === 'vault-unavailable') return { ok: false, code: 'backend-unavailable' }
    if (stage === 'no-entry') return { ok: false, code: 'denied' }
    if (stage === 'locked') {
      return { ok: false, code: 'locked', lockedForMs: lockedForMs(), remainingAttempts: 0 }
    }
    if (stage === 'not-configured') return { ok: false, code: 'not-configured' }

    const auth = readAuth()
    if (!auth) return { ok: false, code: 'not-configured' }

    const matches = await pbkdf2Check(password, Buffer.from(auth.salt, 'base64'), Buffer.from(auth.hash, 'base64'))
    if (matches) {
      // 成功清零。**注意**：没有"会话豁免"——下一次查看还要再验一次。
      writeLock(0, null)
      return { ok: true, code: 'ok' }
    }

    const outcome = computeFailOutcome(readLock().failCount, now())
    writeLock(outcome.failCount, outcome.lockedUntil)
    if (outcome.lockedUntil) {
      return { ok: false, code: 'locked', lockedForMs: VIEW_LOCK_MS, remainingAttempts: 0 }
    }
    return { ok: false, code: 'denied', remainingAttempts: outcome.remainingAttempts }
  }

  function helloReady(): boolean {
    try {
      return options.helloAvailable?.() === true
    } catch {
      return false
    }
  }

  function authMethod(): ViewAuthMethod | undefined {
    return preferredAuthMethod({ helloAvailable: helloReady(), configured: isConfigured() })
  }

  /**
   * A 档验证：Windows Hello。
   *
   * **判定顺序与 C 档完全一致**（`viewGateStage`）——两套入口不能有两套顺序，
   * 否则"先弹验证框再发现没有这条密码"这种坑会在其中一条上重现。
   */
  async function verifyWithHello(
    entryId: string,
    hwnd: Buffer | number,
    message: string
  ): Promise<ViewAuthResult> {
    const stage = stageFor(entryId)
    trace('gate.verify-hello', { id: entryId, stage })
    if (stage === 'vault-unavailable') return { ok: false, code: 'backend-unavailable' }
    if (stage === 'no-entry') return { ok: false, code: 'denied' }
    if (stage === 'locked') {
      return { ok: false, code: 'locked', lockedForMs: lockedForMs(), remainingAttempts: 0 }
    }
    // 阶段判定允许"只有 Hello 没有查看密码"，但 Hello 缺失时不能走到这
    if (!helloReady() || !options.helloVerify) return { ok: false, code: 'backend-unavailable' }

    const outcome = await options.helloVerify(hwnd, message)
    const code = authCodeForHello(outcome.result)
    if (code === 'ok') {
      writeLock(0, null)
      return { ok: true, code: 'ok' }
    }
    /*
     * Hello 失败**不动**连续失败计数（见 `authCodeForHello` 的说明）：
     * `denied` 才计数，而 Hello 永远不产生 `denied`。
     */
    return { ok: false, code }
  }

  return {
    stageFor,
    isConfigured,
    setPassword,
    verify,
    verifyWithHello,
    authMethod,
    lockedForMs,
    remainingAttempts
  }
}

/* ------------------------------------------------------------------ *
 * PBKDF2
 * ------------------------------------------------------------------ */

/**
 * 同步版**只用于"设置密码"**：用户点了按钮，等 100ms 左右没关系。
 *
 * 验证一律走异步版（`pbkdf2Check`）——250k 次迭代同步跑会卡住主进程事件循环，
 * 那段时间里所有窗口的 IPC 都停摆。
 */
function deriveKeySync(password: string, salt: Buffer): Buffer {
  return pbkdf2Sync(password, salt, VIEW_PBKDF2_ITERATIONS, KEY_BYTES, 'sha256')
}

async function pbkdf2Check(password: string, salt: Buffer, expected: Buffer): Promise<boolean> {
  const derived = await new Promise<Buffer>((resolve, reject) => {
    pbkdf2(password, salt, VIEW_PBKDF2_ITERATIONS, KEY_BYTES, 'sha256', (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  }).catch(() => undefined)
  if (!derived) return false
  if (derived.length !== expected.length) return false
  // 定长比较：不要用 `===`，那会泄露"前缀匹配了多少字节"
  return timingSafeEqual(derived, expected)
}

export { countsAsFailure }
