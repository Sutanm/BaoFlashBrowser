import { describe, expect, it } from 'vitest'
import {
  canAutofillOnUrl,
  isFillable,
  pickCredentialFor,
  vaultHostOf
} from '../../src/shared/password-credential'
import type { VaultEntryMeta } from '../../src/shared/password-vault'

const entry = (over: Partial<VaultEntryMeta> = {}): VaultEntryMeta => ({
  id: 'e1',
  host: 'example.com',
  username: 'alice',
  origin: 'https://example.com',
  title: '',
  createdAt: 1,
  updatedAt: 1,
  ...over
})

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

describe('同可注册域回退匹配（2026-12-08 实测修复）', () => {
  const entries = [
    entry({ id: 'a', host: '4399.com', username: 'alice', updatedAt: 100 }),
    entry({ id: 'b', host: '7k7k.com', username: 'bob', updatedAt: 100 })
  ]

  it('**精确匹配优先**（同 host 优先于同域其它子域）', () => {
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

  it('**不同可注册域不匹配**（仿冒域名拿不到凭据）', () => {
    // evil-4399.com 的可注册域是 evil-4399.com，与 4399.com 无关
    expect(pickCredentialFor(entries, 'https://evil-4399.com/login')).toBeUndefined()
    expect(pickCredentialFor(entries, 'https://4399.com.evil.net/login')).toBeUndefined()
  })

  it('完全无关的域仍然不匹配', () => {
    expect(pickCredentialFor(entries, 'https://example.com/login')).toBeUndefined()
  })
})
