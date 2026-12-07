import { describe, expect, it } from 'vitest'
import {
  MIN_PASSWORD_LENGTH,
  looksLikeCredentialUrl,
  parseCredentialBody,
  parseCredentialParams
} from '../../src/shared/password-jsonp'

describe('parseCredentialParams（7k7k 形态）', () => {
  it('从 JSONP URL 里解析出账号密码', () => {
    const parsed = parseCredentialParams('/Post_pay.php?username=alice&password=S3cret')
    expect(parsed).toEqual({ username: 'alice', password: 'S3cret' })
  })

  it('完整 URL 也支持', () => {
    const parsed = parseCredentialParams('https://web.7k7k.com/Post_pay.php?username=alice&password=S3cret')
    expect(parsed?.password).toBe('S3cret')
  })

  it('密码别名 pwd / pass 都认', () => {
    expect(parseCredentialParams('?pwd=abc123')?.password).toBe('abc123')
    expect(parseCredentialParams('?pass=abc123')?.password).toBe('abc123')
  })

  it('账号别名 user / uname / email 都认', () => {
    expect(parseCredentialParams('?user=bob&password=x1')?.username).toBe('bob')
    expect(parseCredentialParams('?uname=bob&password=x1')?.username).toBe('bob')
    expect(parseCredentialParams('?email=b@x.com&password=x1')?.username).toBe('b@x.com')
  })

  it('百分号编码与 + 号都能解', () => {
    const parsed = parseCredentialParams('?username=a%40b.com&password=p%2Bp%20q')
    expect(parsed?.username).toBe('a@b.com')
    expect(parsed?.password).toBe('p+p q')
  })

  it('只认 password/pwd/pass，**不认** p 与 token', () => {
    // 这条是刻意的：p=2 是分页参数、token 是会话凭据（存下来没用且危险）
    expect(parseCredentialParams('?p=abc123')).toBeUndefined()
    expect(parseCredentialParams('?token=abcdef')).toBeUndefined()
    expect(parseCredentialParams('?secret=abcdef')).toBeUndefined()
  })

  it('没有账号也能解析（账号可能在别处）', () => {
    expect(parseCredentialParams('?password=abc123')).toEqual({ username: '', password: 'abc123' })
  })

  it('密码太短不当凭据', () => {
    expect(parseCredentialParams('?password=a')).toBeUndefined()
    expect(parseCredentialParams(`?password=${'a'.repeat(MIN_PASSWORD_LENGTH)}`)?.password).toHaveLength(2)
  })

  it('没有 ? 或没有 = 时返回 undefined', () => {
    expect(parseCredentialParams('https://example.com/plain')).toBeUndefined()
    expect(parseCredentialParams('?noequals')).toBeUndefined()
    expect(parseCredentialParams('')).toBeUndefined()
  })

  it('hash 之后的内容不解析', () => {
    expect(parseCredentialParams('?a=1#password=shouldnotmatch')).toBeUndefined()
  })

  it('非法百分号编码不抛错（宁可返回原串）', () => {
    expect(() => parseCredentialParams('?password=%E4%ZZ')).not.toThrow()
  })
})

describe('parseCredentialBody（表单与 JSON 两种）', () => {
  it('URL 编码表单体', () => {
    expect(parseCredentialBody('username=alice&password=S3cret')).toEqual({
      username: 'alice', password: 'S3cret'
    })
  })

  it('扁平 JSON', () => {
    expect(parseCredentialBody('{"username":"alice","password":"S3cret"}')).toEqual({
      username: 'alice', password: 'S3cret'
    })
  })

  it('JSON 的字段别名', () => {
    expect(parseCredentialBody('{"user":"bob","pwd":"abc123"}')).toEqual({ username: 'bob', password: 'abc123' })
  })

  it('URLSearchParams 实例', () => {
    const params = new URLSearchParams({ username: 'alice', password: 'S3cret' })
    expect(parseCredentialBody(params)?.password).toBe('S3cret')
  })

  it('没有密码 → undefined', () => {
    expect(parseCredentialBody('{"username":"x"}')).toBeUndefined()
    expect(parseCredentialBody('username=x')).toBeUndefined()
  })

  it('非对象/空输入 → undefined', () => {
    expect(parseCredentialBody(null)).toBeUndefined()
    expect(parseCredentialBody('')).toBeUndefined()
    expect(parseCredentialBody(42)).toBeUndefined()
  })

  it('数组 JSON 不当作凭据', () => {
    expect(parseCredentialBody('[{"password":"abc"}]')).toBeUndefined()
  })

  it('坏 JSON 不抛错', () => {
    expect(() => parseCredentialBody('{bad json')).not.toThrow()
    expect(parseCredentialBody('{bad json')).toBeUndefined()
  })
})

describe('looksLikeCredentialUrl（廉价预筛）', () => {
  it('带参数的普通 URL 通过', () => {
    expect(looksLikeCredentialUrl('/api/login?username=a&password=b')).toBe(true)
    expect(looksLikeCredentialUrl('https://x.com/p?a=1')).toBe(true)
  })

  it('太短的跳过', () => {
    expect(looksLikeCredentialUrl('?a=1')).toBe(false)
  })

  it('没有 = 的跳过（没有参数就没有凭据）', () => {
    expect(looksLikeCredentialUrl('https://example.com/some/long/path')).toBe(false)
  })

  it('data: / blob: / javascript: 跳过', () => {
    expect(looksLikeCredentialUrl('data:text/html,a=b')).toBe(false)
    expect(looksLikeCredentialUrl('blob:https://x/y?a=b')).toBe(false)
    expect(looksLikeCredentialUrl('javascript:void?a=b')).toBe(false)
  })

  it('非字符串不抛错', () => {
    expect(looksLikeCredentialUrl(undefined as unknown as string)).toBe(false)
    expect(looksLikeCredentialUrl(null as unknown as string)).toBe(false)
  })
})
