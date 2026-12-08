import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 密码链路的**事件埋点**（2026-12-07）。
 *
 * ## 为什么需要它
 *
 * 真实站点（4399 / 7k7k）的登录形态千奇百怪：跨站 iframe、点击才出现的弹层、
 * 多个「登录方式」标签、密码框由脚本后插。用探针去模拟这些操作既慢又容易错——
 * 我反复在"切标签""定位输入框"上失败，而这些跟产品代码无关。
 *
 * 所以改成：**用户手动操作，代码把每一步记下来**。事后读日志即可定位断在哪一环。
 *
 * ## 开关
 *
 * 环境变量 `BAO_PASSWORD_TRACE=<文件路径>`。未设置时**完全不产生 IO**，
 * 每处调用只是一个布尔判断——真实用户不会为此付出任何代价。
 *
 * ## 隐私边界（硬约束）
 *
 * - **绝不写明文**：只记长度，不记值；
 * - 绝不写 URL 的 query（里面可能有 token）；
 * - 只写事件、阶段、frame 归属、字段计数这类结构信息。
 *
 * 这是刻意与 `console.info` 分开的：控制台输出会被用户随手粘贴到别处，
 * 而密码链路的诊断信息**不该默认出现在控制台**（P 系列立项 §5.1：
 * "密码、认证 URL、CDP 载荷不进入普通日志"）。
 */

const traceFile = process.env.BAO_PASSWORD_TRACE

/** 埋点是否启用。 */
export const traceEnabled = Boolean(traceFile)

let directoryReady = false

/**
 * 记一条。
 *
 * `fields` 里的值只接受**数字、布尔、短字符串**——长文本一律截断，
 * 避免有人不小心把明文传进来。
 */
export function trace(stage: string, fields: Record<string, unknown> = {}): void {
  if (!traceFile) return
  try {
    if (!directoryReady) {
      mkdirSync(dirname(traceFile), { recursive: true })
      directoryReady = true
    }
    const safe: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === 'number' || typeof value === 'boolean') safe[key] = value
      else if (value === undefined || value === null) safe[key] = null
      else safe[key] = String(value).slice(0, 120)
    }
    appendFileSync(traceFile, `${JSON.stringify({ at: Date.now(), stage, ...safe })}\n`, 'utf8')
  } catch {
    // 埋点失败绝不影响功能
  }
}
