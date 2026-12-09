import { describe, expect, it } from 'vitest'
import { isNearBottom, resolvePinned, STICK_THRESHOLD_PX } from './stickToBottom'

function metrics(scrollTop: number, scrollHeight: number, clientHeight = 500): { scrollTop: number; scrollHeight: number; clientHeight: number } {
  return { scrollTop, scrollHeight, clientHeight }
}

describe('isNearBottom', () => {
  it('正好在底部时为真', () => {
    expect(isNearBottom(metrics(1000, 1500))).toBe(true)
  })

  it('差一点到底（阈值内）也算贴底', () => {
    expect(isNearBottom(metrics(1000 - STICK_THRESHOLD_PX + 1, 1500))).toBe(true)
  })

  it('距离超过阈值就不算贴底', () => {
    expect(isNearBottom(metrics(1000 - STICK_THRESHOLD_PX - 1, 1500))).toBe(false)
  })

  it('内容很短、根本没有滚动条时视为贴底', () => {
    expect(isNearBottom(metrics(0, 300))).toBe(true)
  })
})

describe('resolvePinned', () => {
  it('滚到底部后恢复贴底（即使之前被解除）', () => {
    expect(resolvePinned(false, metrics(1000, 1500), true)).toBe(true)
  })

  it('用户往上滚且不在底部时解除贴底', () => {
    expect(resolvePinned(true, metrics(200, 1500), true)).toBe(false)
  })

  it('内容变高触发的 scroll（非用户滚动）不解除贴底', () => {
    expect(resolvePinned(true, metrics(300, 1500), false)).toBe(true)
  })

  it('已经解除贴底时，非用户滚动不会把它重新钉回底部', () => {
    expect(resolvePinned(false, metrics(300, 1500), false)).toBe(false)
  })

  it('钳位到顶部的内容收缩仍算贴底', () => {
    expect(resolvePinned(false, metrics(0, 400), true)).toBe(true)
  })
})
