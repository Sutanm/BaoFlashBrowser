import { describe, expect, it } from 'vitest'
import {
  OMNIBOX_LIMIT,
  OMNIBOX_MAX_LIMIT,
  cleanOmniboxText,
  displayHost,
  isOmniboxScope,
  matchScore,
  omniboxLimit,
  omniboxUrlKey,
  rankOmnibox
} from '../../src/shared/omnibox'
import type { OmniboxCandidate } from '../../src/shared/omnibox'

/**
 * 地址栏建议的纯逻辑：匹配评分、跨来源排序、去重、筛选。
 *
 * 这些规则以前只存在于"看起来随便写写"的排序里，踩过的坑都在下面钉住：
 * ① 中文标题前缀必须压过"访问次数更多但只是子串命中"的旧页面；
 * ② 同一个网址在历史与收藏夹里各有一条时只能出现一行，但"已开在标签里"的信息不能丢；
 * ③ 空输入（刚聚焦地址栏）要按"敲过 > 来过 > 最近"排，而不是按来源。
 */

function history(overrides: Partial<OmniboxCandidate> = {}): OmniboxCandidate {
  return { source: 'history', url: 'https://games.example/flash', title: '摩尔庄园', ...overrides }
}

describe('cleanOmniboxText', () => {
  it('控制字符换成空格、去首尾空白、截断到 256', () => {
    expect(cleanOmniboxText('  摩尔\n庄园  ')).toBe('摩尔 庄园')
    expect(cleanOmniboxText('a\u0000b')).toBe('a b')
    expect(cleanOmniboxText('x'.repeat(400))).toHaveLength(256)
    expect(cleanOmniboxText(undefined)).toBe('')
    expect(cleanOmniboxText(42)).toBe('')
  })
})

describe('omniboxLimit / isOmniboxScope / displayHost', () => {
  it('行数被夹在 1..OMNIBOX_MAX_LIMIT，非法值回落到默认', () => {
    expect(omniboxLimit(3)).toBe(3)
    expect(omniboxLimit(0)).toBe(OMNIBOX_LIMIT)
    expect(omniboxLimit(Number.NaN)).toBe(OMNIBOX_LIMIT)
    expect(omniboxLimit(999)).toBe(OMNIBOX_MAX_LIMIT)
  })

  it('范围只认四个值', () => {
    for (const scope of ['all', 'history', 'bookmarks', 'tabs']) expect(isOmniboxScope(scope)).toBe(true)
    expect(isOmniboxScope('favorites')).toBe(false)
    expect(isOmniboxScope(undefined)).toBe(false)
  })

  it('展示用 host 取不出来时退回原文', () => {
    expect(displayHost('https://www.bing.com/search?q=1')).toBe('www.bing.com')
    expect(displayHost('not a url')).toBe('not a url')
  })
})

describe('matchScore', () => {
  it('空输入不筛选（所有候选同分）', () => {
    expect(matchScore('', '随便', 'https://a.example/')).toBe(1)
  })

  it('标题前缀 > 词首 > 域名 > 地址包含 > 标题包含', () => {
    const exact = matchScore('摩尔', '摩尔', 'https://a.example/')
    const prefix = matchScore('摩尔', '摩尔庄园', 'https://a.example/')
    const word = matchScore('庄园', '摩尔 · 庄园', 'https://a.example/')
    const host = matchScore('games', '随便', 'https://games.example/x')
    const urlPart = matchScore('flash', '随便', 'https://a.example/flash')
    const titlePart = matchScore('庄园', '摩尔庄园', 'https://a.example/')
    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(word)
    expect(word).toBeGreaterThan(host)
    expect(host).toBeGreaterThan(urlPart)
    expect(titlePart).toBeGreaterThan(urlPart)
  })

  it('大小写与 www. 前缀不影响命中', () => {
    expect(matchScore('BING', '随便', 'https://bing.com/')).toBeGreaterThan(0)
    expect(matchScore('bing', '随便', 'https://www.bing.com/')).toBeGreaterThan(0)
  })

  it('多词输入只要都出现就算命中', () => {
    expect(matchScore('摩尔 庄园', '摩尔庄园小游戏', 'https://a.example/')).toBeGreaterThan(0)
    expect(matchScore('摩尔 不存在', '摩尔庄园', 'https://a.example/')).toBe(0)
  })

  it('完全无关返回 0', () => {
    expect(matchScore('淘宝', '摩尔庄园', 'https://games.example/flash')).toBe(0)
  })
})

describe('rankOmnibox', () => {
  it('空输入按「敲过 > 来过 > 最近」排，来源不参与优先级', () => {
    const ranked = rankOmnibox([
      history({ url: 'https://typed.example/', title: '常敲', typedCount: 3, visitCount: 3, lastVisitedAt: 1 }),
      history({ url: 'https://clicked.example/', title: '常点', typedCount: 0, visitCount: 9, lastVisitedAt: 2 }),
      history({ url: 'https://fresh.example/', title: '刚看过', typedCount: 0, visitCount: 1, lastVisitedAt: 3 })
    ])
    expect(ranked.map((item) => item.url)).toEqual([
      'https://typed.example/', 'https://clicked.example/', 'https://fresh.example/'
    ])
  })

  it('标题命中压过访问次数（评分优先于权重）', () => {
    const ranked = rankOmnibox([
      history({ url: 'https://old.example/', title: '老页面 · 摩尔庄园攻略', typedCount: 0, visitCount: 99, lastVisitedAt: 9 }),
      history({ url: 'https://new.example/', title: '摩尔庄园', typedCount: 0, visitCount: 1, lastVisitedAt: 1 })
    ], { text: '摩尔庄园' })
    expect(ranked[0]?.url).toBe('https://new.example/')
  })

  it('同一网址只出现一行，且保留「已开在标签里」的信息', () => {
    const ranked = rankOmnibox([
      history({ url: 'https://games.example/flash/', title: '摩尔庄园', typedCount: 5, visitCount: 5 }),
      { source: 'bookmark', url: 'https://games.example/flash', title: '摩尔庄园（收藏）' },
      { source: 'tab', url: 'https://games.example/flash', title: '摩尔庄园', tabId: 7 }
    ], { text: '摩尔' })
    expect(ranked).toHaveLength(1)
    expect(ranked[0]).toMatchObject({ url: 'https://games.example/flash/', tabId: 7 })
  })

  it('筛选只留对应来源；未知档位当作不过滤', () => {
    const candidates: OmniboxCandidate[] = [
      history({ url: 'https://h.example/', title: '历史' }),
      { source: 'bookmark', url: 'https://b.example/', title: '收藏' },
      { source: 'tab', url: 'https://t.example/', title: '标签', tabId: 3 }
    ]
    expect(rankOmnibox(candidates, { scope: 'history' }).map((item) => item.source)).toEqual(['history'])
    expect(rankOmnibox(candidates, { scope: 'bookmarks' }).map((item) => item.source)).toEqual(['bookmark'])
    expect(rankOmnibox(candidates, { scope: 'tabs' }).map((item) => item.source)).toEqual(['tab'])
    expect(rankOmnibox(candidates, { scope: 'nonsense' })).toHaveLength(3)
    expect(rankOmnibox(candidates)).toHaveLength(3)
  })

  it('按 limit 截断，默认 8 行', () => {
    const many = Array.from({ length: 30 }, (_, index) => history({
      url: `https://page-${index}.example/`, title: `页面 ${index}`, visitCount: index, lastVisitedAt: index
    }))
    expect(rankOmnibox(many)).toHaveLength(OMNIBOX_LIMIT)
    expect(rankOmnibox(many, { limit: 3 })).toHaveLength(3)
    expect(rankOmnibox(many, { limit: 500 })).toHaveLength(OMNIBOX_MAX_LIMIT)
  })

  it('没有标题时用地址兜底（下拉里不会出现空行）', () => {
    const ranked = rankOmnibox([history({ title: '' })], { text: 'games' })
    expect(ranked[0]?.title).toBe('https://games.example/flash')
  })

  it('URL 键忽略大小写、结尾斜杠与碎片', () => {
    expect(omniboxUrlKey('HTTPS://A.example/x/#top')).toBe('https://a.example/x')
    expect(omniboxUrlKey('https://a.example/x/')).toBe(omniboxUrlKey('https://a.example/x'))
  })

  /**
   * 可删标记（Chromium 的 `AutocompleteMatch::deletable`）：
   * 只有历史行可删；书签行不给，因为那颗 ✕ 不该顺手删掉用户真正想留的东西。
   */
  it('只有历史行带 deletable', () => {
    const ranked = rankOmnibox([
      history({ url: 'https://h.example/', title: '历史' }),
      { source: 'bookmark', url: 'https://b.example/', title: '收藏' },
      { source: 'tab', url: 'https://t.example/', title: '标签', tabId: 3 }
    ])
    const bySource = new Map(ranked.map((item) => [item.source, item]))
    expect(bySource.get('history')?.deletable).toBe(true)
    expect(bySource.get('bookmark')?.deletable).toBeUndefined()
    expect(bySource.get('tab')?.deletable).toBeUndefined()
  })

  it('去重后「可删」不会被挤掉：收藏行盖住历史行时仍然可删', () => {
    const ranked = rankOmnibox([
      // 收藏行标题前缀命中分数更高，排序会压在历史行前面，去重时它被收进结果表。
      { source: 'bookmark', url: 'https://same.example/', title: '同一个' },
      history({ url: 'https://same.example/', title: '同一个页面' })
    ], { text: '同一个' })
    expect(ranked).toHaveLength(1)
    expect(ranked[0]?.deletable).toBe(true)
  })
})
