/**
 * 扩展清单适配：让清单只声明内核**真实提供**的能力。
 *
 * ## 为什么需要它
 *
 * Electron 的清单解析（`extensions/common/manifest_handlers/permissions_parser.cc`
 * 的 `ParseHelper()`）对 MV3 的处理是：认不出的名字先被 `APIPermissionSet::ParseFromJSON()`
 * 收进 `host_data`，随后逐个变成 install warning
 * `Permission '<name>' is unknown.`。`LoadExtension()` 把这些 warning 汇总成一条
 * `ExtensionLoadWarning` 警告（`electron/shell/browser/extensions/electron_extension_loader.cc`
 * 的 `LoadUnpacked()` → `electron/shell/browser/api/electron_api_extensions.cc`）。
 *
 * 关键点：**把名字注册成「内部权限」并不能消除这条警告**。`APIPermissionSet::ParseFromJSON()`
 * 用 `kDisallowInternalPermissions` 解析清单，内部权限会被当成 unhandled 推进
 * `host_data`，于是照样报 unknown——0023 给 `downloads` 做的正是这种注册，而它今天仍在
 * 警告里出现（见 `scripts/probe-permission-matrix.cjs` 的实测矩阵）。
 *
 * 所以「声明与真实能力一致」只有一条路：**不声明内核不提供的能力**。
 *
 * ## 为什么这是「受控适配」而不是伪造
 *
 * - 只删名字，不新增、不改写任何其它字段；`manifest_version`、`name`、`version`、
 *   `host_permissions`、`commands`、`background` 等原样保留。
 * - 原始官方 ZIP 与它的 SHA-256 保持不变（`vendor/violentmonkey/` 里那份），
 *   适配发生在**解包后的暂存目录**，且每次加载前都可复核。
 * - 删掉的正是内核里**没有实现**的 API：`chrome.contextMenus` / `chrome.cookies` /
 *   `chrome.identity` / `chrome.downloads` 在扩展页里都是 `undefined`。删声明之后
 *   `chrome.permissions.contains({permissions:['downloads']})` 仍然返回 `false`
 *   （0023 把 `downloads` 注册成内部权限，于是它落进 `unlisted_apis`），
 *   暴力猴的启动分支行为完全不变。
 * - 扩展侧的降级是它自己的既有逻辑，不是我们塞空实现：见
 *   `probe-extension-load-warnings.cjs` 与 vm-js 分析（四个命名空间全部是
 *   `fi && …` / `?.` / RPC 内 try-catch 守卫，缺失只影响右键菜单、`GM_cookie`、
 *   OAuth 同步授权与「用浏览器下载 API」开关）。
 */

/**
 * 内核**没有**实现、因而不能声明的权限。
 *
 * 逐项依据见 `docs/reports/2026-12-09-violentmonkey-permission-warnings.md`：
 * 这些名字在 `extension.permissions` 里都不会被授予（`parse` 阶段就被剔除），
 * 在扩展页里对应的命名空间也都不存在。
 *
 * `cookies` 已经从这份名单里移除：内核补丁 0026 实现了 `chrome.cookies`
 * （非内部权限注册 + 本地 schema + 6 个函数 + onChanged 事件），
 * 行为级验收见 `app/scripts/probe-extension-cookies.cjs`。
 */
export const unavailableExtensionPermissions = [
  'contextMenus',
  'identity',
  'downloads'
] as const

export type UnavailablePermission = (typeof unavailableExtensionPermissions)[number]

/** 承载权限名字的两个清单键（MV3 里 `host_permissions` 只放 URL 模式，不在适配范围内）。 */
const permissionKeys = ['permissions', 'optional_permissions'] as const

export interface AdaptedManifest {
  manifest: Record<string, unknown>
  /** 实际从清单里去掉的名字（按清单里的先后顺序，去重）。 */
  removed: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 去掉清单里内核不提供的权限声明。
 *
 * 容错取向：权限键不是数组时**原样保留**（那不是适配器的职责，硬改会把一份坏清单
 * 变成另一份坏清单）；重复声明只删一次、且不重排其余条目。
 */
export function adaptExtensionManifest(
  manifest: Record<string, unknown>,
  unavailable: readonly string[] = unavailableExtensionPermissions
): AdaptedManifest {
  const blocked = new Set(unavailable)
  const removed: string[] = []
  const adapted: Record<string, unknown> = { ...manifest }
  for (const key of permissionKeys) {
    const list = manifest[key]
    if (!Array.isArray(list)) continue
    const kept = list.filter((name) => {
      if (typeof name !== 'string' || !blocked.has(name)) return true
      if (!removed.includes(name)) removed.push(name)
      return false
    })
    if (kept.length !== list.length) adapted[key] = kept
  }
  return { manifest: adapted, removed }
}

/**
 * 清单里是否还留着不能声明的权限（决定要不要重写文件）。
 *
 * 与 `adaptExtensionManifest()` 共用同一份名单与同一个「只认数组」的口径，
 * 避免"判定说干净、适配器却还会改"这种自相矛盾。
 */
export function unadaptedPermissions(
  manifest: Record<string, unknown>,
  unavailable: readonly string[] = unavailableExtensionPermissions
): string[] {
  return adaptExtensionManifest(manifest, unavailable).removed
}

/** 把适配后的清单序列化成文件内容（与官方 ZIP 的缩进风格一致：两空格 + 末尾换行）。 */
export function serializeManifest(manifest: Record<string, unknown>): string {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

export { isPlainObject }
