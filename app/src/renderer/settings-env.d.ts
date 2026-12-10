import type { GateBridge, PasswordBridge } from '../shared/password-ui'
import type { SettingsBridge } from '../shared/settings'
import type { ExtensionCommandsBridge, ExtensionSettingsBridge } from '../shared/extensions'

declare global {
  interface Window {
    /** 只在 `bao://settings` 内部页里存在（见 `src/preload/internal.ts`）。 */
    baoSettings: SettingsBridge
    baoExtensionSettings: ExtensionSettingsBridge
  baoExtensionCommands: ExtensionCommandsBridge
    /** 密码桥（P2-UI）。与设置桥分开：密码有自己的密钥与鉴权边界。 */
    baoPasswords: PasswordBridge
    /** 查看门禁桥（P3）。明文的唯一入口是 `reveal(id, password)`。 */
    baoPasswordsGate: GateBridge
  }
}

export {}
