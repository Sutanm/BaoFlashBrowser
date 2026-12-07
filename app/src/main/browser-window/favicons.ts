import type { Session } from 'electron'
import { bookmarkNodes, updateHistoryFaviconData } from '../storage'
import { safe } from './helpers'
import type { Tab } from './types'

/* ------------------------------------------------------------------ *
 * 站点图标（favicon）缓存
 *
 * 进程级共享：同一个图标地址被多少个窗口/标签用到，都只该抓一次。
 *
 * **两张表的键域是刻意分开的**（2026-11-28 审计 P2）：
 * - `iconByUrl`：键 = **图标 URL**，只用于抓取去重。同一个站点下不同页面可以用不同图标
 *   （`<link rel=icon>` 完全可能指到别处），按 origin 去重会把 A 页的图标画到 B 页上；
 * - `originFavicons`：键 = **站点 origin**，只用于投影给外壳——收藏夹横条/面板拿到的是
 *   "一条书签的地址"，它只会算 origin，所以这张表必须按 origin 存。
 *
 * 旧实现把两者混在一起（用 `undefined` 当"在飞"占位）：一次瞬时失败会在 origin 表里留下
 * 永久 `undefined` 占位，`has()` 之后永远为真 → 该站点的图标再也不会重试。现在
 * **值表只放成功值，失败只清在飞表**，一次网络抖动不会变成永久结论。
 * ------------------------------------------------------------------ */

/** `图标 URL → data URL`（只放成功值）。 */
const iconByUrl = new Map<string, string>()
/** 在飞的图标请求：同一 URL 只发一次，失败即摘除（下一轮还能重试）。 */
const iconInflight = new Map<string, Promise<string | undefined>>()
/**
 * `origin → 图标 data URL`：投影给外壳用（收藏夹横条/面板按书签地址查）。
 *
 * 只保留真的拿到的那些——没图标的站点不进投影，界面就不画占位方块。
 */
const originFavicons = new Map<string, string>()
/** 在飞的**按站点**请求（书签兜底路径：`<origin>/favicon.ico`）。 */
const originInflight = new Map<string, Promise<string | undefined>>()
/**
 * `origin → /favicon.ico` 的兜底结果（`null` = 试过了、这个站点没有）。
 *
 * 与 `originFavicons` **刻意分开**：那张表存的是"这个站点的某个页面曾经用过的图标"
 * （可能来自 `<link rel=icon>` 指的任意图床），而这张表只记 `<origin>/favicon.ico`
 * 这一条默认路径的结果。导航后的回填只能读这张表——否则「从有图标的页面走到同站点
 * 没有图标的页面」会把上一页的图标画上去（2026-11-26 的 `/with-icon` → `/no-icon` 用例）。
 */
const originFallbacks = new Map<string, string | null>()
/** 缓存上限：几百个站点的 data URL 也就几十 KB，超了整表丢掉重来（比 LRU 简单且够用）。 */
const FAVICON_CACHE_LIMIT = 256
/** 图标大小上限：`favicon.ico` 可以到几百 KB，标签上那 16px 不需要。 */
const FAVICON_MAX_BYTES = 64 * 1024
/** 抓取超时：图标是装饰，卡住不能拖累标签。 */
const FAVICON_TIMEOUT_MS = 5_000

/**
 * 按**魔数**认图片类型（不信 `Content-Type`）。
 *
 * 老站点（以及一堆 404 兜底页）把 `favicon.ico` 发成 `text/plain` /
 * `application/octet-stream` / `text/html`：按响应头判断就永远拿不到图标。反过来，
 * 认不出的字节必须丢弃——宁可没有图标，也不要往 `<img>` 里塞 HTML 或半张损坏的位图。
 */
function sniffImageType(bytes: Buffer): string | undefined {
  const ascii = (start: number, end: number): string => bytes.subarray(start, end).toString('latin1')
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && ascii(0, 3) === 'GIF') return 'image/gif'
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 1 || bytes[2] === 2) && bytes[3] === 0) {
    // `.ico`：浏览器认 `image/x-icon`（`image/vnd.microsoft.icon` 同样可以）。
    return 'image/x-icon'
  }
  if (bytes.length >= 2 && ascii(0, 2) === 'BM') return 'image/bmp'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  const head = bytes.subarray(0, 512).toString('utf8').trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  return undefined
}

/** 有图标的站点（`origin → data URL`）。只投影真的拿到的，界面查不到就画通用页形。 */
export function faviconProjection(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [origin, dataUrl] of originFavicons) if (dataUrl) out[origin] = dataUrl
  return out
}

/**
 * 某个地址所在站点的图标（拿不到返回 `undefined`）。
 *
 * 地址栏下拉用它给**收藏夹**建议补图标：书签表里不存图标（`bookmarks` 没有 favicon 列），
 * 站点级那份就在 `originFavicons` —— 也就是 `faviconProjection()` 的来源。2026-12-07 用户
 * 反馈「收藏夹搜索怎么没有 favicon」就是这么来的：历史行自带 `history_urls.favicon`，
 * 书签行当时什么都没带，于是同一个网址从历史进来有图标、从收藏进来是个空图标槽。
 */
export function faviconForUrl(url: string): string | undefined {
  try {
    const origin = new URL(url).origin
    return origin && origin !== 'null' ? originFavicons.get(origin) : undefined
  } catch {
    return undefined
  }
}

export function createWindowFavicons(
  pageSession: Session,
  publish: () => void,
  bindingOf: (tab: Tab) => number,
  navigationOf: (tab: Tab) => number
) {
  /**
   * 抓一个图标并内联成 `data:` URL（抓不到返回 `undefined`）。
   *
   * 三个真实约束：
   * 1. **类型靠**字节**判断，不信 `Content-Type`**。大量老站点（以及一堆 404 兜底页）把
   *    `favicon.ico` 发成 `text/plain` / `application/octet-stream` / `text/html`，
   *    按响应头一票否决就永远拿不到图标。这里读回字节后按魔数认（PNG/JPEG/GIF/ICO/BMP/WEBP/SVG）。
   * 2. **大小上限**：`favicon.ico` 可以是多尺寸的大文件（几百 KB 很常见），标签上只有 16px；
   *    超限直接丢。这也是"老站点抓着抓着就崩"的同类问题——别把任意字节塞进渲染进程。
   * 3. **认不出的字节一律丢弃**：宁可没有图标，也不要 `<img>` 里挂一段 HTML/脚本。
   */
  async function fetchFavicon(url: string): Promise<string | undefined> {
    try {
      const response = await pageSession.fetch(url, { signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS) })
      if (!response.ok) return undefined
      // 先看服务端声明的长度：超大图标连读都不用读。
      // 旧实现是 `arrayBuffer()` 之后才判上限——64 KiB 只约束了"接受"，没约束"读取"，
      // 一个异常大的响应会被完整拉进主进程内存（2026-11-28 审计 P2）。
      const declared = Number(response.headers.get('content-length') ?? '')
      if (Number.isFinite(declared) && declared > FAVICON_MAX_BYTES) return undefined
      const body = response.body
      if (!body) return undefined
      const reader = body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          total += value.byteLength
          // 边读边数：超限立刻取消，内存里最多留 FAVICON_MAX_BYTES。
          if (total > FAVICON_MAX_BYTES) {
            await reader.cancel().catch(() => {})
            return undefined
          }
          chunks.push(Buffer.from(value))
        }
      } finally {
        try { reader.releaseLock() } catch { /* 已取消/已结束：无所谓 */ }
      }
      const bytes = Buffer.concat(chunks, total)
      if (bytes.byteLength === 0) return undefined
      const type = sniffImageType(bytes)
      if (!type) return undefined
      return `data:${type};base64,${bytes.toString('base64')}`
    } catch {
      // 超时/网络失败：图标缺失是常态，不是故障，不抛也不写日志。
      return undefined
    }
  }

  /**
   * 抓一次图标：`iconByUrl` 记忆 + `iconInflight` 单飞。
   *
   * **失败不写记忆**：旧实现用 `undefined` 占位并把失败也"缓存"下来，于是同站点一次抖动
   * 就等于永久没有图标（2026-11-28 审计 P2）。
   */
  function loadIcon(url: string): Promise<string | undefined> {
    const cached = iconByUrl.get(url)
    if (cached) return Promise.resolve(cached)
    const inflight = iconInflight.get(url)
    if (inflight) return inflight
    if (iconByUrl.size >= FAVICON_CACHE_LIMIT) iconByUrl.clear()
    const task = fetchFavicon(url)
      .then((dataUrl) => {
        if (dataUrl) iconByUrl.set(url, dataUrl)
        return dataUrl
      })
      .finally(() => {
        if (iconInflight.get(url) === task) iconInflight.delete(url)
      })
    iconInflight.set(url, task)
    return task
  }

  /**
   * 抓一个站点图标并投给标签（Chromium 的 `FaviconTabHelper` + `FaviconService` 的简化版）。
   *
   * 三个真实约束：
   * 1. **按图标 URL 去重**：页面会因为 `<link rel=icon>`、`/favicon.ico` 回落等原因多次上报，
   *    同一地址只抓一次（见 `loadIcon`）；
   * 2. **只在还是同一份文档时应用**：图标是异步来的，等它回来时标签可能已经导航走了——
   *    只比 origin 不够，同源换页（SPA 或普通导航）会把上一页的图标画到新页面上。
   *    所以冻结 `binding + navigation` 两个代际，回来时对不上就不投给标签（2026-11-28 审计 P2）；
   * 3. **投影按站点存**：收藏夹拿到的是"一条书签的地址"，它只会算 origin——所以
   *    `originFavicons` 的键必须是**页面**的 origin，而不是图标自己所在的 origin
   *    （图床/CDN 上的图标否则永远进不了收藏夹投影）。
   *
   * 抓取走**页面会话**（`pageSession.fetch`），所以 cookie/代理/证书策略与实际页面一致；
   * 不新开无痕会话，也不碰 `net.fetch` 的进程级默认。
   */
  async function applyFavicon(tab: Tab, url: string): Promise<void> {
    let iconOrigin = ''
    try {
      iconOrigin = new URL(url).origin
    } catch {
      return
    }
    if (!iconOrigin || iconOrigin === 'null') return
    const pageUrl = safe(() => (tab.view && !tab.view.webContents.isDestroyed() ? tab.view.webContents.getURL() : ''), '')
    let pageOrigin = ''
    try {
      pageOrigin = pageUrl ? new URL(pageUrl).origin : ''
    } catch {
      pageOrigin = ''
    }
    const fence = { binding: bindingOf(tab), navigation: navigationOf(tab) }
    const dataUrl = await loadIcon(url)
    if (!dataUrl) return
    // 站点 → 图标：这一层与"这一页还在不在"无关，抓到了就该给收藏夹用。
    if (pageOrigin && pageOrigin !== 'null') originFavicons.set(pageOrigin, dataUrl)
    if (/^https?:\/\//i.test(pageUrl)) updateHistoryFaviconData(pageUrl, dataUrl)
    // 文档换过、视图重建过、或已经换了宿主窗口：这个图标不属于当前页面。
    if (bindingOf(tab) !== fence.binding || navigationOf(tab) !== fence.navigation) return
    if (!tab.view || tab.view.webContents.isDestroyed()) return
    if (tab.favicon === dataUrl) return
    tab.favicon = dataUrl
    tab.host?.notify(tab)
  }

  /**
   * 收藏夹条目的站点图标：**按站点抓 `<origin>/favicon.ico`**。
   *
   * 书签里的地址可能从来没被打开过（手动添加、以后从别的浏览器导入），它们的图标只能由主
   * 进程去要——这是 Chromium `FaviconService` 的兜底路径（先查缓存，没有就按
   * `/favicon.ico` 抓一次）。抓到就 `publish()`，收藏夹横条与面板随之补上图标。
   */
  async function ensureBookmarkFavicon(url: string): Promise<void> {
    let origin = ''
    try {
      origin = new URL(url).origin
    } catch {
      return
    }
    if (!origin || origin === 'null') return
    // 已经有值就不必再抓。注意**只看值表**：旧实现把 `undefined` 占位也当成"查过了"，
    // 一次瞬时失败之后这个站点就再也不会重试（2026-11-28 审计 P2）。
    if (originFavicons.has(origin)) return
    const inflight = originInflight.get(origin)
    if (inflight) {
      await inflight
      return
    }
    if (originFavicons.size >= FAVICON_CACHE_LIMIT) originFavicons.clear()
    const iconUrl = `${origin}/favicon.ico`
    const task = loadIcon(iconUrl)
      .then((dataUrl) => {
        if (!dataUrl) return dataUrl
        originFavicons.set(origin, dataUrl)
        publish()
        return dataUrl
      })
      .finally(() => {
        if (originInflight.get(origin) === task) originInflight.delete(origin)
      })
    originInflight.set(origin, task)
    await task
  }

  /**
   * 新文档提交（`did-navigate`）之后的图标回填。
   *
   * **为什么需要它**（2026-12-07 排查 7k7k 标签页图标丢失）：
   *
   * 外壳在 `did-navigate` 里会主动清掉 `tab.favicon`（不清的话"上一个页面的图标会跟着你
   * 到处跑"），原本指望下一次 `page-favicon-updated` 把图标补回来。但 Electron 的内核层
   * 把这条事件**去重**了：
   *
   * ```cpp
   * // shell/browser/api/electron_api_web_contents.cc
   * if (unique_urls == last_favicon_urls_) return;   // 图标 URL 集合没变就不发
   * last_favicon_urls_ = unique_urls;
   * ```
   *
   * `last_favicon_urls_` 挂在 WebContents 上、不随文档重置。于是**同一 WebContents 内**只要
   * 图标 URL 集合没变（刷新、同站点换页、前进/后退——7k7k 全站都是这种情况），事件就再也
   * 不发，清空后的图标永远补不回来。实测（本机内核 + 真实 7k7k）：
   *
   * | 动作 | `page-favicon-updated` | 标签图标 |
   * | --- | --- | --- |
   * | 首次打开 | ✅ | ✅ |
   * | 刷新 | ❌（被去重） | ❌ 丢失且不再恢复 |
   * | 同站点换页（图标 URL 相同） | ❌ | ❌ |
   * | 同站点换页（图标 URL 变了） | ✅ | ✅ |
   *
   * 最后一行是判据：它排除了 origin 缓存、CSP、抓取失败等所有其它解释。
   *
   * **为什么回退到 `/favicon.ico` 是对的**：Chromium 自己的默认图标就是
   * `<origin>/favicon.ico`（`blink::IconURL::DefaultFavicon`，`icon_url.cc:35-49`），
   * 7k7k 这类站点正是靠它——它的 HTML 里根本没有 `<link rel=icon>`。所以这里复现的是内核
   * 本该发、却被去重吃掉的那一次上报。
   *
   * **为什么只读 `originFallbacks`**：读 `originFavicons` 会把"A 页的 `<link rel=icon>`"
   * 画到"同站点 B 页"上，那是 2026-11-26 修掉的缺陷。这里只认 `/favicon.ico` 这一条路径。
   *
   * 失败不记结论（`loadIcon` 的既有约定），下一轮导航还会再试。
   */
  async function restoreAfterNavigate(tab: Tab): Promise<void> {
    if (tab.favicon) return
    if (!tab.view || tab.view.webContents.isDestroyed()) return
    const pageUrl = safe(() => tab.view!.webContents.getURL(), '')
    if (!/^https?:\/\//i.test(pageUrl)) return
    let origin = ''
    try {
      origin = new URL(pageUrl).origin
    } catch {
      return
    }
    if (!origin || origin === 'null') return
    const fence = { binding: bindingOf(tab), navigation: navigationOf(tab) }
    const hit = originFallbacks.get(origin)
    let dataUrl = hit === undefined ? await loadIcon(`${origin}/favicon.ico`) : hit ?? undefined
    if (hit === undefined) {
      if (originFallbacks.size >= FAVICON_CACHE_LIMIT) originFallbacks.clear()
      originFallbacks.set(origin, dataUrl ?? null)
    }
    if (!dataUrl) return
    // 图标是跨网络异步回来的：这期间标签可能已经导航走、换了文档或换了宿主窗口。
    if (bindingOf(tab) !== fence.binding || navigationOf(tab) !== fence.navigation) return
    if (!tab.view || tab.view.webContents.isDestroyed()) return
    // 页面自己已经报过图标（更权威）：不要用兜底那份盖掉它。
    if (tab.favicon) return
    tab.favicon = dataUrl
    originFavicons.set(origin, dataUrl)
    tab.host?.notify(tab)
  }

  /**
   * 给**所有**收藏夹网址补图标（串行：一个站点一次，别在启动瞬间打满连接）。
   *
   * 单飞：上一轮还没跑完时直接返回——每加一条收藏就重扫一遍会让"加书签"变成一串重复请求。
   *
   * 注意这里是 `faviconSweep = ……finally(清空)` 而不是 `??= (async () => { …… finally { 清空 } })()`：
   * 没有 await 的路径（收藏全是文件夹、或全部命中缓存）会在**赋值之前**就执行 finally，
   * 于是 `faviconSweep` 被写回一个"已完成的 promise"并永远为真——之后每次调用都被当成
   * in-flight 直接返回，图标再也不抓（2026-11-26 实测就是这样一直没图标）。
   */
  let faviconSweep: Promise<void> | undefined
  function ensureBookmarkFavicons(): void {
    if (faviconSweep) return
    faviconSweep = (async () => {
      for (const node of bookmarkNodes()) {
        if (node.kind === 'url' && node.url) await ensureBookmarkFavicon(node.url)
      }
    })().catch(() => {}).finally(() => { faviconSweep = undefined })
  }

  return { applyFavicon, restoreAfterNavigate, ensureBookmarkFavicons }
}
