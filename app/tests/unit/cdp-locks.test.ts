import { describe, expect, it } from 'vitest'
import { isCurrentHolder, isLocked, withExclusive } from '../../src/main/cdp-locks'

/**
 * 资源互斥（契约 H12）。纯逻辑，宿主用一个普通对象代替 WebContents。
 */
describe('ExclusiveLocks', () => {
  it('同一宿主同一资源串行：第二个在第一个结束后才开始', async () => {
    const host = {}
    const order: string[] = []
    const a = withExclusive(host, 'visual', async () => {
      order.push('a:start')
      await new Promise((r) => setTimeout(r, 20))
      order.push('a:end')
    })
    const b = withExclusive(host, 'visual', async () => {
      order.push('b:start')
      order.push('b:end')
    })
    await Promise.all([a, b])
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('排队而不是拒绝：第二个不会立刻失败', async () => {
    const host = {}
    const first = withExclusive(host, 'visual', () => new Promise<void>((r) => setTimeout(r, 30)))
    const second = withExclusive(host, 'visual', async () => 'ok')
    await expect(second).resolves.toBe('ok')
    await first
  })

  it('不同资源互不阻塞', async () => {
    const host = {}
    const order: string[] = []
    const visual = withExclusive(host, 'visual', async () => {
      await new Promise((r) => setTimeout(r, 25))
      order.push('visual')
    })
    const input = withExclusive(host, 'input', async () => { order.push('input') })
    await Promise.all([visual, input])
    // input 不等 visual
    expect(order).toEqual(['input', 'visual'])
  })

  it('不同宿主互不阻塞', async () => {
    const hostA = {}
    const hostB = {}
    const order: string[] = []
    const a = withExclusive(hostA, 'visual', async () => {
      await new Promise((r) => setTimeout(r, 25))
      order.push('A')
    })
    const b = withExclusive(hostB, 'visual', async () => { order.push('B') })
    await Promise.all([a, b])
    expect(order).toEqual(['B', 'A'])
  })

  it('内层抛错：调用方收到 reject，但后续不阻塞', async () => {
    const host = {}
    const failing = withExclusive(host, 'visual', async () => { throw new Error('boom') })
    const next = withExclusive(host, 'visual', async () => 'fine')
    await expect(failing).rejects.toThrow('boom')
    await expect(next).resolves.toBe('fine')
  })

  it('全部结束后锁条目被清理，不留残留（isLocked 归假）', async () => {
    const host = {}
    await withExclusive(host, 'visual', async () => undefined)
    // 清理是微任务，等一拍
    await new Promise((r) => setTimeout(r, 0))
    expect(isLocked(host, 'visual')).toBe(false)
  })

  it('排队期间 isLocked 为真（可用于诊断"截图被高亮挡住"）', async () => {
    const host = {}
    const running = withExclusive(host, 'visual', () => new Promise<void>((r) => setTimeout(r, 20)))
    expect(isLocked(host, 'visual')).toBe(true)
    await running
    await new Promise((r) => setTimeout(r, 0))
    expect(isLocked(host, 'visual')).toBe(false)
  })

  it('返回值原样透传', async () => {
    const host = {}
    const value = await withExclusive(host, 'visual', async () => ({ n: 42 }))
    expect(value).toEqual({ n: 42 })
  })
})

/**
 * 凭证（H18）。这一组存在的理由：只查"有没有人持锁"会把**别人的锁**当成自己的。
 */
describe('LockToken 凭证', () => {
  it('临界区内凭证是当前持有者', async () => {
    const host = {}
    await withExclusive(host, 'visual', async (lock) => {
      expect(lock.resource).toBe('visual')
      expect(isCurrentHolder(host, lock)).toBe(true)
    })
  })

  it('临界区结束后凭证失效', async () => {
    const host = {}
    let captured: { resource: string; token: symbol } | undefined
    await withExclusive(host, 'visual', async (lock) => { captured = lock })
    expect(isCurrentHolder(host, captured!)).toBe(false)
  })

  it('不同宿主的凭证互不通用', async () => {
    const hostA = {}
    const hostB = {}
    let lockA: { resource: string; token: symbol } | undefined
    await withExclusive(hostA, 'visual', async (lock) => {
      lockA = lock
      // 在 A 的临界区内，把 A 的凭证拿去问 B —— 必须不认
      expect(isCurrentHolder(hostB, lock)).toBe(false)
    })
    expect(lockA).toBeDefined()
  })

  it('同宿主不同资源的凭证互不通用', async () => {
    const host = {}
    let captured: { resource: string; token: symbol } | undefined
    await withExclusive(host, 'visual', async (lock) => { captured = lock })
    // 用 visual 的（已失效）凭证问 input 资源
    expect(isCurrentHolder(host, { resource: 'input', token: captured!.token })).toBe(false)
  })

  it('并发时后进入者的凭证才是当前持有者', async () => {
    const host = {}
    const seen: { token: symbol; current: boolean }[] = []
    let releaseFirst: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = withExclusive(host, 'visual', async (lock) => {
      await gate
      // 自己结束时检查：此时仍是自己
      seen.push({ token: lock.token, current: isCurrentHolder(host, lock) })
    })
    const second = withExclusive(host, 'visual', async (lock) => {
      seen.push({ token: lock.token, current: isCurrentHolder(host, lock) })
    })
    await Promise.resolve()
    releaseFirst()
    await Promise.all([first, second])
    // 两者在自己的临界区内都被认作当前持有者，但 token 不同
    expect(seen).toHaveLength(2)
    expect(seen[0].current).toBe(true)
    expect(seen[1].current).toBe(true)
    expect(seen[0].token).not.toBe(seen[1].token)
  })
})

