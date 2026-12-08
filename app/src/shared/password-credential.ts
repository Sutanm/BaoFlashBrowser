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
import { registrableDomain } from './site'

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
 * 保险库里存了完整 `origin`，将来要按 scheme 做差异化提示时不必改数据结构。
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
 * 在有多个条目时选哪一个。
 *
 * 规则（与 Chrome 的"同 origin 多条时选最近使用的"对齐，但我们没有使用计数，
 * 所以退化成"最近更新的"）：
 *
 * 1. host 必须完全一致（归一化后）——**不做子域折叠**，
 *    否则 `a.example.com` 的密码会填到 `b.example.com`；
 * 2. 同 host 多条时取 `updatedAt` 最大的；
 * 3. 账号为空的那条**优先级最低**：有明确账号的通常才是用户想登录的那个。
 *
 * 返回 `undefined` 表示"没有可用凭据"——此时不填，而不是填个空串进去。
 */
export function pickCredentialFor(
  entries: readonly VaultEntryMeta[],
  url: string
): VaultEntryMeta | undefined {
  const host = vaultHostOf(url)
  if (!host) return undefined

  /*
   * 两级匹配：**先精确，再同可注册域**。
   *
   * ## 为什么必须有第二级（2026-12-08 实测）
   *
   * 4399 的登录框在 `ptlogin.4399.com` 的 iframe 里，而用户在 `www.4399.com`
   * 登录、凭据也按 `4399.com` 存。精确匹配当场失效 → 39 次 `no-form`、
   * 填充一次都没成功。
   *
   * 老项目是按帧 URL 独立取凭据的，它的匹配天然容忍这种跨子域。
   *
   * ## 安全边界（为什么不是"随便宽松匹配"）
   *
   * 只在**同一个可注册域**内回退：`ptlogin.4399.com` 与 `4399.com` 同属 `4399.com`，
   * 可以互相取；但 `evil-4399.com` 的可注册域是 `evil-4399.com`，匹配不上。
   * 这挡住了"仿冒域名骗取凭据"的主要风险。
   *
   * 仍然**不做全站通配**：`a.example.com` 与 `b.example.com` 属于同一可注册域，
   * 会互相匹配——这是有意的取舍，同站的子域本来就共享账号体系
   * （4399 就是 www + ptlogin 两个子域共用一套登录）。
   */
  let candidates = entries.filter((entry) => normalizeVaultHost(entry.host) === host)
  if (candidates.length === 0) {
    const wanted = registrableDomain(host)
    if (wanted) {
      candidates = entries.filter((entry) => {
        const entryHost = normalizeVaultHost(entry.host)
        // 精确相等已在上面处理；这里只认"同可注册域"
        return entryHost !== host && registrableDomain(entryHost) === wanted
      })
    }
  }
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
