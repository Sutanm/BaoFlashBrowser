import { webFrame } from 'electron'

/**
 * 跨站子帧的 Cookie 兼容层（CHIPS 分区 Cookie）。
 *
 * ## 要解决什么
 *
 * 老站点（4399 / 100bt 这一批）在 C87 时代把登录态写在**跨站 iframe** 里，
 * 那时普通 Cookie 跨站可读写。Chromium 156 把 `SameSite` 默认值改成 `Lax` 之后，
 * 这类 iframe 里的 `document.cookie` 写入直接失效，于是站点自己的兼容补丁
 * （`chrome80-issue-polyfill.js` 的 `canUseCookie()`）判定"浏览器限制"，
 * 盖上一张"请点击开始"的遮罩。
 *
 * ## 为什么不是简单补 SameSite=None
 *
 * 补 `SameSite=None; Secure` 确实能写进去，但那是**未分区**的 Cookie——
 * 任何站点嵌入这个第三方域都能读到它，CSRF 暴露面等于回到 C87
 * （实测：全局改回 None 后 `<img>` 与跨站表单 POST 都会自动带 Cookie，
 * 见 `app/scripts/probes/probe-csrf.cjs`）。那是安全降级。
 *
 * 所以这里补的是 **`SameSite=None; Secure; Partitioned`（CHIPS）**：
 * Cookie 被绑到「当前顶层站点 × 本第三方站点」这一对分区键上。
 * - 游戏在自己的频道页里能正常登录；
 * - 换一个顶层站点就读不到（`app/scripts/probes/probe-chips-partition.cjs`）；
 * - 不需要任何按站点的白名单。
 *
 * ## 三条改写规则（无站点判断）
 *
 * 1. 删掉 `Domain=<父域>` —— CHIPS 只接受与当前 host 一致的 Domain，父域会整条失败；
 * 2. 补 `SameSite=None` 与 `Secure` —— 跨站写入的前提；
 * 3. 补 `Partitioned` —— 保住隔离。
 *
 * ## 保守边界（**有意为之**）
 *
 * `Partitioned` 强制要求 `Secure`，而 Secure Cookie 只能落在安全上下文里。因此：
 * - **只对 https 页面生效**；
 * - http 页面**完全不注入**（宁可让它继续走站点的弹窗兜底，也不退化成未分区）；
 * - 顶层文档不注入——那里的 Cookie 本来就是第一方，不需要改写。
 *
 * ## 为什么这个文件自包含
 *
 * sandbox preload 加载相对路径的 chunk **会失败**（2026-12-07 实测：Ruffle 引导
 * 静默不执行，表现为 31 s 超时）。所以本文件只 import `electron`（外部模块，不拆
 * chunk），不 import 任何项目内模块，`chunk` 就不会出现在产物里。
 */

const SHIM_FLAG = '__baoChipsCookieShim'

/**
 * 注入到**页面主世界**的脚本。
 *
 * 为什么不直接在隔离世界改：`document.cookie` 是页面自己的对象，隔离世界里的
 * `document` 是另一个包装，改它对页面脚本无效。
 */
export function chipsCookieShimSource(): string {
  return `(function () {
  if (window['${SHIM_FLAG}']) return 'already'
  var proto = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ||
              Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
  if (!proto || !proto.get || !proto.set) return 'no-descriptor'
  window['${SHIM_FLAG}'] = true
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    enumerable: true,
    get: function () { return proto.get.call(this) },
    set: function (value) {
      var next = String(value)
      // 1) 删掉 Domain（父域会让整条 Cookie 失败）
      next = next.replace(/;\\s*domain\\s*=\\s*[^;]+/gi, '')
      // 2) 补 Secure / SameSite=None（跨站写入前提）
      if (!/;\\s*secure\\s*(;|$)/i.test(next)) next += '; Secure'
      if (!/;\\s*samesite\\s*=/i.test(next)) next += '; SameSite=None'
      // 3) 补 Partitioned（隔离）
      if (!/;\\s*partitioned\\s*(;|$)/i.test(next)) next += '; Partitioned'
      return proto.set.call(this, next)
    }
  })
  return 'installed'
})()`
}

/** 是否值得注入：https + 处于子帧。失败一律返回 false（保守）。 */
function shouldInstall(): boolean {
  try {
    if (location.protocol !== 'https:') return false
  } catch {
    return false
  }
  try {
    if (window.top === window.self) return false
  } catch {
    // 跨源访问 window.top 抛错 → 就是子帧，继续。
  }
  return true
}

/**
 * 安装兼容层。
 *
 * 失败**不改页面行为**（原样工作），只失去跨站 Cookie 兼容——fail-open 方向是
 * 有意的：宁可站点退回旧行为，也不能把页面本身弄坏。
 */
export function installChipsCookieShim(): string {
  if (!shouldInstall()) return 'skip'
  try {
    void webFrame.executeJavaScript(chipsCookieShimSource())
    return 'installed'
  } catch (error) {
    return 'error:' + (error instanceof Error ? error.message : String(error))
  }
}
