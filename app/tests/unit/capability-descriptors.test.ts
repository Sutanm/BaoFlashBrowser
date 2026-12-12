import { describe, expect, it } from 'vitest'
import { describeActions, describeAction, ACTION_FAILURE_TEXT, type ActionFailureCode } from '../../src/main/capability-descriptors'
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

  it('targetKind 与动作语义一致：click/type 需要目标，key/scroll 不需要', () => {
    expect(describeAction('page.click')?.targetKind).toBe('target-ref')
    expect(describeAction('page.type')?.targetKind).toBe('target-ref')
    expect(describeAction('page.key')?.targetKind).toBe('none')
    expect(describeAction('page.scroll')?.targetKind).toBe('none')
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
