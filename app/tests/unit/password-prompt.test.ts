import { describe, expect, it } from 'vitest'
import { promptAccountLabel, promptActionFor, shouldPromptSave } from '../../src/shared/password-prompt'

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
