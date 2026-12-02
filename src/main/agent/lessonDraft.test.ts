import { describe, expect, it } from 'vitest'
import { deriveLesson, extractErrorDigest } from './lessonDraft'

describe('经验提炼 (deriveLesson) 真实导出函数', () => {
  it('一次通过且没改文件：不写经验（模板噪音的唯一入口被堵住）', () => {
    expect(
      deriveLesson({
        triggerText: '这是啥',
        verifyCmd: 'npm test',
        retryCount: 0,
        modifiedFiles: [],
        firstErrorOutput: null
      })
    ).toBeNull()
  })

  it('有自愈时保留首轮真实报错，而不是只写一句空话', () => {
    const lesson = deriveLesson({
      triggerText: '修复登录接口 500',
      verifyCmd: 'npm test',
      retryCount: 2,
      modifiedFiles: ['src/auth.ts'],
      firstErrorOutput: `> vitest run\n\nFAIL src/auth.test.ts\nError: Cannot find module './token'\n  at src/auth.ts:12:3\n\nTest Files 1 failed`
    })
    expect(lesson).not.toBeNull()
    expect(lesson!.content).toContain('首轮真实报错')
    // 关键报错行必须被留下来
    expect(lesson!.content).toContain('Cannot find module')
    expect(lesson!.content).toContain('src/auth.ts')
    // 报错原文里的关键行
    expect(lesson!.content).toContain('自愈 2 次')
    expect(lesson!.confidence).toBe(0.85)
  })

  it('纯改动记录给低置信度，避免挤占每轮 6 条注入额度', () => {
    const lesson = deriveLesson({
      triggerText: '重构设置页',
      verifyCmd: 'npm run lint',
      retryCount: 0,
      modifiedFiles: ['src/settings.vue'],
      firstErrorOutput: null
    })
    expect(lesson).not.toBeNull()
    expect(lesson!.confidence).toBeLessThan(0.6)
    expect(lesson!.content).not.toContain('首轮真实报错')
  })

  it('文件列表去重，且不写入"成功通过验收"这类空话', () => {
    const lesson = deriveLesson({
      triggerText: '改两处',
      verifyCmd: 'npm test',
      retryCount: 1,
      modifiedFiles: ['a.ts', 'a.ts', 'b.ts'],
      firstErrorOutput: 'Error: boom happens here'
    })
    expect(lesson!.content).toContain('a.ts、b.ts')
    expect(lesson!.content).not.toContain('成功通过验收')
  })
})

describe('报错摘要 (extractErrorDigest)', () => {
  it('优先抽错误行，过滤空行与短行', () => {
    const digest = extractErrorDigest(
      ['', 'ok', 'Error: something failed badly', '', '   ', 'warning: not an error marker'].join('\n')
    )
    expect(digest).toContain('something failed badly')
    expect(digest).not.toContain('ok\n')
  })

  it('没有错误关键字时退化为首段可读文本，不丢信息', () => {
    const digest = extractErrorDigest('this build took 3 seconds and printed nothing useful')
    expect(digest.length).toBeGreaterThan(10)
  })

  it('空输入返回空串，不抛异常', () => {
    expect(extractErrorDigest(null)).toBe('')
    expect(extractErrorDigest('')).toBe('')
  })

  it('限制行数，避免把整段日志写进经验库', () => {
    const raw = Array.from({ length: 40 }, (_, i) => `Error: item ${i} failed`).join('\n')
    const digest = extractErrorDigest(raw, 3)
    expect(digest.split('\n')).toHaveLength(3)
  })
})
