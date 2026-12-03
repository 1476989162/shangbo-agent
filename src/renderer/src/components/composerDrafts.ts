/**
 * 输入框草稿的会话隔离。
 *
 * 输入区只有一个 textarea，但草稿必须属于「某个会话」：
 * 在 A 会话写了半句话切到 B，B 里应当是空的，切回 A 才把半句话捡回来。
 * 早期实现是组件级单值 draft，于是没发出去的文字会跟着人跑到所有会话，
 * 看起来就是一个「全局通用输入框」。
 *
 * 这里把归属规则抽成纯函数，组件只负责在切换时调用 store / restore。
 */

/** 会话 id 缺失时的兜底键：新建会话尚未分配到 id 时先写在这里。 */
export const DRAFT_KEY_FALLBACK = '__pending__'

export function draftKey(conversationId: string | null | undefined): string {
  return conversationId && conversationId.length > 0 ? conversationId : DRAFT_KEY_FALLBACK
}

/**
 * 保存一份草稿。空串（含纯空白）视为没有草稿，直接删除键，
 * 否则切回来会把「已清空」误判成「有草稿」而把空行留在输入框里。
 */
export function saveDraft(drafts: Map<string, string>, conversationId: string | null | undefined, text: string): void {
  const key = draftKey(conversationId)
  if (text.trim().length === 0) {
    drafts.delete(key)
    return
  }
  drafts.set(key, text)
}

/** 取某个会话的草稿，没有则返回空串。 */
export function readDraft(drafts: Map<string, string>, conversationId: string | null | undefined): string {
  return drafts.get(draftKey(conversationId)) ?? ''
}

/** 会话被删除时清理它的草稿，避免 id 复用后串味。 */
export function forgetDraft(drafts: Map<string, string>, conversationId: string | null | undefined): void {
  drafts.delete(draftKey(conversationId))
}
