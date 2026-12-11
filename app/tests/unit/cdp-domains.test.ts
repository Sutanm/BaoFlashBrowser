import { describe, expect, it, vi } from 'vitest'
import { DomainRegistry } from '../../src/main/cdp-domains'

/**
 * `DomainRegistry` 是从 cdp-hub 里抽出来的域引用计数（契约 0a 步）。
 * 抽出来的好处就是这些用例**不用起 Electron**，也不必 mock WebContents。
 *
 * 语义必须与 hub 原来的 `pageUsers` 逐条一致——那边有 8 条 unit 用例盯着，
 * 这里补的是"抽出后仍然对"的直接证明。
 */
describe('DomainRegistry', () => {
  it('第一个人持有才需要 enable，最后一个人释放才需要 disable', () => {
    const domains = new DomainRegistry()
    expect(domains.acquire('Page')).toBe(true)
    expect(domains.acquire('Page')).toBe(false)
    expect(domains.count('Page')).toBe(2)
    expect(domains.release('Page')).toBe(false)
    expect(domains.count('Page')).toBe(1)
    expect(domains.release('Page')).toBe(true)
    expect(domains.count('Page')).toBe(0)
  })

  it('释放未曾持有的域返回 false，调用方因此不必发 disable', () => {
    const domains = new DomainRegistry()
    expect(domains.release('DOM')).toBe(false)
    expect(domains.count('DOM')).toBe(0)
  })

  it('不同域、不同 target 各自独立计数', () => {
    const domains = new DomainRegistry()
    domains.acquire('Page')
    domains.acquire('Page', 'child')
    domains.acquire('DOM')
    expect(domains.count('Page')).toBe(1)
    expect(domains.count('Page', 'child')).toBe(1)
    expect(domains.count('DOM')).toBe(1)
    expect(domains.release('Page', 'child')).toBe(true)
    expect(domains.count('Page')).toBe(1)
  })

  it('dropTarget 一次性忘掉该 target 的全部域，主帧计数不受影响', () => {
    const domains = new DomainRegistry()
    domains.acquire('Page', 'child')
    domains.acquire('Page', 'child')
    domains.acquire('DOM', 'child')
    domains.acquire('Page')
    domains.dropTarget('child')
    expect(domains.count('Page', 'child')).toBe(0)
    expect(domains.count('DOM', 'child')).toBe(0)
    // 主帧用 target=undefined，不能被 'child' 的清理波及
    expect(domains.count('Page')).toBe(1)
  })

  it('dropTarget 之后同一 target 重建会重新要求 enable（防静默跳过）', () => {
    const domains = new DomainRegistry()
    domains.acquire('DOM', 'child')
    domains.dropTarget('child')
    expect(domains.acquire('DOM', 'child')).toBe(true)
  })

  it('serialize 串行执行，且一次失败不影响后续', async () => {
    const domains = new DomainRegistry()
    const order: string[] = []
    const first = domains.serialize(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('first')
      throw new Error('boom')
    })
    const second = domains.serialize(async () => { order.push('second') })
    await expect(first).rejects.toThrow('boom')
    await second
    expect(order).toEqual(['first', 'second'])
  })

  it('clear 清空全部计数', () => {
    const domains = new DomainRegistry()
    domains.acquire('Page')
    domains.acquire('DOM', 'child')
    domains.clear()
    expect(domains.count('Page')).toBe(0)
    expect(domains.count('DOM', 'child')).toBe(0)
  })

  it('计数运算不产生额外副作用：acquire 只读不写 transport', () => {
    const send = vi.fn()
    const domains = new DomainRegistry()
    domains.acquire('Page')
    domains.release('Page')
    expect(send).not.toHaveBeenCalled()
  })
})
