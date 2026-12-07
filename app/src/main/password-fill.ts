import type { WebContents } from 'electron'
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

/** 页面侧探针：读表单结构，不判断、不写入。 */
const PROBE_SCRIPT = `(() => {
${DEEP_QUERY_SOURCE}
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

/**
 * 生成写入指令。
 *
 * 只负责"把值写进去并让框架知道"；**不提交**、不点按钮、不派发 submit。
 * 这一点不可妥协：自动提交等于替用户做了不可撤销的事。
 */
function buildApplyScript(username: string | null, password: string): string {
  return `(() => {
${DEEP_QUERY_SOURCE}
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
}

/** 一个 frame 及其探测结果。 */
interface FrameHit {
  readonly frame: Electron.WebFrameMain
  readonly url: string
  readonly isMainFrame: boolean
  readonly probe: ProbeResult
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
      const probe = (await contents.executeJavaScript(PROBE_SCRIPT)) as ProbeResult
      if (probe && Array.isArray(probe.passwords)) {
        hits.push({ frame: contents.mainFrame, url: '', isMainFrame: true, probe })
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

    try {
      const probe = (await frame.executeJavaScript(PROBE_SCRIPT)) as ProbeResult
      if (!probe || !Array.isArray(probe.passwords)) continue
      // 只保留"有密码框"的 frame：绝大多数 frame 是广告/埋点，没必要记
      if (probe.passwords.length === 0) continue
      hits.push({ frame, url, isMainFrame, probe })
    } catch {
      // 该 frame 执行失败（跨进程帧还没就绪 / 已移除）：跳过，不中断其它 frame
    }
  }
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
  credential: FillCredential
): Promise<FillAttempt> {
  if (!contents || contents.isDestroyed()) return { outcome: 'stale', filledFields: 0 }

  const hits = await probeFrames(contents)
  if (hits.length === 0) return { outcome: 'no-form', filledFields: 0 }

  // 跨帧歧义：多个 frame 都有密码框 → 不自动填。
  // 多半是"主框架有登录框 + 嵌入了第三方登录组件"，用本站凭据填第三方组件
  // 既填不对、也把账号归属关系泄露出去了。交给用户手动选择（P2 的 UI）。
  // ⚠️ 这里用 `passwords.length`（**存在**密码框），不是"可用密码框数"。
  //
  // 踩过的坑（2026-12-06）：注册表单两个密码框都是 `autocomplete=new-password`，
  // 按可用性过滤后计数为 0，`chooseFillTarget` 就返回 undefined → 落到 `no-form`。
  // 而 `no-form` 是**可重试**的，上层会为一个明确的注册表单白等 30 秒。
  // 表单"该不该填"必须由后面的注册/多框判定回答，不能提前被计数吞掉。
  const frameProbes: FrameProbe[] = hits.map((hit) => ({
    url: hit.url,
    isMainFrame: hit.isMainFrame,
    usablePasswordCount: hit.probe.passwords.filter((f) => isUsableField(f)).length
  }))
  if (hasAmbiguousFormAcrossFrames(frameProbes.filter((f) => f.usablePasswordCount > 0))) {
    // 只排除"某帧一个可用框都没有"的情况；真正多帧有框才算歧义。
    // 注意：主框架一个 + 子帧一个 也属于歧义，按定义处理。
    const withForm = frameProbes.filter((f) => f.usablePasswordCount > 0)
    if (withForm.length > 1) return { outcome: 'unsupported-form', filledFields: 0 }
  }

  const targetFrame = chooseFillTarget(frameProbes)
  if (!targetFrame) return { outcome: 'no-form', filledFields: 0 }
  const hit =
    hits.find((h) => h.isMainFrame === targetFrame.isMainFrame && h.url === targetFrame.url) ?? hits[0]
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
  let usernameToWrite: string | null = credential.username
  if (usernameField) {
    const decision = decideUsernameFill(currentUsername, credential.username)
    if (decision === 'skip-other') return { outcome: 'user-input-present', filledFields: 0 }
    if (decision === 'skip-same') usernameToWrite = null
  }

  try {
    const result = (await hit.frame.executeJavaScript(
      buildApplyScript(usernameToWrite, credential.password)
    )) as { filled?: number; reason?: string } | undefined
    const filledFields = Number(result?.filled) || 0
    if (filledFields === 0) return { outcome: 'no-form', filledFields: 0 }
    return { outcome: 'filled', filledFields }
  } catch {
    return { outcome: 'stale', filledFields: 0 }
  }
}

export interface FillSchedulerOptions {
  /** 读当前站点该用哪份凭据；返回 undefined 表示没有。 */
  resolveCredential(contents: WebContents): FillCredential | undefined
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

    const attempt = await attemptFill(contents, credential)
    if (attempt.outcome === 'filled') {
      clearTimers(contents)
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
    clearTimers(contents)
    for (const delay of FILL_LADDER_MS) {
      addTimer(contents, () => void tryFill(contents), delay)
    }
  }

  function cancel(contents: WebContents | undefined): void {
    if (!contents) return
    clearTimers(contents)
  }

  function clear(): void {
    for (const set of timers.values()) for (const timer of set) clearTimeout(timer)
    timers.clear()
  }

  return { scheduleFill, tryFill, cancel, clear }
}

export type FillScheduler = ReturnType<typeof createFillScheduler>
