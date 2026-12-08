import { installJsonpCapture } from './page-capture'
import { installSubmitObserver } from './page-submit'
import { installChipsCookieShim } from './chips-cookie'

/**
 * PPAPI 视图的页面 preload 入口（P 系列 P1-d）。
 *
 * ## 为什么需要这个薄文件
 *
 * `page-capture.ts` 是**零顶层副作用**的模块（见该文件末尾的说明）。
 * 这样 Ruffle 视图可以 `import` 它而不误装——`installJsonpCapture('full')` 里有
 * `XMLHttpRequest.prototype.open` 的包装，在 Ruffle 视图里生效会拖垮 wasm/SWF 加载
 * （2026-12-06 实测：五个 Ruffle 用例从 2 秒正常变成 31 秒超时）。
 *
 * 而 PPAPI 视图需要一个**真正安装**它的入口。所以入口单独成文件：
 * preload 指向本文件 → 只有 PPAPI 视图会装。
 *
 * ## 为什么 PPAPI 视图要装
 *
 * 7k7k 这类老站点默认走 PPAPI 引擎，登录是
 * `<script src="/Post_pay.php?username=&password=">` 形态——没有表单控件、
 * 没有值变化，引擎的 `WebAutofillClient` 完全看不到。不装这条旁路就永远捕获不到。
 *
 * 已验证这不影响插件：`smoke --only=flash` 4/4 全过。
 */
installJsonpCapture('full')

/**
 * 跨站子帧的 Cookie 兼容层（CHIPS 分区 Cookie）。
 *
 * 只在 **https 子帧**里生效，顶层文档与 http 页面直接跳过（见该模块文件头的
 * "保守边界"）。不影响 PPAPI 插件本身：它只改写 `document.cookie` 的 setter，
 * 首次写入时才走新逻辑。
 */
installChipsCookieShim()

/**
 * 表单提交观察（缺陷修复 2026-12-07）。
 *
 * 用户实测「正常登录没有保存提示」的根因：真实点击登录按钮时内核**不发提交信号**
 * （我们当时把提交定义成了"密码框被清空"，而真实登录通常不清空）。
 *
 * 本观察器只上报"提交发生了"这个事实，**不带任何值**；
 * 明文仍由主进程自己取（快照 / DOM 回读）。详见 `page-submit.ts` 文件头。
 */
try {
  installSubmitObserver()
} catch (error) {
  // 自证：装失败时留下痕迹（否则表现为"只有 submit 信号、没有 form-detected"）
  try {
    require('electron').ipcRenderer.send('password:form-detected', {
      failed: String(error instanceof Error ? error.message : error).slice(0, 200),
      frameUrl: String(location.href || '').slice(0, 160)
    })
  } catch { /* 静默 */ }
}
