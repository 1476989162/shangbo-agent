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

describe('中英混排与大小写', () => {
  it('中英混排时英文标识符不被切成两字母碎片', () => {
    const words = extractLessonKeywords('修一下agentLoop的verifyRetries问题')
    // 真实标识符必须完整抽出
    expect(words).toContain('agentloop')
    expect(words).toContain('verifyretries')
    // 不能出现从英文标识符里切出来的拉丁碎片
    const latinFragments = words.filter(
      (w) => !/\p{Script=Han}/u.test(w) && w !== 'agentloop' && w !== 'verifyretries'
    )
    expect(latinFragments).toEqual([])
    // 汉字段仍正常分词
    expect(words).toContain('问题')
  })

  it('中英混排不会用拉丁碎片误命中其他经验的正文', () => {
    // 这条经验正文里含 "ge"、"en" 之类碎片会命中，是旧实现的误伤来源
    const unrelated = lesson({
      id: 'unrel',
      title: '渲染层优化',
      content: '【踩坑】general 配置项 energy 字段处理。',
      confidence: 0.8
    })
    const related = lesson({
      id: 'rel',
      title: 'agentLoop verifyRetries 自愈额度',
      content: '【踩坑】额度用尽后仍要验收。',
      confidence: 0.6
    })
    const ranked = rankLessons([unrelated, related], {
      query: '修一下agentLoop的verifyRetries问题',
      limit: 2
    })
    expect(ranked[0].id).toBe('rel')
  })

  it('英文关键词统一小写，问句小写能命中大写标题', () => {
    const upper = lesson({
      id: 'upper',
      title: 'SQL 查询注入风险',
      content: '【踩坑】拼接 SQL 导致注入。',
      confidence: 0.6
    })
    const other = lesson({
      id: 'other',
      title: '样式调整',
      content: '【踩坑】颜色不一致。',
      confidence: 0.8
    })
    const ranked = rankLessons([other, upper], { query: '改一下 sql 查询', limit: 2 })
    expect(ranked[0].id).toBe('upper')
  })

  it('大写问句也能命中小写正文', () => {
    const lower = lesson({
      id: 'lower',
      title: 'vite 构建配置',
      content: '【踩坑】vite 插件顺序。',
      confidence: 0.6
    })
    const other = lesson({
      id: 'other',
      title: '样式调整',
      content: '【踩坑】颜色不一致。',
      confidence: 0.8
    })
    const ranked = rankLessons([other, lower], { query: '修复 VITE 构建', limit: 2 })
    expect(ranked[0].id).toBe('lower')
  })
})

describe('关键词指纹（缓存 key 归一化）', () => {
  /* 缓存 key 若直接用 query 原文，每个新句子都是一个新 key，缓存等于没有；
   * 这里只验证"指纹由稳定关键词构成"，不夸大措辞差异也能命中。 */
  it('指纹只含中文二字组与小写英文词，不含整段中文长句', () => {
    const words = extractLessonKeywords('升级经验库召回排序逻辑')
    const stable = words.filter((w) => (/\p{Script=Han}/u.test(w) ? w.length === 2 : true))
    expect(stable).toContain('经验')
    expect(stable).toContain('排序')
    // 整段中文长句被排除在指纹外
    expect(stable).not.toContain('升级经验库召回排序逻辑')
  })

  it('异主题的关键词集合几乎不重叠', () => {
    const a = new Set(extractLessonKeywords('经验库召回排序'))
    const b = extractLessonKeywords('文件查看器渲染截图').filter((w) => a.has(w))
    expect(b.length).toBe(0)
  })
})
