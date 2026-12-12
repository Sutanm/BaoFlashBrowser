export type RectValues = [x: number, y: number, width: number, height: number]
export type CoordinateSpace = 'document' | 'top-viewport' | 'frame-viewport' | 'view-dip' | 'physical-pixel'

export type SpatialRect<Space extends CoordinateSpace = CoordinateSpace> = {
  [Kind in Space]: { space: Kind; values: RectValues } &
    (Kind extends 'document' | 'frame-viewport' ? { frameId: string } : { frameId?: never })
}[Space]

export type CoordinateBasis = {
  scroll: readonly [x: number, y: number]
  frameOrigin: readonly [x: number, y: number]
  zoom: number
  deviceScale: number
}

type RectTransform<A extends CoordinateSpace, B extends CoordinateSpace> = (rect: SpatialRect<A>) => SpatialRect<B>

function translate([x, y, width, height]: RectValues, [dx, dy]: readonly [number, number], direction = 1): RectValues {
  return [x + direction * dx, y + direction * dy, width, height]
}

function scale(values: RectValues, factor: number): RectValues {
  if (!Number.isFinite(factor) || factor <= 0) throw new RangeError('invalid coordinate scale')
  const [x, y, width, height] = values
  return [x * factor, y * factor, width * factor, height * factor]
}

export function documentToFrame(rect: SpatialRect<'document'>, scroll: CoordinateBasis['scroll']): SpatialRect<'frame-viewport'> {
  return { space: 'frame-viewport', frameId: rect.frameId, values: translate(rect.values, scroll, -1) }
}

export function frameToDocument(rect: SpatialRect<'frame-viewport'>, scroll: CoordinateBasis['scroll']): SpatialRect<'document'> {
  return { space: 'document', frameId: rect.frameId, values: translate(rect.values, scroll) }
}

export function frameToTop(rect: SpatialRect<'frame-viewport'>, origin: CoordinateBasis['frameOrigin']): SpatialRect<'top-viewport'> {
  return { space: 'top-viewport', values: translate(rect.values, origin) }
}

export function topToFrame(rect: SpatialRect<'top-viewport'>, frameId: string, origin: CoordinateBasis['frameOrigin']): SpatialRect<'frame-viewport'> {
  return { space: 'frame-viewport', frameId, values: translate(rect.values, origin, -1) }
}

export function viewportToDip(rect: SpatialRect<'top-viewport'>, zoom: number): SpatialRect<'view-dip'> {
  return { space: 'view-dip', values: scale(rect.values, zoom) }
}

export function dipToViewport(rect: SpatialRect<'view-dip'>, zoom: number): SpatialRect<'top-viewport'> {
  return { space: 'top-viewport', values: scale(rect.values, 1 / zoom) }
}

export function dipToPhysical(rect: SpatialRect<'view-dip'>, deviceScale: number): SpatialRect<'physical-pixel'> {
  return { space: 'physical-pixel', values: scale(rect.values, deviceScale) }
}

export function physicalToDip(rect: SpatialRect<'physical-pixel'>, deviceScale: number): SpatialRect<'view-dip'> {
  return { space: 'view-dip', values: scale(rect.values, 1 / deviceScale) }
}

// Positions remain fractional at this layer. Tolerances cover arithmetic only;
// consumers that round hit-test points or output pixels account for that independently.
const roundTripTolerance: Record<CoordinateSpace, number> = {
  document: 1e-7,
  'frame-viewport': 1e-7,
  'top-viewport': 1e-7,
  'view-dip': 1e-6,
  'physical-pixel': 1e-6
}

export function checkedRoundTrip<A extends CoordinateSpace, B extends CoordinateSpace>(
  original: SpatialRect<A>, forward: RectTransform<A, B>, backward: RectTransform<B, A>
): SpatialRect<B> {
  const converted = forward(original)
  const restored = backward(converted)
  const tolerance = roundTripTolerance[original.space]
  if (restored.space !== original.space || restored.frameId !== original.frameId ||
      !converted.values.every(Number.isFinite) ||
      !original.values.every((value, index) => Math.abs(restored.values[index] - value) <= tolerance)) {
    throw new RangeError('coordinate round trip exceeded tolerance')
  }
  return converted
}
