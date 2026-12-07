/**
 * JSONP / URL 形态登录的**凭据解析**（P 系列 P1-d）。
 *
 * 背景：一部分老站点（7k7k 为代表）的登录不走表单，而是把账号密码拼进 URL：
 *
 *   <script src="/Post_pay.php?username=xx&password=yy">
 *   new Image().src = '/log?u=xx&p=yy'
 *   fetch('/api/login?user=xx&pass=yy')
 *
 * 这类提交**没有表单控件、没有值变化**，引擎的 `WebAutofillClient` 完全看不到
 * （P1-a 的探针实测：JSONP 场景零事件）。所以必须有一条页面侧的旁路。
 *
 * 本文件只做**解析**，不做任何 DOM 操作——解析逻辑因此可以被单测钉死，
 * 而注入点（hook `HTMLScriptElement.src` 等）放在 `preload/page-capture.ts`。
 */

/** 从一串 `k=v&k=v` 里解析出的凭据。 */
export interface ParsedCredential {
  readonly username: string
  readonly password: string
}

/**
 * 哪些 key 名算"密码"。
 *
 * 刻意**只认这几种**：`password` / `pwd` / `pass`。
 * 不认 `p`（太短，会和分页参数 `p=2`、`p=page` 撞）；
 * 不认 `token` / `secret`（那是会话凭据，不是用户密码，存下来没有任何用处还危险）。
 */
const PASSWORD_KEYS = ['password', 'pwd', 'pass'] as const

/**
 * 哪些 key 名算"账号"。
 *
 * 与密码不同，账号的别名很多而且不影响安全性——解析错账号只是这条记录名字不对，
 * 用户保存时还能改；而**解析错密码会存垃圾**。所以这里放宽。
 */
const USERNAME_KEYS = ['username', 'user', 'login', 'account', 'acct', 'name', 'uname', 'email'] as const

/** 密码最短长度：低于这个值不当凭据（避免把 `pass=1` 这类标记当密码）。 */
export const MIN_PASSWORD_LENGTH = 2

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    // 非法百分号编码：原样返回。宁可解析出原始串，也不要因为一个坏参数放弃整条
    return value
  }
}

/**
 * 从 URL 或 URL 编码的 body 里解析凭据。
 *
 * 返回 `undefined` 表示"这条不像登录请求"。判据只有一个：**找到长度合格的密码值**。
 *
 * 为什么不要求同时有账号：站点可能把账号放在别处（cookie、header、上一个请求）。
 * 老项目的实测结论同此——只有密码是必须的。
 */
export function parseCredentialParams(rawInput: string): ParsedCredential | undefined {
  if (typeof rawInput !== 'string' || !rawInput) return undefined

  // 只取 query 部分：`?a=b&c=d#hash`
  const queryStart = rawInput.indexOf('?')
  if (queryStart < 0) return undefined
  const hashStart = rawInput.indexOf('#', queryStart)
  const encoded = rawInput.slice(queryStart + 1, hashStart > queryStart ? hashStart : undefined)
  if (!encoded || !encoded.includes('=')) return undefined

  let password = ''
  let username = ''

  for (const pair of encoded.split('&')) {
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    const key = decode(pair.slice(0, eq)).toLowerCase()
    const value = decode(pair.slice(eq + 1))

    if (!password && (PASSWORD_KEYS as readonly string[]).includes(key)) {
      password = value
    } else if (!username && (USERNAME_KEYS as readonly string[]).includes(key)) {
      username = value
    }
  }

  if (password.length < MIN_PASSWORD_LENGTH) return undefined
  return { username, password }
}

/**
 * 从请求体解析凭据：既支持 URL 编码表单，也支持扁平 JSON。
 *
 * 为什么两种都要：老站点用 `a=1&b=2`，现代站点用 `{"username":"x","password":"y"}`。
 * 只看一种会漏掉一半。
 */
export function parseCredentialBody(input: unknown): ParsedCredential | undefined {
  let raw = ''
  if (typeof input === 'string') raw = input
  else if (input && typeof input === 'object') {
    // URLSearchParams / FormData 等
    if (typeof (input as { toString?: unknown }).toString === 'function') {
      const text = String((input as { toString(): string }).toString())
      if (text && text !== '[object Object]') raw = text
    }
  }
  if (!raw) return undefined

  // 先按 URL 编码试（`a=b&c=d` 形态，没有 `?`）
  const encoded = parseCredentialParams(`?${raw}`)
  if (encoded) return encoded

  // 再按扁平 JSON 试
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const passwordValue = value.password ?? value.pwd ?? value.pass
    const usernameValue = value.username ?? value.user ?? value.login ?? value.account ?? value.acct ?? value.name
    if (passwordValue == null) return undefined
    const password = String(passwordValue)
    if (password.length < MIN_PASSWORD_LENGTH) return undefined
    return { username: usernameValue == null ? '' : String(usernameValue), password }
  } catch {
    return undefined
  }
}

/**
 * 这条 URL 该不该送去解析。
 *
 * 先做**廉价排除**：太短的、不是 http(s) 相对路径的（`data:`、`blob:`、
 * `chrome-extension:`），直接跳过。这条判断在 hook 里每次赋值都会跑，
 * 必须便宜——真正的解析只对少数可疑 URL 做。
 */
export function looksLikeCredentialUrl(url: string): boolean {
  if (typeof url !== 'string') return false
  if (url.length < 8) return false
  // 必须有 `=`：没有参数就没有凭据可解析
  if (!url.includes('=')) return false
  const lowered = url.toLowerCase()
  if (lowered.startsWith('data:') || lowered.startsWith('blob:') || lowered.startsWith('javascript:')) return false
  return true
}
