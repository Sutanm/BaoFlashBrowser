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
 * ## 边界：**无条件装**（这里我改过主意）
 *
 * 第一版只在"文档里已有密码框"时装，还给了一个 3 秒的迟到窗口。
 * 2026-12-07 实测 4399 直接推翻了它：
 *
 * 4399 的登录框是**点击后由脚本插入的跨站 iframe**（`ptlogin.4399.com`），
 * 而且默认是「手机号登录」，要用户再切到「账号登录」标签，密码框才出现。
 * 从打开弹层到真正输入密码，**远超 3 秒**——那个窗口永远等不到。
 *
 * 而这个前置判断本来是想省开销，实际上省错了地方：三个监听器
 * （submit / click / beforeunload）都是被动回调，没人操作时零成本；
 * 真正拦截误报的是 `hasNonEmptyPassword()`，它每次都会实查 DOM。
 *
 * 所以现在**无条件装**。少一个判断，少一整类"字段出现得太晚"的 bug。
 */

/** 与主进程约定的通道名。 */
const SUBMIT_CHANNEL = 'password:submit-observed'

/**
 * 「页面上出现密码框了」的信号通道。
 *
 * 老项目在 2026-11-10 真机测出过：清空表单后要等 3 秒才填，
 * 因为填充只按时间阶梯重试。它们的解法是 `notifyPasswordFormDetected()`——
 * 页面**发现密码框时**通知主进程重新武装一轮阶梯。
 *
 * 我们此前完全没有这条通道，于是「点开登录弹层 → 密码框后插」永远填不上：
 * 阶梯在导航后 30 秒内就跑完了，而弹层是点击后才创建的。
 */
const FORM_CHANNEL = 'password:form-detected'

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
  installed = true
  installListeners()
}

function installListeners(): void {
  /**
   * 报一次提交信号。
   *
   * `frameUrl` 是**本帧自己的地址**——排查"深层内嵌登录不响应"时，
   * 关键是看信号到底来自哪一层。
   *
   * 注意：preload 在 `nodeIntegrationInSubFrames: true` 下会进每个子帧，
   * 所以这个模块在 iframe 里**也会执行**。带帧地址才能区分。
   */
  const emit = (kind: SubmitObservation['kind']): void => {
    try {
      ipcRenderer.send(SUBMIT_CHANNEL, {
        kind,
        frameUrl: String(location.href || '').slice(0, 160)
      })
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
   *
   * ## 这里修过一个误报（2026-12-07 用户实测："我没点登录它就弹气泡"）
   *
   * 第一版的判据只有两条：「点了像登录的控件」+「页面上有非空密码框」。
   * 但站点常把登录框**预先渲染并隐藏**，或者浏览器自动填充后密码框本来就不空——
   * 于是点击页面上任何"登录"字样的链接都会误报（4399 顶栏就有好几个）。
   *
   * 现在加第三条：**点的控件必须与密码框处在同一个容器里**
   * （同一个 form，或最近的共同祖先足够小）。跨容器的一律不算。
   */
  window.addEventListener(
    'click',
    (event) => {
      const target = event.target as Element | null
      if (!target || !isLoginControl(target)) return
      if (!hasNonEmptyPassword()) return
      if (!sharesContainerWithPassword(target)) return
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

  /*
   * ④ 密码框出现时通知主进程。
   *
   * 4399 / 7k7k 这类站点的登录框是**点击后才由脚本插入**的（有时还在跨站 iframe 里）。
   * 填充若只按导航后的时间阶梯重试，等用户点开弹层时阶梯早跑完了（30 秒上限），
   * 于是"保存了密码但再次打开弹窗不会填"。
   *
   * 这里只报"出现了"，**不带任何值**——主进程自己去读。
   */
  watchForPasswordFields()
}

/**
 * 观察密码框的出现。**幂等**（同一文档只装一次）。
 *
 * 用 `MutationObserver` 而不是轮询：插入是离散事件，观察者比 500ms 轮询更及时、
 * 也更省电。老项目的轮询是给它那套 CDP 注入兜底的，我们有更好的工具就用更好的。
 */
let watching = false
function watchForPasswordFields(): void {
  /*
   * 自证：观察器装上了。
   *
   * 这条不是调试残留——它让「某个帧到底有没有装上观察器」可以在日志里直接看到。
   * 2026-12-08 就因为这个信号缺失排查了很久（表现为 form.detected 恒为 0）。
   */
  try {
    ipcRenderer.send(FORM_CHANNEL, {
      installed: 'observer',
      frameUrl: String(location.href || '').slice(0, 160),
      hasRoot: document.documentElement !== null
    })
  } catch { /* 静默 */ }
  if (watching) return
  watching = true

  /**
   * 报"出现了密码框"。
   *
   * `editing` 表示**用户此刻正在某个输入框里打字**。
   * 主进程据此决定要不要真的去填——这条是老项目 2026-11-10 真机换来的教训：
   *
   * > 自动填充会把用户刚输入/清空的账号密码又写回去，
   * > 让"改登新账号"变成不可能（点一次输入框就被填回旧账号）。
   *
   * 所以：用户正在编辑时**只重新武装捕获，不填充**。
   */
  const mention = (): void => {
    try {
      ipcRenderer.send(FORM_CHANNEL, {
        hasPassword: hasNonEmptyPassword(),
        editing: isUserEditing()
      })
    } catch {
      /* 通道未注册：静默 */
    }
  }

  // 文档里已经有密码框：立刻报一次（此时可能还是空的，主进程自己去判）
  if (document.querySelector('input[type="password"]')) mention()

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof Element)) continue
        // 插入的节点本身是密码框，或它内部含有密码框
        const isPassword =
          (node instanceof HTMLInputElement && node.type === 'password') ||
          node.querySelector?.('input[type="password"]')
        if (isPassword) {
          mention()
          // 登录层常见"先插入容器、再把 input 显出来"，属性变化不在这里，
          // 所以插入后补一次短延迟的复查。
          setTimeout(mention, 400)
          return
        }
      }
    }
  })
  /*
   * ⚠️ `document.documentElement` 在 preload 执行时**可能还是 null**。
   *
   * preload 在文档创建初期就跑，那时 `<html>` 还没解析出来。直接
   * `observer.observe(null, ...)` 会抛 `TypeError`——而这个异常发生在
   * `installListeners()` 的**末尾**，于是前面装好的 submit/click 监听正常，
   * 唯独观察器从没生效。
   *
   * 2026-12-08 实测表现：`event.page` 有信号，`form.detected` **一条都没有**，
   * 填充永远等不到"密码框出现了"。
   */
  const startObserving = (): boolean => {
    const root = document.documentElement
    if (!root) return false
    try {
      observer.observe(root, { childList: true, subtree: true })
      return true
    } catch {
      return false
    }
  }

  if (!startObserving()) {
    // 根节点还没出来：等 DOM 可用后再装（`readystatechange` 比 `DOMContentLoaded` 更早）
    const retry = (): void => {
      if (startObserving()) document.removeEventListener('readystatechange', retry)
    }
    document.addEventListener('readystatechange', retry)
    // 兜底：有些文档不触发 readystatechange，用一个短轮询收尾
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (startObserving() || tries > 20) clearInterval(timer)
    }, 100)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }
}

/**
 * 用户此刻是不是正在输入框里打字。
 *
 * 判据：活动元素是密码框/文本框，**且它已经有值**（有值 = 用户已经开始输）。
 * 只看焦点不够：自动聚焦的登录框会让"刚点开弹层"也判成 editing，
 * 那样第一次填充就永远不发生了。
 */
function isUserEditing(): boolean {
  const active = document.activeElement as HTMLInputElement | null
  if (!active) return false
  if (active.tagName !== 'INPUT') return false
  const type = (active.type || '').toLowerCase()
  if (type !== 'password' && type !== 'text' && type !== 'tel' && type !== 'email') return false
  return String(active.value ?? '').length > 0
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
 * 这个控件与一个**非空密码框**是否处在同一个容器里。
 *
 * 目的：把"页面上任意一个叫登录的链接"排除掉，只认真正的登录表单/登录层。
 *
 * 判据从紧到松，命中一个即可：
 * 1. 同一个 `<form>`；
 * 2. 同一个"像登录层"的祖先（id/class 含 login/log/pop/con 等）；
 * 3. 最近的共同祖先在 **6 层以内**（应对没有 form 也没有语义 class 的站点）。
 */
function sharesContainerWithPassword(target: Element): boolean {
  const passwords = Array.from(document.querySelectorAll('input[type="password"]'))
    .filter((field) => {
      const input = field as HTMLInputElement
      return !input.disabled && !input.readOnly && String(input.value ?? '').length > 0
    })
  if (passwords.length === 0) return false

  const form = target.closest('form')
  if (form && passwords.some((field) => (field as HTMLInputElement).form === form)) return true

  const layerOf = (element: Element): Element | undefined => {
    let node: Element | null = element
    for (let depth = 0; node && depth < 8; depth += 1) {
      const token = `${node.id || ''} ${node.className || ''}`.toLowerCase()
      if (/login|signin|sign-in|log(?:in)?box|passport|pop(?:up|box)?|登录/.test(token)) return node
      node = node.parentElement
    }
    return undefined
  }
  const targetLayer = layerOf(target)
  if (targetLayer && passwords.some((field) => targetLayer.contains(field))) return true

  // 兜底：共同祖先足够近（无 form、无语义 class 的站点）
  for (const field of passwords) {
    let ancestor: Element | null = target.parentElement
    for (let depth = 0; ancestor && depth < 6; depth += 1) {
      if (ancestor.contains(field)) return true
      ancestor = ancestor.parentElement
    }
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
