/**
 * 「聊天区是否贴底」的纯逻辑。
 *
 * 抽成纯函数是为了能单测：DOM 里 scrollHeight 变化、浏览器钳位 scrollTop
 * 都会派发 scroll 事件，它们并不代表用户想离开底部；只有用户自己往上滚
 * 才应该解除贴底。ChatView 只负责把真实度量喂进来。
 */

/** 距底部小于该像素数就认为「还贴在底部」。 */
export const STICK_THRESHOLD_PX = 90

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

/** 当前滚动位置是否已经（足够接近）底部。 */
export function isNearBottom(metrics: ScrollMetrics, threshold = STICK_THRESHOLD_PX): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold
}

/**
 * 一次 scroll 事件之后，是否仍应保持贴底。
 *
 * - 已经在底部：重新贴住（用户手动滚回来也能恢复自动跟随）。
 * - 不在底部且是用户往上滚：解除贴底，尊重用户位置。
 * - 不在底部但不是用户滚动（内容变高、钳位等）：保持原状态，别把用户钉回底部。
 */
export function resolvePinned(pinned: boolean, metrics: ScrollMetrics, userScrolledUp: boolean): boolean {
  if (isNearBottom(metrics)) return true
  if (userScrolledUp) return false
  return pinned
}
