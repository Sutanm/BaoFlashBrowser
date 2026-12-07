import type { PasswordBridge } from '../shared/password-ui'
import type { SettingsBridge } from '../shared/settings'

declare global {
  interface Window {
    /** 只在 `bao://settings` 内部页里存在（见 `src/preload/internal.ts`）。 */
    baoSettings: SettingsBridge
    /** 密码桥（P2-UI）。与设置桥分开：密码有自己的密钥与鉴权边界。 */
    baoPasswords: PasswordBridge
  }
}

export {}
