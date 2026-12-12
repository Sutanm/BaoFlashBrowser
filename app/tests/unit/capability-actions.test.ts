import { describe, expect, it } from 'vitest'
import { runActionabilityChecks, CHECK_FAILURE } from '../../src/main/capability-action-checks'
import { runPageAction, type ActionWorld } from '../../src/main/capability-actions'

/**
 * 动作前检查与执行器（A4 第一刀）。
 *
 * 重点验证三件事：
 * 1. 六项检查**逐项**能拦住，且拦下来时**不产生副作用**；
 * 2. `force` 只跳 `stable` / `receives-events`，不跳 `visible` / `enabled`；
 * 3. `visible` 与 `opaque` 不混用：`opacity:0` 的元素仍然可以点。
 */

const good = {
  rect: [10, 20, 100, 30] as const,
  display: 'block',
  visibility: 'visible',
  animating: false,
  receivesEvents: true,
  disabled: false,
  inert: false
}

/** 记录副作用，验证"检查没过就不该有副作用"。 */
function fakeWorld(over: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = []
  const world: ActionWorld = {
    probe: async () => (over.probe === undefined ? { ...good } : (over.probe as never)),
    click: async () => { calls.push('click') },
    type: async () => { calls.push('type') },
    key: async () => { calls.push('key') },
    scroll: async () => { calls.push('scroll') },
    now: () => 1000
  }
  return { world, calls }
}

describe('动作前检查（六项）', () => {
  it('全通过时不报失败', () => {
    const outcome = runActionabilityChecks(good)
    expect(outcome.failed).toBeUndefined()
    expect(outcome.passed).toContain('visible')
    expect(outcome.passed).toContain('receives-events')
  })

  it.each([
    ['display:none', { display: 'none' }, 'not-visible'],
    ['visibility:hidden', { visibility: 'hidden' }, 'not-visible'],
    ['零面积', { rect: [0, 0, 0, 10] as const }, 'not-visible'],
    ['无几何', { rect: null }, 'not-visible'],
    ['动画中', { animating: true }, 'not-stable'],
    ['被遮挡', { receivesEvents: false }, 'not-receiving'],
    ['已禁用', { disabled: true }, 'not-enabled'],
    ['inert 子树', { inert: true }, 'not-inert']
  ])('%s → 报 %s', (_label, patch, expected) => {
    const outcome = runActionabilityChecks({ ...good, ...(patch as object) })
    expect(outcome.failed?.failure).toBe(expected)
  })

  it('`opacity` 不参与 visible 判定（opacity:0 仍可点）', () => {
    // 这是 §6.6 的落点：visible 看有没有渲染面，不看透明不透明。
    const outcome = runActionabilityChecks({ ...good, opacity: 0 } as never)
    expect(outcome.failed).toBeUndefined()
  })

  it('需要可编辑时，不可编辑会拦下来', () => {
    // 没有 needsEditable 时不查 editable（那是点击的语义，见下一条）
    expect(runActionabilityChecks({ ...good, editable: false }, {}).failed).toBeUndefined()
    expect(runActionabilityChecks({ ...good, needsEditable: true, editable: false }).failed?.failure).toBe('not-editable')
    expect(runActionabilityChecks({ ...good, needsEditable: true, editable: true }).failed).toBeUndefined()
  })

  it('不需要可编辑时不检查 editable（点击按钮不算输入）', () => {
    const outcome = runActionabilityChecks({ ...good, editable: false })
    expect(outcome.failed).toBeUndefined()
  })

  it('force 只跳过 stable 与 receives-events', () => {
    const outcome = runActionabilityChecks({ ...good, animating: true, receivesEvents: false }, { force: true })
    expect(outcome.failed).toBeUndefined()
    expect(outcome.skipped).toContain('stable')
    expect(outcome.skipped).toContain('receives-events')
  })

  it('force 不跳过 visible 与 enabled（否则点一个不存在的东西也叫成功）', () => {
    expect(runActionabilityChecks({ ...good, display: 'none' }, { force: true }).failed?.failure).toBe('not-visible')
    expect(runActionabilityChecks({ ...good, disabled: true }, { force: true }).failed?.failure).toBe('not-enabled')
  })

  it('检查项与失败码一一对应', () => {
    expect(CHECK_FAILURE.visible).toBe('not-visible')
    expect(CHECK_FAILURE['receives-events']).toBe('not-receiving')
    expect(CHECK_FAILURE.stable).toBe('not-stable')
    expect(CHECK_FAILURE.enabled).toBe('not-enabled')
    expect(CHECK_FAILURE.editable).toBe('not-editable')
    expect(CHECK_FAILURE['not-inert']).toBe('not-inert')
  })
})

describe('执行器', () => {
  it('检查通过才产生副作用，回执带通过项与耗时', async () => {
    const { world, calls } = fakeWorld()
    const receipt = await runPageAction('page.click', {}, world, { targetId: '42' })
    expect(calls).toEqual(['click'])
    expect(receipt.effective).toBe(true)
    expect(receipt.passedChecks).toContain('visible')
    expect(receipt.point).toEqual({ x: 60, y: 35 })
    expect(receipt.elapsedMs).toBe(0)   // now() 恒定 ⇒ 0
  })

  it('检查没过就**不产生副作用**（这是"点了没反应"可解释的前提）', async () => {
    const { world, calls } = fakeWorld({ probe: { ...good, receivesEvents: false } })
    const receipt = await runPageAction('page.click', {}, world, { targetId: '42' })
    expect(calls).toEqual([])
    expect(receipt.effective).toBe(false)
    expect(receipt.failure?.code).toBe('not-receiving')
    expect(receipt.failure?.retriable).toBe(false)
  })

  it('目标不存在报 not-found（可重试），而不是"不可见"', async () => {
    const { world, calls } = fakeWorld({ probe: null })
    const receipt = await runPageAction('page.click', {}, world, { targetId: 'gone' })
    expect(calls).toEqual([])
    expect(receipt.failure?.code).toBe('not-found')
    expect(receipt.failure?.retriable).toBe(true)
  })

  it('force 跳过被遮挡，仍然点击', async () => {
    const { world, calls } = fakeWorld({ probe: { ...good, receivesEvents: false } })
    const receipt = await runPageAction('page.click', { force: true }, world, { targetId: '42' })
    expect(calls).toEqual(['click'])
    expect(receipt.skippedChecks).toContain('receives-events')
  })

  it('page.type 要求可编辑：不可编辑时不输入', async () => {
    const { world, calls } = fakeWorld({ probe: { ...good, editable: false } })
    const receipt = await runPageAction('page.type', { text: 'hi' }, world, { targetId: '42' })
    expect(calls).toEqual([])
    expect(receipt.failure?.code).toBe('not-editable')
  })

  it('page.type 可编辑时输入', async () => {
    const { world, calls } = fakeWorld({ probe: { ...good, editable: true } })
    const receipt = await runPageAction('page.type', { text: 'hi' }, world, { targetId: '42' })
    // 先点一下目标再输入：编辑命令需要 frame 级编辑焦点，只能靠真实点击拿到。
    expect(calls).toEqual(['click', 'type'])
    expect(receipt.effective).toBe(true)
  })

  it('page.key 不需要目标', async () => {
    const { world, calls } = fakeWorld()
    const receipt = await runPageAction('page.key', { keys: 'Enter' }, world)
    expect(calls).toEqual(['key'])
    expect(receipt.effective).toBe(true)
  })

  it('page.key 空按键不当成功', async () => {
    const { world, calls } = fakeWorld()
    const receipt = await runPageAction('page.key', { keys: '' }, world)
    expect(calls).toEqual([])
    expect(receipt.effective).toBe(false)
  })

  it('page.scroll 不需要目标', async () => {
    const { world, calls } = fakeWorld()
    const receipt = await runPageAction('page.scroll', { deltaY: 300 }, world)
    expect(calls).toEqual(['scroll'])
    expect(receipt.effective).toBe(true)
  })

  it('需要目标却拿不到目标 ⇒ address-stale（要求重新观察，不猜）', async () => {
    const { world, calls } = fakeWorld()
    const receipt = await runPageAction('page.click', {}, world)
    expect(calls).toEqual([])
    expect(receipt.failure?.code).toBe('address-stale')
  })
})

describe('OOPIF 键盘输入的护栏', () => {
  /**
   * 外部实测（orca #29000）：焦点在跨站点 iframe 里时 `webContents.insertText`
   * 会把**渲染进程打崩**；而主会话发出的键也不会路由进 OOPIF。
   * 所以 `page.type` 在 OOPIF 上必须**拒绝**，不能冒险插入。
   */
  it('OOPIF 上的 page.type 明确拒绝，且不产生任何副作用', async () => {
    const calls: string[] = []
    const world: ActionWorld = {
      probe: async () => ({
        rect: [0, 0, 10, 10] as const,
        receivesEvents: true,
        editable: true,
        oopif: true,
        skipChecks: ['receives-events'] as const
      }),
      click: async () => { calls.push('click') },
      type: async () => { calls.push('type') },
      key: async () => { calls.push('key') },
      scroll: async () => { calls.push('scroll') },
      now: () => 1000
    }
    const receipt = await runPageAction('page.type', { text: 'x' }, world, { targetId: '42' })
    expect(calls).toEqual([])
    expect(receipt.effective).toBe(false)
    expect(receipt.failure?.code).toBe('frame-unsupported')
    expect(receipt.frameFailure).toBe('oopif-keyboard-unsupported')
  })

  it('OOPIF 上的 page.click 仍然放行（点击通道是好的）', async () => {
    const calls: string[] = []
    const world: ActionWorld = {
      probe: async () => ({
        rect: [0, 0, 10, 10] as const,
        receivesEvents: true,
        oopif: true,
        skipChecks: ['receives-events'] as const
      }),
      click: async () => { calls.push('click') },
      type: async () => { calls.push('type') },
      key: async () => { calls.push('key') },
      scroll: async () => { calls.push('scroll') },
      now: () => 1000
    }
    const receipt = await runPageAction('page.click', {}, world, { targetId: '42' })
    expect(calls).toEqual(['click'])
    expect(receipt.effective).toBe(true)
  })
})

describe('效果验证（no-effect）', () => {
  /**
   * 这条是被真实失败逼出来的：OOPIF 那次 `effective: true` 但文本没进去（§10.13）。
   * 对文本输入框，"输完值没变"就是没生效的硬证据。
   */
  function worldWithValues(before: string | undefined, after: string | undefined, calls: string[]) {
    let reads = 0
    const world: ActionWorld = {
      probe: async () => {
        reads += 1
        const value = reads === 1 ? before : after
        return { rect: [0, 0, 10, 10] as const, receivesEvents: true, editable: true, ...(value === undefined ? {} : { value }) }
      },
      click: async () => { calls.push('click') },
      type: async () => { calls.push('type') },
      key: async () => { calls.push('key') },
      scroll: async () => { calls.push('scroll') },
      now: () => 1000
    }
    return world
  }

  it('值没变 ⇒ 判 no-effect（不可重试）', async () => {
    const calls: string[] = []
    const receipt = await runPageAction('page.type', { text: 'hello' }, worldWithValues('', '', calls), { targetId: '1' })
    expect(calls).toContain('type')
    expect(receipt.effective).toBe(false)
    expect(receipt.failure?.code).toBe('no-effect')
    expect(receipt.failure?.retriable).toBe(false)
  })

  it('值变了 ⇒ 正常生效', async () => {
    const calls: string[] = []
    const receipt = await runPageAction('page.type', { text: 'hello' }, worldWithValues('', 'hello', calls), { targetId: '1' })
    expect(receipt.effective).toBe(true)
    expect(receipt.failure).toBeUndefined()
  })

  it('读不到 value 时不判 no-effect（看不见 ≠ 没生效）', async () => {
    const calls: string[] = []
    const receipt = await runPageAction('page.type', { text: 'hello' }, worldWithValues(undefined, undefined, calls), { targetId: '1' })
    expect(receipt.effective).toBe(true)
  })
})
