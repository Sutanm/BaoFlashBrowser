import { session } from 'electron'
import { trimReferer } from '../shared/referer'
import { isWebAddress } from './address'
import { BROKER_REFERER_HEADER, readBrokerRefererMarker, supportsBrokerRequestReferrer } from './broker-token'
import { trackDownload } from './downloads'
import type { Session } from 'electron'

/**
 * 会话边界（架构 §3 权限与会话）。
 *
 * - 外壳使用受信任的本地来源与精简 preload，独立非持久分区。
 * - 页面默认关闭 Node，开启 context isolation、sandbox、webSecurity。
 * - 每个会话同时接权限检查与权限请求，当前一律拒绝；按请求来源与嵌入来源
 *   分级的规则属于 M1 后续增量，在引入需要权限的站点前补齐。
 */
const PAGE_PARTITION = 'persist:bao-next-pages'
const SHELL_PARTITION = 'bao-next-shell'
/**
 * 内部页（`bao://settings`）的分区：持久化，因为 `localStorage` 这类纯 UI 偏好可以留在里面
 * （设置本体在主进程库，不受影响）。**这个会话绝不承载 http(s) 文档**——见 `internal-pages.ts`。
 */
const INTERNAL_PARTITION = 'persist:bao-next-internal'

/**
 * 权限白名单（架构 §3 权限与会话「按请求来源及嵌入来源处理」）。
 *
 * 只放行 Flash 游戏真正需要的两项：`fullscreen`（游戏里的全屏按钮）与 `pointerLock`
 * （第一人称/拖拽类操作）。其余一律拒绝，旧产品同样只放行这两项。
 *
 * 2026-11-23 审计 P2：原先只看 WebContents 顶层 URL，无法区分**实际请求帧**与**嵌入来源**
 * ——被 `file:`/opaque 源嵌入的 iframe 也能借父页面的 http(s) 地址拿到权限。现在：
 * - 请求侧用 `details.requestingUrl`（真正发起请求的帧）；
 * - 检查侧用 `requestingOrigin` 与 `details.embeddingOrigin`（跨源子帧才给）；
 * - 两者出现时都必须是 http(s)：`file:`、`data:`、`about:blank`、`null`（opaque origin）一律拒绝。
 */
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'pointerLock'])

function isHttpUrl(value: string | undefined | null): boolean {
  return !!value && /^https?:\/\/[^/]/i.test(value)
}

/** `null` / 空串是 opaque origin 的表示，不是 http(s)，必须拒绝。 */
function isHttpOrigin(value: string | undefined | null): boolean {
  if (!value) return false
  return /^https?:\/\//i.test(value) && value !== 'null'
}

function allows(
  permission: string,
  requestingUrl: string | undefined | null,
  embeddingOrigin?: string | undefined | null
): boolean {
  if (!ALLOWED_PERMISSIONS.has(permission)) return false
  if (!isHttpUrl(requestingUrl)) return false
  // 只有跨源子帧才会带 embeddingOrigin；出现就必须也是 http(s)。
  if (embeddingOrigin !== undefined && !isHttpOrigin(embeddingOrigin)) return false
  return true
}

function applyPermissionPolicy(target: Session): Session {
  target.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    allows(permission, requestingOrigin || contents?.getURL(), details.embeddingOrigin))
  target.setPermissionRequestHandler((contents, permission, callback, details) => {
    const requestingUrl = 'requestingUrl' in details ? details.requestingUrl : undefined
    callback(allows(permission, requestingUrl || contents?.getURL()))
  })
  return target
}

/** 受信任的外壳和内部页不提供下载入口。 */
function denyDownloads(target: Session): Session {
  target.on('will-download', (event) => event.preventDefault())
  return target
}

function allowPageDownloads(target: Session): Session {
  target.on('will-download', (event, item, contents) => {
    const initiator = item.getInitiatorOrigin()
    const url = item.getURL()
    const webBlob = url.startsWith('blob:') && isWebAddress(URL.parse(url)?.origin ?? '')
    if (!contents || contents.isDestroyed() || contents.session !== target ||
        !item.hasUserGesture() || !isWebAddress(initiator) || (!isWebAddress(url) && !webBlob)) {
      event.preventDefault()
      return
    }

    // 保留用户所在的顶层网页，子帧和跨站下载仍能回到原来的操作入口。
    trackDownload(item, initiator, contents)
  })
  return target
}

/**
 * 跨源读权限由主进程 broker 按站点 `crossdomain.xml` 判定（见 `net-broker.ts`）。
 * 页面会话本身**不再**全局补 `Access-Control-Allow-Origin` —— 那等于移除页面 JS 的
 * 同源策略（内网设备、公共接口可读）。
 */
/**
 * 在旧内核上把 broker 打的 `X-Bao-Referer` 标记还原成真正的 `Referer`。
 *
 * Chromium 不接受在 `net.request`/`net.fetch` 的 header 里直接设 `Referer`
 * （会以 `ERR_BLOCKED_BY_CLIENT` 拒绝），只能在 `onBeforeSendHeaders` 里改。
 * 真实站点（4399）缺 Referer 时会返回「访问错误」内容而不是正版 SWF。
 *
 * 这个钩子是**整个页面会话**级别的，页面脚本也能写同名头，所以标记值带主进程随机令牌
 * （见 `broker-token.ts`）：令牌不匹配时**只剥离标记**、不改 Referer，页面无法伪造。
 */
function restoreBrokerReferer(target: Session): Session {
  if (supportsBrokerRequestReferrer) return target
  target.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const headers: Record<string, string> = { ...details.requestHeaders }
    const key = BROKER_REFERER_HEADER.toLowerCase()
    const marker = headers[BROKER_REFERER_HEADER] ?? headers[key]
    if (!marker) {
      callback({ requestHeaders: headers })
      return
    }
    const referer = readBrokerRefererMarker(marker)
    // 按 `strict-origin-when-cross-origin` 裁剪：同源发完整 URL，跨源只发 origin，
    // https→http 不发（审计 P2：之前把完整文档 URL 原样漏给第三方目标）。
    if (referer) {
      const trimmed = trimReferer(referer, details.url)
      if (trimmed) headers.Referer = trimmed
      else delete headers.Referer
    }
    delete headers[BROKER_REFERER_HEADER]
    delete headers[key]
    callback({ requestHeaders: headers })
  })
  return target
}
let pageSession: Session | undefined
let shellSession: Session | undefined
let internalSession: Session | undefined

export function getPageSession(): Session {
  pageSession ??= restoreBrokerReferer(allowPageDownloads(applyPermissionPolicy(session.fromPartition(PAGE_PARTITION))))
  return pageSession
}

/** 网站资源缓存和生成的代码缓存都属于网页分区。 */
export async function clearPageCaches(): Promise<boolean> {
  const pages = getPageSession()
  try {
    await pages.clearCache()
    await pages.clearCodeCaches({})
    return true
  } catch (error) {
    console.error('[session] 未能清除全部网页缓存。', error)
    return false
  }
}

export function getShellSession(): Session {
  shellSession ??= denyDownloads(applyPermissionPolicy(session.fromPartition(SHELL_PARTITION)))
  return shellSession
}

/**
 * 内部页会话。权限策略与下载拒绝照旧复用：`allows()` 只认 http(s)，`bao:` 来源连
 * `fullscreen` 都拿不到——这正是我们要的（内部页不需要任何站点权限）。
 */
export function getInternalSession(): Session {
  internalSession ??= denyDownloads(applyPermissionPolicy(session.fromPartition(INTERNAL_PARTITION)))
  return internalSession
}

/**
 * 反查一个 Session 的分区名（`persist:bao-next-pages` 这种）。
 *
 * 用途只有一个：DevTools 把偏好持久化在**分区目录**里（`Partitions/<名字>/Preferences`），
 * 见 `devtools.ts`。只认我们自己创建的那三个会话，别的 Session 一律返回 `undefined`
 * （调用方据此走"没有记录"的降级分支，不去猜别人的目录）。
 */
export function sessionPartition(target: Session): string | undefined {
  if (pageSession && target === pageSession) return PAGE_PARTITION
  if (shellSession && target === shellSession) return SHELL_PARTITION
  if (internalSession && target === internalSession) return INTERNAL_PARTITION
  return undefined
}
