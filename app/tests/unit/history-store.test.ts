import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearHistory,
  historyUrlForVisit,
  openStore,
  queryHistory,
  queryHistorySuggestions,
  recordHistoryVisit,
  removeHistoryUrl,
  removeHistoryVisits,
  updateHistoryFavicon,
  updateHistoryTitle
} from '../../src/main/db/store'
import type { OpenedStore } from '../../src/main/db/store'

const opened: Array<{ dir: string; store: OpenedStore }> = []

async function fresh(): Promise<OpenedStore> {
  const dir = mkdtempSync(join(tmpdir(), 'bao-history-'))
  const store = await openStore({ userData: dir })
  opened.push({ dir, store })
  return store
}

afterEach(() => {
  for (const item of opened.splice(0)) {
    item.store.db.close()
    rmSync(item.dir, { recursive: true, force: true })
  }
})

describe('历史记录存储（历史表始于 schema v4，当前 v5）', () => {
  it('同一本地自然日、同一 URL 合成一行，并保留全部 visit', async () => {
    const store = await fresh()
    const base = new Date(2026, 10, 29, 10, 0).getTime()
    const first = recordHistoryVisit(store.db, 'https://example.com/a', '示例', base)
    const second = recordHistoryVisit(store.db, 'https://example.com/a', '', base + 60_000)
    recordHistoryVisit(store.db, 'https://example.org/', '另一页', base + 120_000)

    const result = queryHistory(store.db)
    expect(result.entries).toHaveLength(2)
    expect(result.entries[1]).toMatchObject({ title: '示例', visitIds: [second, first] })
    expect(result.entries[1].timestamps).toEqual([base + 60_000, base])
  })

  it('标题后到可以补写，并能按标题或 URL 搜索', async () => {
    const store = await fresh()
    const id = recordHistoryVisit(store.db, 'https://games.example/flash', '')
    updateHistoryTitle(store.db, 'https://games.example/flash', '摩尔庄园')
    expect(queryHistory(store.db, { search: '摩尔' }).entries[0]).toMatchObject({ id, title: '摩尔庄园' })
    expect(queryHistory(store.db, { search: 'games.example' }).entries).toHaveLength(1)
    expect(queryHistory(store.db, { search: '不存在' }).entries).toEqual([])
  })

  it('页面会话抓到的 favicon 可补写到历史 URL', async () => {
    const store = await fresh()
    const url = 'https://games.example/flash'
    const favicon = 'data:image/png;base64,iVBORw0KGgo='
    recordHistoryVisit(store.db, url, '游戏')
    updateHistoryFavicon(store.db, url, favicon)
    expect(queryHistory(store.db).entries[0]).toMatchObject({ url, favicon })
  })

  it('按聚合行继续分页，同毫秒多条记录不重复也不跳过', async () => {
    const store = await fresh()
    const visitedAt = Date.now() - 1_000
    for (let index = 0; index < 7; index += 1) {
      recordHistoryVisit(store.db, `https://page-${index}.example/`, `分页 ${index}`, visitedAt)
    }
    const first = queryHistory(store.db, { limit: 3 })
    expect(first).toMatchObject({ reachedBeginning: false, nextBefore: visitedAt })
    expect(first.nextBeforeId).toBeTypeOf('number')
    const second = queryHistory(store.db, {
      limit: 3,
      before: first.nextBefore,
      beforeId: first.nextBeforeId
    })
    const third = queryHistory(store.db, {
      limit: 3,
      before: second.nextBefore,
      beforeId: second.nextBeforeId
    })
    expect(second.reachedBeginning).toBe(false)
    expect(third.reachedBeginning).toBe(true)
    const urls = [...first.entries, ...second.entries, ...third.entries].map((entry) => entry.url)
    expect(urls).toHaveLength(7)
    expect(new Set(urls).size).toBe(7)
  })

  it('删除聚合行会删掉它代表的全部 visits，地址只能由 visit id 回查', async () => {
    const store = await fresh()
    const first = recordHistoryVisit(store.db, 'https://example.com/', 'Example')
    const second = recordHistoryVisit(store.db, 'https://example.com/', 'Example')
    expect(historyUrlForVisit(store.db, second)).toBe('https://example.com/')
    expect(removeHistoryVisits(store.db, [first, second])).toBe(true)
    expect(queryHistory(store.db).entries).toEqual([])
    expect(historyUrlForVisit(store.db, second)).toBeUndefined()
  })

  /**
   * 审计 P1（2026-12-05）：删除必须真的删完，不能因为内部上限只处理一部分却报成功。
   *
   * 旧实现 `ids.slice(0, 1_000)` 之后照样返回 `true`，界面于是把整行移除，而库里还剩
   * 1001 - 1000 = 1 条访问——实测复现。这里用 1001 次访问钉住"整行删除"的语义。
   */
  it('一行超过 1000 次访问时，删除会删完这一行的全部 visits', async () => {
    const store = await fresh()
    const url = 'https://many.example/game'
    const base = new Date(2026, 11, 5, 10, 0).getTime()
    for (let index = 0; index < 1_001; index += 1) {
      recordHistoryVisit(store.db, url, '游戏', base + index * 1_000)
    }
    const before = queryHistory(store.db, { limit: 10 })
    expect(before.entries).toHaveLength(1)
    expect(before.entries[0].visitIds).toHaveLength(1_001)

    expect(removeHistoryVisits(store.db, before.entries[0].visitIds)).toBe(true)
    expect(queryHistory(store.db).entries).toEqual([])
    const left = store.db.get('SELECT COUNT(*) AS count FROM history_visits')
    expect(Number(left?.count)).toBe(0)
    const urls = store.db.get('SELECT COUNT(*) AS count FROM history_urls')
    expect(Number(urls?.count)).toBe(0)
  })

  /**
   * 审计 P2（2026-12-05）：查询不能把同一个 favicon 按访问次数重复物化。
   *
   * 旧实现在 visit 层 JOIN 再在 JS 里聚合，于是 1001 条访问 × 约 87 KB 图标会让单次查询的
   * 堆增量到 83 MiB。现在聚合在 SQL 里完成、图标每个 URL 只读一次——这里用一个"读一次就
   * 不可能重复拷贝"的断言（图标字符串在结果里与源对象同一个引用不足以跨 IPC，但同一行只
   * 出现一次是硬要求），并用上限检查防回归。
   */
  it('同一 URL 的一天多次访问只聚合成一行，图标只出现一次', async () => {
    const store = await fresh()
    const url = 'https://icon.example/'
    const favicon = `data:image/png;base64,${'A'.repeat(4_000)}`
    const base = new Date(2026, 11, 5, 9, 0).getTime()
    for (let index = 0; index < 50; index += 1) recordHistoryVisit(store.db, url, '图标', base + index * 1_000)
    updateHistoryFavicon(store.db, url, favicon)

    const result = queryHistory(store.db, { limit: 10 })
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0].favicon).toBe(favicon)
    expect(result.entries[0].visitIds).toHaveLength(50)
    // 相邻的一天不合并（本地自然日口径）。
    recordHistoryVisit(store.db, url, '图标', base - 24 * 60 * 60 * 1_000)
    expect(queryHistory(store.db, { limit: 10 }).entries).toHaveLength(2)
  })

  it('超过 90 天的访问不会留存，全部清除保持表可继续写', async () => {
    const store = await fresh()
    recordHistoryVisit(store.db, 'https://old.example/', '旧页', Date.now() - 91 * 24 * 60 * 60 * 1_000)
    expect(queryHistory(store.db).entries).toEqual([])
    recordHistoryVisit(store.db, 'https://new.example/', '新页')
    clearHistory(store.db)
    expect(queryHistory(store.db).entries).toEqual([])
    expect(() => recordHistoryVisit(store.db, 'https://again.example/', '再来')).not.toThrow()
  })
})

/**
 * 地址栏建议的候选查询（2026-12-07 新增）。
 *
 * 与历史页的差别是**聚合口径**：历史页按「URL × 本地自然日」一行（删除要整行语义），
 * 下拉里同一个网址必须只有一行。`typed_count` 是"用户自己敲过几次"，
 * 它是这个下拉唯一的排序信号，所以单独钉住。
 */
describe('地址栏建议（历史候选）', () => {
  it('同一网址多天多次访问只聚合成一行，typed 只统计用户敲的那几次', async () => {
    const store = await fresh()
    const base = new Date(2026, 11, 5, 10, 0).getTime()
    recordHistoryVisit(store.db, 'https://typed.example/', '常敲的', base, true)
    recordHistoryVisit(store.db, 'https://typed.example/', '常敲的', base + 24 * 60 * 60 * 1_000, true)
    recordHistoryVisit(store.db, 'https://typed.example/', '常敲的', base + 25 * 60 * 60 * 1_000)
    recordHistoryVisit(store.db, 'https://clicked.example/', '点过的', base + 26 * 60 * 60 * 1_000)

    const rows = queryHistorySuggestions(store.db)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      url: 'https://typed.example/', title: '常敲的', typedCount: 2, visitCount: 3
    })
    expect(rows[1]).toMatchObject({ url: 'https://clicked.example/', typedCount: 0, visitCount: 1 })
  })

  it('按标题或地址过滤，且 LIKE 通配符被转义成字面量', async () => {
    const store = await fresh()
    recordHistoryVisit(store.db, 'https://games.example/flash', '摩尔庄园')
    expect(queryHistorySuggestions(store.db, { text: '摩尔' })).toHaveLength(1)
    expect(queryHistorySuggestions(store.db, { text: 'games.example' })).toHaveLength(1)
    expect(queryHistorySuggestions(store.db, { text: '不存在' })).toEqual([])
    // `%` 是 LIKE 通配符：不转义的话这里会把整张表都捞出来。
    expect(queryHistorySuggestions(store.db, { text: '%' })).toEqual([])
    expect(queryHistorySuggestions(store.db, { text: '_' })).toEqual([])
  })

  it('图标与最近访问时间一起带出来（下拉要画图标、空输入要按最近排）', async () => {
    const store = await fresh()
    const url = 'https://icon.example/'
    const favicon = 'data:image/png;base64,iVBORw0KGgo='
    const visitedAt = new Date(2026, 11, 6, 9, 0).getTime()
    recordHistoryVisit(store.db, url, '图标页', visitedAt)
    updateHistoryFavicon(store.db, url, favicon)
    expect(queryHistorySuggestions(store.db)[0]).toMatchObject({ url, favicon, lastVisitedAt: visitedAt })
  })
})

/**
 * 地址栏下拉的「删除这一条」（2026-12-07）。
 *
 * 语义是**按网址删全部访问**，不是删最近一次：只删一条 visit 的话，这个网址下一次访问
 * 又会回到下拉里，用户会觉得"删不掉"。
 */
describe('地址栏下拉的单条删除', () => {
  it('删掉某网址的全部访问，其它网址不受影响', async () => {
    const store = await fresh()
    const base = new Date(2026, 11, 6, 10, 0).getTime()
    recordHistoryVisit(store.db, 'https://keep.example/', '留着', base)
    recordHistoryVisit(store.db, 'https://drop.example/', '删掉', base)
    recordHistoryVisit(store.db, 'https://drop.example/', '删掉', base + 24 * 60 * 60 * 1_000)

    expect(removeHistoryUrl(store.db, 'https://drop.example/')).toBe('https://drop.example/')
    expect(queryHistorySuggestions(store.db).map((row) => row.url)).toEqual(['https://keep.example/'])
    // 历史页也一起没了（同一张表）。
    expect(queryHistory(store.db).entries.map((entry) => entry.url)).toEqual(['https://keep.example/'])
  })

  it('不存在的网址返回 undefined（不会把"没删到"报成成功）', async () => {
    const store = await fresh()
    expect(removeHistoryUrl(store.db, 'https://never.example/')).toBeUndefined()
    expect(removeHistoryUrl(store.db, '   ')).toBeUndefined()
  })
})
