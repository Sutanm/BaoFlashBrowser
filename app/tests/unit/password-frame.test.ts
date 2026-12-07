import { describe, expect, it } from 'vitest'
import {
  chooseFillTarget,
  hasAmbiguousFormAcrossFrames,
  shouldProbeFrame,
  type FrameProbe
} from '../../src/shared/password-frame'

const frame = (over: Partial<FrameProbe> = {}): FrameProbe => ({
  url: 'https://example.com/login',
  isMainFrame: false,
  usablePasswordCount: 1,
  ...over
})

describe('shouldProbeFrame', () => {
  it('普通 http(s) frame 要探测', () => {
    expect(shouldProbeFrame({ url: 'https://example.com/x', isMainFrame: false })).toBe(true)
    expect(shouldProbeFrame({ url: 'http://127.0.0.1:5000/', isMainFrame: true })).toBe(true)
  })

  it('about:blank 不探测（没有站点身份）', () => {
    expect(shouldProbeFrame({ url: 'about:blank', isMainFrame: false })).toBe(false)
  })

  it('data: 不探测', () => {
    expect(shouldProbeFrame({ url: 'data:text/html,<p>x', isMainFrame: false })).toBe(false)
  })

  it('子帧里的 blob: 不探测，但主框架的 blob: 要探测', () => {
    // 主框架 blob: 意味着整个页面就是一个 blob 文档（少见但要支持）
    expect(shouldProbeFrame({ url: 'blob:https://x/uuid', isMainFrame: false })).toBe(false)
    expect(shouldProbeFrame({ url: 'blob:https://x/uuid', isMainFrame: true })).toBe(true)
  })

  it('**空 URL 不探测**（frame 已 detach 的常见形态）', () => {
    expect(shouldProbeFrame({ url: '', isMainFrame: false })).toBe(false)
    expect(shouldProbeFrame({ url: '   ', isMainFrame: false })).toBe(false)
  })

  it('不按 scheme 白名单一刀切（老站点用 about:blank 起文档再写入内容）', () => {
    // 这条是有意的：真正的站点归属在主进程按主框架 URL 判定，
    // 不靠 frame URL 白名单。否则 document.write 型老站点会漏。
    expect(shouldProbeFrame({ url: 'https://legacy.example/game', isMainFrame: false })).toBe(true)
  })
})

describe('chooseFillTarget', () => {
  it('主框架有可填密码框 → 选主框架', () => {
    const picked = chooseFillTarget([
      frame({ isMainFrame: true, usablePasswordCount: 1 }),
      frame({ isMainFrame: false, usablePasswordCount: 1 })
    ])
    expect(picked?.isMainFrame).toBe(true)
  })

  it('只有子框架有 → 选子框架', () => {
    const picked = chooseFillTarget([
      frame({ isMainFrame: true, usablePasswordCount: 0 }),
      frame({ isMainFrame: false, usablePasswordCount: 1 })
    ])
    expect(picked?.isMainFrame).toBe(false)
  })

  it('全都没有 → undefined', () => {
    expect(chooseFillTarget([frame({ usablePasswordCount: 0 })])).toBeUndefined()
  })
})

describe('hasAmbiguousFormAcrossFrames（跨帧歧义）', () => {
  it('两个 frame 都可填 → 歧义', () => {
    expect(
      hasAmbiguousFormAcrossFrames([
        frame({ isMainFrame: true, usablePasswordCount: 1 }),
        frame({ isMainFrame: false, usablePasswordCount: 1 })
      ])
    ).toBe(true)
  })

  it('只有主框架可填 → 不歧义', () => {
    expect(
      hasAmbiguousFormAcrossFrames([
        frame({ isMainFrame: true, usablePasswordCount: 1 }),
        frame({ isMainFrame: false, usablePasswordCount: 0 })
      ])
    ).toBe(false)
  })

  it('只有子框架可填 → 不歧义（7k7k 玩法页形态）', () => {
    expect(
      hasAmbiguousFormAcrossFrames([
        frame({ isMainFrame: true, usablePasswordCount: 0 }),
        frame({ isMainFrame: false, usablePasswordCount: 1 })
      ])
    ).toBe(false)
  })

  it('都没框 → 不歧义', () => {
    expect(hasAmbiguousFormAcrossFrames([frame({ usablePasswordCount: 0 })])).toBe(false)
  })
})
