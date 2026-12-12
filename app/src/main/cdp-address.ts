import type { CdpChildTarget, CdpSession } from './cdp-hub'
import { resolveTargetFromAx } from './cdp-ax-target'
import type { AxLikeNode } from './cdp-ax-target'
import type { AddressFailure } from './cdp-address-recovery'

export type PageAddressResult =
  | { ok: true; targetId: string }
  | { ok: false; code: Extract<AddressFailure, 'not-resolved' | 'not-visible' | 'ambiguous' | 'frame-gone'> }

type AddressPort = Pick<CdpSession, 'send' | 'withDomain'>

/** Recheck the exact node in its current CDP frame. Geometry only supplies hit-test points. */
export async function recheckPageAddress(
  port: AddressPort,
  backendNodeId: number,
  frameId: string,
  target?: CdpChildTarget
): Promise<PageAddressResult> {
  const options = { target }
  try {
    return await port.withDomain('DOM', async () => {
      const { node } = await port.send<{ node?: { backendNodeId?: number } }>(
        'DOM.describeNode', { backendNodeId }, options)
      if (node?.backendNodeId !== backendNodeId) return { ok: false, code: 'not-resolved' }

      const { quads } = await port.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId }, options)
      let ambiguous = false
      for (const quad of quads ?? []) {
        if (quad.length !== 8 || !quad.every(Number.isFinite)) continue
        const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4)
        const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4)
        let hit: { backendNodeId?: number; frameId?: string }
        try {
          hit = await port.send('DOM.getNodeForLocation', { x, y }, options)
        } catch (error) {
          if (hasCode(error, 'target-detached')) throw error
          continue
        }
        if (hit.frameId !== frameId || hit.backendNodeId === undefined) continue
        if (hit.backendNodeId === backendNodeId) return { ok: true, targetId: String(backendNodeId) }

        const nodes = await port.withDomain('Accessibility', async () => {
          const result = await port.send<{ nodes?: AxLikeNode[] }>(
            'Accessibility.getAXNodeAndAncestors', { backendNodeId: hit.backendNodeId }, options)
          return result.nodes ?? []
        }, target)
        const hitNode = nodes.find(node => node.backendDOMNodeId === hit.backendNodeId)
        if (hitNode) {
          const resolved = resolveTargetFromAx(nodes, hitNode)
          if (resolved.kind === 'resolved' && resolved.backendNodeId === backendNodeId) {
            return { ok: true, targetId: String(backendNodeId) }
          }
        }
        ambiguous = true
      }
      return { ok: false, code: ambiguous ? 'ambiguous' : 'not-visible' }
    }, target)
  } catch (error) {
    return { ok: false, code: hasCode(error, 'target-detached') ? 'frame-gone' : 'not-resolved' }
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}
