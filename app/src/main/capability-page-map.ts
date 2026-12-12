/**
 * 把 Page Map 的条目转成**合同里的短引用**（`TargetRef`）。
 *
 * 这是 A3 "地址模型"的落地点：Page Map 自己只说明"看见了什么"，
 * 而被 Agent / Workflow / 人共同使用需要一个**带代际、带产出者、可校验**的地址。
 * 架构 §6.4 要求所有消费短引用的能力都经过 `validateTargetRef`，
 * 所以本文件只负责**产出**符合合同的 `TargetRef`，校验由那一个入口统一做。
 *
 * 关键取舍：
 * - `targetId` 用 CDP 的 `backendNodeId`（字符串化）。它在**同一文档、同一绑定内**唯一，
 *   这正是短引用的语义——导航或重建后 `navigationId` / `bindingId` 变化，引用随之失效；
 * - `kind` 一律 `'ax'`：Page Map 的目标是**经 Accessibility 祖先链解析出来的**，
 *   即使回退成 `non-interactive` 也是 AX 节点，不谎称 dom；
 * - `frameId` 只在子帧条目上出现；主帧条目不带，语义是"当前主帧"。
 */

import type { PageMap } from './cdp-page-map'
import type { TargetProducer, TargetRef } from '../shared/capability'

/** 产出引用所需的文档身份（来自 `TabIdentitySnapshot`）。 */
export interface ObservationIdentity {
  tabId: number
  bindingId: number
  navigationId: number
}

export interface ToTargetRefsOptions {
  producedBy: TargetProducer
  /** 本次观察的标识。同一次观察产出的所有引用共用它，便于"整批失效"。 */
  observationId: string
}

/**
 * 生成 `observationId`。
 *
 * 不引入随机数：调用方传时间戳/序号即可，这里只做格式统一，保证同一进程内
 * 同一 `(tabId, bindingId, navigationId)` 的多批引用能区分开。
 */
export function makeObservationId(identity: ObservationIdentity, sequence: number): string {
  return `obs:${identity.tabId}:${identity.bindingId}:${identity.navigationId}:${sequence}`
}

/**
 * 把地图条目转成短引用列表。**保持与 `map.entries` 同序、同长度**——
 * 调用方常按位置对照（"第 3 个是什么"），错位会静默给出错误的引用。
 */
export function toTargetRefs(
  map: PageMap,
  identity: ObservationIdentity,
  options: ToTargetRefsOptions
): TargetRef[] {
  return map.entries.map((entry) => ({
    kind: 'ax',
    tabId: identity.tabId,
    bindingId: identity.bindingId,
    navigationId: identity.navigationId,
    ...(entry.frameId === undefined ? {} : { frameId: entry.frameId }),
    observationId: options.observationId,
    targetId: String(entry.target),
    producedBy: options.producedBy
  }))
}
