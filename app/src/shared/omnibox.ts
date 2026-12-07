/**
 * 地址栏建议（omnibox）：范围、匹配评分与排序的**纯逻辑**。
 *
 * 为什么单独成文件、且不碰 Electron / SQLite：
 * - 排序规则是这个功能里唯一"看起来随便、改起来处处是坑"的东西（同分怎么排、多词输入算不算命中、
 *   同一个网址既在历史里又在收藏夹里时留哪一条）。把它摊成纯函数才能被单元用例钉住；
 * - 数据来源分三处（历史在 SQLite、收藏夹在内存快照、标签在各窗口的 `tabs`），排序必须**在拿到
 *   三份候选之后**统一做一次，否则三个来源各排一遍会出现"收藏夹永远压在历史上面"这种偏置。
 *
 * 与 Edge 的对应关系：它的下拉底栏有一行「筛选搜索: 历史记录 / 收藏夹 / 标签页」，三个按钮
 * 就是这里的 `scope`。默认 `all`（不过滤），用户选过就记住（设置项 `omnibox.scope`）。
 */

/** 建议来源：历史 / 收藏夹 / 已打开的标签页。 */
export type OmniboxSource = 'history' | 'bookmark' | 'tab'

/**
 * 筛选范围。`all` 是"不过在过滤"，不是第四个来源——底栏只画三颗 chip，
 * 再点一次当前选中的那颗就回到 `all`（Edge 同款）。
 */
export const OMNIBOX_SCOPES = ['all', 'history', 'bookmarks', 'tabs'] as const
export type OmniboxScope = (typeof OMNIBOX_SCOPES)[number]

export function isOmniboxScope(value: unknown): value is OmniboxScope {
  return typeof value === 'string' && (OMNIBOX_SCOPES as readonly string[]).includes(value)
}

/** 下拉最多显示几行（Edge 是 8 行上下；再多就得靠滚动，收益不抵成本）。 */
export const OMNIBOX_LIMIT = 8
/** 主进程接受的最大行数：外壳传什么都夹在这个范围里。 */
export const OMNIBOX_MAX_LIMIT = 20
/** 参与匹配的输入上限（与 `queryHistory` 的 256 同一档）。 */
export const OMNIBOX_MAX_TEXT = 256

/**
 * 一条候选：主进程把三个来源统一成这个形状，排序只认它。
 *
 * `typedCount` / `visitCount` / `lastVisitedAt` 是历史表的聚合值；收藏夹与标签没有这些数，
 * 缺省即 0 / 0 / 0——于是"空输入"时它们自然排在访问过的网址后面（地址栏刚聚焦时先看最近访问过什么）。
 */
export interface OmniboxCandidate {
  source: OmniboxSource
  url: string
  title: string
  favicon?: string
  /** 这个网址已经在**本窗口**的某个标签里打开：回车/点击是切换，不是再开一个。 */
  tabId?: number
  typedCount?: number
  visitCount?: number
  lastVisitedAt?: number
}

/** 给外壳渲染的一条建议（只带要画的东西 + 打开方式）。 */
export interface OmniboxSuggestion {
  source: OmniboxSource
  url: string
  title: string
  favicon?: string
  tabId?: number
  /**
   * 这一行能不能被"删除"（Chromium 的 `AutocompleteMatch::deletable`）。
   *
   * 只有历史行可以：删书签会删掉用户真正想留的东西（Chromium 源码注释写的就是
   * "deleting the underlying bookmark" 不该由 ✕ 承担），标签行删了也没意义。
   */
  deletable?: boolean
}

export interface OmniboxQuery {
  text?: string
  /** 未知值一律回落到 `all`：渲染层传什么都不该让建议整个空掉。 */
  scope?: unknown
  limit?: number
}

export const omniboxChannels = {
  /** 外壳 → 主进程：要一份建议（高频调用，不走能力层审计）。 */
  suggest: 'omnibox:suggest',
  /** 外壳 → 主进程：删掉某条建议的来源数据（目前只有历史）。 */
  forget: 'omnibox:forget',
  /** 外壳 → 主进程：清空全部建议来源（历史）。 */
  clear: 'omnibox:clear'
} as const

export interface OmniboxBridge {
  suggest(query: OmniboxQuery): Promise<OmniboxSuggestion[]>
  /** 删掉这一行背后的数据；返回是否真的删掉了东西。 */
  forget(url: string): Promise<boolean>
  /** 清空全部历史（下拉里的"清除搜索记录"）。 */
  clear(): Promise<boolean>
}

/** 输入清洗：控制字符换成空格（粘贴多行文本不会把整条建议列表搞乱），再截断。 */
export function cleanOmniboxText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, OMNIBOX_MAX_TEXT)
}

export function omniboxLimit(value: unknown, fallback = OMNIBOX_LIMIT): number {
  const limit = Math.trunc(Number(value))
  if (!Number.isFinite(limit) || limit <= 0) return fallback
  return Math.min(OMNIBOX_MAX_LIMIT, limit)
}

/** URL 的展示用 host（`https://www.bing.com/search?q=x` → `www.bing.com`）。 */
export function displayHost(url: string): string {
  const parsed = URL.parse(url)
  return parsed?.host || url
}

function hostOf(url: string): string {
  return URL.parse(url)?.host?.toLocaleLowerCase() ?? ''
}

/**
 * 匹配评分：0 = 不命中。数值只用来排序，档位刻意拉开（title 前缀 > 词首 > host > 地址包含）。
 *
 * 为什么不用"子串包含 + 访问次数"两档就够：中文用户经常打拼音首字母或半个标题
 * （`摩尔` 命中「摩尔庄园」），而网址里的大小写、`www.` 前缀都不该影响命中——
 * 这几条都得有独立的档位，否则"前几天随手点过的页面"会盖掉"标题正好以关键词开头"的那条。
 */
export function matchScore(text: string, title: string, url: string): number {
  const needle = text.trim().toLocaleLowerCase()
  // 空输入：不筛选，全部候选进排序（顺序由访问权重决定，见 `rankOmnibox`）。
  if (!needle) return 1
  const name = title.toLocaleLowerCase()
  const link = url.toLocaleLowerCase()
  if (name === needle) return 1_000
  if (name.startsWith(needle)) return 900
  if (name.split(/[\s·\-_/]+/).some((word) => word.startsWith(needle))) return 800
  const host = hostOf(url)
  if (host.startsWith(needle) || host.startsWith(`www.${needle}`)) return 750
  if (link.startsWith(needle)) return 700
  const words = needle.split(/\s+/).filter(Boolean)
  if (words.length > 1 && words.every((word) => name.includes(word) || link.includes(word))) return 600
  if (name.includes(needle)) return 500
  if (link.includes(needle)) return 300
  return 0
}

/**
 * 去重 / 认网址用的 URL 键：大小写、结尾斜杠、碎片都不该让同一个网址出现两行。
 *
 * 主进程也用它把"这条历史/收藏的网址**已经开在某个标签里**"翻译成 `tabId`（切换而不是再开一个），
 * 所以它必须是导出的、且与去重同一口径——两处各写一份就会出现"下拉里两行其实是一个页面"。
 */
export function omniboxUrlKey(url: string): string {
  const [withoutHash] = url.split('#', 1)
  return (withoutHash ?? url).trim().toLocaleLowerCase().replace(/\/+$/, '')
}

interface Scored {
  suggestion: OmniboxSuggestion
  score: number
  typedCount: number
  visitCount: number
  lastVisitedAt: number
  /** 同分时的稳定次序：标签 > 历史 > 收藏夹（标签能"切换过去"，比再开一个更省事）。 */
  priority: number
}

const SOURCE_PRIORITY: Record<OmniboxSource, number> = { tab: 0, history: 1, bookmark: 2 }

function scopeSource(scope: OmniboxScope): OmniboxSource | undefined {
  if (scope === 'history') return 'history'
  if (scope === 'bookmarks') return 'bookmark'
  if (scope === 'tabs') return 'tab'
  return undefined
}

/**
 * 候选 → 建议：按范围过滤、评分、去重、排序、截断。
 *
 * 去重的规则是"同一网址只留一行，但**切换信息不能丢**"：先整表排序，再按顺序收进结果表；
 * 遇到重复 URL 时把后来者身上带的 `tabId` 补到已收的那一行上——否则一条历史记录恰好是
 * 某个标签的落地页时，"切换到这个标签页"的能力会因为历史那条排序更靠前而被吃掉。
 */
export function rankOmnibox(candidates: readonly OmniboxCandidate[], query: OmniboxQuery = {}): OmniboxSuggestion[] {
  const text = cleanOmniboxText(query.text)
  const scope = isOmniboxScope(query.scope) ? query.scope : 'all'
  const wanted = scopeSource(scope)
  const scored: Scored[] = []
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.url !== 'string' || !candidate.url) continue
    if (wanted !== undefined && candidate.source !== wanted) continue
    const score = matchScore(text, candidate.title ?? '', candidate.url)
    if (score === 0) continue
    scored.push({
      suggestion: {
        source: candidate.source,
        url: candidate.url,
        title: candidate.title || candidate.url,
        ...(candidate.favicon ? { favicon: candidate.favicon } : {}),
        ...(typeof candidate.tabId === 'number' ? { tabId: candidate.tabId } : {}),
        // 只有历史行可删（见 `OmniboxSuggestion.deletable` 的注释）。
        ...(candidate.source === 'history' ? { deletable: true } : {})
      },
      score,
      typedCount: Number(candidate.typedCount) || 0,
      visitCount: Number(candidate.visitCount) || 0,
      lastVisitedAt: Number(candidate.lastVisitedAt) || 0,
      priority: SOURCE_PRIORITY[candidate.source] ?? 3
    })
  }
  scored.sort((left, right) =>
    right.score - left.score ||
    right.typedCount - left.typedCount ||
    right.visitCount - left.visitCount ||
    right.lastVisitedAt - left.lastVisitedAt ||
    left.priority - right.priority ||
    left.suggestion.title.localeCompare(right.suggestion.title)
  )
  const limit = omniboxLimit(query.limit)
  const picked = new Map<string, OmniboxSuggestion>()
  for (const item of scored) {
    const key = omniboxUrlKey(item.suggestion.url)
    const existing = picked.get(key)
    if (existing) {
      if (existing.tabId === undefined && item.suggestion.tabId !== undefined) {
        existing.tabId = item.suggestion.tabId
      }
      /**
       * 去重后仍要"这个网址有历史"：历史行被收藏行挤掉时，`deletable` 不能被一起吃掉——
       * 否则用户看到一条来自收藏夹的同名建议，却删不掉它在历史里的那份记录。
       */
      if (item.suggestion.deletable) existing.deletable = true
      continue
    }
    if (picked.size >= limit) continue
    picked.set(key, item.suggestion)
  }
  return [...picked.values()]
}

/** 底栏三颗 chip 的文案（`all` 不画：再点一次当前项就是回到全部）。 */
export const omniboxScopeLabels: Record<Exclude<OmniboxScope, 'all'>, string> = {
  history: '历史记录',
  bookmarks: '收藏夹',
  tabs: '标签页'
}
