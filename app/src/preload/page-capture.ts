import { ipcRenderer } from 'electron'

/**
 * 页面侧 JSONP / URL 形态登录的**旁路捕获**（P 系列 P1-d）。
 *
 * ## 为什么需要它
 *
 * 一部分老站点（7k7k 为代表）登录不走表单，账号密码直接拼进 URL：
 *
 *   <script src="/Post_pay.php?username=xx&password=yy">
 *
 * 这类提交没有表单控件、没有值变化，引擎的 `WebAutofillClient` **完全看不到**
 * （P1-a 探针实测：JSONP 场景零事件）。所以必须有一条页面侧通道。
 *
 * ## 与老项目的关键差异：不劫持 window.fetch
 *
 * 老项目直接替换 `window.fetch` / `XMLHttpRequest.prototype` / `HTMLImageElement.src`，
 * 代价是**改写页面主世界**——站点 SDK、完整性检查、自己的防爬脚本都可能被影响。
 *
 * Next 在 Ruffle 那边已经确立了原则（见 `preload/page.ts` §网络）：**不碰页面全局**。
 * 这里沿用同一原则，用两条不侵入的路子：
 *
 *   1. **`PerformanceObserver` 观察资源加载**：`<script>` / `<img>` / `fetch` / `xhr`
 *      产生的 URL 都会进 `performance` 缓冲区，**不需要改任何页面对象**。
 *      这是本文件的主通道。
 *   2. **只在 `script.src` 的 setter 上做「观察式」包装**（保留原行为、读写语义不变）——
 *      覆盖 `PerformanceObserver` 可能漏掉的同步内联插入。**默认关闭**，
 *      由主进程按站点开关启用；这是唯一有侵入性的部分，见 `installScriptSrcTap`。
 *
 * ## 隐私边界（硬约束）
 *
 * - 只上报**解析出的凭据**，不上报页面内容、不碰 cookie；
 * - 明文只经一次 IPC 出去（`invoke` 单次），**不在页面里留任何副本**；
 * - 通道在 preload 隔离世界里，页面脚本读不到。
 */

/** 与主进程约定的通道名。 */
const CAPTURE_CHANNEL = 'password:jsonp-candidate'

/** 一个候选凭据。 */
interface JsonpCandidate {
  /** 站点 host（由主进程用主框架 URL 校验，不信任这里的值）。 */
  readonly pageUrl: string
  readonly username: string
  readonly password: string
  /** 命中来源，便于诊断。 */
  readonly source: string
}

/**
 * 极简的本地预筛：**与 `shared/password-jsonp.ts` 的 `looksLikeCredentialUrl` 同构**。
 *
 * 为什么在 preload 里复制一份而不是 import：
 * preload 是独立编译产物，跨目录 import 会把 `shared/` 的整棵依赖拉进来；
 * 而这段逻辑只有几行、且**主进程会重新完整解析一次**（preload 只负责"看着可疑就送去"）。
 * 真正的解析权威在主进程，这里错了只是多发一次 IPC，不会存错数据。
 */
function looksSuspicious(url: unknown): url is string {
  if (typeof url !== 'string') return false
  if (url.length < 8) return false
  if (!url.includes('=')) return false
  const lowered = url.toLowerCase()
  if (lowered.startsWith('data:') || lowered.startsWith('blob:') || lowered.startsWith('javascript:')) return false
  return true
}

/**
 * 安装捕获旁路。
 *
 * **幂等**：preload 在每个文档执行一次，但同一个文档里重复调用只装一次。
 */
type InstallLevel = 'none' | 'observer' | 'full'

const installedLevels = new Set<InstallLevel>()

/**
 * 安装捕获旁路。
 *
 * ## 两个级别（这是 Ruffle 兼容性的关键）
 *
 * | 级别 | 装什么 | 侵入性 | 用在哪 |
 * | --- | --- | --- | --- |
 * | `observer` | 只装 `PerformanceObserver` | **零**（纯只读回调） | Ruffle 视图 |
 * | `full` | + `XMLHttpRequest.prototype.open` 包装 | 低（保留原语义） | PPAPI 视图 |
 *
 * **为什么必须分级**（2026-12-07 实测）：`full` 级别在 **Ruffle 视图**里会拖垮
 * wasm/SWF 加载——`ruffle-cors` / `engine-broker` / `engine` / `popup` /
 * `tab-duplicate-ruffle` 五个用例从 2.2 s 正常变成 31 s 超时。
 * `observer` 级别是纯只读的，对 Ruffle 无影响。
 *
 * 而 `PerformanceObserver` 恰好覆盖了 JSONP 的**主要形态**
 * （`<script src>` / `<img src>` 产生的 resource 条目），
 * 所以 Ruffle 视图装 `observer` 就够拿到绝大多数 JSONP 登录。
 *
 * **幂等**：preload 在每个文档执行一次，同一文档里重复调用同一级别只装一次；
 * 先装 `observer` 再装 `full` 会把缺的那部分补上。
 */
export function installJsonpCapture(level: InstallLevel = 'full'): void {
  // 诊断用：完全跳过（隔离"observer 本身是不是元凶"）
  if (level === 'none') return
  if (installedLevels.has('full')) return
  if (level === 'observer' && installedLevels.has('observer')) return

  // ── 主通道：PerformanceObserver（零侵入）──
  // entry 的 `name` 就是请求 URL；对 `<script>` / `<img>` / fetch / xhr 都成立。
  if (!installedLevels.has('observer')) {
    installedLevels.add('observer')
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const name = (entry as PerformanceEntry).name
          if (!looksSuspicious(name)) continue
          send({ pageUrl: location.href, username: '', password: '', source: 'perf:' + entry.entryType }, name)
        }
      })
      // `resource` 覆盖 script/img/fetch/xhr；`mark`/`measure` 无关，不订阅。
      observer.observe({ type: 'resource', buffered: true })
    } catch {
      // 老内核不支持 `buffered` 或 resource type：主通道不可用时静默降级，
      // 不抛错影响页面（捕获是可选能力，页面正常浏览优先）。
    }
  }

  if (level === 'observer') return

  // ── 兜底：XHR 完成后的响应 URL（仅 PPAPI 视图）──
  // 用 `loadend` 监听**单个实例**而不改方法行为：页面若自己用 XHR，
  // 我们只是听事件。对 JSONP 走 `<script>` 的站点无用，
  // 但能覆盖"XHR 提交但 body 是序列化字符串"的形态。
  installedLevels.add('full')
  try {
    const originalOpen = XMLHttpRequest.prototype.open
    // 只读包装：调用原方法、不改参数、不改返回值
    XMLHttpRequest.prototype.open = function patchedOpen(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ): void {
      try {
        const candidateUrl = typeof url === 'string' ? url : String(url)
        if (looksSuspicious(candidateUrl)) {
          this.addEventListener('loadend', () => {
            try {
              // 只取 URL 里的凭据；不读响应体（可能有大量页面数据）
              send({ pageUrl: location.href, username: '', password: '', source: 'xhr' }, candidateUrl)
            } catch {
              /* 忽略：页面可能已卸载 */
            }
          }, { once: true })
        }
      } catch {
        /* 包装失败不影响原调用 */
      }
      return (originalOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest])
    }
  } catch {
    /* 原型被冻结：放弃这条兜底，主通道仍在 */
  }
}

/** 把可疑 URL 送去主进程解析。主进程是唯一的解析与判定权威。 */
function send(meta: JsonpCandidate, url: string): void {
  try {
    // `send` 而不是 `invoke`：捕获不需要回执，避免在页面里挂一个悬着的 Promise。
    ipcRenderer.send(CAPTURE_CHANNEL, { ...meta, url })
  } catch {
    /* 通道未注册（例如内部页）：静默 */
  }
}

/**
 * **有侵入性**的兜底：观察 `<script src>` 的赋值。
 *
 * 只在主进程通过 `BAO_JSONP_SCRIPT_TAP` 显式开启时安装。
 *
 * 实现要点：**保留原 setter 的完整语义**——它仍然把值写进真实的
 * `HTMLScriptElement.prototype.src`，读也走原 getter。
 * 我们只是在写入前多看一眼。页面若检查 `descriptor.configurable`，仍是 true。
 *
 * 老项目直接替换 setter 且不保留 getter，导致站点读回 `src` 时拿到包装函数的值；
 * 这里刻意避免那个坑。
 */
export function installScriptSrcTap(): void {
  if (typeof HTMLScriptElement === 'undefined') return
  const proto = HTMLScriptElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'src')
  if (!descriptor || typeof descriptor.set !== 'function' || !descriptor.configurable) return

  const originalSet = descriptor.set
  const originalGet = descriptor.get

  try {
    Object.defineProperty(proto, 'src', {
      configurable: true,
      enumerable: descriptor.enumerable ?? true,
      get: originalGet,
      set: function patchedSet(this: HTMLScriptElement, value: string) {
        try {
          if (looksSuspicious(value)) {
            send({ pageUrl: location.href, username: '', password: '', source: 'script-src' }, value)
          }
        } catch {
          /* 忽略 */
        }
        // 原样调用原 setter，语义不变
        return originalSet.call(this, value)
      }
    })
  } catch {
    /* 不可重定义：放弃 */
  }
}

/**
 * 本模块**只有导出、没有顶层副作用**。
 *
 * 这一点是硬约束（2026-12-06 实测）：`page.ts`（Ruffle preload）只要 `import`
 * 本模块，bundle 就会带上这里的顶层语句；而 `installJsonpCapture()` 里有
 * `XMLHttpRequest.prototype.open` 的包装，**在 Ruffle 视图里生效会拖垮
 * wasm/SWF 加载**——五个 Ruffle 用例从 2 秒正常变成 31 秒超时。
 *
 * 因此入口拆成两个薄文件：
 * - `page-capture-entry.ts`：PPAPI 视图的 preload，只做 `installJsonpCapture()`；
 * - Ruffle 视图（`page.ts`）显式调用 `installJsonpCapture()`，其余不变。
 *
 * 这样"是否安装"完全由调用方决定，模块本身永远安静。
 */
