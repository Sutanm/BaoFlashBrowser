import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearHistory,
  historyUrlForVisit,
  openStore,
  queryHistory,
  recordHistoryVisit,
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

  it('删除聚合行会删掉它代表的全部 visits，地址只能由 visit id 回查', async () => {
    const store = await fresh()
    const first = recordHistoryVisit(store.db, 'https://example.com/', 'Example')
    const second = recordHistoryVisit(store.db, 'https://example.com/', 'Example')
    expect(historyUrlForVisit(store.db, second)).toBe('https://example.com/')
    expect(removeHistoryVisits(store.db, [first, second])).toBe(true)
    expect(queryHistory(store.db).entries).toEqual([])
    expect(historyUrlForVisit(store.db, second)).toBeUndefined()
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
