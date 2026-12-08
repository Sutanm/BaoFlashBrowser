import type { WebContents } from 'electron'
import { trace } from './password-trace'
import { buildReadCredentialScript } from './password-fields-script'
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
/** 页面侧提交观察的通道名（与 `preload/page-submit.ts` 逐字一致）。 */
const SUBMIT_CHANNEL = 'password:submit-observed'

/** 页面侧「发现密码框」的通道（与 `preload/page-submit.ts` 逐字一致）。 */
const FORM_DETECTED_CHANNEL = 'password:form-detected'

/**
 * 同一次提交的多个信号合并窗口（毫秒）。
 *
 * 取 1 秒：真实用户不会在 1 秒内登录两次，而同一份提交的
 * `login-click` / `form-submit` / 内核信号都在几十毫秒内到达。
 */
const CANDIDATE_MERGE_MS = 1_000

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
  /**
   * 页面上出现了密码框（可能还不可见）。
   *
   * 调用方据此**立刻补填一次**：登录弹层是点击后才插入的，
   * 等导航后的时间阶梯根本等不到。
   */
  onFormDetected?(contents: WebContents): void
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
   * 上一次已上报候选的时刻（用于合并"同一次提交的多个信号"）。
   *
   * 为什么会重复：真实点击「登录」时，页面侧可能同时发 `login-click` 与
   * `form-submit`，内核也可能再补一个信号。它们描述的是**同一次提交**，
   * 用户不该看到提示闪两下（第二次会换新 id，把用户的第一次点击作废）。
   */
  lastEmitAt?: number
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
  /*
   * 哪些内核事件算"提交"。
   *
   * ⚠️ **`password-field-reset` / `text-field-cleared` 不再单独算提交**
   * （2026-12-07 用户实测：输入一个字符再退格，就弹"更新密码"）。
   *
   * 原因：这两个事件的语义是"字段被清空"，而**清空 ≠ 提交**。
   * 用户改主意、按退格、站点自己清空——都会产生它。把它们当提交，
   * 就会在用户还在打字时弹出保存提示。
   *
   * 它们仍然有用，但只作为**证据**（进入 `hadUserEdit`），不是触发条件。
   * 真正的提交信号来自页面侧（`submit` / 登录按钮点击 / `beforeunload`），
   * 见 `preload/page-submit.ts`；老项目也是这么分工的
   * （清空只是它 Strategy B 的兜底轮询，主信号是 submit/click）。
   *
   * `ajax-succeeded` 保留：XHR 完成确实是登录成功的一个可靠信号
   * （且它不会因为用户打字而产生）。
   */
  return event.kind === 'ajax-succeeded'
}

/**
 * 在**任意一个帧**里执行读取脚本，返回第一个有密码值的帧的结果。
 *
 * ## 为什么必须逐帧
 *
 * 2026-12-07 实测 4399：登录框在**跨站 iframe**（`ptlogin.4399.com`）里，
 * 主框架 `document.querySelector('input[type=password]')` 返回 `null`。
 * 而 `contents.executeJavaScript` **只在主框架**执行——所以快照永远读不到值，
 * 捕获链路在"取明文"这一步就断了（信号、会话都对，唯独读不到密码）。
 *
 * 这与 P1-c 填充踩过的是**同一个坑**：那边用 `framesInSubtree` + 逐帧
 * `executeJavaScript` 解决了，捕获侧当时没跟上。
 *
 * `WebFrameMain.executeJavaScript` 在该帧**自己的文档**里执行，
 * 因此不受同源策略限制——跨源子帧也能读。
 */
async function readFromAnyFrame<T>(contents: WebContents, script: string): Promise<T | undefined> {
  let frames: Electron.WebFrameMain[]
  try {
    frames = contents.mainFrame.framesInSubtree
  } catch {
    // 极早期或已销毁：退回主框架单次执行
    try {
      const single = (await contents.executeJavaScript(script)) as T
      return single ?? undefined
    } catch {
      return undefined
    }
  }

  for (const frame of frames) {
    try {
      const result = (await frame.executeJavaScript(script)) as T | null
      if (result) return result
    } catch {
      // 该帧还没就绪 / 已移除：跳过，不中断其它帧
    }
  }
  return undefined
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
    const value = await readFromAnyFrame<{ password: string; username: string }>(contents, buildReadCredentialScript())
    if (!value || typeof value.password !== 'string' || !value.password) {
      trace('snapshot.empty', { wc: contents.id })
      return
    }
    trace('snapshot.taken', {
      wc: contents.id,
      passLen: String(value.password).length,
      userLen: String(value.username ?? '').length,
      mutated: false
    })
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
  /**
   * 攒够了就交给上层。**两处调用**：内核提交信号、页面侧提交观察。
   *
   * 抽出来是为了让两条入口共用同一套判定（会话可捕获 → host 有效 → 取明文），
   * 不写两份——两份迟早会分叉。
   *
   * 明文取值顺序：**快照优先**（提交时 DOM 常已清空）→ 回退读 DOM。
   * 这正是老项目 `_rawPass` 存在的理由。
   */
  function emitCandidate(contents: WebContents, state: State): void {
    if (contents.isDestroyed()) return
    const traceConsole = process.env.BAO_AUTOFILL_TRACE === '1'
    if (!sessionIsCapturable(state.session)) {
      trace('emit.refused', {
        reason: 'session-not-capturable',
        wc: contents.id,
        pwFields: state.session.passwordFields.length,
        userFields: state.session.usernameFields.length,
        hadUserEdit: state.session.hadUserEdit,
        url: state.url
      })
      if (traceConsole) {
        console.info(
          `[autofill-trace] emit refused reason=session-not-capturable ` +
            `pwFields=${state.session.passwordFields.length} hadUserEdit=${state.session.hadUserEdit} ` +
            `url=${state.url.slice(0, 60)}`
        )
      }
      return
    }

    const host = hostOf(state.url)
    if (!host) {
      trace('emit.refused', { reason: 'no-host', wc: contents.id, url: state.url })
      if (traceConsole) console.info('[autofill-trace] emit refused reason=no-host url=' + state.url.slice(0, 60))
      return
    }

    /*
     * **合并同一次提交的多个信号**。
     *
     * 真实点击「登录」会同时产生 `login-click` + `form-submit`（外加内核可能补的
     * 信号），它们说的是同一件事。不去重的话：
     * - 上层会收到两条候选（日志里看得到两次）；
     * - 保存提示会被第二次替换、换新 id，用户的第一次点击就作废了。
     *
     * 窗口取 1 秒：真实用户不会在 1 秒内登录两次，而同一份提交的信号都在几十毫秒内。
     */
    const now = Date.now()
    if (state.lastEmitAt !== undefined && now - state.lastEmitAt < CANDIDATE_MERGE_MS) {
      trace('emit.merged', { wc: contents.id, sinceMs: now - state.lastEmitAt })
      return
    }
    state.lastEmitAt = now

    const candidate: CaptureCandidate = {
      host,
      url: state.url,
      title: state.title,
      passwordFieldIds: state.session.passwordFields,
      usernameFieldIds: state.session.usernameFields
    }

    const fromSnapshot = state.snapshot
    if (fromSnapshot && fromSnapshot.password) {
      trace('emit.candidate', {
        wc: contents.id, host, from: 'snapshot',
        passLen: fromSnapshot.password.length, userLen: fromSnapshot.username.length
      })
      options.onCandidate(contents, candidate, {
        username: fromSnapshot.username,
        password: fromSnapshot.password
      })
      state.snapshot = undefined
      return
    }

    // 脚本直接提交（DOM 还没清空）会走到这里。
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
  }

  /** 把一个 webContents 纳入捕获范围（页面视图创建时调用）。 */
  function attach(contents: WebContents): void {
    if (!contents || contents.isDestroyed()) return
    trace('attach', { wc: contents.id })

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
      if (!event) {
        trace('event.invalid', { wc: contents.id })
        return
      }
      trace('event.kernel', {
        wc: contents.id, kind: event.kind, fieldKind: event.fieldKind
      })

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

      if (process.env.BAO_AUTOFILL_TRACE === '1') {
        console.info(`[autofill-trace] kind=${event.kind} field=${event.fieldKind} id=${event.fieldId}`)
      }

      /*
       * 子帧事件参与会话状态（`hadUserEdit` 可能来自 iframe 里的输入），
       * 但**不单独触发上报**：候选的 host 归属必须以主框架 URL 为准，
       * 而字段快照只能取到一个帧（`readFromAnyFrame` 取第一个有值的）。
       *
       * 2026-12-07 用户实测：「7k7k 内嵌的登录无反应，只有最外层的有反应」。
       * 老项目在 2026-09-22 诊断里也记过同一现象（登录框在 iframe 里，
       * 主框架 `querySelector` 查不到）。我们的做法是：提交信号可以来自任意帧，
       * 但**上报时机**选在下一个主框架信号，或用页面侧提交信号（那个不区分帧）。
       */
      if (!event.isMainFrame) {
        trace('event.subframe', { wc: contents.id, kind: event.kind, fieldKind: event.fieldKind })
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
      emitCandidate(contents, state)
    })

    /**
     * 页面侧的提交观察（缺陷修复 2026-12-07）。
     *
     * 为什么需要它：真实点击「登录」时，内核只发 `user-gesture-observed` 与
     * `text-field-value-changed`，**没有提交信号**——我们把"提交"定义成了
     * `password-field-reset`（密码框被清空），而真实登录通常不清空。
     *
     * 页面侧只告诉我们"提交发生了"（**不带任何值**），明文仍由这里自己取。
     * 详见 `preload/page-submit.ts` 的文件头。
     */
    /**
     * 「页面上出现密码框」→ 交给调用方去补填（2026-12-08）。
     *
     * 为什么挪到这里：原先挂在 `browser-window.ts` 的 `createPageView` 里，
     * 但那条路径**从未触发过**（`fill.form-signal` 在真实日志里 0 条），
     * 于是填充只能等导航后的时间阶梯，而登录弹层是之后才打开的。
     *
     * 这里与 `autofill-event` 同一个 webContents 监听，路径更短、更容易验证。
     */
    contents.on('ipc-message', (_event, channel, ...args) => {
      if (channel === FORM_DETECTED_CHANNEL) {
        const payload = args[0] as { editing?: unknown; frameUrl?: unknown } | undefined
        trace('form.detected', {
          wc: contents.id,
          editing: payload?.editing === true,
          frameUrl: typeof payload?.frameUrl === 'string' ? payload.frameUrl : '',
          failed: typeof (payload as { failed?: unknown })?.failed === 'string'
            ? (payload as { failed: string }).failed
            : undefined,
          probe: typeof (payload as { probe?: unknown })?.probe === 'string'
            ? (payload as { probe: string }).probe
            : undefined,
          hasRoot: (payload as { hasRoot?: unknown })?.hasRoot === true
        })
        // 用户正在打字时不填（老项目 2026-11-10 真机的教训）
        if (payload?.editing !== true) options.onFormDetected?.(contents)
        return
      }
      if (channel !== SUBMIT_CHANNEL) return
      if (contents.isDestroyed()) return
      const payload = args[0] as { kind?: unknown } | undefined
      trace('event.page', {
        wc: contents.id,
        kind: typeof payload?.kind === 'string' ? payload.kind : 'invalid'
      })
      if (!payload || typeof payload.kind !== 'string') return
      if (process.env.BAO_AUTOFILL_TRACE === '1') {
        console.info(`[autofill-trace] page-submit kind=${payload.kind}`)
      }
      emitCandidate(contents, ensure())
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
