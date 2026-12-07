import { describe, expect, it } from 'vitest'
import {
  GestureClock,
  USER_GESTURE_TTL_MS,
  decideWindowOpen,
  isGestureInputType,
  originOf
} from '../../src/main/popup-policy'
import type { WindowOpenInput } from '../../src/main/popup-policy'

/**
 * 弹窗闸门（2026-12-07 裁决，见 `docs/discussions/2026-12-07-popup-policy-plan.md` §3.1）。
 *
 * 这份用例钉的是**判定顺序**：顺序错了会出现"站点允许但被 scheme 拦""无手势却开了标签"
 * 这类只有真站点才能撞出来的问题。默认输入代表最常见的一次「用户点击 → window.open 带 features」。
 */
const base: WindowOpenInput = {
  url: 'https://pay.example.com/checkout',
  features: 'width=420,height=320',
  disposition: 'new-window',
  hasPostBody: false,
  userGesture: true,
  siteSetting: null
}

const decide = (patch: Partial<WindowOpenInput>) => decideWindowOpen({ ...base, ...patch })

describe('decideWindowOpen：第一条是 scheme', () => {
  it.each([
    'file:///C:/Windows',
    'about:blank',
    'javascript:alert(1)',
    'data:text/html,<p>x',
    'https://user:pass@example.com/',
    'not a url'
  ])('即使有手势、站点允许，%s 也一律 block/scheme', (url) => {
    expect(decide({ url, siteSetting: 'allow' })).toEqual({ action: 'block', reason: 'scheme' })
  })
})

describe('decideWindowOpen：站点例外优先于手势', () => {
  it('站点「始终允许」时，无手势也开真窗口（同 Chromium 的 ALLOW 例外）', () => {
    expect(decide({ siteSetting: 'allow', userGesture: false })).toEqual({ action: 'popup', reason: 'site-allow' })
  })

  it('站点「阻止」时，有手势也拦', () => {
    expect(decide({ siteSetting: 'block', userGesture: true })).toEqual({ action: 'block', reason: 'site-block' })
  })

  it('站点「阻止」压过「始终允许」以外的所有情况（无手势仍是 site-block 而不是 no-gesture）', () => {
    expect(decide({ siteSetting: 'block', userGesture: false })).toEqual({ action: 'block', reason: 'site-block' })
  })
})

describe('decideWindowOpen：手势是主判据', () => {
  it('无手势 + 带 features → block/no-gesture（不再静默开窗）', () => {
    expect(decide({ userGesture: false })).toEqual({ action: 'block', reason: 'no-gesture' })
  })

  it('无手势 + 无 features 也拦（Chromium 把 NEW_FOREGROUND_TAB 算进拦截范围）', () => {
    expect(decide({ userGesture: false, features: '', disposition: 'foreground-tab' }))
      .toEqual({ action: 'block', reason: 'no-gesture' })
  })

  it('有手势 + 带 features → popup/gesture', () => {
    expect(decide({})).toEqual({ action: 'popup', reason: 'gesture' })
  })

  it('有手势 + POST 表单（没有 features）→ 仍是 popup（POST 体无法用 GET 重放）', () => {
    expect(decide({ features: '', hasPostBody: true, disposition: 'new-window' }))
      .toEqual({ action: 'popup', reason: 'gesture' })
  })

  it('有手势 + 无 features + 无 POST → tab', () => {
    expect(decide({ features: '', hasPostBody: false, disposition: 'foreground-tab' })).toEqual({ action: 'tab' })
  })
})

describe('decideWindowOpen：跨站不再参与判定（本次要修的原始缺陷）', () => {
  it('4399 → 100bt 那种跨站弹窗，有手势就是 popup', () => {
    expect(decide({ url: 'https://aoqi.100bt.com/play/play.html?fromChrome80PolyfillPop=true' }))
      .toEqual({ action: 'popup', reason: 'gesture' })
  })

  it('银行 → 第三方支付网关同理', () => {
    expect(decide({ url: 'https://cashier.alipay.com/standard/payment.htm' }))
      .toEqual({ action: 'popup', reason: 'gesture' })
  })
})

describe('isGestureInputType', () => {
  it('只认按下类事件', () => {
    expect(isGestureInputType('mouseDown')).toBe(true)
    expect(isGestureInputType('rawKeyDown')).toBe(true)
    expect(isGestureInputType('mouseMove')).toBe(false)
    expect(isGestureInputType('mouseUp')).toBe(false)
    expect(isGestureInputType('char')).toBe(false)
    expect(isGestureInputType('keyUp')).toBe(false)
  })
})

describe('GestureClock：时间窗 + 取用即清空', () => {
  it('鼠标划过不算手势', () => {
    const clock = new GestureClock()
    clock.note('mouseMove', 1000)
    expect(clock.consume(1001)).toBe(false)
  })

  it('按下后窗口期内可用，且只放行一个窗口请求', () => {
    const clock = new GestureClock()
    clock.note('mouseDown', 1000)
    expect(clock.consume(1001)).toBe(true)
    expect(clock.consume(1002)).toBe(false)
  })

  it(`超过 ${USER_GESTURE_TTL_MS} ms 失效`, () => {
    const clock = new GestureClock()
    clock.note('mouseDown', 1000)
    expect(clock.peek(1000 + USER_GESTURE_TTL_MS)).toBe(true)
    expect(clock.consume(1000 + USER_GESTURE_TTL_MS + 1)).toBe(false)
  })

  it('peek 不消费（诊断用），consume 才消费', () => {
    const clock = new GestureClock()
    clock.note('rawKeyDown', 1000)
    expect(clock.peek(1000)).toBe(true)
    expect(clock.peek(1000)).toBe(true)
    expect(clock.consume(1000)).toBe(true)
    expect(clock.peek(1000)).toBe(false)
  })

  it('reset 之后旧手势不再生效（换页不留残留）', () => {
    const clock = new GestureClock()
    clock.note('mouseDown', 1000)
    clock.reset()
    expect(clock.consume(1001)).toBe(false)
  })
})

describe('originOf：站点例外按顶层 origin', () => {
  it('保留端口、丢掉路径', () => {
    expect(originOf('https://news.4399.com/aoqi/?a=1')).toBe('https://news.4399.com')
    expect(originOf('http://127.0.0.1:8080/top')).toBe('http://127.0.0.1:8080')
  })

  it('非 http(s) 与空值没有 origin', () => {
    expect(originOf('file:///C:/x.html')).toBeUndefined()
    expect(originOf('bao://settings/')).toBeUndefined()
    expect(originOf(undefined)).toBeUndefined()
    expect(originOf('not a url')).toBeUndefined()
  })
})
