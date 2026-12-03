// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { DRAFT_KEY_FALLBACK, draftKey, forgetDraft, readDraft, saveDraft } from './composerDrafts'

describe('composerDrafts 草稿按会话隔离', () => {
  it('两个会话各存各的，互不覆盖', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, 'conv-a', '我给 A 写的半句话')
    saveDraft(drafts, 'conv-b', 'B 的内容')

    expect(readDraft(drafts, 'conv-a')).toBe('我给 A 写的半句话')
    expect(readDraft(drafts, 'conv-b')).toBe('B 的内容')
  })

  it('切到没有草稿的会话返回空串，不会带出上一个会话的文字', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, 'conv-a', '只在 A 里')
    expect(readDraft(drafts, 'conv-c')).toBe('')
  })

  it('清空草稿即删除键，切回来是空的而不是留白', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, 'conv-a', '内容')
    saveDraft(drafts, 'conv-a', '')
    expect(drafts.has('conv-a')).toBe(false)
    expect(readDraft(drafts, 'conv-a')).toBe('')
  })

  it('纯空白视同没有草稿', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, 'conv-a', '   \n\t ')
    expect(readDraft(drafts, 'conv-a')).toBe('')
  })

  it('会话 id 缺失时落到兜底键', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, null, '新建会话里先写的')
    expect(draftKey(null)).toBe(DRAFT_KEY_FALLBACK)
    expect(readDraft(drafts, null)).toBe('新建会话里先写的')
    // 兜底草稿不能污染任何真实会话
    expect(readDraft(drafts, 'conv-a')).toBe('')
  })

  it('删除会话后草稿一起清掉', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, 'conv-a', 'x')
    forgetDraft(drafts, 'conv-a')
    expect(readDraft(drafts, 'conv-a')).toBe('')
  })

  it('空 id 与 null 视为同一个兜底桶', () => {
    const drafts = new Map<string, string>()
    saveDraft(drafts, '', '空 id 写入')
    expect(readDraft(drafts, null)).toBe('空 id 写入')
  })
})
