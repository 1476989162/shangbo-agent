import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContentBlock, Message } from '../../shared/types'

/* 中途指导（steer）真实送达回归。
 *
 * 背景缺陷：用户正在跑任务时点"指导当前任务"，界面毫无变化，模型也没照办。
 * 三处真实原因，本文件逐一钉死：
 * 1. 收尾前取到的指导从未进入任何请求，本轮直接 break —— 指导被 takeSteeringNotes
 *    取走清空，既不在本轮生效也不会留到下一回合（这是"完全不起作用"的根因）。
 * 2. 收尾前才到达的指导必须让本轮续跑一步，并真的出现在下一次请求里。
 * 3. runtime 的回执 text_delta 用空 messageId，渲染层 findMessage 落空，
 *    用户看不到"已收到指导"，主观感受同样是"没反应"。
 */

vi.mock('electron', () => ({ app: { getPath: () => 'C:\\UserData\\shangbo-agent' } }))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { settingOverrides, streamScripts, updateCalls, inserted, steeringQueue } = vi.hoisted(() => ({
  settingOverrides: {} as Record<string, unknown>,
  streamScripts: [] as Array<(req: any) => AsyncGenerator<any>>,
  updateCalls: [] as Array<{ id: string; patch: any }>,
  inserted: [] as unknown as any[],
  steeringQueue: [] as string[]
}))

vi.mock('../settings', () => ({
  getSetting: (key: string, fallback: unknown) => {
    if (key in settingOverrides) return settingOverrides[key]
    return fallback
  },
  setSetting: () => {},
  getApiKey: () => null
}))

vi.mock('../db/repo', () => ({
  getConversation: () => ({
    id: 'c1',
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
  getPathTo: () => (globalThis as any).__path ?? [],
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
  upsertLesson: () => {}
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
  isReasoningModel: () => false,
  streamWithFallback: (...args: unknown[]) => streamMock(...args)
}))

vi.mock('../skills/loader', () => ({
  getCachedSkillRouterPrompt: () => 'cached-router',
  buildSkillRouterPrompt: async () => '',
  scanAllSkillPacks: async () => []
}))

import { runAgentLoop, MAX_STEER_RESUMES } from './agentLoop'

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
    'agent.wish.enabled': false,
    'agent.wish.autoVerify': false,
    'agent.wish.verifyRetries': 0,
    'agent.wish.evolve': false,
    'agent.context.summarize': false,
    'agent.readOnly': false,
    'agent.computerUse': false,
    'agent.mode': 'auto',
    'agent.plugins': [],
    'cowork.useMemory': false,
    'cowork.globalInstructions': '',
    'provider.anthropic.promptCache': false
  })
}

/** takeSteeringNotes 从队列取：第一次调用拿到预置的指导，之后为空。 */
function baseHooks() {
  return {
    git: async () => null,
    summarizeHistory: async () => null,
    takeSteeringNotes: () => steeringQueue.splice(0, steeringQueue.length),
    invokeTool: async () => ({ content: 'FILE-CONTENT', isError: false }),
    composeUsage: () => null
  }
}

const baseConversation = { id: 'c1', systemPrompt: null as string | null, workingDir: 'C:\\tmp', mode: 'chat' as const }

/** 收集某次请求里所有 user 文本（含 runtime_context 包装后的指导）。 */
function userTexts(request: any): string {
  return (request.messages as any[])
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text as string))
    .join('\n')
}

beforeEach(() => {
  streamScripts.length = 0
  updateCalls.length = 0
  inserted.length = 0
  steeringQueue.length = 0
  streamMock.mockClear()
  baseSettings()
  ;(globalThis as any).__path = []
})

describe('中途指导真实送达 (steer delivery)', () => {
  it('模型不再调工具时，收尾前到达的指导会让本轮续跑，并出现在下一次请求里', async () => {
    const userMessage = makeUserMessage('u1', '开始做任务')
    ;(globalThis as any).__path = [userMessage]

    // 第 1 次请求：给出正文后就不再调工具（原本会直接 break 收尾）
    let firstRequestMessages: any[] | null = null
    streamScripts.push(async function* () {
      firstRequestMessages = (streamMock.mock.calls[0] as unknown as any[])[0]
      yield { type: 'text', text: '我先把计划写出来' }
      yield { type: 'stop', reason: 'stop' }
    })
    // 第 2 次请求：指导生效后继续干活
    let secondRequestMessages: any[] | null = null
    streamScripts.push(async function* () {
      secondRequestMessages = (streamMock.mock.calls[1] as unknown as any[])[0]
      yield { type: 'text', text: '好的，改用 pnpm' }
      yield { type: 'stop', reason: 'stop' }
    })

    // 模拟"用户在模型流式生成期间点了指导"：第一次 take 时还没有，
    // 等模型这一轮跑完（收尾前那次 take）才拿到。
    let takeCount = 0
    const hooks = baseHooks()
    hooks.takeSteeringNotes = () => {
      takeCount++
      // 第 1 次（本轮开跑前）为空；第 2 次（收尾前）才拿到用户刚点的那句
      if (takeCount === 2) return ['用 pnpm，别用 npm']
      return []
    }

    const events: any[] = []
    await runAgentLoop(
      hooks as any,
      'run-1',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      ((e: any) => events.push(e)) as any,
      new AbortController(),
      { effectiveMode: 'chat' }
    )

    // 关键断言 1：真的多跑了一步（续跑），而不是直接收尾
    expect(streamMock.mock.calls.length).toBe(2)
    expect(secondRequestMessages).not.toBeNull()

    // 关键断言 2：指导内容真的进了第 2 次请求
    expect(userTexts(secondRequestMessages)).toContain('用 pnpm，别用 npm')
    expect(userTexts(secondRequestMessages)).toContain('用户中途指导')

    // 关键断言 3：界面上有可见回执，用户不再觉得"点了没反应"
    const steerNotices = events
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text as string)
      .join('\n')
    expect(steerNotices).toContain('收到中途指导')

    // 关键断言 4：回执必须带真实 messageId（空串渲染层直接丢弃）
    const steerReceipt = events.find(
      (e) => e.type === 'text_delta' && (e.text as string).includes('收到中途指导')
    )
    expect(steerReceipt.messageId).toBeTruthy()
    expect(steerReceipt.messageId).not.toBe('')

    // 第一次请求里当然还没有指导（当时用户还没点）
    expect(userTexts(firstRequestMessages)).not.toContain('用 pnpm，别用 npm')
  })

  it('续跑有次数上限：模型一直不调工具也不会无限空转', async () => {
    const userMessage = makeUserMessage('u1', '开始做任务')
    ;(globalThis as any).__path = [userMessage]

    // 每次请求都只给正文、不调工具；每次收尾前都"恰好"又来一条指导
    for (let i = 0; i < MAX_STEER_RESUMES + 5; i++) {
      streamScripts.push(async function* () {
        yield { type: 'text', text: `第 ${i} 次` }
        yield { type: 'stop', reason: 'stop' }
      })
    }

    let takeCount = 0
    const hooks = baseHooks()
    hooks.takeSteeringNotes = () => {
      takeCount++
      // 除第一次开跑前，其余每次 take 都返回指导，逼出上限逻辑
      return takeCount === 1 ? [] : [`指导 ${takeCount}`]
    }

    await runAgentLoop(
      hooks as any,
      'run-2',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'chat' }
    )

    // 1 次首跑 + 最多 MAX_STEER_RESUMES 次续跑，不能继续膨胀
    expect(streamMock.mock.calls.length).toBe(1 + MAX_STEER_RESUMES)
  })

  it('用户已停止时不再续跑：不为了指导把已停的回合拉起来', async () => {
    const userMessage = makeUserMessage('u1', '开始做任务')
    ;(globalThis as any).__path = [userMessage]

    const controller = new AbortController()
    // 真实复现"用户点了停止"：模型还在流式输出时就中断，收尾前不应为指导续跑
    streamScripts.push(async function* () {
      yield { type: 'text', text: '正在做' }
      controller.abort()
      yield { type: 'stop', reason: 'stop' }
    })

    let takeCount = 0
    const hooks = baseHooks()
    hooks.takeSteeringNotes = () => {
      takeCount++
      if (takeCount === 1) return []
      // 收尾前确实有指导，但用户已经点了停止
      return ['别再改了']
    }

    await runAgentLoop(
      hooks as any,
      'run-3',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      controller,
      { effectiveMode: 'chat' }
    )

    // 已停止：不为指导额外发起请求，只有首跑那一次
    expect(streamMock.mock.calls.length).toBe(1)
  })


  it('多步工具循环中指导持续生效，不会“阅后即焚”，且独立出现在末尾 user 消息中', async () => {
    const userMessage = makeUserMessage('u1', '重构这个模块')
    ;(globalThis as any).__path = [userMessage]

    const requests: any[] = []
    // 第 1 步：调工具 1
    streamScripts.push(async function* () {
      requests.push((streamMock.mock.calls[0] as unknown as any[])[0])
      yield { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } }
      yield { type: 'stop', reason: 'tool_use' }
    })
    // 第 2 步：拿到指导 #1 后再调工具 2
    streamScripts.push(async function* () {
      requests.push((streamMock.mock.calls[1] as unknown as any[])[0])
      yield { type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'b.ts' } }
      yield { type: 'stop', reason: 'tool_use' }
    })
    // 第 3 步：收尾
    streamScripts.push(async function* () {
      requests.push((streamMock.mock.calls[2] as unknown as any[])[0])
      yield { type: 'text', text: '已按指导完成' }
      yield { type: 'stop', reason: 'stop' }
    })

    let takeCount = 0
    const hooks = baseHooks()
    hooks.takeSteeringNotes = () => {
      takeCount++
      // 第 2 步前收到指导 #1，第 3 步前收到指导 #2
      if (takeCount === 2) return ['禁止修改公共接口签名']
      if (takeCount === 3) return ['补上单元测试']
      return []
    }

    await runAgentLoop(
      hooks as any,
      'run-4',
      { ...baseConversation },
      userMessage,
      { providerId: 'p1', model: 'mock-model' },
      (() => {}) as any,
      new AbortController(),
      { effectiveMode: 'chat' }
    )

    expect(streamMock.mock.calls.length).toBe(3)

    // 第 2 步请求：包含指导 #1，且位于末尾独立的 user 消息里（不埋在 <runtime_context>）
    const step2Msgs = requests[1].messages as any[]
    const step2Last = step2Msgs[step2Msgs.length - 1]
    expect(step2Last.role).toBe('user')
    const step2LastText = step2Last.blocks
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text as string)
      .join('\n')
    expect(step2LastText).toContain('禁止修改公共接口签名')
    expect(step2LastText).not.toContain('<runtime_context>')

    // 第 3 步请求：指导 #1 仍持续存在（未“阅后即焚”），且与新到的指导 #2 按序累积
    const step3Msgs = requests[2].messages as any[]
    const step3Last = step3Msgs[step3Msgs.length - 1]
    expect(step3Last.role).toBe('user')
    const step3LastText = step3Last.blocks
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text as string)
      .join('\n')
    expect(step3LastText).toContain('1. 禁止修改公共接口签名')
    expect(step3LastText).toContain('2. 补上单元测试')
    expect(step3LastText).not.toContain('<runtime_context>')
  })

})
