/**
 * 填充目标的**深度查找**（P 系列 P1-c 补丁：iframe 与 Shadow DOM）。
 *
 * 背景：初版 `PROBE_SCRIPT` 只在主框架跑 `document.querySelectorAll`，
 * 于是两类真实登录形态填不到：
 *   1. **跨站 iframe**：7k7k 玩法页把游戏 HTML 放在 `web.7k7k.com` 那层；
 *   2. **Shadow DOM**：Web Components 封装的登录组件。
 *
 * 解决方式分两层：
 * - **iframe**：主进程用 `webContents.mainFrame.framesInSubtree` 逐 frame 执行
 *   （`WebFrameMain.executeJavaScript` 在**每个 frame 的自己的文档**里跑，
 *   不受同源策略限制）——这一层不需要页面侧配合，见 `main/password-fill.ts`；
 * - **Shadow DOM**：同一个文档内必须用 open shadow root 递归穿透，
 *   逻辑在本文件的 `DEEP_QUERY_SCRIPT` 里。
 *
 * 本文件只放**策略**（该问哪些 frame、要不要合并结果），页面侧的遍历脚本是常量。
 */

/* ------------------------------------------------------------------ *
 * frame 选择
 * ------------------------------------------------------------------ */

/** 填充时要考虑的一个 frame。 */
export interface FillFrame {
  /** 该 frame 的当前 URL。 */
  readonly url: string
  /** 是否主框架。 */
  readonly isMainFrame: boolean
}

/**
 * 该不该在这个 frame 里找登录框。
 *
 * 只排除**明确无关**的：`about:blank`、`data:`、`blob:` 这类没有站点身份的空帧。
 *
 * **为什么不能只白名单 http(s)**：大量老站点用 `javascript:` 或 `about:blank`
 * 起一个文档再写入内容（`document.write`），登录框就在里面。一刀切掉会漏。
 * 真正的站点归属判定在主进程侧（取主框架 URL 定 host），不靠 frame URL。
 */
export function shouldProbeFrame(frame: FillFrame): boolean {
  const url = frame.url.trim().toLowerCase()
  if (!url) return false
  if (url === 'about:blank') return false
  if (url.startsWith('data:')) return false
  if (url.startsWith('blob:') && !frame.isMainFrame) return false
  return true
}

/* ------------------------------------------------------------------ *
 * 深度查询脚本（Shadow DOM 穿透）
 * ------------------------------------------------------------------ */

/**
 * 在**当前文档**里做 open shadow root 递归查询。
 *
 * 只穿 `open` 的 shadow root：`closed` 的拿不到（`element.shadowRoot` 为 null），
 * 这是规范行为，不是我们能绕的——也不该绕，站点显式选择 closed 就是在拒绝外部访问。
 *
 * 返回值形状与 `PROBE_SCRIPT` 里 `snap()` 一致，便于上层统一处理。
 */
export const DEEP_QUERY_SOURCE = `function deepRoots(root, out) {
  out.push(root)
  var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null)
  var node = root.querySelectorAll('*')
  for (var i = 0; i < node.length; i += 1) {
    var el = node[i]
    if (el.shadowRoot) deepRoots(el.shadowRoot, out)
  }
  return out
}
function deepQueryAll(selector) {
  var roots = deepRoots(document, [])
  var result = []
  for (var i = 0; i < roots.length; i += 1) {
    try {
      var found = roots[i].querySelectorAll(selector)
      for (var j = 0; j < found.length; j += 1) {
        if (result.indexOf(found[j]) === -1) result.push(found[j])
      }
    } catch (e) { /* 某些 root 可能已失效 */ }
  }
  return result
}`

/* ------------------------------------------------------------------ *
 * 结果合并
 * ------------------------------------------------------------------ */

/** 一个 frame 的查询结果（只保留判断需要的信息）。 */
export interface FrameProbe {
  readonly url: string
  readonly isMainFrame: boolean
  /** 该 frame 里可填的密码框数量。 */
  readonly usablePasswordCount: number
}

/**
 * 汇总各 frame 的结果，给出"该在哪个 frame 填"的结论。
 *
 * 返回 `undefined` 表示没有任何 frame 有可填表单。
 */
export function chooseFillTarget(frames: readonly FrameProbe[]): FrameProbe | undefined {
  const withForm = frames.filter((f) => f.usablePasswordCount > 0)
  if (withForm.length === 0) return undefined
  const main = withForm.find((f) => f.isMainFrame)
  return main ?? withForm[0]
}

/**
 * 是否**多个 frame 都有**可填表单。
 *
 * 这种情况不自动填：多半是"主框架有登录框 + 嵌入了第三方登录组件"，
 * 或整页多个独立登录区。填错地方比不填更糟，交给用户手动选择（P2 的 UI）。
 */
export function hasAmbiguousFormAcrossFrames(frames: readonly FrameProbe[]): boolean {
  return frames.filter((f) => f.usablePasswordCount > 0).length > 1
}
