import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContentBlock, Message } from '../../shared/types'

/* Ticket 4：agentLoop 长回合行为回归（集成级，用 mock 跑完整 runAgentLoop）。
 * 1. Wish 验收失败的 fixFeedback 必须以 user 角色注入下一轮，且不污染
 *    最终持久化的 assistant 正文。
 * 2. 思考截断续写执行完 continued 工具后，必须再请求一次模型，
 *    让工具结果回传给模型（而不是烂在 blocks 里）。
 */

vi.mock('electron', () => ({ app: { getPath: () => 'C:\\UserData\\shangbo-agent' } }))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { settingOverrides, streamScripts, updateCalls, inserted, lessonUpserts, execQueue } = vi.hoisted(() => ({
  settingOverrides: {} as Record<string, unknown>,
  streamScripts: [] as Array<(req: any) => AsyncGenerator<any>>,
  updateCalls: [] as Array<{ id: string; patch: any }>,
  inserted: [] as unknown as any[],
  lessonUpserts: [] as unknown as any[],
  execQueue: [] as Array<{ ok: boolean; stdout?: string; stderr?: string }>
}))

/* 验收命令执行走 node:child_process.exec（agentLoop 内动态 import）。
 * 这里按队列返回成功/失败，用来真实复现「首轮失败 → 重试 → 通过」链路。 */
vi.mock('node:child_process', () => ({
  exec: (
    _cmd: string,
    _opts: unknown,
    cb: (err: Error | null, stdout?: string, stderr?: string) => void
  ) => {
    const next = execQueue.shift() ?? { ok: false, stderr: '__no_more_exec_queued__' }
    if (next.ok) {
      cb(null, next.stdout ?? '', next.stderr ?? '')
      return
    }
    const err = new Error(next.stderr ?? 'command failed') as Error & {
      stdout?: string
      stderr?: string
      code?: number
    }
    err.stdout = next.stdout ?? ''
    err.stderr = next.stderr ?? ''
    err.code = 1
    cb(err)
  }
}))

vi.mock('../settings', () => ({
  getSetting: (key: string, fallback: unknown) =>
    key in settingOverrides ? (settingOverrides as Record<string, unknown>)[key] : fallback
}))

vi.mock('../db/repo', () => ({
  getConversation: (id: string) => ({
    id,
    workingDir: 'C:\\tmp',
    mode: 'chat',
    model: null,
    systemPrompt: null
  }),
  insertMessage: (input: any) => {
    const m = { id: `m${inserted.length + 1}`, status: 'streaming', ...input }
    inserted.push(m)
    return m
  },
  getPathTo: (id: string) => {
    void id
    return (globalThis as any).__path ?? []
  },
  updateMessage: (id: string, patch: any) => {
    updateCalls.push({ id, patch })
  },
  getActiveLeaf: () => 'u1',
  setActiveLeaf: () => {},
  touchConversation: () => {},
  getConversationSummary: () => null,
  setConversationSummary: () => {}
}))

vi.mock('../mcp/manager', () => ({
  mcpManager: { toolSchemas: async () => [] }
}))

vi.mock('../autonomous/store', () => ({
  lessonForTask: () => undefined,
  listLessons: () => [],
  markLessonsUsed: () => {},
  upsertLesson: (lesson: any) => {
    lessonUpserts.push(lesson)
  }
}))

vi.mock('../tools', () => ({
  auditCommandSecurity: () => ({ isDangerous: false, reason: '' }),
  toolRegistry: { get: () => undefined, all: () => [], schemas: () => [] }
}))

vi.mock('../tools/todo', () => ({
  getTodoItems: () => []
}))

vi.mock('../providers/store', () => ({
  routingOrder: () => [{ id: 'p1', name: 'Mock', models: ['mock-model'] }]
}))

const streamMock = vi.fn(async function* (..._args: unknown[]) {
  const script = streamScripts.shift()
  if (script) yield* script({} as never)
})
vi.mock('../providers/gateway', () => ({
  // agentLoop 统一走网关真源判定推理模型；单测默认非推理模型
  isReasoningModel: () => false,
  streamWithFallback: (...args: unknown[]) => streamMock(...args)
}))

vi.mock('../skills/loader', () => ({
  getCachedSkillRouterPrompt: () => 'cached-router',
  buildSkillRouterPrompt: async () => '',
  scanAllSkillPacks: async () => []
}))

import { runAgentLoop } from './agentLoop'

function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
}

function makeUserMessage(id: string, text: string): Message {
  return {
    id,
    conversationId: 'c1',
    parentId: null,
    role: 'user',
    blocks: [textBlock(text)],
    status: 'done',
    error: null,
    providerId: null,
    model: null,
    usage: null,
    usageMode: null,
    createdAt: 1,
    updatedAt: 1
  }
}

function baseSettings(): void {
  for (const k of Object.keys(settingOverrides)) delete settingOverrides[k as keyof typeof settingOverrides]
  Object.assign(settingOverrides, {
    'agent.wish.enabled': true,
    'agent.wish.autoVerify': true,
    'agent.wish.verifyRetries': 1,
    'agent.wish.evolve': false,
    'agent.context.summarize': false,
    'agent.readOnly': false,
    'agent.computerUse': false,
    'agent.mode': 'auto',
    'agent.plugins': [],
    'cowork.useMemory': false,
    'cowork.globalInstructions': '',
    'provider.anthropic.promptCache': true
  })
}

function baseHooks() {
  return {
    git: async () => null,
    summarizeHistory: async () => null,
    takeSteeringNotes: () => [] as string[],
    invokeTool: async () => ({ content: 'FILE-CONTENT', isError: false }),
    composeUsage: () => null
  }
}

const baseConversation = { id: 'c1', systemPrompt: null as string | null, workingDir: 'C:\\tmp', mode: 'chat' as const }

beforeEach(() => {
  streamScripts.length = 0
  updateCalls.length = 0
  inserted.length = 0
  lessonUpserts.length = 0
  execQueue.length = 0
  streamMock.mockClear()
  baseSettings()
  ;(globalThis as any).__path = []
})

describe('Wish 验收失败反馈 (Ticket 4)', () => {
  it('fixFeedback 以 user 角色注入下一轮，且不污染最终 assistant 正文', async () => {
    Object.assign(settingOverrides, {
      'agent.wish.verifyCommand': '__nonexistent_cmd_xyz__'
    })
    const userMessage = makeUserMessage('u1', '做点事情')
    ;(globalThis as any).__path = [userMessage]

    // 第 1 次 stream：无输出无工具 → 走 wish 验收 → 命令执行失败
    streamScripts.push(async function* () {
      // 空：直接结束，让 toolUses 为空
    })
    // 第 2 次 stream：收到 user 反馈后正常收尾
    let secondRequestMessages: any[] | null = null
    streamScripts.push(async function* () {
      secondRequestMessages = (streamMock.mock.calls[1] as unknown as any[])[0].messages
      yield { type: 'text', text: '已修复' }
      yield { type: 'stop', reason: 'stop' }
    })

    const events: any[] = []
    await runAgentLoop(
      baseHooks() as any,
      'run-1',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      ((e: any) => events.push(e)) as any,
      new AbortController(),
      { effectiveMode: 'wish' }
    )

    // 下一轮请求里出现了 user 角色的失败反馈
    expect(secondRequestMessages).not.toBeNull()
    const feedbackMsgs = (secondRequestMessages as unknown as any[]).filter((m) => m.role === 'user')
    const feedbackTexts = feedbackMsgs.flatMap((m) =>
      m.blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text)
    )
    expect(feedbackTexts.some((t: string) => t.includes('自动验收未通过'))).toBe(true)

    // 最终持久化的 assistant 正文里没有失败反馈（不污染）
    const lastUpdate = updateCalls[updateCalls.length - 1]
    const persistedTexts = (lastUpdate.patch.blocks as ContentBlock[])
      .filter((b) => b.type === 'text')
      .map((b) => (b as { text: string }).text)
      .join('\n')
    expect(persistedTexts).not.toContain('自动验收未通过')
  })
})

describe('思考截断续写回传工具结果 (Ticket 4)', () => {
  it('continued 工具执行后必须再请求一次模型', async () => {
    const userMessage = makeUserMessage('u1', '想一个难题')
    ;(globalThis as any).__path = [userMessage]

    // 第 1 次：只有 reasoning + max_tokens 截断 → 触发续写
    streamScripts.push(async function* () {
      yield { type: 'reasoning', text: '深度思考中' }
      yield { type: 'stop', reason: 'max_tokens' }
    })
    // 续写第 1 轮：只调工具不给正文
    streamScripts.push(async function* () {
      yield { type: 'tool_use', id: 'c1', name: 'read_file', input: {} }
      yield { type: 'stop', reason: 'stop' }
    })
    // 续写第 2 轮：必须能看到工具结果（由测试断言），然后给正文
    let thirdRequestMessages: any[] | null = null
    streamScripts.push(async function* () {
      thirdRequestMessages = (streamMock.mock.calls[2] as unknown as any[])[0].messages
      yield { type: 'text', text: '搞定了' }
      yield { type: 'stop', reason: 'stop' }
    })

    await runAgentLoop(
      baseHooks() as any,
      'run-2',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'chat' }
    )

    // 一共 3 次模型请求（首轮 + 续写两轮）：工具结果被回传了
    expect(streamMock).toHaveBeenCalledTimes(3)
    expect(thirdRequestMessages).not.toBeNull()
    const toolContents: string[] = []
    const toolUseIds: string[] = []
    for (const m of thirdRequestMessages as unknown as any[]) {
      for (const b of m.blocks ?? []) {
        if (b.type === 'tool_result') toolContents.push(b.content)
        if (b.type === 'tool_use') toolUseIds.push(b.id)
      }
    }
    expect(toolContents.some((c) => c.includes('FILE-CONTENT'))).toBe(true)
    // P0：同一 tool_use_id 绝不重复发送（重复会导致供应商 400）
    expect(toolUseIds.filter((id) => id === 'c1')).toHaveLength(1)
    expect(toolContents.filter((c) => c.includes('FILE-CONTENT'))).toHaveLength(1)

    // 最终落库同时包含工具结果与正文
    const lastUpdate = updateCalls[updateCalls.length - 1]
    const types = (lastUpdate.patch.blocks as ContentBlock[]).map((b) => b.type)
    expect(types).toContain('tool_result')
    expect(types).toContain('text')
  })

  it('续写同时输出前导正文 + 调工具时，仍会再次请求模型回传工具结果', async () => {
    const userMessage = makeUserMessage('u1', '想一个难题')
    ;(globalThis as any).__path = [userMessage]

    // 第 1 次：reasoning + 截断 → 触发续写
    streamScripts.push(async function* () {
      yield { type: 'reasoning', text: '深度思考中' }
      yield { type: 'stop', reason: 'max_tokens' }
    })
    // 续写第 1 轮：先给前导正文，又调了工具（旧逻辑见有正文就直接结束，工具结果烂掉）
    streamScripts.push(async function* () {
      yield { type: 'text', text: '前导结论' }
      yield { type: 'tool_use', id: 'c2', name: 'read_file', input: { path: '/a' } }
      yield { type: 'stop', reason: 'stop' }
    })
    // 续写第 2 轮：必须发生（把工具结果带回给模型），然后收尾
    let thirdRequestMessages: any[] | null = null
    streamScripts.push(async function* () {
      thirdRequestMessages = (streamMock.mock.calls[2] as unknown as any[])[0].messages
      yield { type: 'text', text: '最终答案' }
      yield { type: 'stop', reason: 'stop' }
    })

    await runAgentLoop(
      baseHooks() as any,
      'run-2b',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'chat' }
    )

    // 旧逻辑下只有 2 次请求（续写第 1 轮后直接结束）；修复后必须有第 3 次
    expect(streamMock).toHaveBeenCalledTimes(3)
    expect(thirdRequestMessages).not.toBeNull()
    const seen = { toolUse: 0, toolResult: 0 }
    for (const m of thirdRequestMessages as unknown as any[]) {
      for (const b of m.blocks ?? []) {
        if (b.type === 'tool_use' && b.id === 'c2') seen.toolUse++
        if (b.type === 'tool_result' && String(b.content).includes('FILE-CONTENT')) seen.toolResult++
      }
    }
    expect(seen).toEqual({ toolUse: 1, toolResult: 1 })
  })

  it('主循环中超长 tool_result 发给模型时已被截断且不重复，DB 保留原文', async () => {
    const userMessage = makeUserMessage('u1', '读个大文件')
    ;(globalThis as any).__path = [userMessage]
    const huge = 'X'.repeat(20000)

    // 第 1 次：调工具，返回超长结果
    streamScripts.push(async function* () {
      yield { type: 'tool_use', id: 't9', name: 'read_file', input: { path: '/big' } }
      yield { type: 'stop', reason: 'stop' }
    })
    // 第 2 次：检查发往模型的请求内容
    let secondRequestMessages: any[] | null = null
    streamScripts.push(async function* () {
      secondRequestMessages = (streamMock.mock.calls[1] as unknown as any[])[0].messages
      yield { type: 'text', text: '读完了' }
      yield { type: 'stop', reason: 'stop' }
    })
    const invoke = vi.fn(async () => ({ content: huge, isError: false }))
    const hooks = { ...baseHooks(), invokeTool: invoke }

    await runAgentLoop(
      hooks as any,
      'run-2c',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'chat' }
    )

    expect(secondRequestMessages).not.toBeNull()
    const flat = JSON.stringify(secondRequestMessages)
    // 发往模型的请求里没有 20000 字原文（已被截断），且截断标记恰好出现 1 次
    expect(flat.includes(huge)).toBe(false)
    const markerCount = flat.split('已截断前').length - 1
    expect(markerCount).toBe(1)
    // tool_use id=t9 在整个请求里恰好出现 1 次（P0：绝无重复发送）
    const useCount = (flat.match(/"id":"t9"/g) ?? []).length
    expect(useCount).toBe(1)

    // DB 持久化保留原文（截断只发生在发往模型的拷贝上）
    const lastUpdate = updateCalls[updateCalls.length - 1]
    const persistedContents = (lastUpdate.patch.blocks as ContentBlock[])
      .filter((b) => b.type === 'tool_result')
      .map((b) => (b as { content: string }).content)
    expect(persistedContents).toContain(huge)
  })
})

/* 会话经验打法注入链路：验证 pitfalls 真的进了本轮运行时上下文，
 * 而不是"函数返回了字符串但没人用"。删掉 agentLoop 里的注入代码这些用例必红。 */
describe('经验打法注入链路 (pitfalls 端到端)', () => {
  async function runAndCapture(text: string, mode: 'chat' | 'wish'): Promise<string> {
    streamScripts.length = 0
    updateCalls.length = 0
    streamMock.mockClear()
    const userMessage = makeUserMessage('u1', text)
    ;(globalThis as any).__path = [userMessage]
    streamScripts.push(async function* () {
      yield { type: 'text', text: '收到' }
      yield { type: 'stop', reason: 'stop' }
    })
    await runAgentLoop(
      baseHooks() as any,
      `run-pit-${mode}-${text.length}`,
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: mode }
    )
    return JSON.stringify(streamMock.mock.calls[0]?.[0] ?? {})
  }

  it('实质任务命中口径词时，注入"数字不对九成是口径"打法', async () => {
    baseSettings()
    const flat = await runAndCapture('客户说这个月的运费统计金额少钱了，帮我查一下原因', 'chat')
    expect(flat).toContain('九成是口径')
  })

  /* 回归：substantive 门控曾把真实多轮排障里的短纠错句全部拦死。
   * 这些句子都短于 8 字且不含动作动词，但它们是排障中最常见的一轮输入，
   * 被静默丢弃等于打法在真实运行时永不生效。 */
  it.each([
    ['还是不对', '先证伪'],
    ['文件乱码了', '编码'],
    ['统计金额少钱了', '口径'],
    ['布局挤压重叠', '先量'],
    ['编译报错了', '抢同一目录'],
    ['没解决', '先证伪']
  ])('短纠错句「%s」也能注入对应打法（不被 8 字门槛拦死）', async (text, marker) => {
    baseSettings()
    const flat = await runAndCapture(text, 'chat')
    expect(flat).toContain(marker)
  })

  it('不含任何触发词的闲聊不注入（门控没有被放成"永远注入"）', async () => {
    baseSettings()
    const flat = await runAndCapture('这是啥', 'chat')
    expect(flat).not.toContain('九成是口径')
    expect(flat).not.toContain('先验证你的验证手段')
    expect(flat).not.toContain('先证伪')
  })

  it('短句但确实命中触发词时才注入，泛泛的"这不对"不抢领域打法', async () => {
    baseSettings()
    // "这不对"不含 pitfalls 任何触发词（触发词是"还是不对"），应保持不注入
    const flat = await runAndCapture('这不对', 'chat')
    expect(flat).not.toContain('先证伪')
    expect(flat).not.toContain('先验证你的验证手段')
    expect(flat).not.toContain('九成是口径')
  })
})

/* 许愿模式自愈链路的端到端回归：
 * 首轮验收失败 → 重试 → 通过 → 写经验库。
 * 断言两件过去做不到的事：
 * ① 写库内容来自首轮真实报错（firstVerifyError），而不是一句"通过验收"空话；
 * ② modifiedFiles 只含真正写成功的路径，写入失败/补丁未命中的不算改动。 */
describe('自愈写库链路 (首轮报错 + 写入成功过滤)', () => {
  it('首轮失败重试通过后，写入首轮真实报错且只记成功写入的文件', async () => {
    Object.assign(settingOverrides, {
      'agent.wish.evolve': true,
      'agent.wish.verifyCommand': 'npm test',
      // 必须给够重试额度：verifyRetries=1 时首轮失败后就不再有验收机会
      'agent.wish.verifyRetries': 3
    })
    execQueue.length = 0
    // 第 1 次验收：真实失败（这是唯一该被记进经验库的报错）
    execQueue.push({
      ok: false,
      stdout: '$ npm test',
      stderr: 'Error: Cannot find module ./token'
    })
    // 第 2 次验收：通过
    execQueue.push({ ok: true, stdout: 'Test Files 105 passed (105)' })

    const userMessage = makeUserMessage('u1', '修好登录并跑通验收')
    ;(globalThis as any).__path = [userMessage]

    // 第 1 轮：不给工具 → 触发验收 → 失败
    streamScripts.push(async function* () {
      yield { type: 'text', text: '先看看' }
      yield { type: 'stop', reason: 'stop' }
    })
    // 第 2 轮：两次写文件，一次成功一次失败（补丁未命中）
    streamScripts.push(async function* () {
      yield { type: 'tool_use', id: 'w1', name: 'patch_file', input: { path: 'src/auth.ts' } }
      yield { type: 'tool_use', id: 'w2', name: 'patch_file', input: { path: 'src/never-written.ts' } }
      yield { type: 'stop', reason: 'stop' }
    })
    // 第 3 轮：不给工具 → 触发验收 → 通过 → 写库
    streamScripts.push(async function* () {
      yield { type: 'text', text: '修好了' }
      yield { type: 'stop', reason: 'stop' }
    })

    const invokeTool = vi.fn(async (...args: any[]) => {
      const call = args[2] as { id: string }
      if (call.id === 'w2') {
        // 补丁未命中：真实的失败写入
        return { content: 'patch_file 未找到匹配内容', isError: true }
      }
      return { content: '已写入', isError: false }
    })

    await runAgentLoop(
      { ...baseHooks(), invokeTool } as any,
      'run-evolve-1',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'wish' }
    )

    // 必须真的写了经验库（否则下面的断言全是空转）
    expect(lessonUpserts).toHaveLength(1)
    const lesson = lessonUpserts[0] as { title: string; content: string; confidence: number }

    // ① 内容来自首轮真实报错，不是"通过验收"空话
    expect(lesson.content).toContain('Cannot find module')
    expect(lesson.content).toContain('首轮真实报错')
    expect(lesson.content).not.toContain('成功通过验收')
    expect(lesson.confidence).toBe(0.85)

    // ② 只记真正写成功的文件：失败的那条不能出现
    expect(lesson.content).toContain('src/auth.ts')
    expect(lesson.content).not.toContain('src/never-written.ts')
  })

  /* 差一错误回归：verifyRetries=1 时，旧实现在首轮验收失败后注入修复反馈并把计数加到 1，
   * 下一轮判据 `1 < 1` 不成立，于是"模型改完了却不再验收"，既不验证也不写经验。
   * 这里断言修复轮之后一定还有第二次验收。 */
  it('verifyRetries=1 时最后一次修复后仍会跑收尾验收（差一修复）', async () => {
    Object.assign(settingOverrides, {
      'agent.wish.evolve': true,
      'agent.wish.verifyCommand': 'npm test',
      'agent.wish.verifyRetries': 1
    })
    execQueue.length = 0
    // 第 1 次验收：失败 → 注入修复
    execQueue.push({ ok: false, stdout: '$ npm test', stderr: 'Error: Cannot find module ./token' })
    // 第 2 次验收：修复后必须发生（旧实现会漏掉这次），这次通过
    execQueue.push({ ok: true, stdout: 'Test Files 105 passed (105)' })

    const userMessage = makeUserMessage('u1', '修好登录并跑通验收')
    ;(globalThis as any).__path = [userMessage]

    // 第 1 轮：不给工具 → 触发首轮验收 → 失败
    streamScripts.push(async function* () {
      yield { type: 'text', text: '先看看' }
      yield { type: 'stop', reason: 'stop' }
    })
    // 第 2 轮：模型按反馈修复（真实写文件）
    streamScripts.push(async function* () {
      yield { type: 'tool_use', id: 'w1', name: 'patch_file', input: { path: 'src/auth.ts' } }
      yield { type: 'stop', reason: 'stop' }
    })
    // 第 3 轮：不给工具 → 必须再次验收
    streamScripts.push(async function* () {
      yield { type: 'text', text: '修好了' }
      yield { type: 'stop', reason: 'stop' }
    })

    await runAgentLoop(
      baseHooks() as any,
      'run-evolve-offbyone',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'wish' }
    )

    // 关键断言：两次验收都真的执行了（队列被抽空说明第二次验收确实发生）
    expect(execQueue).toHaveLength(0)
    // 且最终通过 → 写出经验（若第二次验收被跳过，这里必然是 0）
    expect(lessonUpserts).toHaveLength(1)
    const lesson = lessonUpserts[0] as { content: string }
    expect(lesson.content).toContain('Cannot find module')
  })

  it('verifyRetries=1 且修复后仍失败时，收尾不再无限循环', async () => {
    Object.assign(settingOverrides, {
      'agent.wish.evolve': true,
      'agent.wish.verifyCommand': 'npm test',
      'agent.wish.verifyRetries': 1
    })
    execQueue.length = 0
    execQueue.push({ ok: false, stdout: '$ npm test', stderr: 'Error: first failure' })
    execQueue.push({ ok: false, stdout: '$ npm test', stderr: 'Error: still failing' })

    const userMessage = makeUserMessage('u1', '修好登录并跑通验收')
    ;(globalThis as any).__path = [userMessage]

    streamScripts.push(async function* () {
      yield { type: 'text', text: '先看看' }
      yield { type: 'stop', reason: 'stop' }
    })
    streamScripts.push(async function* () {
      yield { type: 'tool_use', id: 'w1', name: 'patch_file', input: { path: 'src/auth.ts' } }
      yield { type: 'stop', reason: 'stop' }
    })
    streamScripts.push(async function* () {
      yield { type: 'text', text: '再修一次' }
      yield { type: 'stop', reason: 'stop' }
    })
    // 兜底：若实现又回到无限循环，这轮会被抽到并留下痕迹
    streamScripts.push(async function* () {
      yield { type: 'text', text: '__EXTRA_ROUND__' }
      yield { type: 'stop', reason: 'stop' }
    })

    await runAgentLoop(
      baseHooks() as any,
      'run-evolve-exhausted',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'wish' }
    )

    // 两次验收用尽后必须收尾：不通过就不写经验，也不再多跑一轮
    expect(execQueue).toHaveLength(0)
    expect(lessonUpserts).toHaveLength(0)
    expect(streamScripts).toHaveLength(1)
  })

  /* 回归：耗尽提示过去只 emit 不 appendBlock，刷新/切会话后就消失，
   * 消息末尾只剩模型那句"再修一次"，容易被误读成修通了。
   * 这里断言它必须真的写进持久化的 blocks。 */
  it('自愈额度用尽时，提示必须落库（不能只推流）', async () => {
    Object.assign(settingOverrides, {
      'agent.wish.evolve': true,
      'agent.wish.verifyCommand': 'npm test',
      'agent.wish.verifyRetries': 1
    })
    execQueue.length = 0
    execQueue.push({ ok: false, stdout: '$ npm test', stderr: 'Error: first failure' })
    execQueue.push({ ok: false, stdout: '$ npm test', stderr: 'Error: still failing' })

    const userMessage = makeUserMessage('u1', '修好登录并跑通验收')
    ;(globalThis as any).__path = [userMessage]

    streamScripts.push(async function* () {
      yield { type: 'text', text: '先看看' }
      yield { type: 'stop', reason: 'stop' }
    })
    streamScripts.push(async function* () {
      yield { type: 'tool_use', id: 'w1', name: 'patch_file', input: { path: 'src/auth.ts' } }
      yield { type: 'stop', reason: 'stop' }
    })
    streamScripts.push(async function* () {
      yield { type: 'text', text: '再修一次' }
      yield { type: 'stop', reason: 'stop' }
    })

    const events: any[] = []
    await runAgentLoop(
      baseHooks() as any,
      'run-exhausted-persist',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      ((e: any) => events.push(e)) as any,
      new AbortController(),
      { effectiveMode: 'wish' }
    )

    const lastUpdate = updateCalls[updateCalls.length - 1]
    const persistedTexts = (lastUpdate.patch.blocks as ContentBlock[])
      .filter((b) => b.type === 'text')
      .map((b) => (b as { text: string }).text)
      .join('\n')

    // ① 落库：刷新后仍能看到
    expect(persistedTexts).toContain('自愈额度已用尽')
    // ② 流式与落库一致：推流里也有同一句
    const streamedText = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('')
    expect(streamedText).toContain('自愈额度已用尽')
    // ③ 但报错反馈原文仍不得漏进助手正文（旧约束不能被破坏）
    expect(persistedTexts).not.toContain('自动验收未通过')
    expect(persistedTexts).not.toContain('still failing')
  })

  it('一次通过且没改文件时不写库（避免模板噪音占满注入额度）', async () => {
    Object.assign(settingOverrides, {
      'agent.wish.evolve': true,
      'agent.wish.verifyCommand': 'npm test',
      'agent.wish.verifyRetries': 3
    })
    execQueue.length = 0
    execQueue.push({ ok: true, stdout: 'Test Files 105 passed (105)' })

    const userMessage = makeUserMessage('u1', '检查一下项目状态')
    ;(globalThis as any).__path = [userMessage]
    streamScripts.push(async function* () {
      yield { type: 'text', text: '看完了' }
      yield { type: 'stop', reason: 'stop' }
    })

    await runAgentLoop(
      baseHooks() as any,
      'run-evolve-2',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'wish' }
    )

    expect(lessonUpserts).toHaveLength(0)
  })
})
