import type { WebContents } from 'electron'
import { randomBytes } from 'node:crypto'
import { trace } from './password-trace'
import {
  shouldProbeFrame,
  chooseFillTarget,
  hasAmbiguousFormAcrossFrames,
  DEEP_QUERY_SOURCE,
  type FrameProbe
} from '../shared/password-frame'
import {
  FILL_FOLLOW_UP_MS,
  FILL_LADDER_MS,
  canAutofill,
  decideUsernameFill,
  effectiveUsernameValue,
  hasMultipleUsablePasswords,
  isUsableField,
  looksLikeRegisterForm,
  rejectsAutocomplete,
  shouldRetryLater,
  type FieldSnapshot,
  type FillOutcome
} from '../shared/password-fill'

/**
 * 密码填充（P 系列 P1-c）。
 *
 * 分工与 P1-b 一致：**决策在主进程，DOM 操作在页面**。
 *
 * 页面侧只做两件不需要判断的事：
 *   1. `probe`：把表单结构读成快照交回来（不做任何"该不该填"的决定）；
 *   2. `apply`：按主进程给的指令写值。
 *
 * 这样"该不该填"全部落在能被单测覆盖的纯函数里，页面脚本里没有策略。
 *
 * ## 与老项目的关系
 *
 * 老项目把 `usable()` / `setNativeValue()` / `hintValue()` 全塞进一个 IIFE 字符串，
 * 决策和执行混在一起，只能靠真机回归。这里拆开：
 * - 决策（可用性、提示文字、注册表单、是否抢用户输入）→ `shared/password-fill.ts`，有单测；
 * - 执行（原生 setter + `_valueTracker` + 派发事件）→ 本文件的 `APPLY_SCRIPT`。
 *
 * **不可省略的执行细节**（React/Vue 受控组件必需）：
 * `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(...)`
 * 绕过实例属性；`_valueTracker.setValue(old)` 让 React 认为值确实变了；
 * 必须派发 `input` 与 `change`。
 */

/**
 * 目标文档的身份令牌（2026-12-08 审计 P1）。
 *
 * ## 为什么需要
 *
 * 探测是异步的：`probeFrames()` 拿到表单快照后，主进程还要挑凭据、解密，
 * 再对**同一个 frame** 执行写入。这段窗口里页面完全可能已经导航——
 * 于是明文会被写进一个**没有经过探测**的新文档。
 *
 * ## 绑定方式
 *
 * 探测脚本在这个文档上定义一个随机命名的全局（名字与值都由主进程随机生成，
 * 页面无法预先占位）；写入脚本第一件事就是复核它。文档一旦换掉，令牌随文档消失，
 * 写入放弃。`origin` 再复核一层：即使令牌被复制到别处，来源也必须与探测时一致。
 */
interface DocumentIdentity {
  readonly tokenName: string
  readonly tokenValue: string
  /** 探测时该文档的 `location.origin`（写入侧原样比对）。 */
  readonly origin: string
}

function newDocumentIdentity(origin: string): DocumentIdentity {
  return {
    tokenName: `__baoFillDocument_${randomBytes(16).toString('hex')}`,
    tokenValue: randomBytes(16).toString('hex'),
    origin
  }
}

/** 文档标准 origin（`location.origin` 的同一形态）；取不到返回空串。 */
function documentOriginOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/**
 * 页面侧探针：读表单结构，不判断、不写入。
 *
 * 另外把本次探测的**文档身份令牌**写进当前文档，供写入前的复核使用。
 */
function buildProbeScript(identity: DocumentIdentity): string {
  return `(() => {
${DEEP_QUERY_SOURCE}
  try {
    Object.defineProperty(window, ${JSON.stringify(identity.tokenName)}, {
      value: ${JSON.stringify(identity.tokenValue)},
      configurable: false,
      writable: false,
      enumerable: false
    })
  } catch (e) {
    // 页面已经占用了这个随机名字（或全局不可定义）：这次探测不可信，放弃。
    return { documentTokenRejected: true }
  }
  function snap(el) {
    var s = window.getComputedStyle(el)
    var r = el.getBoundingClientRect()
    return {
      type: String(el.type || '').toLowerCase(),
      disabled: !!el.disabled,
      readOnly: !!el.readOnly,
      display: s.display,
      visibility: s.visibility,
      opacity: s.opacity,
      width: r.width,
      height: r.height,
      autocomplete: String(el.getAttribute('autocomplete') || '').toLowerCase(),
      // 提示文字判定需要这三项；值本身不读——主进程只拿它判"是否提示文字"
      value: String(el.value || ''),
      placeholder: String(el.getAttribute('placeholder') || ''),
      ariaLabel: String(el.getAttribute('aria-label') || ''),
      attributeValue: String(el.getAttribute('value') || '')
    }
  }
  var passwords = deepQueryAll('input[type="password"]')
  var scope = passwords.length && passwords[0].form ? passwords[0].form : document
  // 账号框也在同一"根"里找：Shadow DOM 场景下 form 可能为 null，
  // 退化成整文档深度查询即可（候选集只用于判定，不写值）
  var candidates = passwords.length && passwords[0].form
    ? Array.prototype.slice.call(
        scope.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"], input[type="search"]'))
    : deepQueryAll('input[type="text"], input[type="email"], input[type="tel"], input[type="search"]')
  // 注册语义只看"所在作用域的名字/action/按钮文案"——不读任何用户输入
  var formText = ''
  if (scope !== document) {
    formText = [scope.id || '', scope.className || '', scope.getAttribute('name') || '',
      scope.getAttribute('action') || ''].join(' ')
    var submit = scope.querySelector('button[type="submit"], input[type="submit"]')
    if (submit) formText += ' ' + String(submit.textContent || submit.value || '')
  }
  return {
    passwords: passwords.map(snap),
    usernames: candidates.map(snap),
    formText: formText,
    // 写入前复核目标文档：origin 与令牌都必须与探测时一致。
    documentOrigin: String(location.origin),
    // 哪个账号框与第一个密码框同作用域：按 DOM 顺序取密码框之前的最后一个候选
    usernameIndex: (() => {
      if (!candidates.length) return -1
      var pw = passwords[0]
      if (!pw) return -1
      var before = candidates.filter(function (c) {
        return pw.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_PRECEDING
      })
      return before.length ? candidates.indexOf(before[before.length - 1]) : candidates.length - 1
    })()
  }
})()`
}

/**
 * 生成写入指令。
 *
 * 只负责"把值写进去并让框架知道"；**不提交**、不点按钮、不派发 submit。
 * 这一点不可妥协：自动提交等于替用户做了不可撤销的事。
 *
 * 第一件事是复核 `identity`：令牌不在（文档已换）或 origin 变了，
 * 立即返回 `stale`，一个值都不写。
 */
function buildApplyScript(
  username: string | null,
  password: string,
  identity: DocumentIdentity
): string {
  return `(() => {
${DEEP_QUERY_SOURCE}
  if (window[${JSON.stringify(identity.tokenName)}] !== ${JSON.stringify(identity.tokenValue)}) {
    return { filled: 0, reason: 'stale' }
  }
  if (String(location.origin) !== ${JSON.stringify(identity.origin)}) {
    return { filled: 0, reason: 'stale' }
  }
  function usable(input) {
    if (input.disabled || input.readOnly || input.type === 'hidden') return false
    var s = window.getComputedStyle(input)
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false
    var r = input.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  // 原生 setter + _valueTracker 回滚 + 派发 input/change：
  // React/Vue 的受控组件只认这条路径，直接赋值会被框架的 value 追踪器忽略。
  function setNativeValue(input, value) {
    var oldValue = input.value
    var descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    if (descriptor && descriptor.set) descriptor.set.call(input, value)
    else input.value = value
    var tracker = input._valueTracker
    if (tracker) tracker.setValue(oldValue)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  var pw = null
  var inputs = deepQueryAll('input[type="password"]')
  for (var i = 0; i < inputs.length; i += 1) {
    if (usable(inputs[i]) && !inputs[i].value) { pw = inputs[i]; break }
  }
  if (!pw) return { filled: 0, reason: 'no-form' }

  var scope = pw.form || pw.closest('[class*="login" i], [id*="login" i]') || document
  var userInput = null
  var userFields = pw.form
    ? Array.prototype.slice.call(
        scope.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"], input[type="search"]'))
    : deepQueryAll('input[type="text"], input[type="email"], input[type="tel"], input[type="search"]')
  if (${JSON.stringify(username)} !== null) {
    for (var j = 0; j < userFields.length; j += 1) {
      if (usable(userFields[j])) { userInput = userFields[j]; break }
    }
  }
  var filled = 0
  if (userInput && ${JSON.stringify(username)} !== null) {
    setNativeValue(userInput, ${JSON.stringify(username)})
    filled += 1
  }
  setNativeValue(pw, ${JSON.stringify(password)})
  filled += 1
  // 绝不提交：不调用 form.submit()、不点按钮、不派发 submit 事件
  return { filled: filled }
})()`
}

export interface FillCredential {
  readonly username: string
  readonly password: string
}

export interface FillAttempt {
  readonly outcome: FillOutcome
  /** 实际写入的字段数（`filled` 时 > 0）。 */
  readonly filledFields: number
}

interface ProbeResult {
  passwords: (FieldSnapshot & { value: string; placeholder: string; ariaLabel: string; attributeValue: string })[]
  usernames: (FieldSnapshot & { value: string; placeholder: string; ariaLabel: string; attributeValue: string })[]
  formText: string
  usernameIndex: number
  /** 该文档的 `location.origin`；写入前用来复核目标身份。 */
  documentOrigin: string
  /** 令牌没能写进文档（被占用/不可定义）：这次探测不可信。 */
  documentTokenRejected?: boolean
}

/** 一个 frame 及其探测结果、绑定的文档身份。 */
interface FrameHit {
  readonly frame: Electron.WebFrameMain
  readonly url: string
  readonly isMainFrame: boolean
  readonly probe: ProbeResult
  readonly document: DocumentIdentity
}

/**
 * 逐个 frame 探测（含跨源子帧）。
 *
 * **为什么必须逐 frame**：`webContents.executeJavaScript` 只在主框架跑；
 * 跨站 iframe（7k7k 玩法页那种 `web.7k7k.com` 层）里的登录框根本看不到。
 * `WebFrameMain.executeJavaScript` 在**该 frame 自己的文档**里执行，
 * 因此不受同源策略限制——这是 P1-c 补漏 iframe 的关键。
 *
 * 单个 frame 失败（已 detach / 执行异常）不影响其它 frame。
 */
async function probeFrames(contents: WebContents): Promise<FrameHit[]> {
  const hits: FrameHit[] = []
  let frames: Electron.WebFrameMain[]
  try {
    frames = contents.mainFrame.framesInSubtree
  } catch {
    // 没有 mainFrame（极早期或已销毁）→ 退回主框架单次执行
    try {
      const url = contents.getURL()
      const identity = newDocumentIdentity(documentOriginOf(url))
      const probe = (await contents.executeJavaScript(buildProbeScript(identity))) as ProbeResult
      if (probe && Array.isArray(probe.passwords) && !probe.documentTokenRejected &&
          probe.documentOrigin === identity.origin) {
        hits.push({ frame: contents.mainFrame, url, isMainFrame: true, probe, document: identity })
      }
    } catch { /* 页面走了 */ }
    return hits
  }

  // ⚠️ 主框架判定用**对象身份**，不要用 `frameTreeNodeId`——
  // Electron 45 的 `WebFrameMain` **没有这个属性**（2026-12-06 实测：
  // 两边都是 undefined，`undefined === undefined` 恒真，于是每个帧都被当成主框架）。
  let mainFrame: Electron.WebFrameMain | undefined
  try { mainFrame = contents.mainFrame } catch { mainFrame = undefined }

  for (const frame of frames) {
    let url = ''
    let isMainFrame = false
    try {
      url = frame.url
      isMainFrame = frame === mainFrame
    } catch {
      // frame 已 detach：读属性会抛
      continue
    }
    if (!shouldProbeFrame({ url, isMainFrame })) continue

    const identity = newDocumentIdentity(documentOriginOf(url))
    try {
      const probe = (await frame.executeJavaScript(buildProbeScript(identity))) as ProbeResult
      if (!probe || !Array.isArray(probe.passwords)) continue
      // 令牌写不进去 → 这次探测不能绑定到任何文档，宁可放弃。
      if (probe.documentTokenRejected) continue
      // 探测期间发生了导航：结果属于另一个文档，凭据不能绑到它上面。
      let urlAfter = ''
      try { urlAfter = frame.url } catch { continue }
      if (urlAfter !== url) continue
      if (probe.documentOrigin !== identity.origin) continue
      // 只保留"有密码框"的 frame：绝大多数 frame 是广告/埋点，没必要记
      if (probe.passwords.length === 0) continue
      hits.push({ frame, url, isMainFrame, probe, document: identity })
    } catch {
      // 该 frame 执行失败（跨进程帧还没就绪 / 已移除）：跳过，不中断其它 frame
    }
  }
  trace('fill.probe', {
    wc: contents.id,
    total: frames.length,
    hits: hits.length,
    urls: hits.map((hit) => `${hit.isMainFrame ? 'M' : 'S'}:${(hit.url || '').slice(-24)}:${hit.probe.passwords.length}`).join('|')
  })
  return hits
}

/**
 * 尝试填一次。
 *
 * **单次尝试**：不做重试、不做定时。重试策略在 `scheduleFill` 里，
 * 这样"填一次"这件事可以被单独调用（用户手动点击也能用）。
 */
export async function attemptFill(
  contents: WebContents,
  primaryCredential: FillCredential,
  /**
   * 按**帧自己的 URL** 解析凭据（老项目的做法）。
   *
   * 不传时退化成"所有帧都用 `credential`"——给单帧场景与测试用。
   */
  resolveForFrame?: (frameUrl: string) => FillCredential | undefined
): Promise<FillAttempt> {
  if (!contents || contents.isDestroyed()) return { outcome: 'stale', filledFields: 0 }

  const hits = await probeFrames(contents)
  if (hits.length === 0) return { outcome: 'no-form', filledFields: 0 }

  /*
   * 按**每个帧自己的 URL** 挑目标，而不是"主框架一个凭据套所有帧"。
   *
   * ## 这里推翻了我自己 2026-12-06 的设计
   *
   * 原来的做法是：主框架 URL 取一份凭据 → 探测所有帧 → 找"唯一有框的帧" → 填。
   * 一旦多个帧都有框，就判 `unsupported-form` 不填（我当时担心"用本站凭据
   * 填第三方登录组件会泄露账号归属"）。
   *
   * 2026-12-08 真实日志推翻了它：4399 是「主框架埋了一个隐藏登录框 +
   * `ptlogin.4399.com` iframe 里是**同一个站的**真登录框」。我的歧义判定
   * 直接把这种最常见的形态判成"不填"，29 次 `no-form` 全是它。
   *
   * 老项目的做法更简单也更对：**每个 frame 用自己的 `location.href` 去取凭据**，
   * 取到就填、取不到就跳过（`fillPasswordsInWebContents` 里的
   * `resolveCredential(frameUrl)`）。这样：
   * - 第三方登录组件（`accounts.google.com` 之类）自然取不到本站凭据 → 不填；
   * - 同一站点的多个 frame 各自取到同一份凭据 → 填哪个都对。
   *
   * 归属安全由 `pickCredentialFor()` 的**完整来源**匹配保证（scheme + host + 端口；
   * 同一站点的父/子域可互相取，兄弟子域不互通），不需要"歧义即不填"。
   *
   * 写入前还会用 `hit.document` 复核目标文档身份：探测到写入之间若发生导航，
   * 令牌随文档消失 → 本次填充放弃（2026-12-08 审计 P1）。
   */
  const candidates = hits
    .map((frameHit) => {
      const credential = resolveForFrame ? resolveForFrame(frameHit.url) : primaryCredential
      trace('fill.candidate-frame', {
        wc: contents.id,
        isMain: frameHit.isMainFrame,
        url: frameHit.url,
        hasCredential: Boolean(credential),
        passwords: frameHit.probe.passwords.length
      })
      if (!credential) return undefined
      const usable = frameHit.probe.passwords.filter((field) => isUsableField(field)).length
      if (usable === 0) return undefined
      return { frameHit, credential, usable }
    })
    .filter((item): item is { frameHit: (typeof hits)[number]; credential: FillCredential; usable: number } => Boolean(item))

  if (candidates.length === 0) return { outcome: 'no-form', filledFields: 0 }

  // 多个帧都取到了凭据：优先主框架（那是用户眼前的页面），否则取第一个
  const chosen = candidates.find((item) => item.frameHit.isMainFrame) ?? candidates[0]
  const hit = chosen.frameHit
  const frameCredential = chosen.credential
  const probe = hit.probe
  if (!probe || !Array.isArray(probe.passwords)) return { outcome: 'stale', filledFields: 0 }

  // 判定顺序有意为之：**先认表单类型，再看可用性**。
  // 反例（2026-12-06 实测）：注册表单两个密码框都带 `autocomplete=new-password`，
  // 若先按可用性过滤，它们会被整体排除、落到 `no-form`，把一个"不该填的注册表单"
  // 误报成"还没显示出来的登录表单"——上层会因此安排重试，白等 30 秒。
  if (probe.passwords.length === 0) return { outcome: 'no-form', filledFields: 0 }
  if (looksLikeRegisterForm(probe.formText)) return { outcome: 'unsupported-form', filledFields: 0 }
  // 只有**多于一个可用**密码框才算真多框表单；隐藏的框不参与（那是"还没显示出来"）
  if (hasMultipleUsablePasswords(probe.passwords)) return { outcome: 'unsupported-form', filledFields: 0 }

  // 1) 有没有"此刻能填"的密码框（含 autocomplete 语义）
  const usablePasswords = probe.passwords.filter(
    (field) => isUsableField(field) && !rejectsAutocomplete(field.autocomplete)
  )
  if (usablePasswords.length === 0) return { outcome: 'no-form', filledFields: 0 }

  // 3) 反抢用户输入：此刻表单里有没有用户内容
  const passwordField = usablePasswords[0]
  const usernameField = probe.usernameIndex >= 0 ? probe.usernames[probe.usernameIndex] : undefined
  const currentUsername = usernameField
    ? effectiveUsernameValue({
        value: usernameField.value,
        placeholder: usernameField.placeholder,
        ariaLabel: usernameField.ariaLabel,
        attributeValue: usernameField.attributeValue
      })
    : ''

  if (!canAutofill({ passwordValue: passwordField.value, usernameValue: currentUsername })) {
    return { outcome: 'user-input-present', filledFields: 0 }
  }

  // 4) 账号框是别的账号时不覆盖（`skip-other` 时连密码也不填——
  //    给 A 的密码配 B 的账号会直接登录失败，比不填更糟）
  let usernameToWrite: string | null = frameCredential.username
  if (usernameField) {
    const decision = decideUsernameFill(currentUsername, frameCredential.username)
    if (decision === 'skip-other') return { outcome: 'user-input-present', filledFields: 0 }
    if (decision === 'skip-same') usernameToWrite = null
  }

  try {
    // 探测与写入之间隔着一次异步 IPC 往返：先确认整个 WebContents 还在，
    // 再由写入脚本复核**目标文档**的令牌与 origin（见 buildApplyScript）。
    if (!contents || contents.isDestroyed()) return { outcome: 'stale', filledFields: 0 }
    const result = (await hit.frame.executeJavaScript(
      buildApplyScript(usernameToWrite, frameCredential.password, hit.document)
    )) as { filled?: number; reason?: string } | undefined
    if (result?.reason === 'stale') {
      trace('fill.stale-document', { wc: contents.id, url: hit.url })
      return { outcome: 'stale', filledFields: 0 }
    }
    const filledFields = Number(result?.filled) || 0
    if (filledFields === 0) return { outcome: 'no-form', filledFields: 0 }
    return { outcome: 'filled', filledFields }
  } catch {
    return { outcome: 'stale', filledFields: 0 }
  }
}

export interface FillSchedulerOptions {
  /** 读当前页面该用哪份凭据（主框架 URL）；返回 undefined 表示没有。 */
  resolveCredential(contents: WebContents): FillCredential | undefined
  /**
   * 按**某个帧自己的 URL** 取凭据（可选）。
   *
   * 不提供时退化为 `resolveCredential(contents)`——那样 4399 这类
   * 「主框架 + ptlogin iframe」的形态会取不到（host 不匹配）。
   */
  resolveCredentialForFrame?(contents: WebContents, frameUrl: string): FillCredential | undefined
  /** 填成功时的通知（UI 用）。 */
  onFilled?(contents: WebContents, attempt: FillAttempt): void
}

/**
 * 调度器：按阶梯重试，并在"找不到表单"后做两次短补偿。
 *
 * 生命周期与 webContents 绑定：导航/销毁时取消全部待执行任务，
 * 否则会把旧页面的填充打到新页面上。
 */
export function createFillScheduler(options: FillSchedulerOptions) {
  const timers = new Map<number, Set<ReturnType<typeof setTimeout>>>()

  /**
   * 填成功后的**抑制窗口**（每个 webContents 一个到期时刻）。
   *
   * 为什么需要：我们自己的填充会改 DOM，而页面侧的 MutationObserver 会因此
   * 再发一次 `form-detected`，于是 `fillOnFormDetected()` 又排一轮阶梯 →
   * 第二次探测看到"密码框已有值" → `user-input-present`/`no-form`，
   * 并且可能把刚填好的值当成"用户输入"而放弃，表现为"填了一下又没了"。
   *
   * 2026-12-08 实测 4399：`fill.filled fields=1` 之后紧跟一次 `no-form`。
   *
   * 老项目靠"填成功就清掉所有定时器"达到同样效果；我们的信号是外部推来的，
   * 光清定时器不够——得让**后续信号**也安静一段时间。
   */
  const filledUntil = new Map<number, number>()

  /** 填成功后的静默期：这段时间内忽略"表单出现"信号。 */
  const FILLED_QUIET_MS = 3_000

  function clearTimers(contents: WebContents): void {
    const set = timers.get(contents.id)
    if (!set) return
    for (const timer of set) clearTimeout(timer)
    timers.delete(contents.id)
  }

  function addTimer(contents: WebContents, fn: () => void, delay: number): void {
    let set = timers.get(contents.id)
    if (!set) {
      set = new Set()
      timers.set(contents.id, set)
    }
    const timer = setTimeout(() => {
      set?.delete(timer)
      if (contents.isDestroyed()) return
      fn()
    }, delay)
    timer.unref?.()
    set.add(timer)
  }

  /** 单次尝试 + 补偿。 */
  async function tryFill(contents: WebContents, followUp = 0): Promise<void> {
    if (contents.isDestroyed()) return
    const credential = options.resolveCredential(contents)
    if (!credential) return
    trace('fill.attempt', { wc: contents.id })

    const attempt = await attemptFill(contents, credential, (frameUrl) =>
      options.resolveCredentialForFrame
        ? options.resolveCredentialForFrame(contents, frameUrl)
        : credential)
    trace('fill.result', { wc: contents.id, outcome: attempt.outcome, fields: attempt.filledFields })
    if (attempt.outcome === 'filled') {
      clearTimers(contents)
      // 抑制后续信号（我们自己的填充会触发 MutationObserver）
      filledUntil.set(contents.id, Date.now() + FILLED_QUIET_MS)
      options.onFilled?.(contents, attempt)
      return
    }

    // 只有"没有可填表单"才值得补两次；`user-input-present` 重试会变成跟用户抢输入
    if (!shouldRetryLater(attempt.outcome)) return
    if (followUp >= FILL_FOLLOW_UP_MS.length) return
    addTimer(
      contents,
      () => void tryFill(contents, followUp + 1),
      FILL_FOLLOW_UP_MS[followUp] as number
    )
  }

  /** 页面就绪后安排阶梯。重复调用会取消上一轮（同一页面只留一套阶梯）。 */
  function scheduleFill(contents: WebContents): void {
    if (!contents || contents.isDestroyed()) return
    trace('fill.schedule', { wc: contents.id, ladder: FILL_LADDER_MS.length })
    // 导航是"新的一页"：解除抑制，否则新页面填不上
    filledUntil.delete(contents.id)
    clearTimers(contents)
    for (const delay of FILL_LADDER_MS) addTimer(contents, () => void tryFill(contents), delay)
  }

  /**
   * 页面上**出现了密码框**：立刻试一次，并重新武装一轮阶梯。
   *
   * ## 为什么需要它（2026-12-07 用户实测）
   *
   * 「保存密码后，再次点开弹窗，自动填充无效」。
   *
   * 根因：`scheduleFill()` 只在**文档导航**后调用，而 4399 / 7k7k 的登录框是
   * 点击后才由脚本插入的——那时阶梯早跑完了（最长 30 秒），之后再无机会。
   *
   * 老项目 2026-11-10 真机也踩过同一件事（"清空表单后要等 3 秒才填"），
   * 解法就是 `notifyPasswordFormDetected()`：页面发现密码框 → 通知主进程重新武装。
   *
   * 这里**立刻**试一次（用户刚点开弹层，越早填越好），再排一轮阶梯兜底
   * （框刚插入时常常还不可见，早试会 `no-form`）。
   */
  function fillOnFormDetected(contents: WebContents): void {
    trace('fill.on-form-detected-enter', { wc: contents?.id ?? -1 })
    if (!contents || contents.isDestroyed()) return
    // 刚填过：这段时间的信号大概率是我们自己改 DOM 引起的，忽略
    const quiet = filledUntil.get(contents.id)
    if (quiet !== undefined && quiet > Date.now()) {
      trace('fill.skip-quiet', { wc: contents.id, remainMs: quiet - Date.now() })
      return
    }
    filledUntil.delete(contents.id)
    trace('fill.on-form-detected', { wc: contents.id })
    void tryFill(contents)
    // 只补一小段阶梯：完整 30 秒那套是给整页导航用的，这里只需要覆盖
    // "插入 → 可见"的几百毫秒。
    clearTimers(contents)
    for (const delay of FILL_FOLLOW_UP_MS) addTimer(contents, () => void tryFill(contents), delay)
    addTimer(contents, () => void tryFill(contents), 1_200)
  }

  function cancel(contents: WebContents | undefined): void {
    if (!contents) return
    clearTimers(contents)
  }

  function clear(): void {
    for (const set of timers.values()) for (const timer of set) clearTimeout(timer)
    timers.clear()
  }

  return { scheduleFill, fillOnFormDetected, tryFill, cancel, clear }
}

export type FillScheduler = ReturnType<typeof createFillScheduler>
