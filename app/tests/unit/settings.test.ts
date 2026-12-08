import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SETTINGS,
  SESSION_STARTUP_MODES,
  SETTING_KEYS,
  isLocale,
  isThemeMode,
  sanitizeSetting,
  sessionStartupLabels,
  settingsFromRows,
  settingsToRows
} from '../../src/shared/settings'

/**
 * 设置层的纯逻辑：写库前校验、坏值回落、行 ↔ 对象互转。
 *
 * 这些以前只被 `tests/data/settings-store.test.cjs`（跑真实 SQLite、11 s）间接覆盖，
 * 现在拆成毫秒级用例；数据库本身的行为仍由那条端到端用例负责。
 */
describe('sanitizeSetting', () => {
  it('接受已知键的合法取值', () => {
    expect(sanitizeSetting('theme.mode', 'dark')).toEqual({ key: 'theme.mode', value: 'dark' })
    expect(sanitizeSetting('engine.default', 'ruffle')).toEqual({ key: 'engine.default', value: 'ruffle' })
    expect(sanitizeSetting('search.engine', 'bing')).toEqual({ key: 'search.engine', value: 'bing' })
    expect(sanitizeSetting('bookmark.bar', 'always')).toEqual({ key: 'bookmark.bar', value: 'always' })
    expect(sanitizeSetting('locale', 'zh-CN')).toEqual({ key: 'locale', value: 'zh-CN' })
    expect(sanitizeSetting('locale', 'en-US')).toEqual({ key: 'locale', value: 'en-US' })
    expect(sanitizeSetting('overlay.prewarm', 'always')).toEqual({ key: 'overlay.prewarm', value: 'always' })
    expect(sanitizeSetting('tab.discard', 'never')).toEqual({ key: 'tab.discard', value: 'never' })
    expect(sanitizeSetting('session.startup', 'continue')).toEqual({ key: 'session.startup', value: 'continue' })
    expect(sanitizeSetting('omnibox.scope', 'tabs')).toEqual({ key: 'omnibox.scope', value: 'tabs' })
  })

  it('拒绝越界取值', () => {
    expect(sanitizeSetting('theme.mode', 'blue')).toBeUndefined()
    expect(sanitizeSetting('theme.mode', '')).toBeUndefined()
    expect(sanitizeSetting('engine.default', 'flash')).toBeUndefined()
    // 搜索引擎只有内置目录：别把用户自造的 id 静默接受（设置页会显示成空白）。
    expect(sanitizeSetting('search.engine', 'sogou')).toBeUndefined()
    expect(sanitizeSetting('search.engine', '')).toBeUndefined()
    expect(sanitizeSetting('locale', 'fr-FR')).toBeUndefined()
    // 收藏夹栏只有三档（Edge 的「显示收藏夹栏」）：别把 Chromium 的两个布尔 pref 名字当值收下。
    expect(sanitizeSetting('bookmark.bar', 'show_on_all_tabs')).toBeUndefined()
    expect(sanitizeSetting('bookmark.bar', '')).toBeUndefined()
    expect(sanitizeSetting('tab.discard', 'aggressive')).toBeUndefined()
    // 启动行为只有两档：别把 Chrome 的 "restore" 之类写法当成合法值静默接受。
    expect(sanitizeSetting('session.startup', 'restore')).toBeUndefined()
    expect(sanitizeSetting('session.startup', 'Continue')).toBeUndefined()
    // 地址栏筛选只有那四档：`all` 之外都是来源名，别把 UI 文案当值收下。
    expect(sanitizeSetting('omnibox.scope', 'history')).toEqual({ key: 'omnibox.scope', value: 'history' })
    expect(sanitizeSetting('omnibox.scope', 'favorites')).toBeUndefined()
    expect(sanitizeSetting('omnibox.scope', '')).toBeUndefined()
  })

  it('默认缩放只认预设档位（数字与数字串都接受）', () => {
    expect(sanitizeSetting('zoom.default', 1.25)).toEqual({ key: 'zoom.default', value: 1.25 })
    expect(sanitizeSetting('zoom.default', '1.5')).toEqual({ key: 'zoom.default', value: 1.5 })
    expect(sanitizeSetting('zoom.default', '1')).toEqual({ key: 'zoom.default', value: 1 })
    // 113% 这类「按 Ctrl+± 永远回不去」的值必须拒绝（与 Chromium 设置页同一张表）。
    expect(sanitizeSetting('zoom.default', 1.13)).toBeUndefined()
    expect(sanitizeSetting('zoom.default', 0)).toBeUndefined()
    expect(sanitizeSetting('zoom.default', 6)).toBeUndefined()
    expect(sanitizeSetting('zoom.default', '')).toBeUndefined()
    expect(sanitizeSetting('zoom.default', 'abc')).toBeUndefined()
    expect(sanitizeSetting('zoom.default', Number.NaN)).toBeUndefined()
    expect(sanitizeSetting('zoom.default', null)).toBeUndefined()
  })

  it('拒绝非字符串值（数据库被写坏时不会污染设置）', () => {
    expect(sanitizeSetting('theme.mode', 1)).toBeUndefined()
    expect(sanitizeSetting('theme.mode', null)).toBeUndefined()
    expect(sanitizeSetting('engine.default', { engine: 'ruffle' })).toBeUndefined()
    expect(sanitizeSetting('session.startup', true)).toBeUndefined()
  })

  it('拒绝未知键', () => {
    expect(sanitizeSetting('theme.brightness', 'high')).toBeUndefined()
    expect(sanitizeSetting(undefined, 'dark')).toBeUndefined()
  })
})

describe('settingsFromRows', () => {
  it('空表回落到默认值', () => {
    expect(settingsFromRows([])).toEqual(DEFAULT_SETTINGS)
  })

  /**
   * 收藏夹横条的默认档必须是「仅在新标签页上显示」。
   *
   * 这条单独钉住，因为它是一个**产品裁决**（对齐全家桶）：横条白占 32px，日常浏览时没有
   * 信息量。改成 `always` 会让每个网页都少一行可视区，改代码时必须有用例挡一下。
   */
  it('收藏夹横条默认只在新标签页上显示', () => {
    expect(DEFAULT_SETTINGS.bookmarkBar).toBe('ntp')
    expect(settingsFromRows([]).bookmarkBar).toBe('ntp')
    // 老库里没有这一行（`bookmark.bar` 是 2026-11-26 新增的键）时同样回落到默认档。
    expect(settingsFromRows([{ key: 'theme.mode', value: 'light' }]).bookmarkBar).toBe('ntp')
  })

  it('启动行为默认是 newtab（正常退出后重启不恢复）', () => {
    expect(DEFAULT_SETTINGS.sessionStartup).toBe('newtab')
  })

  it('启动选项的文案不带括号说明（细节归文档，不进控件标签）', () => {
    for (const mode of SESSION_STARTUP_MODES) {
      expect(sessionStartupLabels[mode]).not.toMatch(/[（(]/)
    }
    expect(sessionStartupLabels.newtab).toBe('打开新标签页')
    expect(sessionStartupLabels.continue).toBe('打开上一个会话中的标签页')
  })

  it('逐行覆盖，坏值单独丢弃', () => {
    const settings = settingsFromRows([
      { key: 'theme.mode', value: 'light' },
      { key: 'engine.default', value: 'nope' },
      { key: 'locale', value: 'zh-CN' },
      { key: 'unknown.key', value: 'x' }
    ])
    // 默认值从 DEFAULT_SETTINGS 取，别在这里硬编码档位：`overlay.prewarm` 的默认值会随产品决策变
    // （2026-11-25 从 auto 改成 always：共享进程下常驻只值 +5–6 MB），这条用例要断言的是
    // "坏值回落到默认"，不是"默认是哪一档"。
    expect(settings).toEqual({
      ...DEFAULT_SETTINGS,
      themeMode: 'light'
    })
  })

  it('老库里残留的 `auto` 预热档被丢弃并回落到默认（删档不需要迁移脚本）', () => {
    const settings = settingsFromRows([
      { key: 'overlay.prewarm', value: 'auto' },
      { key: 'tab.discard', value: 'auto' }
    ])
    // 2026-11-26：预热由三档收敛成开关，中间档 `auto` 从取值域里删掉。
    // 磁盘上残留的 `auto` 不该让整份设置报废，也不该被当成"关"，回落到默认档即可。
    expect(settings.overlayPrewarm).toBe(DEFAULT_SETTINGS.overlayPrewarm)
    expect(settings.overlayPrewarm).toBe('always')
  })

  it('同一个键出现多次时后者生效（迁移/重复写不会留两份状态）', () => {
    const settings = settingsFromRows([
      { key: 'theme.mode', value: 'dark' },
      { key: 'theme.mode', value: 'light' }
    ])
    expect(settings.themeMode).toBe('light')
  })
})

describe('settingsToRows', () => {
  it('摊成固定的行，键名与表一致', () => {
    const rows = settingsToRows({
      themeMode: 'dark', defaultEngine: 'ruffle', searchEngine: 'bing', locale: 'zh-CN',
      overlayPrewarm: 'never', tabDiscard: 'auto', sessionStartup: 'newtab', bookmarkBar: 'always',
      omniboxScope: 'history',
      downloadsToolbarPinned: true, historyToolbarPinned: false,
      downloadDirectory: 'D:\\Downloads', downloadAskWhere: false, downloadCompletionNotice: true,
      defaultZoomFactor: 1.25
    })
    expect(rows).toEqual([
      { key: 'overlay.prewarm', value: 'never' },
      { key: 'tab.discard', value: 'auto' },
      { key: 'session.startup', value: 'newtab' },
      { key: 'theme.mode', value: 'dark' },
      { key: 'engine.default', value: 'ruffle' },
      { key: 'search.engine', value: 'bing' },
      { key: 'bookmark.bar', value: 'always' },
      { key: 'omnibox.scope', value: 'history' },
      { key: 'toolbar.downloads-pinned', value: 'true' },
      { key: 'download.directory', value: 'D:\\Downloads' },
      { key: 'download.ask-where', value: 'false' },
      { key: 'download.completion-notice', value: 'true' },
      { key: 'toolbar.history-pinned', value: 'false' },
      { key: 'zoom.default', value: '1.25' },
      { key: 'locale', value: 'zh-CN' }
    ])
    expect(rows.map((row) => row.key).sort()).toEqual([...SETTING_KEYS].sort())
  })

  it('与 settingsFromRows 互逆', () => {
    const original = {
      themeMode: 'light' as const, defaultEngine: 'ruffle' as const, locale: 'zh-CN' as const,
      searchEngine: 'google' as const, overlayPrewarm: 'always' as const, tabDiscard: 'auto' as const,
      sessionStartup: 'continue' as const, bookmarkBar: 'never' as const, omniboxScope: 'tabs' as const,
      downloadsToolbarPinned: false, historyToolbarPinned: true,
      downloadDirectory: '', downloadAskWhere: true, downloadCompletionNotice: false,
      defaultZoomFactor: 1.5
    }
    expect(settingsFromRows(settingsToRows(original))).toEqual(original)
  })
})

describe('类型守卫', () => {
  it('isThemeMode / isLocale 只认已知取值', () => {
    for (const mode of ['system', 'light', 'dark']) expect(isThemeMode(mode)).toBe(true)
    expect(isThemeMode('auto')).toBe(false)
    expect(isLocale('zh-CN')).toBe(true)
    expect(isLocale('zh-cn')).toBe(false)
  })
})
