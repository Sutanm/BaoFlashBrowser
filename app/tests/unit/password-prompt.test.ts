import { describe, expect, it } from 'vitest'
import { decidePrompt, promptAccountLabel, promptActionFor, shouldPromptSave } from '../../src/shared/password-prompt'

describe('shouldPromptSave', () => {
  it('正常候选要提示', () => {
    expect(shouldPromptSave({ host: 'example.com', password: 'S3cret' })).toBe(true)
  })

  it('**没有明文不提示**（老项目口径：保守放弃，不误报）', () => {
    expect(shouldPromptSave({ host: 'example.com', password: '' })).toBe(false)
  })

  it('**没有 host 不提示**（about:blank 之类没有站点归属）', () => {
    expect(shouldPromptSave({ host: '', password: 'S3cret' })).toBe(false)
    expect(shouldPromptSave({ host: '   ', password: 'S3cret' })).toBe(false)
  })

  it('空账号但密码在 → 仍然提示（站点可能只有密码框）', () => {
    expect(shouldPromptSave({ host: 'example.com', password: 'S3cret' })).toBe(true)
  })
})

describe('promptActionFor（保存 vs 更新）', () => {
  const existing = [
    { host: 'example.com', username: 'alice' },
    { host: 'a.example.com', username: 'bob' }
  ]

  it('没存过 → save', () => {
    expect(promptActionFor(existing, { host: 'example.com', username: 'carol' })).toBe('save')
    expect(promptActionFor([], { host: 'example.com', username: 'alice' })).toBe('save')
  })

  it('存过同 host 同账号 → update', () => {
    expect(promptActionFor(existing, { host: 'example.com', username: 'alice' })).toBe('update')
  })

  it('host 归一化参与比较（www. 与大小写）', () => {
    expect(promptActionFor(existing, { host: 'WWW.Example.com', username: 'alice' })).toBe('update')
  })

  it('同 host 不同账号 → save', () => {
    expect(promptActionFor(existing, { host: 'example.com', username: 'bob' })).toBe('save')
  })

  it('不同子域 → save（不折叠）', () => {
    expect(promptActionFor(existing, { host: 'b.example.com', username: 'bob' })).toBe('save')
  })
})

describe('promptAccountLabel', () => {
  it('有账号就显示账号', () => {
    expect(promptAccountLabel('alice')).toBe('alice')
  })

  it('**空账号不留白**（用户会以为界面出错）', () => {
    expect(promptAccountLabel('')).toBe('（无账号名）')
  })
})

describe('decidePrompt（相同密码不该再问）', () => {
  const existing = [{ host: 'example.com', username: 'alice' }]

  it('没存过 → save', () => {
    expect(decidePrompt(existing, { host: 'example.com', username: 'bob' }, undefined, 'new')).toBe('save')
    expect(decidePrompt([], { host: 'example.com', username: 'alice' }, undefined, 'new')).toBe('save')
  })

  it('**存过且密码相同 → none（不弹）**', () => {
    // 2026-12-07 用户实测：「相同密码还问是否需要更新密码，没必要吧」
    expect(decidePrompt(existing, { host: 'example.com', username: 'alice' }, 'S3cret', 'S3cret')).toBe('none')
  })

  it('存过但密码不同 → update', () => {
    expect(decidePrompt(existing, { host: 'example.com', username: 'alice' }, 'old', 'new')).toBe('update')
  })

  it('**解不开时仍要问**（不能因为读不到就不提示，那会让用户永远存不上新密码）', () => {
    expect(decidePrompt(existing, { host: 'example.com', username: 'alice' }, undefined, 'new')).toBe('update')
  })

  it('host 归一化参与比较', () => {
    expect(decidePrompt(existing, { host: 'WWW.Example.COM', username: 'alice' }, 'same', 'same')).toBe('none')
  })

  it('同 host 不同账号 → save', () => {
    expect(decidePrompt(existing, { host: 'example.com', username: 'bob' }, 'same', 'same')).toBe('save')
  })
})
