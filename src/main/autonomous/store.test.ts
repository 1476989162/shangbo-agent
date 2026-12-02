import { describe, expect, it } from 'vitest'
import type { Lesson } from '../../shared/types'
import { extractLessonKeywords, isTemplateLesson, rankLessons } from './store'

/* 经验召回排序回归：旧实现只按 confidence DESC, updated_at DESC 硬截断，
 * 导致历史模板经验（"执行 X 成功通过验收"）长期占住每轮仅 6 条的注入名额。
 * 这里测的是导出的真实排序函数，删掉实现必红。 */

function lesson(partial: Partial<Lesson> & { id: string }): Lesson {
  return {
    scope: 'project',
    projectPath: 'G:\\repo',
    title: '标题',
    content: '内容',
    sourceTaskId: null,
    sourceRunId: null,
    confidence: 0.85,
    useCount: 0,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...partial
  }
}

describe('isTemplateLesson', () => {
  it('旧模板话术（成功通过验收）判为模板', () => {
    expect(
      isTemplateLesson({ content: '【验收命令】npm test\n执行 npm test 成功通过验收。', confidence: 0.85 })
    ).toBe(true)
  })

  it('真踩坑经验即使置信度不高也不算模板', () => {
    expect(
      isTemplateLesson({ content: '【踩坑】首轮验收未过，自愈 1 次后通过。', confidence: 0.4 })
    ).toBe(false)
    expect(
      isTemplateLesson({ content: '【首轮真实报错】\nError: x', confidence: 0.45 })
    ).toBe(false)
  })

  it('低置信度的纯改动记录按模板处理（它本来就没什么复用价值）', () => {
    expect(isTemplateLesson({ content: '【涉及文件】a.ts', confidence: 0.45 })).toBe(true)
  })
})

describe('extractLessonKeywords', () => {
  it('抽出任务关键词，并过滤停用词', () => {
    const words = extractLessonKeywords('帮我修一下 scheduler 的 summary 时序问题')
    expect(words).toContain('scheduler')
    expect(words).toContain('summary')
    expect(words).not.toContain('帮我')
    expect(words).not.toContain('一下')
  })

  it('空文本返回空数组，不炸', () => {
    expect(extractLessonKeywords('')).toEqual([])
  })
})

describe('rankLessons', () => {
  it('模板经验被压到真踩坑经验之后（同置信度时）', () => {
    const template = lesson({
      id: 't',
      title: '请补齐 Ticket 5 遗漏项 验证经验',
      content: '【验收命令】npm run typecheck\n执行 npm run typecheck 成功通过验收。',
      confidence: 0.85
    })
    const real = lesson({
      id: 'r',
      title: 'scheduler summary 时序踩坑经验',
      content: '【踩坑】首轮验收未过，自愈 1 次后通过。\n【首轮真实报错】\nTypeError: x',
      confidence: 0.85
    })
    const ranked = rankLessons([template, real], { limit: 2 })
    expect(ranked.map((l) => l.id)).toEqual(['r', 't'])
  })

  it('关键词命中当前任务的经验优先于更高置信度的无关经验', () => {
    const related = lesson({
      id: 'rel',
      title: '经验库召回排序改造',
      content: '【踩坑】只按置信度截断会挤掉同主题经验。',
      confidence: 0.6
    })
    const unrelated = lesson({
      id: 'unrel',
      title: '文件查看器渲染',
      content: '【踩坑】markdown 时序问题。',
      confidence: 0.8
    })
    const ranked = rankLessons([unrelated, related], { query: '升级经验库召回排序逻辑', limit: 2 })
    expect(ranked[0].id).toBe('rel')
  })

  it('不给 query 时退化为纯置信度排序，行为与旧实现一致', () => {
    const high = lesson({ id: 'high', confidence: 0.9, title: 'A', content: '【踩坑】a' })
    const low = lesson({ id: 'low', confidence: 0.3, title: 'B', content: '【踩坑】b' })
    expect(rankLessons([low, high], { limit: 2 }).map((l) => l.id)).toEqual(['high', 'low'])
  })

  it('limit 生效，只返回名额内的条目', () => {
    const list = Array.from({ length: 6 }, (_, i) =>
      lesson({ id: `l${i}`, confidence: 0.5 + i * 0.05, title: `T${i}`, content: '【踩坑】x' })
    )
    expect(rankLessons(list, { limit: 3 })).toHaveLength(3)
  })

  it('不修改传入数组的顺序（纯函数）', () => {
    const a = lesson({ id: 'a', confidence: 0.2, title: 'A', content: '【踩坑】a' })
    const b = lesson({ id: 'b', confidence: 0.9, title: 'B', content: '【踩坑】b' })
    const input = [a, b]
    rankLessons(input, { limit: 2 })
    expect(input.map((l) => l.id)).toEqual(['a', 'b'])
  })
})

describe('关键词指纹（缓存 key 归一化）', () => {
  /* 缓存 key 若直接用 query 原文，每个新句子都是一个新 key，缓存等于没有；
   * 用关键词集合做指纹后，同主题任务应命中同一指纹，异主题必须隔离。 */
  it('同主题的不同措辞生成相同指纹集合', () => {
    const a = extractLessonKeywords('升级经验库召回排序逻辑').sort()
    const b = extractLessonKeywords('升级经验库召回排序逻辑，注意别打爆缓存').sort()
    // 共享核心 bigram，交集必然覆盖「经验库」「召回」「排序」
    expect(a.filter((w) => b.includes(w)).length).toBeGreaterThanOrEqual(3)
  })

  it('异主题的关键词集合几乎不重叠', () => {
    const a = new Set(extractLessonKeywords('经验库召回排序'))
    const b = extractLessonKeywords('文件查看器渲染截图').filter((w) => a.has(w))
    expect(b.length).toBe(0)
  })
})
