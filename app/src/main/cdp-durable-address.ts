import type { DurableTargetSpec } from '../shared/capability'

export function parseDurableTargetSpec(value: unknown): DurableTargetSpec | undefined {
  if (!value || typeof value !== 'object') return
  const spec = value as Partial<DurableTargetSpec>
  if (spec.version !== 1 || spec.kind !== 'dom' || typeof spec.origin !== 'string' ||
      spec.locator?.by !== 'id' || typeof spec.locator.value !== 'string' || spec.locator.value.length === 0) return
  if (Object.keys(spec).some(key => !['version', 'kind', 'origin', 'locator'].includes(key)) ||
      Object.keys(spec.locator).some(key => !['by', 'value'].includes(key))) return
  const origin = URL.parse(spec.origin)
  if (!origin || origin.origin !== spec.origin || !['http:', 'https:'].includes(origin.protocol)) return
  return { version: 1, kind: 'dom', origin: origin.origin, locator: { by: 'id', value: spec.locator.value } }
}
