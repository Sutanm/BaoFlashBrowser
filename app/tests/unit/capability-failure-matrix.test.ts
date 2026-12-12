import { expect, it } from 'vitest'
import { addressRecovery } from '../../src/main/cdp-address-recovery'

const write = { intent: 'write' } as const

it('not-resolved → 重新观察，或换配方次选策略', () => {
  expect(addressRecovery('not-resolved', write)).toBe('reobserve')
  expect(addressRecovery('not-resolved', { ...write, hasNextLocator: true })).toBe('next-locator')
})

it('rect-moved → 更新缓存后重试', () => {
  expect(addressRecovery('rect-moved', write)).toBe('refresh-geometry-and-retry')
})

it('not-visible → 换语义通道，或滚进视口', () => {
  expect(addressRecovery('not-visible', write)).toBe('scroll-into-view')
  expect(addressRecovery('not-visible', { ...write, canUseSemanticChannel: true })).toBe('use-semantic-channel')
})

it('ambiguous → 读可用，写先消歧', () => {
  expect(addressRecovery('ambiguous', { intent: 'read' })).toBe('read-with-ambiguity')
  expect(addressRecovery('ambiguous', write)).toBe('disambiguate-before-write')
})

it('frame-gone → 换帧或终止', () => {
  expect(addressRecovery('frame-gone', write)).toBe('stop')
  expect(addressRecovery('frame-gone', { ...write, hasAlternateFrame: true })).toBe('find-alternate-frame')
})

it('binding-stale / navigation-stale → 丢弃全部短引用，重新观察', () => {
  expect(addressRecovery('binding-stale', write)).toBe('discard-short-refs-and-reobserve')
  expect(addressRecovery('navigation-stale', write)).toBe('discard-short-refs-and-reobserve')
})

it('surface-rebuilt → 丢弃视觉引用并重新截取 surface', () => {
  expect(addressRecovery('surface-rebuilt', write)).toBe('discard-visual-refs-and-recapture')
})
