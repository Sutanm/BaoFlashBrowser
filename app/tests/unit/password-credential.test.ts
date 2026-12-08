import { describe, expect, it } from 'vitest'
import {
  canAutofillOnUrl,
  isFillable,
  pickCredentialFor,
  vaultHostOf,
  vaultOriginOf
} from '../../src/shared/password-credential'
import type { VaultEntryMeta } from '../../src/shared/password-vault'

/**
 * 一条凭据。`origin` 默认取 `https://<host>`——保存时是**完整来源**，
 * 匹配也按它比；只写 host 的测试会测不到协议/端口这条边界。
 */
const entry = (over: Partial<VaultEntryMeta> = {}): VaultEntryMeta => {
  const host = over.host ?? 'example.com'
  return {
    id: 'e1',
    host,
    username: 'alice',
    origin: `https://${host}`,
    title: '',
    createdAt: 1,
    updatedAt: 1,
    ...over
  }
}

describe('canAutofillOnUrl（填充比捕获更保守）', () => {
  it('https 允许', () => {
    expect(canAutofillOnUrl('https://example.com/login')).toBe(true)
    expect(canAutofillOnUrl('https://127.0.0.1:8443/x')).toBe(true)
  })

  it('**http 也允许**（目标站点大量是 http，挡掉等于老站点没有填充）', () => {
    // 这处改过主意：第一版挡了 http，但 7k7k 这类站点本身就多是 http，
    // 挡掉等于"支持老站点"的立项前提落空。而且安全上也没收益——
    // http 站点的密码在提交那一刻就已经明文过网了。
    expect(canAutofillOnUrl('http://example.com/login')).toBe(true)
    expect(canAutofillOnUrl('http://127.0.0.1:8080/x')).toBe(true)
  })

  it('非 http(s) 协议不允许', () => {
    expect(canAutofillOnUrl('file:///C:/x.html')).toBe(false)
    expect(canAutofillOnUrl('about:blank')).toBe(false)
    expect(canAutofillOnUrl('bao://settings')).toBe(false)
    expect(canAutofillOnUrl('data:text/html,<form>')).toBe(false)
  })

  it('非法 URL 不允许', () => {
    expect(canAutofillOnUrl('')).toBe(false)
    expect(canAutofillOnUrl('not a url')).toBe(false)
  })
})

describe('vaultHostOf', () => {
  it('归一化（去 www.、小写）', () => {
    expect(vaultHostOf('https://WWW.Example.COM/x')).toBe('example.com')
  })

  it('取不到返回空串', () => {
    expect(vaultHostOf('about:blank')).toBe('')
    expect(vaultHostOf('nope')).toBe('')
  })
})

describe('vaultOriginOf', () => {
  it('保留 scheme 与端口（默认端口折掉、host 归一化）', () => {
    expect(vaultOriginOf('https://WWW.Example.COM:443/x')).toBe('https://example.com')
    expect(vaultOriginOf('http://127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080')
  })

  it('非 http(s) / 非法 URL 返回空串', () => {
    expect(vaultOriginOf('about:blank')).toBe('')
    expect(vaultOriginOf('file:///C:/x.html')).toBe('')
    expect(vaultOriginOf('nope')).toBe('')
  })
})

describe('pickCredentialFor（挑哪一条）', () => {
  const entries = [
    entry({ id: 'a', host: 'example.com', username: 'alice', updatedAt: 100 }),
    entry({ id: 'b', host: 'example.com', username: 'bob', updatedAt: 200 }),
    entry({ id: 'c', host: 'a.example.com', username: 'carol', updatedAt: 300 }),
    entry({ id: 'd', host: 'other.com', username: 'dave', updatedAt: 400 })
  ]

  it('同 host 多条 → 取最近更新的', () => {
    expect(pickCredentialFor(entries, 'https://example.com/login')?.id).toBe('b')
  })

  it('**不做子域折叠**（a.example.com 的密码不会填到 example.com）', () => {
    const picked = pickCredentialFor(entries, 'https://example.com/login')
    expect(picked?.host).toBe('example.com')
    // c 属于 a.example.com，绝不能被选中
    expect(picked?.id).not.toBe('c')
  })

  it('不同子域各自取自己的', () => {
    expect(pickCredentialFor(entries, 'https://a.example.com/login')?.id).toBe('c')
  })

  it('没有匹配 host → undefined（不填，而不是填空串）', () => {
    expect(pickCredentialFor(entries, 'https://nomatch.com/login')).toBeUndefined()
  })

  it('www. 与大小写参与归一化比较', () => {
    expect(pickCredentialFor(entries, 'https://WWW.Example.com/login')?.host).toBe('example.com')
  })

  it('**有账号的优先于无账号的**（即使无账号那条更新）', () => {
    const mixed = [
      entry({ id: 'nouser', host: 'x.com', username: '', updatedAt: 999 }),
      entry({ id: 'withuser', host: 'x.com', username: 'alice', updatedAt: 1 })
    ]
    expect(pickCredentialFor(mixed, 'https://x.com/')?.id).toBe('withuser')
  })

  it('都无账号时按更新时间', () => {
    const both = [
      entry({ id: 'old', host: 'x.com', username: '', updatedAt: 1 }),
      entry({ id: 'new', host: 'x.com', username: '', updatedAt: 2 })
    ]
    expect(pickCredentialFor(both, 'https://x.com/')?.id).toBe('new')
  })

  it('空列表 / 空 URL', () => {
    expect(pickCredentialFor([], 'https://example.com')).toBeUndefined()
    expect(pickCredentialFor(entries, 'about:blank')).toBeUndefined()
  })
})

describe('isFillable', () => {
  it('条目与明文都在 → 可填', () => {
    expect(isFillable(entry(), { username: 'alice', password: 'S3cret' })).toBe(true)
  })

  it('没有条目 / 解不开 → 不可填', () => {
    expect(isFillable(undefined, { username: 'a', password: 'x' })).toBe(false)
    expect(isFillable(entry(), undefined)).toBe(false)
  })

  it('**空密码不可填**（填进去只会让表单看起来"被我们动过"）', () => {
    expect(isFillable(entry(), { username: 'alice', password: '' })).toBe(false)
  })

  it('空账号但密码在 → 可填（站点可能只有密码框）', () => {
    expect(isFillable(entry({ username: '' }), { username: '', password: 'S3cret' })).toBe(true)
  })
})

describe('完整来源匹配（2026-12-08 审计 P1）', () => {
  const https = [entry({ id: 'a', host: 'example.com', origin: 'https://example.com' })]

  it('**协议不同不匹配**（HTTPS 凭据不会流向 HTTP）', () => {
    expect(pickCredentialFor(https, 'http://example.com/login')).toBeUndefined()
  })

  it('**端口不同不匹配**', () => {
    expect(pickCredentialFor(https, 'https://example.com:8443/login')).toBeUndefined()
  })

  it('显式端口与默认端口不等价（保存的是 :8443 就只填 :8443）', () => {
    const custom = [entry({ id: 'p', host: 'example.com', origin: 'https://example.com:8443' })]
    expect(pickCredentialFor(custom, 'https://example.com:8443/login')?.id).toBe('p')
    expect(pickCredentialFor(custom, 'https://example.com/login')).toBeUndefined()
  })

  it('http 条目只填 http 页面（老站点仍然可用）', () => {
    const http = [entry({ id: 'h', host: '7k7k.com', origin: 'http://www.7k7k.com' })]
    expect(pickCredentialFor(http, 'http://www.7k7k.com/login')?.id).toBe('h')
    expect(pickCredentialFor(http, 'https://www.7k7k.com/login')).toBeUndefined()
  })

  it('**缺失 origin 的条目（旧数据）不参与匹配**', () => {
    const legacy = [entry({ id: 'old', host: 'example.com', origin: '' })]
    expect(pickCredentialFor(legacy, 'https://example.com/login')).toBeUndefined()
  })

  it('非 http(s) 页面（`about:blank` / `file:`）不匹配', () => {
    expect(pickCredentialFor(https, 'about:blank')).toBeUndefined()
    expect(pickCredentialFor(https, 'file:///C:/x.html')).toBeUndefined()
  })
})

describe('通用父/子域回退（所有站点，不做逐站登记）', () => {
  const entries = [
    entry({ id: 'a', host: '4399.com', username: 'alice', updatedAt: 100 }),
    entry({ id: 'b', host: '7k7k.com', username: 'bob', updatedAt: 100 })
  ]

  it('**精确来源优先**（同 host 优先于同站其它主机）', () => {
    const withBoth = [
      ...entries,
      entry({ id: 'c', host: 'ptlogin.4399.com', username: 'carol', updatedAt: 999 })
    ]
    expect(pickCredentialFor(withBoth, 'https://ptlogin.4399.com/x')?.id).toBe('c')
  })

  it('**子域能取到主域的凭据**（4399 的真实形态：www 登录、ptlogin iframe 填充）', () => {
    expect(pickCredentialFor(entries, 'https://ptlogin.4399.com/ptlogin/login.do')?.id).toBe('a')
  })

  it('主域能取到子域的凭据', () => {
    const onlySub = [entry({ id: 's', host: 'ptlogin.4399.com', username: 'x' })]
    expect(pickCredentialFor(onlySub, 'https://www.4399.com/')?.id).toBe('s')
  })

  it('**规则对所有站点通用**（示例站不需要任何登记）', () => {
    const root = [entry({ id: 'root', host: 'example.com', origin: 'https://example.com' })]
    expect(pickCredentialFor(root, 'https://login.example.com/signin')?.id).toBe('root')
    // 反向：子域保存的凭据，父域页面也能取（同一站点）。
    const sub = [entry({ id: 'sub', host: 'login.example.com', origin: 'https://login.example.com' })]
    expect(pickCredentialFor(sub, 'https://www.example.com/')?.id).toBe('sub')
  })

  it('**兄弟子域不互通**（共享托管上的不同租户）', () => {
    const alice = [entry({ id: 'alice', host: 'alice.github.io', origin: 'https://alice.github.io' })]
    expect(pickCredentialFor(alice, 'https://bob.github.io/login')).toBeUndefined()
    const a = [entry({ id: 'a', host: 'a.example.com', origin: 'https://a.example.com' })]
    expect(pickCredentialFor(a, 'https://b.example.com/login')).toBeUndefined()
  })

  it('**父/子域仍要求协议与端口一致**（https 条目不会回退到 http 页面）', () => {
    expect(pickCredentialFor(entries, 'http://ptlogin.4399.com/x')).toBeUndefined()
    const root = [entry({ id: 'root', host: 'example.com', origin: 'https://example.com' })]
    expect(pickCredentialFor(root, 'https://login.example.com:8443/x')).toBeUndefined()
  })

  it('**仿冒域名拿不到凭据**（后缀必须是点号边界）', () => {
    expect(pickCredentialFor(entries, 'https://evil-4399.com/login')).toBeUndefined()
    expect(pickCredentialFor(entries, 'https://4399.com.evil.net/login')).toBeUndefined()
    const root = [entry({ id: 'root', host: 'example.com', origin: 'https://example.com' })]
    expect(pickCredentialFor(root, 'https://notexample.com/login')).toBeUndefined()
  })

  it('**IP 字面量不做后缀匹配**', () => {
    const ip = [entry({ id: 'ip', host: '127.0.0.1', origin: 'http://127.0.0.1' })]
    expect(pickCredentialFor(ip, 'http://0.0.1/login')).toBeUndefined()
    expect(pickCredentialFor(ip, 'http://127.0.0.1/login')?.id).toBe('ip')
  })

  it('完全无关的域仍然不匹配', () => {
    expect(pickCredentialFor(entries, 'https://example.com/login')).toBeUndefined()
  })
})
