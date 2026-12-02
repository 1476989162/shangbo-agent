import { describe, expect, it } from 'vitest'
import {
  deriveLesson,
  deriveScheduledLesson,
  extractErrorDigest,
  extractFirstVerifyFailure
} from './lessonDraft'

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

  it('严格模式：没有错误关键词就返回空串，绝不退化成命令行', () => {
    // 回归：验收通过时首行固定是命令本身（`$ npm test` 正好 10 字符），
    // 非严格模式会把它当"线索"返回，导致"无错误不写库"的闸门恒真、写成死代码。
    expect(extractErrorDigest('$ npm test\nTest Files  105 passed (105)', 6, { strict: true })).toBe('')
    expect(extractErrorDigest('$ npm test', 6, { strict: true })).toBe('')
    // 真报错照样能抽出来
    expect(
      extractErrorDigest('$ npm test\nError: Cannot find module ./token', 6, { strict: true })
    ).toContain('Cannot find module')
  })

  it('严格模式不改变非严格模式的默认行为', () => {
    expect(extractErrorDigest('$ npm test')).toBe('$ npm test')
    expect(extractErrorDigest('$ npm test', 6, { strict: false })).toBe('$ npm test')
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

describe('定时任务失败记录提取 (extractFirstVerifyFailure)', () => {
  it('从 run.summary 里取出首轮验收失败的原始输出', () => {
    const summary = [
      '验收失败（第 1 次）：',
      '$ npm test',
      '验收命令失败（退出码 1）',
      'Error: Cannot find module ./token',
      '验收失败（第 2 次）：',
      '$ npm test',
      'Error: 第二次的报错不该被当成首轮'
    ].join('\n')
    const first = extractFirstVerifyFailure(summary)
    expect(first).toContain('Cannot find module')
    // 只取第一段：第二次的报错已被模型改动污染，不是"最原始的坑"
    expect(first).not.toContain('第二次的报错')
  })

  it('一次通过（summary 里没有失败段）时返回空串', () => {
    expect(extractFirstVerifyFailure('$ npm test\nTest Files 105 passed')).toBe('')
    expect(extractFirstVerifyFailure('')).toBe('')
    expect(extractFirstVerifyFailure(null)).toBe('')
  })
})

describe('定时任务写库闸门 (deriveScheduledLesson 真实导出函数)', () => {
  const baseTask = {
    name: '每日回归',
    acceptance: '全部测试通过',
    verifyCommand: 'npm test',
    workingDir: 'G:\\proj',
    taskId: 'task-1'
  }

  it('验收一次通过时不写库（旧实现会拿 `$ npm test` 当线索写进去）', () => {
    // 旧实现把"通过时的输出"当输入：首行 `$ npm test` 长 10 字符，
    // extractErrorDigest 的退化分支返回它 → 闸门恒真 → 通过也写库。
    expect(
      deriveScheduledLesson({ ...baseTask, runSummary: '$ npm test\nTest Files  105 passed (105)' })
    ).toBeNull()
  })

  it('没有失败记录时不写库（空 summary / null 都一样）', () => {
    expect(deriveScheduledLesson({ ...baseTask, runSummary: '' })).toBeNull()
    expect(deriveScheduledLesson({ ...baseTask, runSummary: null })).toBeNull()
  })

  it('失败重试后通过时，写库内容来自真实报错而不是命令行', () => {
    const summary = [
      '验收失败（第 1 次）：',
      '$ npm test',
      '验收命令失败（退出码 1）',
      'Error: Cannot find module ./token'
    ].join('\n')
    const lesson = deriveScheduledLesson({ ...baseTask, runSummary: summary })
    expect(lesson).not.toBeNull()
    expect(lesson!.content).toContain('Cannot find module')
    expect(lesson!.content).toContain('首轮验收失败的真实报错')
    expect(lesson!.content).not.toContain('验收输出中的关键线索')
    expect(lesson!.confidence).toBe(0.6)
    expect(lesson!.sourceTaskId).toBe('task-1')
    expect(lesson!.projectPath).toBe('G:\\proj')
  })

  it('失败段只写命令行、没有任何错误词时不写库（严格模式兜底）', () => {
    // 严格模式下抽不到错误关键词就是"没有报错"，绝不回退成命令行本身
    const summary = ['验收失败（第 1 次）：', '$ npm test', 'Test Files 105 passed (105)'].join('\n')
    expect(deriveScheduledLesson({ ...baseTask, runSummary: summary })).toBeNull()
  })

  it('写库摘要里绝不包含命令行本身（防退化返回命令行的回归）', () => {
    const summary = [
      '验收失败（第 1 次）：',
      '$ npm test',
      '验收命令失败（退出码 1）',
      'Error: Cannot find module ./token'
    ].join('\n')
    const lesson = deriveScheduledLesson({ ...baseTask, runSummary: summary })
    expect(lesson).not.toBeNull()
    // 命令行不是"报错线索"，写进经验库只是噪音
    expect(lesson!.content).not.toContain('$ npm test\n')
    expect(lesson!.content.split('首轮验收失败的真实报错：')[1]).not.toContain('$ npm test')
  })

  it('既无验收标准也无验收命令时不写库', () => {
    expect(
      deriveScheduledLesson({
        ...baseTask,
        acceptance: '  ',
        verifyCommand: '',
        runSummary: '验收失败（第 1 次）：\nError: boom happened'
      })
    ).toBeNull()
  })
})
