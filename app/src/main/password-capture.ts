import type { WebContents } from 'electron'
import { parseCredentialBody, parseCredentialParams } from '../shared/password-jsonp'
import {
  EMPTY_CAPTURE_SESSION,
  applyAutofillEvent,
  normalizeAutofillEvent,
  normalizeCaptureHost,
  sessionIsCapturable,
  type AutofillEvent,
  type CaptureSession
} from '../shared/password'

/**
 * 密码捕获服务（P 系列 P1-b）。
 *
 * 职责边界**刻意收窄**：只负责"从内核事件里攒出一次登录尝试"，并把结果交给
 * 调用方决定要不要提示。不做存储、不做 UI、不解密——那些是 P2/P3。
 *
 * ## 为什么这里不碰明文
 *
 * 内核的 `autofill-event` **不含任何输入值**（P1-a 的硬约束）。明文要在用户确认保存
 * 时才回渲染进程取。所以本模块只维护"哪些字段、哪次文档、有没有被用户编辑过"，
 * 一旦需要值就通过 `readCredentials` 回调向上要。
 *
 * 这与老项目的差别：老项目把明文放模块级全局 Map（TTL 5 分钟、上限 50）。这里
 * **内存里没有明文池**，代价是保存时要多一次往返，收益是常驻进程内存里没有密码。
 *
 * ## 为什么状态按 webContents 存
 *
 * 一次登录尝试是**文档级**的：换文档（导航）就该重来。用 `webContents.id` 做键，
 * 并在 `did-navigate` / 销毁时清掉——否则标签复用后会把上一页的会话带过来。
 */

/** 一次"等待用户决定"的候选捕获。 */
export interface CaptureCandidate {
  /** 站点 host（已归一化）。 */
  readonly host: string
  /** 文档 URL（用于给用户看"在哪个页面保存"）。 */
  readonly url: string
  /** 页面标题。 */
  readonly title: string
  /** 密码字段的 DOM node id 列表：确认时据此回读明文。 */
  readonly passwordFieldIds: readonly number[]
  readonly usernameFieldIds: readonly number[]
}

export interface CaptureServiceOptions {
  /**
   * 回渲染进程取用户名与密码。由调用方实现（要用内核回读通道），
   * 返回 `undefined` 表示"取不到"——此时按老项目口径**保守放弃**，不提示。
   */
  readCredentials(
    contents: WebContents,
    candidate: CaptureCandidate
  ): Promise<{ username: string; password: string } | undefined>
  /** 内核事件攒够了、且确认是一次登录 → 交给调用方去判断去重与提示。 */
  onCandidate(contents: WebContents, candidate: CaptureCandidate, credentials: { username: string; password: string }): void
}

interface State {
  session: CaptureSession
  /** 文档代际：每次主框架导航 +1，用于丢弃迟到的旧事件。 */
  documentId: number
  url: string
  title: string
  /**
   * 最近一次"用户编辑密码框"的快照。
   *
   * **为什么必须有它**：提交信号 `password-field-reset` 的语义就是"密码框被清空"，
   * 那一刻再读 DOM 只能读到空串。老项目用 `_rawPass` 解决同一件事。
   *
   * 生命周期：只活在主进程内存、随文档导航/会话重建清空、**不落盘**。
   * P2 有了保险库后会改成"渲染侧单次上行"，那时这层缓存可以退役。
   */
  snapshot?: Snapshot
}

interface Snapshot {
  readonly password: string
  readonly username: string
  readonly takenAt: number
}

const states = new Map<number, State>()

/** 从 webContents 读当前文档信息；读不到就返回空串（不抛）。 */
function documentInfo(contents: WebContents): { url: string; title: string } {
  try {
    return { url: contents.getURL() ?? '', title: contents.getTitle() ?? '' }
  } catch {
    return { url: '', title: '' }
  }
}

/** host 取自主框架 URL；内部页与非法 URL 一律不算。 */
function hostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const host = normalizeCaptureHost(parsed.hostname)
    return host || undefined
  } catch {
    return undefined
  }
}

/**
 * 处理一条内核事件。返回 `true` 表示"这次可能是一次登录提交"，
 * 调用方（本服务自己）会继续做候选判定。
 */
function handleEvent(contents: WebContents, state: State, event: AutofillEvent): boolean {
  // 跨站子帧里的密码框也登记（7k7k 这类站点把登录放在 iframe 里），
  // 但**只有主框架的 URL 能代表站点身份**——子帧的 origin 由内核保证与事件一致，
  // 这里不额外信任子帧上报的任何 URL（事件里本来也没有 URL）。
  state.session = applyAutofillEvent(state.session, event)

  // 提交信号：密码框被清空 / 文本框被清空 / XHR 完成。
  // 具体语义与"为什么 javascript-set-value 不算"见 shared/password.ts。
  return (
    event.kind === 'password-field-reset' ||
    event.kind === 'text-field-cleared' ||
    event.kind === 'ajax-succeeded'
  )
}

/**
 * 抓一次"当前页面上的用户名 + 密码"快照。
 *
 * 只在密码字段发生**值变化**时调用（见 attach 里的判断），因此调用频率与
 * "用户打字/脚本改值"同阶，不会在每次事件都执行脚本。
 *
 * 读不到（字段为空、执行失败、页面已销毁）就保持旧快照——旧快照可能是更早的
 * 有效输入，比空值更有用。
 */
async function captureSnapshot(contents: WebContents, state: State): Promise<void> {
  try {
    const value = await contents.executeJavaScript(
      `(() => {
        const el = document.querySelector('input[type="password"]')
        if (!el || el.disabled || el.readOnly) return null
        const form = el.form || document
        const user = form.querySelector('input[type="text"], input[type="email"], input[type="tel"]')
        return { password: String(el.value || ''), username: user ? String(user.value || '') : '' }
      })()`
    )
    if (!value || typeof value.password !== 'string' || !value.password) return
    state.snapshot = {
      password: value.password,
      username: typeof value.username === 'string' ? value.username : '',
      takenAt: Date.now()
    }
  } catch {
    /* 页面切换/销毁：保持旧快照 */
  }
}

export function createPasswordCaptureService(options: CaptureServiceOptions) {
  /** 把一个 webContents 纳入捕获范围（页面视图创建时调用）。 */
  function attach(contents: WebContents): void {
    if (!contents || contents.isDestroyed()) return

    const ensure = (): State => {
      const existing = states.get(contents.id)
      if (existing) return existing
      const info = documentInfo(contents)
      const fresh: State = {
        session: EMPTY_CAPTURE_SESSION(0),
        documentId: 0,
        url: info.url,
        title: info.title
      }
      states.set(contents.id, fresh)
      return fresh
    }

    contents.on('autofill-event', (raw: unknown) => {
      if (contents.isDestroyed()) return
      const event = normalizeAutofillEvent(raw)
      if (!event) return

      const state = ensure()
      const info = documentInfo(contents)

      // 值变化事件到达时先抓快照——必须在**清空之前**读到值。
      //
      // 实测约束（2026-12-06）：`text-field-value-changed` 在 CDP 注入的按键下
      // **不触发**（Blink 的 DidSetValueByUserEdit 要求真实 user activation），
      // 而 `javascript-set-value` 稳定触发。所以这里两者都抓，且不依赖
      // eventKind 判断——真正的门槛是"DOM 里此刻有没有非空密码值"，
      // 由 captureSnapshot 自己判断（空值不覆盖旧快照）。
      //
      // 注意：`password-field-reset` **不能**在这里抓（它到达时值已经清空）。
      if (event.fieldKind === 'password' && event.kind !== 'password-field-reset') {
        void captureSnapshot(contents, state)
      }

      const submitted = handleEvent(contents, state, event)

      // 文档变了（preload 拿不到导航事件，这里用 URL 变化做兜底）：
      // 换文档必须丢弃旧会话，否则会把上一页的字段 id 带进来。
      if (info.url !== state.url) {
        state.url = info.url
        state.title = info.title
        state.documentId += 1
        state.session = EMPTY_CAPTURE_SESSION(state.documentId)
        return
      }

      if (!submitted) return
      if (!sessionIsCapturable(state.session)) return

      const host = hostOf(state.url)
      if (!host) return

      const candidate: CaptureCandidate = {
        host,
        url: state.url,
        title: state.title,
        passwordFieldIds: state.session.passwordFields,
        usernameFieldIds: state.session.usernameFields
      }

      // ⚠️ 提交信号（尤其 password-field-reset）的定义就是"密码框**已经被清空**"，
      // 此刻再读 DOM 只能读到空串。所以明文必须在**值变化时**就快照——这正是老项目
      // `_rawPass` 存在的理由。
      //
      // P1-b 的取舍：快照放在**主进程内存**里、随会话清空，不进磁盘；且只在
      // "可捕获会话"里保留最近一次值。P2 有了保险库之后，这里会改成
      // "渲染侧单次上行"，那时才需要考虑跨进程的最小暴露面。
      // 优先用快照（提交时 DOM 通常已空）；没有快照才回 DOM 读一次。
      const fromSnapshot = state.snapshot
      if (fromSnapshot && fromSnapshot.password) {
        options.onCandidate(contents, candidate, {
          username: fromSnapshot.username,
          password: fromSnapshot.password
        })
        state.snapshot = undefined
        return
      }

      // 走回调回读（XHR 提交等 DOM 还没清空的形态会走到这里）。
      // 取不到就当没发生（保守），绝不让一次读失败影响页面。
      void options
        .readCredentials(contents, candidate)
        .then((credentials) => {
          if (!credentials) return
          if (contents.isDestroyed()) return
          options.onCandidate(contents, candidate, credentials)
        })
        .catch((error: unknown) => {
          console.warn('[password] 读取凭据失败，放弃本次捕获。', error)
        })
    })

    /**
     * 导航即作废。
     *
     * 为什么挂在主框架导航上而不是 `did-stop-loading`：登录后往往立刻导航走，
     * 等加载完再清会把"刚捕获到的会话"擦掉。
     */
    contents.on('did-navigate', () => {
      const state = states.get(contents.id)
      if (!state) return
      state.documentId += 1
      state.session = EMPTY_CAPTURE_SESSION(state.documentId)
      state.snapshot = undefined
      const info = documentInfo(contents)
      state.url = info.url
      state.title = info.title
    })

    contents.once('destroyed', () => {
      states.delete(contents.id)
    })
  }

  /** 移除某个 webContents 的捕获状态（标签关闭/引擎切换时调用）。 */
  function detach(contents: WebContents | undefined): void {
    if (!contents) return
    states.delete(contents.id)
  }

  /** 清空全部状态（窗口关闭时调用）。 */
  function clear(): void {
    states.clear()
  }

  /** 只读快照：给测试与诊断用，不暴露给渲染层。 */
  function snapshot(contents: WebContents): CaptureSession | undefined {
    return states.get(contents.id)?.session
  }

  return { attach, detach, clear, snapshot }
}

export type PasswordCaptureService = ReturnType<typeof createPasswordCaptureService>

/* ------------------------------------------------------------------ *
 * P1-d：JSONP / URL 形态登录的接收端
 * ------------------------------------------------------------------ */

/** 页面侧送来的候选（与 `preload/page-capture.ts` 的 `send()` 形状一致）。 */
export interface JsonpPayload {
  readonly url: string
  readonly pageUrl: string
  readonly source: string
}

/**
 * 处理一条页面侧上报。
 *
 * **校验顺序有意为之**（都是"不信任页面"的体现）：
 *   1. sender 必须是页面视图（`isPageView`）——外壳与内部页不参与捕获；
 *   2. 凭据用**主进程自己的解析器**重新解析，不信页面送来的任何字段；
 *   3. host 取**主框架 URL**，不用报文里的 `pageUrl`——
 *      跨站子帧可以伪造 `location.href`，但拿不到主框架的地址。
 *
 * 返回 `true` 表示确实解析出了一条候选（调用方据此决定要不要提示）。
 */
export function acceptJsonpCandidate(
  payload: unknown,
  mainFrameUrl: string,
  options: { onCandidate(host: string, credential: { username: string; password: string }): void }
): boolean {
  if (!payload || typeof payload !== 'object') return false
  const value = payload as Record<string, unknown>
  const url = typeof value.url === 'string' ? value.url : ''
  if (!url) return false

  // 权威解析在主进程
  const credential = parseCredentialParams(url) ?? parseCredentialBody(url)
  if (!credential) return false

  const host = hostOf(mainFrameUrl)
  if (!host) return false

  options.onCandidate(host, credential)
  return true
}
