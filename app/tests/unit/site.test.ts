import { describe, expect, it } from 'vitest'
import { registrableDomain } from '../../src/shared/site'

/**
 * 可注册域（`main/crossdomain-rules.ts` 用它判 Ruffle 的跨域读取范围）。
 *
 * 历史上的 `siteBoundary()` / `isSameSite()`（弹窗同站准入）已于 2026-12-07 删除，
 * 见 `docs/discussions/2026-12-07-popup-policy-plan.md`；判据搬到 `main/popup-policy.ts`。
 */
describe('registrableDomain', () => {
  it('普通域名取末两段', () => {
    expect(registrableDomain('www.example.com')).toBe('example.com')
    expect(registrableDomain('example.com')).toBe('example.com')
    expect(registrableDomain('game.a.example.com')).toBe('example.com')
  })

  it('多段公共后缀取末三段', () => {
    expect(registrableDomain('game.example.com.cn')).toBe('example.com.cn')
    expect(registrableDomain('a.b.com.cn')).toBe('b.com.cn')
    expect(registrableDomain('shop.example.co.uk')).toBe('example.co.uk')
  })

  it('托管域后缀按公共后缀处理（github.io 上的两个用户是不同站点）', () => {
    expect(registrableDomain('alice.github.io')).toBe('alice.github.io')
    expect(registrableDomain('bob.github.io')).not.toBe(registrableDomain('alice.github.io'))
  })

  it('大小写与结尾点归一', () => {
    expect(registrableDomain('Game.Example.COM.')).toBe('example.com')
  })

  it('IP 与单标签主机原样返回，空/带端口输入返回空串', () => {
    expect(registrableDomain('127.0.0.1')).toBe('127.0.0.1')
    expect(registrableDomain('localhost')).toBe('localhost')
    expect(registrableDomain('example.com:8080')).toBe('')
    expect(registrableDomain('')).toBe('')
  })
})
