import { describe, expect, it } from 'vitest'
import { browserFailureText } from '../../src/shared/browser'
import { downloadFailures } from '../../src/shared/downloads'
import { engineLabels, engineSourceLabels, engineSwitchLabels } from '../../src/shared/engine'
import { translate } from '../../src/shared/i18n'
import english from '../../src/shared/locales/en-US.json'
import { searchEngineLabels } from '../../src/shared/search'
import {
  bookmarkBarHint, bookmarkBarModeLabels, discardModeLabels, prewarmModeSummaries,
  prewarmToggleHint, sessionStartupLabels, themeModeLabels
} from '../../src/shared/settings'
import { TAB_GROUP_COLORS } from '../../src/shared/tab-groups'

const interfaceSources = import.meta.glob([
  '../../src/renderer/*.vue', '../../src/main/browser-window.ts',
  '../../src/main/browser-window/ipc.ts', '../../src/main/browser-window/internal-ui.ts',
  '../../src/main/downloads.ts'
], { eager: true, query: '?raw', import: 'default' }) as Record<string, string>

describe('browser interface translations', () => {
  it('includes English translations for all literal message keys and shared download and browser errors', () => {
    const keys = new Set<string>([
      ...Object.values(browserFailureText),
      ...Object.values(downloadFailures).map(({ text }) => text),
      ...Object.values(TAB_GROUP_COLORS).map(({ label }) => label),
      bookmarkBarHint, prewarmToggleHint,
      ...[
        engineLabels, engineSourceLabels, engineSwitchLabels, searchEngineLabels, bookmarkBarModeLabels,
        discardModeLabels, prewarmModeSummaries, sessionStartupLabels, themeModeLabels
      ].flatMap((labels) => Object.values(labels).filter((label) => /\p{Script=Han}/u.test(label)))
    ])
    for (const source of Object.values(interfaceSources)) {
      for (const [, , key] of source.matchAll(/\b(?:t|uiText|translate)\(\s*(?:[\w().]+\.locale,\s*)?(['"])((?:\\.|[^'"\\\n])*)\1/g)) {
        keys.add(key.replace(/\\\\/g, '\\'))
      }
    }
    expect([...keys].filter((key) => !Object.hasOwn(english, key))).toEqual([])
  })

  it('preserves placeholders and does not reinterpret placeholder-like text inside data', () => {
    for (const [source, message] of Object.entries(english)) {
      const placeholders = (text: string) => text.match(/\{\d+\}/g)?.sort() ?? []
      expect(placeholders(message), source).toEqual(placeholders(source))
    }
    expect(translate('en-US', '搜索「{0}」', '{1}')).toBe('Search for “{1}”')
    expect(translate('zh-CN', '下载')).toBe('下载')
    expect(translate('en-US', '个标签页。')).toBe('')
  })
})
