import { describe, expect, it } from 'vitest'
import {
  checkedRoundTrip, dipToPhysical, dipToViewport, documentToFrame, frameToDocument,
  frameToTop, physicalToDip, topToFrame, viewportToDip
} from '../../src/main/cdp-coordinates'
import type { RectValues, SpatialRect } from '../../src/main/cdp-coordinates'

function typeChecks(raw: RectValues, frame: SpatialRect<'frame-viewport'>) {
  // @ts-expect-error a raw rectangle has no coordinate space
  viewportToDip(raw, 1)
  // @ts-expect-error a frame-local rectangle requires an explicit conversion
  viewportToDip(frame, 1)
  // @ts-expect-error a frame-local rectangle requires a frame identity
  frameToTop({ space: 'frame-viewport', values: raw }, [0, 0])
}
void typeChecks

const cases: { label: string; values: RectValues }[] = [
  { label: '整数', values: [20, 30, 100, 60] },
  { label: '浮点', values: [20.3, 30.6, 100.2, 60.7] },
  { label: '零宽', values: [30, 30, 0, 60] },
  { label: '负坐标', values: [-42.5, -9, 15, 25] },
  { label: '超视口', values: [9000, 8500, 25, 50] }
]

describe.each(cases)('$label 坐标', ({ values }) => {
  it('文档 ↔ 帧视口 ↔ 顶层视口 ↔ DIP ↔ 物理像素可逆', () => {
    const scroll = [17.5, 23.25] as const
    const origin = [13, 31.5] as const
    const frame = checkedRoundTrip({ space: 'document', frameId: 'child', values },
      rect => documentToFrame(rect, scroll), rect => frameToDocument(rect, scroll))
    expect(frame.values).toEqual([values[0] - scroll[0], values[1] - scroll[1], values[2], values[3]])
    const root = checkedRoundTrip(frame, rect => frameToTop(rect, origin), rect => topToFrame(rect, 'child', origin))
    const dip = checkedRoundTrip(root, rect => viewportToDip(rect, 1.25), rect => dipToViewport(rect, 1.25))
    const pixels = checkedRoundTrip(dip, rect => dipToPhysical(rect, 1.5), rect => physicalToDip(rect, 1.5))
    expect(pixels.values[0]).toBeCloseTo((values[0] - scroll[0] + origin[0]) * 1.25 * 1.5)
    expect(pixels.values[2]).toBeCloseTo(values[2] * 1.25 * 1.5)
  })
})

it('回算使用了错误的缩放或帧身份时抛错', () => {
  expect(() => checkedRoundTrip({ space: 'top-viewport', values: [3, 4, 10, 20] },
    rect => viewportToDip(rect, 1.25), rect => dipToViewport(rect, 1.5))).toThrow(RangeError)
  expect(() => checkedRoundTrip({ space: 'frame-viewport', frameId: 'a', values: [3, 4, 10, 20] },
    rect => frameToTop(rect, [0, 0]), rect => topToFrame(rect, 'b', [0, 0]))).toThrow(RangeError)
})
