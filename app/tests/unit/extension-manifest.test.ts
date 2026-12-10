import { describe, expect, it } from 'vitest'
import {
  adaptExtensionManifest, serializeManifest, unadaptedPermissions, unavailableExtensionPermissions
} from '../../src/shared/extension-manifest'

/**
 * 清单适配的纯逻辑（`src/main/violentmonkey.ts` 在安装与迁移时用它）。
 *
 * 这里钉住三件容易回归的事：
 * 1. 只删那四个名字，其余字段与顺序原样保留（ID 由路径派生，但仍不该改动无关内容）；
 * 2. `downloads` 原本在 `optional_permissions`，也要删——它是警告的来源之一；
 * 3. 权限键不是数组时**不动它**（不把一份坏清单改成另一份坏清单）。
 */

const officialManifest = {
  name: '__MSG_extName__',
  version: '2.50.0',
  manifest_version: 3,
  permissions: [
    'tabs', 'webRequest', 'notifications', 'storage', 'unlimitedStorage', 'clipboardWrite',
    'contextMenus', 'cookies', 'alarms', 'declarativeNetRequestWithHostAccess', 'identity',
    'offscreen', 'userScripts', 'webNavigation'
  ],
  optional_permissions: ['downloads'],
  host_permissions: ['<all_urls>']
}

describe('adaptExtensionManifest：只去掉内核没有实现的权限', () => {
  it('删掉未实现的权限并在两个权限键上同时生效', () => {
    const { manifest, removed } = adaptExtensionManifest(officialManifest)
    expect(removed).toEqual(['identity'])
    expect(manifest.permissions).toEqual([
      'tabs', 'webRequest', 'notifications', 'storage', 'unlimitedStorage', 'clipboardWrite',
      'contextMenus', 'cookies', 'alarms', 'declarativeNetRequestWithHostAccess',
      'offscreen', 'userScripts', 'webNavigation'
    ])
    // downloads 已在 0028 实现，不再被剥离。
    expect(manifest.optional_permissions).toEqual(['downloads'])
  })

  it('不碰无关字段（name/version/manifest_version/host_permissions）', () => {
    const { manifest } = adaptExtensionManifest(officialManifest)
    expect(manifest.name).toBe(officialManifest.name)
    expect(manifest.version).toBe('2.50.0')
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.host_permissions).toEqual(['<all_urls>'])
    expect(manifest.commands).toBeUndefined()
  })

  it('不改输入对象（官方原件在调用方仍可复核）', () => {
    const before = structuredClone(officialManifest)
    adaptExtensionManifest(officialManifest)
    expect(officialManifest).toEqual(before)
  })

  it('幂等：适配过的清单再适配一次什么都不删', () => {
    const once = adaptExtensionManifest(officialManifest)
    const twice = adaptExtensionManifest(once.manifest)
    expect(twice.removed).toEqual([])
    expect(twice.manifest).toEqual(once.manifest)
  })

  it('重复声明只记录一次、其余条目顺序不变', () => {
    const { manifest, removed } = adaptExtensionManifest({
      permissions: ['identity', 'tabs', 'identity']
    })
    expect(removed).toEqual(['identity'])
    expect(manifest.permissions).toEqual(['tabs'])
  })

  it('权限键不是数组时原样保留', () => {
    const { manifest, removed } = adaptExtensionManifest({ permissions: 'cookies', optional_permissions: null })
    expect(removed).toEqual([])
    expect(manifest.permissions).toBe('cookies')
    expect(manifest.optional_permissions).toBe(null)
  })

  it('非字符串条目原样保留', () => {
    const { manifest } = adaptExtensionManifest({ permissions: [{ cookies: true }, 'tabs'] })
    expect(manifest.permissions).toEqual([{ cookies: true }, 'tabs'])
  })

  it('名单可覆盖（换成另一批名字时只删那一批）', () => {
    const { removed } = adaptExtensionManifest(officialManifest, ['alarms'])
    expect(removed).toEqual(['alarms'])
  })
})

describe('unadaptedPermissions：要不要重写文件', () => {
  it('原始官方清单需要适配', () => {
    expect(unadaptedPermissions(officialManifest)).toEqual([...unavailableExtensionPermissions])
  })

  it('适配后的清单不需要适配（迁移时据此跳过写盘）', () => {
    expect(unadaptedPermissions(adaptExtensionManifest(officialManifest).manifest)).toEqual([])
  })
})

describe('serializeManifest：与官方 ZIP 的排版一致', () => {
  it('两空格缩进 + 末尾换行', () => {
    const text = serializeManifest({ name: 'x', permissions: ['tabs'] })
    expect(text).toBe('{\n  "name": "x",\n  "permissions": [\n    "tabs"\n  ]\n}\n')
    expect(JSON.parse(text)).toEqual({ name: 'x', permissions: ['tabs'] })
  })
})
