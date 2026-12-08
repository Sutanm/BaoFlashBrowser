import { app } from 'electron'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

/**
 * Windows Hello 原生插件（查看门禁 A 档）的加载器。
 *
 * ## 它只做一件事：把 `.node` 找出来并加载
 *
 * 门禁的业务逻辑仍然在 `view-gate.ts`；这里不掺任何判断，只解决
 * **"开发时在哪、打包后在在哪"** 这个路径问题。
 *
 * ## 路径为什么要两套
 *
 * | 场景 | `app.getAppPath()` | `.node` 实际位置 |
 * | --- | --- | --- |
 * | 开发 / `electron-vite` | `<repo>/app` | `<repo>/app/native/view-gate/build/Release/` |
 * | 打包后 | `.../resources/app.asar` | `.../resources/app.asar.unpacked/native/...` |
 *
 * 原生模块**不能从 asar 里加载**（`process.dlopen` 要真实文件路径），
 * 所以 `electron-builder.config.cjs` 里配了 `asarUnpack`。
 *
 * 第一条候选是 asar 的**逻辑路径**（Electron 的 asar 层会重定向到 `.unpacked`）；
 * 第二条是**显式物理路径**，作为重定向不生效时的兜底。两条都试，
 * 因为「asar 重定向对 `process.dlopen` 是否生效」这件事值得留一条退路。
 *
 * ## 加载失败不是致命错误
 *
 * 返回 `undefined` 而不是抛：插件缺失（还没 `npm run native:build`、
 * 非 Windows、或产物里没带）时，门禁应**降级到 C 档**（自定义查看密码），
 * 而不是让整个应用起不来。
 */

/** `UserConsentVerifierAvailability`（SDK 枚举，0 起）。 */
export const HELLO_AVAILABILITY = [
  'available',
  'device-not-present',
  'not-configured',
  'disabled-by-policy',
  'device-busy'
] as const

/** `UserConsentVerificationResult`（SDK 枚举，0 起）。 */
export const HELLO_RESULT = [
  'verified',
  'device-not-present',
  'not-configured',
  'disabled-by-policy',
  'device-busy',
  'retries-exhausted',
  'canceled'
] as const

export type HelloAvailability = (typeof HELLO_AVAILABILITY)[number]

/** 插件回调：`(错误信息或 null, 枚举值, HRESULT)`。 */
type NativeCallback = (error: string | null, value: number, hr: number) => void

export interface ViewGateNative {
  checkAvailability(callback: NativeCallback): void
  /** `hwnd` 是 `BrowserWindow.getNativeWindowHandle()` 的返回值（Buffer）。 */
  verify(hwnd: Buffer | number, message: string, callback: NativeCallback): void
}

/** 相对 `app.getAppPath()` 的路径段。 */
const RELATIVE = ['native', 'view-gate', 'build', 'Release', 'view_gate_win.node'] as const

let cached: ViewGateNative | undefined
let attempted = false
/** 启动时探过一次的结果（同步读给门禁判定用）。 */
let cachedAvailability: HelloAvailability | undefined

function candidates(): string[] {
  const logical = join(app.getAppPath(), ...RELATIVE)
  const list = [logical]
  // 打包后：把逻辑路径里的 `app.asar` 换成 `app.asar.unpacked`
  if (logical.includes('app.asar')) {
    list.push(logical.replace('app.asar', 'app.asar.unpacked'))
  }
  return list
}

/**
 * 加载插件。**幂等**，结果（含失败）会被缓存。
 *
 * 失败返回 `undefined`，并打一行 warn——只在首次尝试时打，避免每次调用都刷屏。
 */
export function loadViewGateNative(): ViewGateNative | undefined {
  if (attempted) return cached
  attempted = true

  if (process.platform !== 'win32') return undefined

  const requireNative = createRequire(__filename)
  for (const path of candidates()) {
    if (!existsSync(path)) continue
    try {
      const loaded = requireNative(path) as Partial<ViewGateNative> | undefined
      if (typeof loaded?.checkAvailability !== 'function' || typeof loaded?.verify !== 'function') {
        console.warn(`[view-gate] 原生插件导出形状不对，已忽略：${path}`)
        continue
      }
      cached = loaded as ViewGateNative
      return cached
    } catch (error) {
      // ABI 不匹配、DLL 缺失等都会走到这里：**不致命**，降级到 C 档。
      console.warn(`[view-gate] 原生插件加载失败（将降级为自定义查看密码）：${path}`, error)
    }
  }

  console.info(
    '[view-gate] 未找到 Windows Hello 原生插件（A 档不可用，使用 C 档）。' +
      '开发环境请先执行 `npm run native:build`。'
  )
  return undefined
}

/**
 * 同步读"上次探到的可用性"。
 *
 * 门禁的阶段判定是**同步**的（IPC handler 里不能等异步探测），所以
 * 启动时探一次并缓存，这里只读缓存。没探过时返回 `false`（保守：
 * 当作 A 档不可用，降级 C 档）。
 */
export function helloAvailableNow(): boolean {
  return cachedAvailability === 'available'
}

/** 查询 Windows Hello 可用性（结果会缓存，供 `helloAvailableNow()` 读）。 */
export function helloAvailability(): Promise<HelloAvailability | undefined> {
  const native = loadViewGateNative()
  if (!native) return Promise.resolve(undefined)

  return new Promise((resolve) => {
    // 兜底超时：异步管道出问题时不把调用方挂死。
    const timer = setTimeout(() => resolve(undefined), 5_000)
    native.checkAvailability((error, value) => {
      clearTimeout(timer)
      if (error !== null) {
        resolve(undefined)
        return
      }
      const resolved = HELLO_AVAILABILITY[value] ?? undefined
      cachedAvailability = resolved
      resolve(resolved)
    })
  })
}

export interface HelloVerifyOutcome {
  /** 系统说"验证通过"。注意：这只代表身份确认，不代表拿到了任何凭据。 */
  readonly verified: boolean
  /** 枚举名（诊断用）。 */
  readonly result: (typeof HELLO_RESULT)[number] | 'unavailable'
}

/**
 * 弹 Windows Hello 让用户验证身份。
 *
 * ## 明文/凭据从不经过这里
 *
 * `UserConsentVerifier` 只回一个结果枚举：`verified` / `canceled` / ...
 * PIN、指纹、人脸都在系统进程里处理，**本进程拿不到任何凭据**
 * （Chromium 的 `authenticator_win.cc:320` 也是这么用的）。
 *
 * ## `hwnd` 由调用方从**主进程侧**取
 *
 * 不能信任渲染层传来的 HWND——那等于让页面指定"对话框弹到哪个窗口上"。
 * IPC 层用 `BrowserWindow.fromWebContents(event.sender).getNativeWindowHandle()`。
 */
export function helloVerify(
  hwnd: Buffer | number,
  message: string
): Promise<HelloVerifyOutcome> {
  const native = loadViewGateNative()
  if (!native) return Promise.resolve({ verified: false, result: 'unavailable' })

  return new Promise((resolve) => {
    /*
     * 兜底超时 120 秒。
     *
     * 给得比较宽：这是**人在操作**（输 PIN、按指纹），不是机器等待。
     * Chromium 那边也是 120 秒预算（见老项目 view-gate-win.ts 的同款注释）。
     * 超时按"未通过"处理，不崩溃、不挂死。
     */
    const timer = setTimeout(() => resolve({ verified: false, result: 'unavailable' }), 120_000)
    try {
      native.verify(hwnd, message, (error, value) => {
        clearTimeout(timer)
        if (error !== null) {
          resolve({ verified: false, result: 'unavailable' })
          return
        }
        resolve({ verified: value === 0, result: HELLO_RESULT[value] ?? 'unavailable' })
      })
    } catch (error) {
      clearTimeout(timer)
      // 同步异常（HWND 无效之类）：当未通过，不把上层挂住。
      console.warn('[view-gate] Hello 验证调用失败', error)
      resolve({ verified: false, result: 'unavailable' })
    }
  })
}
