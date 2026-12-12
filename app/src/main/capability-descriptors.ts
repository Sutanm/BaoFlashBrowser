/**
 * 页面动作的**自描述**（A4 §6）。
 *
 * 为什么单独一个文件：`describeActions()` 是 UI、积木、CLI 探针与反向校验测试的
 * **唯一事实源**。只要它齐了，"先做能力、后做 UI"就不会漏东西；
 * 一旦参数散落在执行器里，做 UI 时必然回头改接口。
 *
 * 三条硬约束：
 * 1. `inputSchema` 用 **JSON Schema**（对齐 MCP 的 `inputSchema` 口径），不自创结构；
 * 2. 每个失败码必须带 `text` 与 `retriable`——MCP 的错误通道按设计是无类型的，
 *    而 IETF 的批评正是"类型声明不等于契约、错误通道无类型"，我们在这里补上；
 * 3. 描述符与执行器必须**双向一致**，由 `capability-descriptors.test.ts` 反向校验。
 */

import type { PageActionName } from '../shared/capability'

/**
 * 动作层的失败码。
 *
 * 与合同的 `CapabilityFailureCode` **刻意分开**：合同码回答"这次调用被不被允许"，
 * 动作码回答"动作为什么没生效"。A3 已经证明把两者塌成一个 `failed` 会让人无从下手。
 */
export type ActionFailureCode =
  | 'not-found'
  | 'not-visible'
  | 'not-stable'
  | 'not-receiving'
  | 'not-enabled'
  | 'not-editable'
  | 'not-inert'
  | 'no-effect'
  | 'address-stale'
  | 'frame-unsupported'
  | 'timeout'

interface FailureMeta {
  text: string
  retriable: boolean
}

export const ACTION_FAILURE_TEXT: Record<ActionFailureCode, FailureMeta> = {
  // 找不到目标可以重试：页面可能还在加载。
  'not-found': { text: '没有找到目标', retriable: true },
  // 没有渲染面：也可能是还没渲染完，可重试。
  'not-visible': { text: '目标没有渲染面', retriable: true },
  // 仍在动画中：等动画结束通常就好了。
  'not-stable': { text: '目标仍在动画中', retriable: true },
  // 被遮挡：重试同样打不到，要人来处理或换路径。
  'not-receiving': { text: '目标被遮挡，点击打不到', retriable: false },
  'not-enabled': { text: '目标已禁用', retriable: false },
  'not-editable': { text: '目标不可编辑', retriable: false },
  'not-inert': { text: '目标在 inert 子树内', retriable: false },
  // 动作发出去了但页面没反应：不重试，避免重复提交。
  'no-effect': { text: '动作已发出但页面没有反应', retriable: false },
  // 短引用失效：必须重新观察，不是重试。
  'address-stale': { text: '短引用已失效，需要重新观察', retriable: false },
  // 跨站点子帧里的元素暂时无法动作：需要为该帧建立独立的 target，属已知局限。
  'frame-unsupported': { text: '目标所在帧暂不支持动作', retriable: false },
  'timeout': { text: '等待检查通过超时', retriable: true }
}

export interface ActionDescriptor {
  name: PageActionName
  /** JSON Schema（root 必须是 object）。 */
  inputSchema: Record<string, unknown>
  /** 不适合暴露给最终用户的字段（积木与表单据此隐藏）。 */
  advanced: string[]
  /**
   * 目标从哪来。'target-ref' 表示目标在 invocation.target 上（由统一校验入口校验），
   * **不是** inputSchema 的一个参数——否则 UI 会以为它可以随便填。
   */
  targetKind: 'target-ref' | 'none'
  /** 回执里会出现的字段名。 */
  receipt: string[]
  failures: { code: ActionFailureCode; text: string; retriable: boolean }[]
  danger: 'read' | 'write' | 'destructive'
  confirm: boolean
}

const FORCE_SCHEMA = {
  type: 'boolean',
  default: false,
  description: '跳过非必要检查（visible/stable/receives-events 之外仍会检查）'
} as const

const TIMEOUT_SCHEMA = {
  type: 'number',
  minimum: 0,
  maximum: 600000,
  default: 5000
} as const

/** 所有动作共有的回执字段——顺序即 UI 的展示顺序。 */
const BASE_RECEIPT = ['effective', 'elapsedMs', 'skippedChecks', 'failure'] as const

function failures(codes: ActionFailureCode[]): ActionDescriptor['failures'] {
  return codes.map((code) => ({ code, ...ACTION_FAILURE_TEXT[code] }))
}

export function describeActions(): ActionDescriptor[] {
  return [
    {
      name: 'page.click',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          button: { enum: ['left', 'right', 'middle'], default: 'left' },
          clickCount: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
          timeoutMs: TIMEOUT_SCHEMA,
          force: FORCE_SCHEMA
        }
      },
      targetKind: 'target-ref',
      advanced: ['timeoutMs', 'force', 'clickCount'],
      receipt: ['hitTarget', 'occludedBy', ...BASE_RECEIPT],
      failures: failures(['not-found', 'not-visible', 'not-stable', 'not-receiving', 'not-enabled', 'no-effect', 'address-stale', 'frame-unsupported', 'timeout']),
      danger: 'write',
      confirm: false
    },
    {
      name: 'page.type',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', maxLength: 10000 },
          clear: { type: 'boolean', default: true, description: '先清空再输入' },
          timeoutMs: TIMEOUT_SCHEMA,
          force: FORCE_SCHEMA
        }
      },
      targetKind: 'target-ref',
      advanced: ['timeoutMs', 'force', 'clear'],
      receipt: ['hitTarget', 'typedLength', ...BASE_RECEIPT],
      failures: failures(['not-found', 'not-visible', 'not-stable', 'not-receiving', 'not-enabled', 'not-editable', 'no-effect', 'address-stale', 'frame-unsupported', 'timeout']),
      danger: 'write',
      confirm: false
    },
    {
      name: 'page.key',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['keys'],
        properties: {
          keys: {
            type: 'string',
            minLength: 1,
            maxLength: 32,
            description: '按键或组合键，如 Enter / Escape / Control+a'
          },
          timeoutMs: TIMEOUT_SCHEMA
        }
      },
      targetKind: 'none',
      advanced: ['timeoutMs'],
      receipt: ['keyCount', ...BASE_RECEIPT],
      failures: failures(['not-found', 'not-visible', 'not-enabled', 'no-effect', 'address-stale', 'timeout']),
      danger: 'write',
      confirm: false
    },
    {
      name: 'page.scroll',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['deltaY'],
        properties: {
          deltaY: { type: 'number', minimum: -100000, maximum: 100000 },
          deltaX: { type: 'number', minimum: -100000, maximum: 100000, default: 0 },
          timeoutMs: TIMEOUT_SCHEMA
        }
      },
      targetKind: 'none',
      advanced: ['timeoutMs', 'deltaX'],
      receipt: ['scrolledX', 'scrolledY', ...BASE_RECEIPT],
      failures: failures(['not-found', 'not-visible', 'no-effect', 'address-stale', 'timeout']),
      danger: 'write',
      confirm: false
    }
  ]
}

/** 按名字取描述符；不存在返回 undefined（反向校验测试用它对比执行器注册表）。 */
export function describeAction(name: string): ActionDescriptor | undefined {
  return describeActions().find((action) => action.name === name)
}


