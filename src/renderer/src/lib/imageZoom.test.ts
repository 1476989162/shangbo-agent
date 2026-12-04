// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { clampScale, wheelScale, zoomBy, IMAGE_ZOOM_MIN, IMAGE_ZOOM_MAX } from './imageZoom'

describe('imageZoom 缩放钳制', () => {
  it('clampScale 限制在 0.2~8 之间', () => {
    expect(clampScale(1)).toBe(1)
    expect(clampScale(0.01)).toBe(IMAGE_ZOOM_MIN)
    expect(clampScale(100)).toBe(IMAGE_ZOOM_MAX)
    expect(clampScale(NaN)).toBe(1)
  })

  it('zoomBy 累加后钳制', () => {
    expect(zoomBy(1, 1)).toBe(2)
    expect(zoomBy(8, 1)).toBe(8)
    expect(zoomBy(0.2, -1)).toBe(0.2)
  })

  it('滚轮向上放大、向下缩小', () => {
    expect(wheelScale(1, -100)).toBeGreaterThan(1)
    expect(wheelScale(1, 100)).toBeLessThan(1)
    expect(wheelScale(8, -100)).toBe(8)
    expect(wheelScale(0.2, 100)).toBe(0.2)
  })
})
