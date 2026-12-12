import { describe, expect, it } from 'vitest'
import { describeActions, describeAction, ACTION_FAILURE_TEXT, type ActionFailureCode } from '../../src/main/capability-descriptors'
import { CONSUMED_PARAMS } from '../../src/main/capability-actions'
import { PAGE_ACTION_NAMES, type PageActionName } from '../../src/shared/capability'

/**
 * 动作自描述的反向校验（A4 §6.3）。
 *
 * 这一组测试的目的不是"描述符对不对"，而是**让遗漏在测试期暴露**：
 * 执行器加了动作却没描述符、描述符里有多余参数、失败码没有文案——
 * 任何一边多一个少一个都要变红，而不是等做 UI 时才发现。
 */
describe('页面动作的自描述', () => {
  const actions = describeActions()

  it('每个页面动作都有描述符', () => {
    const described = new Set(actions.map((action) => action.name))
    for (const name of PAGE_ACTION_NAMES) {
      expect(described.has(name), `缺少描述符：${name}`).toBe(true)
    }
  })

  it('没有孤儿描述符（描述符里不存在未注册的动作）', () => {
    for (const action of actions) {
      expect(PAGE_ACTION_NAMES, `描述符里有未注册的动作：${action.name}`).toContain(action.name)
    }
  })

  it('inputSchema 的 root 必须是 object，且关闭额外字段', () => {
    for (const action of actions) {
      const schema = action.inputSchema as { type?: string; additionalProperties?: unknown }
      expect(schema.type, `${action.name} 的 schema root 必须是 object`).toBe('object')
      // 开放 schema 会让 UI 的校验形同虚设，MCP 规范也不推荐。
      expect(schema.additionalProperties, `${action.name} 应关闭 additionalProperties`).toBe(false)
    }
  })

  it('required 里的字段都必须在 properties 里', () => {
    for (const action of actions) {
      const schema = action.inputSchema as { required?: string[]; properties?: Record<string, unknown> }
      for (const field of schema.required ?? []) {
        expect(schema.properties?.[field], `${action.name} 的 required 字段 ${field} 不在 properties 里`).toBeDefined()
      }
    }
  })

  it('advanced 里的字段都必须是真实存在的参数', () => {
    for (const action of actions) {
      const schema = action.inputSchema as { properties?: Record<string, unknown> }
      for (const field of action.advanced) {
        expect(schema.properties?.[field], `${action.name} 的 advanced 字段 ${field} 不存在`).toBeDefined()
      }
    }
  })

  it('每个失败码都有文案与可重试标记', () => {
    for (const action of actions) {
      for (const failure of action.failures) {
        expect(failure.text.length, `${action.name} 的 ${failure.code} 缺文案`).toBeGreaterThan(0)
        expect(typeof failure.retriable, `${action.name} 的 ${failure.code} 缺 retriable`).toBe('boolean')
      }
    }
  })

  it('失败码表没有缺失项', () => {
    const codes = Object.keys(ACTION_FAILURE_TEXT) as ActionFailureCode[]
    for (const code of codes) {
      expect(ACTION_FAILURE_TEXT[code].text.length).toBeGreaterThan(0)
    }
    // 反向：描述符用到的每个码都必须在表里
    for (const action of actions) {
      for (const failure of action.failures) {
        expect(ACTION_FAILURE_TEXT[failure.code]).toBeDefined()
      }
    }
  })

  it('targetKind 与动作语义一致：click/type 吃短引用，key/scroll 吃标签', () => {
    expect(describeAction('page.click')?.targetKind).toBe('target-ref')
    expect(describeAction('page.type')?.targetKind).toBe('target-ref')
    // key/scroll 作用于页面但不针对元素：目标是**标签**，不是「没有目标」。
    // 登记成 none 会让分发器拿不到 tabId，直接 unknown-tab（实测踩过）。
    expect(describeAction('page.key')?.targetKind).toBe('browser')
    expect(describeAction('page.scroll')?.targetKind).toBe('browser')
  })

  it('写类动作标了 write 危险等级', () => {
    for (const name of ['page.click', 'page.type', 'page.key', 'page.scroll'] as PageActionName[]) {
      expect(describeAction(name)?.danger).toBe('write')
    }
  })

  it('page.type 需要可编辑，page.click 不需要', () => {
    expect(describeAction('page.type')?.failures.some((f) => f.code === 'not-editable')).toBe(true)
    expect(describeAction('page.click')?.failures.some((f) => f.code === 'not-editable')).toBe(false)
  })
})

describe('描述符不得撒谎', () => {
  /**
   * 声明了但执行器不读的参数 = 骗人的输入框。
   * 这一组断言两边的参数集合**完全一致**：
   * 描述符里多一个（没人读）或少一个（读了但没声明）都要变红。
   */
  it('每个动作声明的参数与执行器真正读取的参数完全一致', () => {
    for (const action of describeActions()) {
      const schema = action.inputSchema as { properties?: Record<string, unknown> }
      const declared = Object.keys(schema.properties ?? {}).sort()
      const consumed = [...(CONSUMED_PARAMS[action.name] ?? [])].sort()
      expect(declared, `${action.name} 的声明参数与执行器不一致`).toEqual(consumed)
    }
  })

  it('timeoutMs 不再出现在第一刀的描述符里（动作不重试，超时无意义）', () => {
    for (const action of describeActions()) {
      const schema = action.inputSchema as { properties?: Record<string, unknown> }
      expect(Object.keys(schema.properties ?? {}), `${action.name} 不该声明 timeoutMs`).not.toContain('timeoutMs')
    }
  })
})

describe('失败码不得成为摆设', () => {
  /**
   * `no-effect`（点了但页面没反应）需要"比较动作前后状态"才能判，
   * 属第二刀与 `assert` 一起做。在此之前**不该声明**——否则调用方会以为这个码会出现。
   */
    it('no-effect 只在 page.type 上声明（它现在真的有实现）', () => {
      expect(describeAction('page.type')?.failures.map((f) => f.code)).toContain('no-effect')
      // 其它动作还没有效果验证，就不该声明——声明了等于骗调用方
      for (const name of ['page.click', 'page.key', 'page.scroll'] as const) {
        expect(describeAction(name)?.failures.map((f) => f.code), name).not.toContain('no-effect')
      }
    })
})

