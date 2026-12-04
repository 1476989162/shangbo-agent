/** 图片灯箱缩放纯函数：方便单测，不依赖 DOM。 */
export const IMAGE_ZOOM_MIN = 0.2
export const IMAGE_ZOOM_MAX = 8

export function clampScale(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(IMAGE_ZOOM_MAX, Math.max(IMAGE_ZOOM_MIN, value))
}

export function zoomBy(current: number, delta: number): number {
  return clampScale(current + delta)
}

/** 滚轮一次的缩放系数：向上放大、向下缩小。 */
export function wheelScale(current: number, deltaY: number): number {
  const factor = deltaY < 0 ? 1.15 : 1 / 1.15
  return clampScale(current * factor)
}
