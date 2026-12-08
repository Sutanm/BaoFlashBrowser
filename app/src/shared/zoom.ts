/**
 * 页面缩放（Chromium 的 `page zoom`，不是 pinch）。
 *
 * 为什么档位表要照抄 Chromium 而不是用 `1.2^level` 直接步进：Chrome 的缩放是**整数百分比档位**
 * （100 → 110 → 125 → 150 → 200），相邻两档的倍率并不都是 1.2（100→110 是 1.1 倍，
 * 110→125 是 1.136 倍）。直接 `level ± 1` 会得到 100 → 120 → 144 → 172.8 → 207.36，
 * 与用户在 Chrome 里的手感对不上，也会让"回到 100%"之外的所有档位都变成奇怪的数。
 *
 * 表与限值来源：`third_party/blink/common/page/page_zoom.cc` 的
 * `kPresetBrowserZoomFactors` / `kMinimumBrowserZoomFactor` / `kMaximumBrowserZoomFactor`
 * （Chromium 156 实测同一张表）。`level` 与 `factor` 的换算是 `factor = 1.2 ^ level`。
 */
export const ZOOM_FACTORS = [
  0.25,
  1 / 3,
  0.5,
  2 / 3,
  0.75,
  0.8,
  0.9,
  1,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
  2.5,
  3,
  4,
  5
] as const

/** 默认缩放（Ctrl+0 回到这里；与 Chromium 的 `default_zoom_level` 默认值一致）。 */
export const ZOOM_DEFAULT_FACTOR = 1

export const ZOOM_MIN_FACTOR = ZOOM_FACTORS[0]
export const ZOOM_MAX_FACTOR = ZOOM_FACTORS[ZOOM_FACTORS.length - 1]

/** Chromium 的缩放比较容差（`kPageZoomEpsilon`）：level/factor 来回换算会有浮点误差。 */
const ZOOM_EPSILON = 0.001

const ZOOM_STEP_RATIO = 1.2

/** 缩放方向：`in` 放大一档、`out` 缩小一档、`reset` 回到 100%。 */
export type ZoomDirection = 'in' | 'out' | 'reset'

/** 档位 → 倍率（`1.2^level`）。 */
export function zoomFactorOfLevel(level: number): number {
  return Math.pow(ZOOM_STEP_RATIO, level)
}

/** 倍率 → 档位（`log(factor)/log(1.2)`）。 */
export function zoomLevelOfFactor(factor: number): number {
  return Math.log(factor) / Math.log(ZOOM_STEP_RATIO)
}

/** 档位 → 界面百分比（Chromium 的 `GetZoomPercent()` 同一取整方式）。 */
export function zoomPercentOfLevel(level: number): number {
  return Math.round(zoomFactorOfLevel(level) * 100)
}

/** 倍率 → 界面文案（`1.25` → `125%`）。 */
export function zoomFactorLabel(factor: number): string {
  return `${Math.round(factor * 100)}%`
}

/**
 * 是否是档位表里的合法倍率（设置项的取值域）。
 *
 * 只认预设档位而不是任意 25%–500% 的数：与 Chromium 的设置页一致，
 * 也避免出现 113% 这种"按 Ctrl+± 永远回不去"的值。
 */
export function isZoomFactor(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  return ZOOM_FACTORS.some((factor) => Math.abs(factor - value) <= ZOOM_EPSILON)
}

/** 是否就是默认档（100%）；用于决定地址栏右侧的百分比 chip 显不显示。 */
export function isDefaultZoom(level: number): boolean {
  return Math.abs(zoomFactorOfLevel(level) - ZOOM_DEFAULT_FACTOR) <= ZOOM_EPSILON
}

/**
 * 把档位夹到内核允许的范围（25%–500%）。
 *
 * 内核（Electron 的 `WebContentsZoomController::SetZoomLevel`）自己也会夹，但这里先夹一次
 * 才能保证档位表里的"下一档"永远存在、不会因为越界而变成"点了没反应"。
 */
export function clampZoomLevel(level: number): number {
  if (!Number.isFinite(level)) return 0
  return Math.min(
    Math.max(level, zoomLevelOfFactor(ZOOM_MIN_FACTOR)),
    zoomLevelOfFactor(ZOOM_MAX_FACTOR)
  )
}

/**
 * 从当前档位算出下一档（Chromium `PageZoom::Zoom` 的同一语义）。
 *
 * 已经在两端时返回原档位——调用方据此可以判断"到底了"，不必自己再查表。
 */
export function nextZoomLevel(currentLevel: number, direction: ZoomDirection): number {
  if (direction === 'reset') return zoomLevelOfFactor(ZOOM_DEFAULT_FACTOR)
  const current = clampZoomLevel(currentLevel)
  const currentFactor = zoomFactorOfLevel(current)
  if (direction === 'in') {
    const next = ZOOM_FACTORS.find((factor) => factor > currentFactor + ZOOM_EPSILON)
    return next === undefined ? current : zoomLevelOfFactor(next)
  }
  let previous: number | undefined
  for (const factor of ZOOM_FACTORS) {
    if (factor < currentFactor - ZOOM_EPSILON) previous = factor
    else break
  }
  return previous === undefined ? current : zoomLevelOfFactor(previous)
}
