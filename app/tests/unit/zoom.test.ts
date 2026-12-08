import { describe, expect, it } from 'vitest'
import {
  ZOOM_FACTORS, ZOOM_DEFAULT_FACTOR, ZOOM_MAX_FACTOR, ZOOM_MIN_FACTOR,
  clampZoomLevel, isDefaultZoom, isZoomFactor, nextZoomLevel, zoomFactorLabel, zoomFactorOfLevel,
  zoomLevelOfFactor, zoomPercentOfLevel
} from '../../src/shared/zoom'

/**
 * 页面缩放的档位表与换算（Chromium `page_zoom.cc` 的同一张表）。
 *
 * 这里钉的是**手感**：相邻两档不是恒定 1.2 倍（100→110 是 1.1 倍），
 * 所以实现必须查表，而不是 `level ± 1`。
 */

const factorOf = (level: number): number => zoomFactorOfLevel(level)
const levelOf = (factor: number): number => zoomLevelOfFactor(factor)

describe('页面缩放档位', () => {
  it('档位表与 Chromium 的 kPresetBrowserZoomFactors 一致', () => {
    expect(ZOOM_FACTORS).toEqual([
      0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5
    ])
    expect(ZOOM_MIN_FACTOR).toBe(0.25)
    expect(ZOOM_MAX_FACTOR).toBe(5)
    expect(ZOOM_DEFAULT_FACTOR).toBe(1)
  })

  it('level ↔ factor 是 1.2 的幂', () => {
    expect(factorOf(0)).toBeCloseTo(1, 10)
    expect(factorOf(1)).toBeCloseTo(1.2, 10)
    expect(levelOf(1.25)).toBeCloseTo(Math.log(1.25) / Math.log(1.2), 10)
    // 来回换算的误差在 Chromium 的 0.001 容差内
    expect(factorOf(levelOf(1.5))).toBeCloseTo(1.5, 10)
  })

  it('放大走预设档位：100 → 110 → 125 → 150（不是 120 → 144）', () => {
    let level = levelOf(1)
    const factors: number[] = []
    for (let index = 0; index < 4; index += 1) {
      level = nextZoomLevel(level, 'in')
      factors.push(Math.round(factorOf(level) * 1000) / 1000)
    }
    expect(factors).toEqual([1.1, 1.25, 1.5, 1.75])
  })

  it('缩小走预设档位：100 → 90 → 80 → 75', () => {
    let level = levelOf(1)
    const factors: number[] = []
    for (let index = 0; index < 3; index += 1) {
      level = nextZoomLevel(level, 'out')
      factors.push(Math.round(factorOf(level) * 1000) / 1000)
    }
    expect(factors).toEqual([0.9, 0.8, 0.75])
  })

  it('两端夹取：25% 再缩、500% 再放都不动', () => {
    const minimum = levelOf(ZOOM_MIN_FACTOR)
    const maximum = levelOf(ZOOM_MAX_FACTOR)
    expect(nextZoomLevel(minimum, 'out')).toBeCloseTo(minimum, 10)
    expect(nextZoomLevel(maximum, 'in')).toBeCloseTo(maximum, 10)
    expect(factorOf(clampZoomLevel(minimum - 1))).toBeCloseTo(ZOOM_MIN_FACTOR, 10)
    expect(factorOf(clampZoomLevel(maximum + 1))).toBeCloseTo(ZOOM_MAX_FACTOR, 10)
  })

  it('reset 回 100%，百分比取整与 Chromium 的 GetZoomPercent 一致', () => {
    expect(nextZoomLevel(levelOf(2.5), 'reset')).toBeCloseTo(0, 10)
    expect(zoomPercentOfLevel(levelOf(1.25))).toBe(125)
    expect(zoomPercentOfLevel(levelOf(1 / 3))).toBe(33)
    expect(isDefaultZoom(0)).toBe(true)
    expect(isDefaultZoom(levelOf(1.1))).toBe(false)
  })

  it('设置项只接受预设档位，文案是整数百分比', () => {
    for (const factor of ZOOM_FACTORS) {
      expect(isZoomFactor(factor)).toBe(true)
      expect(zoomFactorLabel(factor)).toBe(`${Math.round(factor * 100)}%`)
    }
    expect(isZoomFactor(1.13)).toBe(false)
    expect(isZoomFactor(0.3)).toBe(false)
    expect(isZoomFactor(0)).toBe(false)
    expect(isZoomFactor(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isZoomFactor('1.25')).toBe(false)
  })
})
