/**
 * 从保险库挑凭据给某个页面（P 系列 P2-UI 填充接线）。
 *
 * 填充逻辑本身早就验收通过（P1-c 11/11 + iframe/Shadow 8/8），缺的只是
 * "这个页面该用哪一份凭据"这条路径。本文件补的就是它。
 *
 * ## 为什么单独成文件
 *
 * 这是**安全边界**所在：挑错凭据 = 把 A 站的密码填进 B 站的表单。
 * 所以它必须能被单测穷举，而不是埋在 `resolveCredential()` 的回调里。
 */

import { normalizeVaultHost, type VaultEntryMeta } from './password-vault'

/** 挑出来的凭据（**含明文**，只在主进程内存里流转）。 */
export interface FillableCredential {
  readonly username: string
  readonly password: string
  /** 这条凭据来自哪个条目 id（诊断与"更新"判定用）。 */
  readonly entryId: string
}

/**
 * 这个页面**允不允许**自动填充。
 *
 * ## 判定：只允许 http(s)，其余一律不填
 *
 * 拒绝非 http(s)：`file:` / `about:blank` / 自定义协议上的表单没有站点归属，
 * 填进去的凭据会落到一个"匿名"文档上——那里没有任何 host 可以查。
 *
 * ## 为什么 **http 允许填**（这是我改过主意的一处）
 *
 * 第一版把 http 也挡掉了，理由是"密码在不安全信道上"。但那样想错了两次：
 *
 * 1. **这个项目的目标站点大量是 http**（7k7k 等 Flash 时代站点）。
 *    挡掉 http 等于"自动填充在老站点上不存在"——而支持老站点是立项前提。
 * 2. **安全上也没有收益**：http 站点的密码在用户提交那一刻就已经明文过网了。
 *    我们不填，攻击者照样能在提交时拿到；我们不填只是让用户体验变差。
 *
 * Chromium / Edge 也是这么做的（http 上照填）。真要提示风险，
 * 正确的位置是**界面提示**，而不是"悄悄不填"——后者会让用户以为功能坏了。
 *
 * 保险库里存了完整 `origin`（scheme + host + 端口），`pickCredentialFor()` 按它做
 * **精确来源匹配**——http 页面只会拿到 http 条目，端口也必须一致（2026-12-08 审计 P1）。
 */
export function canAutofillOnUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  return parsed.hostname.length > 0
}

/** 从 URL 取 host（与保险库里存的形态一致）。取不到返回空串。 */
export function vaultHostOf(url: string): string {
  try {
    return normalizeVaultHost(new URL(url).hostname)
  } catch {
    return ''
  }
}

/**
 * 明确批准的可信登录来源组（跨主机取凭据的**唯一**例外）。
 *
 * ## 为什么是显式清单
 *
 * 2026-12-08 实测：4399 的登录框在 `ptlogin.4399.com` 的 iframe 里，而用户在
 * `www.4399.com` 登录、凭据也按 `4399.com` 存——这种跨主机取凭据必须支持。
 *
 * 但**不能**拿 `shared/site.ts` 的公共后缀表当判据：那是精简表，未收录的共享托管
 * 后缀会把不同租户算成同站，等于把 A 租户的密码填进 B 租户的登录框。所以回退只认
 * 这里逐组登记的站点；新增站点必须成组登记（组内双向）并补测试。
 *
 * 组内仍要求 **scheme 与端口完全一致**：HTTPS 的凭据绝不回退到 HTTP。
 */
const TRUSTED_LOGIN_HOSTS: readonly (readonly string[])[] = [
  // 4399：www 登录、ptlogin 提交（同一账号体系）
  ['4399.com', 'www.4399.com', 'ptlogin.4399.com']
]

/** 归一化后的来源三元组（`scheme` + `host` + `port`，默认端口已被 URL 折掉）。 */
interface VaultOrigin {
  readonly protocol: 'http:' | 'https:'
  /** 归一化 host（去 `www.`、小写）。 */
  readonly host: string
  /** 显式端口；默认端口为空串。 */
  readonly port: string
}

/** 解析 origin（`scheme://host:port`）；非 http(s) 或非法 URL 返回 `undefined`。 */
function parseVaultOrigin(origin: string): VaultOrigin | undefined {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  const host = normalizeVaultHost(parsed.hostname)
  if (!host) return undefined
  return { protocol: parsed.protocol, host, port: parsed.port }
}

/**
 * 把 URL 折成与保险库条目可比的来源串（`https://example.com` / `http://127.0.0.1:8080`）。
 *
 * 取不到（非 http(s)、非法 URL）返回空串。
 */
export function vaultOriginOf(url: string): string {
  const parsed = parseVaultOrigin(url)
  if (!parsed) return ''
  return `${parsed.protocol}//${parsed.host}${parsed.port ? `:${parsed.port}` : ''}`
}

function sameVaultOrigin(a: VaultOrigin, b: VaultOrigin): boolean {
  return a.protocol === b.protocol && a.host === b.host && a.port === b.port
}

/** 两个来源是否属于同一组**显式批准**的可信登录站点（且 scheme/端口一致）。 */
function trustedLoginHosts(a: VaultOrigin, b: VaultOrigin): boolean {
  // 跨主机回退的前提：协议与端口完全一致（HTTPS 凭据绝不流向 HTTP）。
  if (a.protocol !== b.protocol || a.port !== b.port) return false
  // host 相同就不是"回退"了——上面已经按完整来源精确比过。
  if (a.host === b.host) return false
  return TRUSTED_LOGIN_HOSTS.some((group) => group.includes(a.host) && group.includes(b.host))
}

/**
 * 在有多个条目时选哪一个。
 *
 * 规则（与 Chrome 的"同 origin 多条时选最近使用的"对齐，但我们没有使用计数，
 * 所以退化成"最近更新的"）：
 *
 * 1. **完整来源必须一致**（scheme + 归一化 host + 端口）——只看 host 会把
 *    `https://example.com` 的凭据填进 `http://example.com` 或 `https://example.com:8443`；
 * 2. 精确来源没有条目时，才回退到 `TRUSTED_LOGIN_HOSTS` 里显式登记的跨主机登录
 *    （4399 的 `www` + `ptlogin`）。回退**不看公共后缀表**，也不做全站通配；
 * 3. 同来源多条时取 `updatedAt` 最大的；
 * 4. 账号为空的那条**优先级最低**：有明确账号的通常才是用户想登录的那个；
 * 5. `origin` 为空或非 http(s) 的条目（旧数据/异常数据）**不参与**匹配——
 *    缺了协议与端口就无从判断来源，宁可让用户手动填。
 *
 * 返回 `undefined` 表示"没有可用凭据"——此时不填，而不是填个空串进去。
 */
export function pickCredentialFor(
  entries: readonly VaultEntryMeta[],
  url: string
): VaultEntryMeta | undefined {
  const pageOrigin = parseVaultOrigin(url)
  if (!pageOrigin) return undefined

  const exact = entries.filter((entry) => {
    const entryOrigin = parseVaultOrigin(entry.origin)
    return entryOrigin !== undefined && sameVaultOrigin(entryOrigin, pageOrigin)
  })
  const candidates = exact.length > 0
    ? exact
    : entries.filter((entry) => {
        const entryOrigin = parseVaultOrigin(entry.origin)
        return entryOrigin !== undefined && trustedLoginHosts(pageOrigin, entryOrigin)
      })
  if (candidates.length === 0) return undefined

  return candidates.reduce((best, entry) => {
    // 有账号的优先
    const bestHasUser = best.username.length > 0
    const entryHasUser = entry.username.length > 0
    if (entryHasUser !== bestHasUser) return entryHasUser ? entry : best
    // 同优先级按更新时间倒序
    return entry.updatedAt > best.updatedAt ? entry : best
  })
}

/**
 * 这个条目能不能填——它是"结构上可用"，不涉及解密。
 *
 * `password` 由调用方解密后传入：本函数不做 I/O，纯判断。
 */
export function isFillable(
  entry: VaultEntryMeta | undefined,
  decrypted: { username: string; password: string } | undefined
): boolean {
  if (!entry) return false
  if (!decrypted) return false
  // 空密码没有填充意义，填进去只会让表单看起来"被我们动过"
  if (!decrypted.password) return false
  return true
}
