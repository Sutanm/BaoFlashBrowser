import { ipcRenderer } from 'electron'

/**
 * 页面侧的**表单提交观察**（缺陷修复 2026-12-07）。
 *
 * ## 为什么必须有它
 *
 * 用户实测：「正常登录一个网站，没有保存密码的弹窗」。
 *
 * 诊断（`probe-capture-submit-forms.cjs`）证明：真实点击「登录」按钮时，
 * 内核只发出 `user-gesture-observed` 与 `text-field-value-changed`，
 * **没有任何提交信号**。
 *
 * 根因是我们把"提交"定义成了 `password-field-reset`（密码框被清空）。
 * 而**真实登录通常不清空密码框**——表单直接提交走了。那个信号只在
 * 「用户手动清空输入框」时才出现，也就是**只有我们的探针会那样做**。
 *
 * 老项目早在 2026-09-22 就遇到过同一个问题，它的解法是多路拦截
 * （见 `BaoFlashBrowser/docs/password-capture-diagnosis-2026-09-22.md`）：
 * `submit` 捕获、`beforeunload`、登录按钮点击、轮询清空、fetch/XHR、JSONP。
 *
 * ## 本模块的取舍：只上报"发生了提交"这个**事实**
 *
 * 老项目在页面里直接读 `input.value` 再把**明文**送回主进程。
 * 我们**不这么做**：
 *
 * - 页面侧只发一条 `{ kind: 'submitted' }`，**不带任何值**；
 * - 明文仍由主进程的既有通道取（快照或 DOM 回读）。
 *
 * 好处是明文路径**没有增加任何一条**——新增的只是一根"该去取密码了"的信号线。
 * 页面上被站点注入的脚本即使能伪造这条信号，也只能让主进程**多读一次 DOM**，
 * 拿不到任何它本来读不到的东西。
 *
 * ## 边界：只在有密码框的文档里装监听
 *
 * 没有密码框的页面（绝大多数）装上纯属浪费——一个页面几毫秒的监听开销乘以
 * 每帧一次就不划算了。所以先做一次廉价探测，有密码框才装。
 */

/** 与主进程约定的通道名。 */
const SUBMIT_CHANNEL = 'password:submit-observed'

/**
 * 这条消息的形状（页面 → 主进程）。
 *
 * **不含任何字段值。** 主进程收到后自己回读 DOM。
 */
interface SubmitObservation {
  readonly kind: 'form-submit' | 'login-click' | 'unload'
}

let installed = false

/**
 * 装监听。**幂等**：同一文档重复调用只装一次。
 *
 * 只在"这个文档里存在密码框"时才装（见文件头 §边界）。
 */
export function installSubmitObserver(): void {
  if (installed) return
  // 没有密码框就没有值得捕获的东西。用 `querySelector` 而不是 `querySelectorAll`：
  // 我们只关心"有没有"，不需要把所有框都找出来。
  if (!document.querySelector('input[type="password"]')) {
    // 单页应用可能稍后才把登录框插进来：给一次迟到的机会。
    // 只等一次、只等 3 秒，避免在普通页面上长期挂着 MutationObserver。
    waitForPasswordField()
    return
  }
  installed = true
  installListeners()
}

/** 页面加载后登录框可能才出现（弹层式登录），等一小段时间再装。 */
function waitForPasswordField(): void {
  const deadline = Date.now() + 3_000
  const timer = setInterval(() => {
    if (installed) {
      clearInterval(timer)
      return
    }
    if (document.querySelector('input[type="password"]')) {
      clearInterval(timer)
      installed = true
      installListeners()
      return
    }
    if (Date.now() > deadline) clearInterval(timer)
  }, 500)
  // 不让这个定时器把页面留活
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

function installListeners(): void {
  const emit = (kind: SubmitObservation['kind']): void => {
    try {
      ipcRenderer.send(SUBMIT_CHANNEL, { kind })
    } catch {
      /* 通道未注册（内部页/非页面视图）：静默 */
    }
  }

  /*
   * ① `submit` 捕获阶段。
   *
   * 用**捕获**（第三参 `true`）而不是冒泡：站点常在自己的 submit 处理里
   * `preventDefault` 或 `stopPropagation`，冒泡阶段可能收不到。
   */
  window.addEventListener(
    'submit',
    () => {
      // 只在"这次提交确实带着非空密码"时才发信号——空密码框的提交
      // （比如只搜了个索）不是登录，不该惊动主进程去读 DOM。
      if (hasNonEmptyPassword()) emit('form-submit')
    },
    true
  )

  /*
   * ② 登录按钮的点击。
   *
   * 覆盖"按钮根本没有 form、靠 JS 发请求"的站点（老项目的 Strategy G）。
   * 判据是**语义**而不是结构：按钮文字像"登录"，或者它在密码框附近。
   */
  window.addEventListener(
    'click',
    (event) => {
      const target = event.target as Element | null
      if (!target || !isLoginControl(target)) return
      if (!hasNonEmptyPassword()) return
      emit('login-click')
    },
    true
  )

  /*
   * ③ 页面即将卸载。
   *
   * 普通表单提交会离开当前页，`submit` 与 `beforeunload` 都会到达；
   * 但有些站点用 `form.submit()` 或整页跳转，只有 `beforeunload` 可靠。
   * 这里只是**多发一次**信号，主进程侧的重复候选由它自己幂等处理。
   */
  window.addEventListener('beforeunload', () => {
    if (hasNonEmptyPassword()) emit('unload')
  })
}

/** 当前文档里有没有非空的密码框。 */
function hasNonEmptyPassword(): boolean {
  for (const field of Array.from(document.querySelectorAll('input[type="password"]'))) {
    const input = field as HTMLInputElement
    if (input.disabled || input.readOnly) continue
    if (String(input.value ?? '').length > 0) return true
  }
  return false
}

/**
 * 这个元素像不像"登录控件"。
 *
 * 判据刻意宽松：**宁可多报一次**（主进程最多多读一次 DOM），
 * 也不要漏掉一次真实登录——漏掉的代价是用户以为功能坏了。
 * 但也不会乱报：必须有"登录语义"的文字，或位于密码框所在的表单里。
 */
function isLoginControl(target: Element): boolean {
  const tag = target.tagName
  const isButtonLike =
    tag === 'BUTTON' ||
    (tag === 'INPUT' && ['submit', 'button', 'image'].includes((target as HTMLInputElement).type)) ||
    target.getAttribute('role') === 'button'
  if (!isButtonLike) return false

  const text = (target.textContent ?? '').trim() || (target as HTMLInputElement).value || ''
  if (/登\s*录|登\s*入|login|sign\s*(in|on)|submit|确\s*定|进\s*入|go/i.test(text)) return true

  // 没有文字语义（图标按钮）：只要它在有密码框的表单里就认
  const form = target.closest('form')
  if (form && form.querySelector('input[type="password"]')) return true
  return false
}
