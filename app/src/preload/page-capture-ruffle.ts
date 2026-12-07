import { ipcRenderer } from 'electron'

/**
 * Ruffle 视图的 JSONP 捕获（P 系列 P1-d）。
 *
 * ## 为什么这是**第二份实现**而不是复用 `page-capture.ts`
 *
 * 2026-12-07 实测：`page.ts`（Ruffle preload）只要 import **项目内**模块，
 * rollup 就会把它拆成 `chunks/page-capture-*.js` 并在产物里生成
 * `require("./chunks/...")`——而 **sandbox preload 加载这个相对路径 chunk 会失败**，
 * 表现为 preload 后半段（Ruffle 引导）不执行：
 *
 * - `ruffle-cors` / `engine-broker` 等用例从 3 s 正常变成 31 s 超时；
 * - 页面本身正常加载、无 preload 报错，只有 Ruffle 不接管 SWF。
 *
 * 这个 chunk 拆不出来是有原因的：`page.ts` 与 `page-capture-entry.ts`
 * 都要用同一份逻辑，rollup 在多入口构建下必然共享。
 * 而 `inlineDynamicImports` 在**多入口**下不被 rollup 支持（会直接报错）。
 *
 * ## 因此：Ruffle 版**自成一体**，只 import `electron`（外部模块，不拆 chunk）
 *
 * 代价：observer 那段逻辑重复约 30 行。收益：Ruffle 视图能拿到 JSONP 捕获，
 * 而不再需要"因为打包限制而放弃"。
 *
 * ## 与全量版的差异
 *
 * **只装 `PerformanceObserver`**，不装 `XMLHttpRequest.prototype.open` 包装。
 * 前者是纯只读回调，对 Ruffle 无影响；后者改写页面全局原型，
 * 在 Ruffle 视图里没有必要冒这个险（JSONP 的主要形态 `<script src>` /
 * `<img src>` 已被 observer 覆盖）。
 */

const CAPTURE_CHANNEL = 'password:jsonp-candidate'

let installed = false

/**
 * 廉价预筛，与 `page-capture.ts` 的同名逻辑保持一致。
 * 主进程会用 `shared/password-jsonp.ts` 重新完整解析一遍，这里错了只是多发一次 IPC。
 */
function looksSuspicious(url: unknown): url is string {
  if (typeof url !== 'string') return false
  if (url.length < 8) return false
  if (!url.includes('=')) return false
  const lowered = url.toLowerCase()
  if (lowered.startsWith('data:') || lowered.startsWith('blob:') || lowered.startsWith('javascript:')) return false
  return true
}

/** 安装。幂等：同一文档重复调用只装一次。 */
export function installRuffleJsonpCapture(): void {
  if (installed) return
  installed = true

  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const name = (entry as PerformanceEntry).name
        if (!looksSuspicious(name)) continue
        try {
          // `send` 而不是 `invoke`：捕获不需要回执，避免在页面里挂悬着的 Promise
          ipcRenderer.send(CAPTURE_CHANNEL, {
            pageUrl: location.href,
            username: '',
            password: '',
            source: 'perf:' + entry.entryType,
            url: name
          })
        } catch {
          /* 通道未注册或页面已卸载：静默 */
        }
      }
    })
    observer.observe({ type: 'resource', buffered: true })
  } catch {
    // 内核不支持 `buffered` 或 resource type：静默降级，不影响页面与 Ruffle
  }
}
