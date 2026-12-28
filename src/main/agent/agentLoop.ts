import log from 'electron-log/main'
import type {
  AgentEvent,
  AgentMode,
  ContentBlock,
  Conversation,
  Message,
  MessageStatus,
  Usage,
  UsageMode,
  WorkPriority
} from '../../shared/types'
import { isDesktopTool } from '../../shared/types'
import { lessonForTask, listLessons, markLessonsUsed, upsertLesson } from '../autonomous/store'
import * as repo from '../db/repo'
import { mcpManager } from '../mcp/manager'
import { attachMemoryNote, buildMemoryNote, isWikiIndexLoaded } from '../memory/memoryNote'
import { isReasoningModel as isGatewayReasoningModel, resolveFirstByteTimeoutMs, streamWithFallback } from '../providers/gateway'
import { type LLMMessage, textOf } from '../providers/types'
import { getSetting } from '../settings'
import { saveDataUrlImage } from '../storage/images'
import { auditCommandSecurity, toolRegistry } from '../tools'
import { attachRuntimeNote, buildContext, buildSummaryTranscript, estimateTokens, hydrateContextImages } from './context'
import { resolveEffort } from './effort'
import { buildTaskContract, classifyIntent, matchTaskPlaybook } from './intent'
import { deriveLesson } from './lessonDraft'
import { callSignature, detectStuck, type ToolRecord } from './loopGuard'
import {
  appendBlock,
  BUDGET_KEY,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_SYSTEM_PROMPT,
  describeError,
  normalizeIncomingDelta,
  resolveTarget,
  SKIP_THINKING_SUFFIX
} from './modelRuntime'
import { planTurnModel } from './modelRouter'
import { matchPitfallPlaybook } from './pitfalls'
import { matchReviewIntent, REVIEW_PLAYBOOK } from './playbooks'
import { buildRequirementBrief } from './requirement'
import { auditHardLines } from './safety'
import { SPAWN_SUBAGENT_SCHEMA, SPAWN_TOOL_NAME } from './subagent'
import type { ToolOutcome } from './toolOutcome'
import { isReadOnlyToolName, normalizeToolConcurrency, runToolBatch } from './toolScheduler'
import { adviseFromBrain, recordToBrain } from './memagentFfi'
import { resolveAgentMode } from './wishMode'
import { buildWorkModeDirective } from './workMode'

export type LoopEmitter = (event: AgentEvent) => void

/**
 * 后台记忆工作（关键路径零延迟纪律）：
 * 用户发消息 → 模型首字响应的路径上不得插入 DB 读取或模型调用，因此
 * Wiki 索引只在 setImmediate 后台异步加载；成功回合先攒进批量缓冲，
 * 每 5 轮攒满一批再统一做一次本地规则提取——第 1~4 轮不再被丢弃。
 * 另：首轮即后台预热 Wiki 索引（仅索引未加载时），避免前 4 轮拿不到
 * 已有 Wiki 上下文；预热只做索引加载，不触发提取（提取仍攒满 5 轮）。
 * 记忆提取失败只记日志，绝不影响对话本身。
 */
let successfulTurnsSinceExtraction = 0
/** 待提取的回合（user 文本 + assistant 文本），攒满一批再统一提取。 */
let pendingMemoryTurns: Array<{ userText: string; assistantText: string }> = []
const MEMORY_BATCH_TURNS = 5

/** 测试用：重置批量缓冲（避免跨用例串扰）。 */
export function resetMemoryBatchForTesting(): void {
  successfulTurnsSinceExtraction = 0
  pendingMemoryTurns = []
}

function scheduleBackgroundMemoryWork(userText: string, assistantText: string): void {
  pendingMemoryTurns.push({ userText, assistantText })
  successfulTurnsSinceExtraction += 1
  // 首轮后台预热 Wiki 索引：索引缺失时第 1 轮即 setImmediate 加载，
  // 避免前 4 轮拿不到已有 Wiki 上下文；只预热不提取，提取仍攒满 5 轮。
  if (successfulTurnsSinceExtraction === 1 && !isWikiIndexLoaded()) {
    setImmediate(() => {
      void (async () => {
        try {
          const wikiRepo = await import('../memory/wikiRepo')
          wikiRepo.refreshWikiIndexCache()
        } catch (error) {
          log.warn('[agent] Wiki 索引预热失败（不影响对话）', error)
        }
      })()
    })
  }
  if (successfulTurnsSinceExtraction < MEMORY_BATCH_TURNS) return
  successfulTurnsSinceExtraction = 0
  const batch = pendingMemoryTurns
  pendingMemoryTurns = []
  setImmediate(() => {
    void (async () => {
      try {
        const wikiRepo = await import('../memory/wikiRepo')
        if (!isWikiIndexLoaded()) wikiRepo.refreshWikiIndexCache()
        wikiRepo.extractWikiAndMemoryBatch(batch)
      } catch (error) {
        log.warn('[agent] 后台记忆提取失败（不影响对话）', error)
      }
    })()
  })
}

/**
 * 把本轮累计的用户中途指导以独立高优先级 user 指令注入到消息末尾（不埋进 <runtime_context>）。
 * - 末条消息本就是 user（首步或已有尾部 user 反馈）：追加为末尾独立 text 块，避免产生连续 user 消息。
 * - 末条消息是 tool / assistant（多步工具循环或收尾前迟到指导续跑）：在末尾新增一条 user 消息，
 *   让模型在最新工具结果或刚生成的回复之后直接看到最高优先级指导。
 */
export function appendSteeringDirective(
  messages: LLMMessage[],
  steeringNotes: readonly string[]
): LLMMessage[] {
  if (steeringNotes.length === 0) return messages
  const directive =
    `【用户中途指导（最高优先级，本轮剩余步骤必须严格遵守）】\n` +
    steeringNotes.map((s, i) => `${i + 1}. ${s}`).join('\n') +
    `\n请立即按上述最新指导调整后续动作；若与原计划冲突，以最新指导为准。`
  const last = messages[messages.length - 1]
  if (last && last.role === 'user') {
    const hasText = last.blocks.some((b) => b.type === 'text' && b.text.length > 0)
    return [
      ...messages.slice(0, -1),
      { ...last, blocks: [...last.blocks, { type: 'text', text: hasText ? `\n\n${directive}` : directive }] }
    ]
  }
  return [...messages, { role: 'user', blocks: [{ type: 'text', text: directive }] }]
}
  
/** 因"迟到指导"续跑的轮次上限：防止模型每轮都不调工具时无限空转烧 Token。 */
export const MAX_STEER_RESUMES = 3

/** MCP 远端工具清单缓存：同工作区+读写档 30s 内复用，避免每轮重算。 */
let mcpSchemasCache: {
  key: string
  at: number
  schemas: import('../providers/types').ToolSchema[]
} = { key: '', at: 0, schemas: [] }

/** 设置/开关变更后立即失效，下轮重算（否则要等 30s TTL）。 */
export function invalidateMcpSchemasCache(): void {
  mcpSchemasCache = { key: '', at: 0, schemas: [] }
}

/** 推理模型白名单：统一走网关真源判定（网关 REASONING_MODEL_PATTERNS），
 * 这里只负责把设置里的自定义正则透传进去，不再各文件自建正则。
 * 漏模型走设置 providers.reasoningPatterns 加正则。 */
export function isReasoningModelForTimeout(model: string): boolean {
  try {
    const extra = getSetting<string[]>('providers.reasoningPatterns', [])
    const patterns = Array.isArray(extra) ? extra.filter((p) => typeof p === 'string' && p.trim()) : []
    return isGatewayReasoningModel(model, patterns)
  } catch {
    return isGatewayReasoningModel(model)
  }
}

export interface AgentLoopHooks {
  git(args: string[], cwd: string): Promise<string | null>
  summarizeHistory(transcript: string, providerId: string, signal: AbortSignal): Promise<string | null>
  takeSteeringNotes(conversationId: string): string[]
  invokeTool(
    runId: string,
    messageId: string,
    call: { id: string; name: string; input: unknown },
    conversationId: string,
    workingDirectory: string | null,
    emit: LoopEmitter,
    controller: AbortController,
    onNotify?: (text: string) => void,
    onUsage?: (promptTokens: number, completionTokens: number, requests: number) => void
  ): Promise<ToolOutcome>
  composeUsage(
    lastUsage: Usage | null,
    turnPromptTokens: number,
    turnCompletionTokens: number,
    requestCount: number,
    finishReason?: string,
    turnCacheReadTokens?: number,
    turnCacheWriteTokens?: number
  ): Usage | null
}

/**
 * 许愿模式自动验收命令发现器（Ticket 3 收紧）。
 * triggerText 是用户输入也可能是上游文本，含任意字符——匹配出的命令将直接执行，
 * 所以白名单要窄：只认字面命令与安全参数字符，任何 shell 元字符；
 * 参数分隔用 [ \t] 而非 \s——\s 含 \r\n，会把换行后的注入段吸进候选。
 * （; | & > < \\ $() 反引号）一律不接受，防「go test && rm -rf」式拼接。
 */
export async function findWishVerifyCommand(workingDir: string | null, triggerText: string): Promise<string | null> {
  const configured = getSetting<string>('agent.wish.verifyCommand', '').trim()
  if (configured) return configured
  // 窄白名单正则：
  //  - npm run <安全脚本名> / npm test / cargo test / pytest / make test 字面量
  //  - go test 只允许「包路径 + 安全标志」：[a-zA-Z0-9_/.-] 与 -count=1 类标志，
  //    元字符集 ;|&><\\$()` 被字符类排除在 matched 段之外
  const match = triggerText.match(
    /(npm run [a-z0-9:_-]+|npm test|cargo test|pytest|make test|(?:go test)(?:[ \t]+[a-zA-Z0-9_/.=-]+)*)/i
  )
  if (match) {
    const candidate = match[1].trim()
    // 双保险：匹配段整体再过一遍元字符黑名单（正则演进时的纵深防御）
    if (!/[;|&><\\$()`\r\n]/.test(candidate)) return candidate
  }
  if (workingDir) {
    try {
      const fsPromises = await import('node:fs/promises')
      const pathMod = await import('node:path')
      const pkgPath = pathMod.join(workingDir, 'package.json')
      const raw = await fsPromises.readFile(pkgPath, 'utf8')
      const pkg = JSON.parse(raw)
      const testScript: unknown = pkg.scripts?.test
      if (typeof testScript === 'string' && testScript && !testScript.includes('no test specified')) {
        return 'npm test'
      }
    } catch (error) {
      // package.json 读不到只影响候选发现，不阻断验收；留诊断线索
      log.warn('[wish] 探测 package.json test 脚本失败', error)
    }
  }
  return null
}

function createStreamChunkProcessor(
  emit: LoopEmitter,
  runId: string,
  conversationId: string,
  assistantMessageId: string,
  blocks: ContentBlock[]
) {
  let textStreamSnapshot = ''
  let reasoningStreamSnapshot = ''
  let inThinkTag = false
  let tagBuffer = ''
  let pendingText = ''
  let pendingReasoning = ''
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  const flushPendingDeltas = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (pendingReasoning) {
      const text = pendingReasoning
      pendingReasoning = ''
      emit({ type: 'reasoning_delta', runId, conversationId, messageId: assistantMessageId, text })
    }
    if (pendingText) {
      const text = pendingText
      pendingText = ''
      emit({ type: 'text_delta', runId, conversationId, messageId: assistantMessageId, text })
    }
  }

  const scheduleFlush = () => {
    if (!flushTimer) {
      flushTimer = setTimeout(flushPendingDeltas, 16)
    }
  }

  const emitText = (text: string) => {
    if (!text) return
    appendBlock(blocks, { type: 'text', text })
    pendingText += text
    scheduleFlush()
  }

  const emitReasoning = (text: string) => {
    if (!text) return
    appendBlock(blocks, { type: 'reasoning', text })
    pendingReasoning += text
    scheduleFlush()
  }

  const handleTextChunk = (rawText: string) => {
    const normalized = normalizeIncomingDelta(rawText, textStreamSnapshot)
    textStreamSnapshot = normalized.snapshot
    if (!normalized.delta) return

    let current = tagBuffer + normalized.delta
    tagBuffer = ''

    while (current.length > 0) {
      if (!inThinkTag) {
        const thinkStart = current.indexOf('<think>')
        if (thinkStart === -1) {
          let partial = ''
          for (let len = Math.min(6, current.length); len >= 1; len--) {
            const sub = current.slice(-len)
            if ('<think>'.startsWith(sub)) {
              partial = sub
              break
            }
          }
          if (partial) {
            tagBuffer = partial
            emitText(current.slice(0, -partial.length))
          } else {
            emitText(current)
          }
          break
        } else {
          emitText(current.slice(0, thinkStart))
          inThinkTag = true
          current = current.slice(thinkStart + 7)
        }
      } else {
        const thinkEnd = current.indexOf('</think>')
        if (thinkEnd === -1) {
          let partial = ''
          for (let len = Math.min(7, current.length); len >= 1; len--) {
            const sub = current.slice(-len)
            if ('</think>'.startsWith(sub)) {
              partial = sub
              break
            }
          }
          if (partial) {
            tagBuffer = partial
            emitReasoning(current.slice(0, -partial.length))
          } else {
            emitReasoning(current)
          }
          break
        } else {
          emitReasoning(current.slice(0, thinkEnd))
          inThinkTag = false
          current = current.slice(thinkEnd + 8)
        }
      }
    }
  }

  const handleReasoningChunk = (rawText: string) => {
    const normalized = normalizeIncomingDelta(rawText, reasoningStreamSnapshot)
    reasoningStreamSnapshot = normalized.snapshot
    if (!normalized.delta) return
    emitReasoning(normalized.delta)
  }

  const flush = () => {
    if (tagBuffer) {
      if (inThinkTag) {
        emitReasoning(tagBuffer)
      } else {
        emitText(tagBuffer)
      }
      tagBuffer = ''
    }
    flushPendingDeltas()
  }

  return { handleTextChunk, handleReasoningChunk, flush }
}

export async function runAgentLoop(
  hooks: AgentLoopHooks,
  runId: string,
  conversation: Pick<Conversation, 'id' | 'systemPrompt' | 'workingDir' | 'mode'>,
  userMessage: Message,
  target: { providerId?: string | null; model?: string | null },
  emit: LoopEmitter,
  controller: AbortController,
  /**
   * runtime 已按自然语言判定好的模式；缺省时按会话声明与意图兜底。
   * workMode 是发送时用户选的协同 / 代码视图，只影响提示词倾向，不影响工具权限。
   */
  options?: {
    effectiveMode?: AgentMode
    workMode?: UsageMode | null
    /** 端点调度优先级：自主任务传 proactive + preemptible，前台对话缺省 chat。 */
    priority?: WorkPriority
    preemptible?: boolean
  }
): Promise<void> {
    const mainTarget = resolveTarget(
      target.providerId,
      target.model ?? repo.getConversation(conversation.id)?.model
    )
    // 难度路由：纯本地规则判档 + 按档配置解析模型，解析不出就跟随主模型。
    // 不为了"判难不难"再烧一次 token，也不在首字路径上加额外往返（关键路径纪律）。
    const route = planTurnModel(mainTarget, textOf(userMessage.blocks), {
      wishMode: conversation.mode === 'wish',
      unlimitedSteps: getSetting<boolean>('agent.unlimitedSteps', false)
    })
    let resolved = route.routed
      ? { providerId: route.providerId, model: route.model, providerName: route.providerName }
      : mainTarget

    const assistantMessage = repo.insertMessage({
      conversationId: conversation.id,
      parentId: userMessage.id,
      role: 'assistant',
      blocks: [],
      status: 'streaming',
      providerId: resolved.providerId,
      model: resolved.model,
      usageMode: userMessage.usageMode ?? null
    })

    emit({
      type: 'run_start',
      runId,
      conversationId: conversation.id,
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
      userMessage
    })

    const blocks: ContentBlock[] = []
    // 难度路由对用户可见：换模型直接决定回答质量，不写清楚就无法归因
    // （"这次怎么答得这么浅" / "怎么突然不用主模型了"）。
    // 只推流 + 落库一次，不额外调模型，也不进 system（保持前缀稳定）。
    if (route.routed) {
      const routeNote = `_（难度路由：${route.reason} → ${route.model}）_\n\n`
      appendBlock(blocks, { type: 'text', text: routeNote })
      emit({
        type: 'text_delta',
        runId,
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        text: routeNote
      })
    }
    // usage 口径说明：多步工具循环时上下文历史会逐步增长，每步请求都完整重发，
    // 把各步 promptTokens 相加当成"一次请求的输入"是虚的。因此分开记录：
    // lastUsage = 末次请求的真实规模（展示用），turnUsage = 整轮累计（成本口径），
    // requestCount 用于区分单请求与多步，让前端决定要不要展示双口径。
    let lastUsage: Usage | null = null
    let turnPromptTokens = 0
    let turnCompletionTokens = 0
    let turnCacheReadTokens = 0
    let turnCacheWriteTokens = 0
    let requestCount = 0
    // 跨供应商降级后，实际服务的可能不是首选；最终落库以实际值为准。
    let servedProviderId = resolved.providerId
    let servedModel = resolved.model
    let status: MessageStatus = 'done'
    let errorText: string | null = null
    /**
     * 收尾前收到、已从 hooks 取走但还没送进模型的中途指导。
     *
     * 时序坑：指导只在本轮"每步开跑前"取一次。若用户在模型流式生成最后一段回复
     * 时点"指导当前任务"，这批指导会被本轮取走，但接下来 toolUses 为空、直接 break，
     * 指导从未进过任何一次请求；而 takeSteeringNotes 已经清空了队列，
     * 于是它既没在本轮生效，也不会在下一回合生效——表现就是"点了指导没反应"。
     * 这里把取到的指导暂存，收尾分支若发现还有没消费的指导，就不收尾、再跑一步。
     */
    let carrySteering: string[] = []
    /** 本轮已送达并持续生效的中途指导：跨多步工具循环持久保留，避免“阅后即焚”。 */
    const appliedSteering: string[] = []
    /** 因"迟到指导"续跑的次数上限：防止模型每轮都不调工具时无限空转烧 Token。 */
    let steerResumeCount = 0
    let wishRetryCount = 0
    let wishVerified = false
    // 已经注入过修复反馈、但还没验收的那一轮。差一错误的根源：
    // 旧判据只看 wishRetryCount < maxRetries，第 N 次修复注入后计数已涨到 maxRetries，
    // 下一轮就再也进不来验收分支 —— 模型白改一轮，既不验证也不写经验。
    let wishFixPending = false
    // 自愈额度用尽仍失败：收尾时如实告知，不把"改完但没验证"当成成功
    let wishVerifyExhausted = false
    // 首轮验收失败的真实报错：这是经验库里最值钱的信息，不能被丢掉
    let firstVerifyError: string | null = null

    let finalStopReason = 'stop'

    // 回合内不变的系统提示只拼一次：保持跨步、跨轮字节稳定，是 Prompt Cache 命中的前缀基础。
    // 动态内容（任务契约/模式指令/diff/记忆）一律下沉到运行时消息块，绝不进 system。
    const baseSystem = conversation.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT
    const customInstructions = getSetting<string>('agent.instructions', '').trim()
    const effort = getSetting<string>('agent.effort', 'high')
    // 真旋钮：档位按模型家族映射成 API 参数与输出上限，不再只改一句话。
    let resolvedEffort = resolveEffort(resolved.model, effort)
    let system = baseSystem
    if (customInstructions) system += `\n\n用户通用指导偏好：\n${customInstructions}`
    if (resolvedEffort.hint) system += resolvedEffort.hint
    if (conversation.workingDir) {
      system += `\n\n当前项目目录：${conversation.workingDir}。相对路径基于它解析，命令默认在它下执行。`
    }

    const plugins = getSetting<string[]>('agent.plugins', [
      'feature-dev',
      'commit-commands',
      'ralph-loop',
      'security-guidance'
    ])
    const pluginDirectives: string[] = []
    if (plugins.includes('feature-dev')) pluginDirectives.push('复杂改造先查结构、给规划再改。')
    if (plugins.includes('commit-commands')) pluginDirectives.push('用户要提交时先 git status/diff 再写语义化信息。')
    if (plugins.includes('ralph-loop')) pluginDirectives.push('改完代码有测试就跑，报错读栈自愈。')
    if (plugins.includes('security-guidance')) pluginDirectives.push('注意密钥/SQL注入/命令拼接风险。')
    if (plugins.includes('github')) pluginDirectives.push('GitHub 操作优先用本机 gh。')
    if (plugins.includes('figma')) pluginDirectives.push('解析 Figma 设计稿标注、提取色值与尺寸规范，严格还原 UI 布局。')
    if (plugins.includes('supabase')) pluginDirectives.push('Supabase 数据库迁移、Row Level Security (RLS) 与 Edge Functions 规范。')
    if (plugins.includes('vercel')) pluginDirectives.push('遵循 Vercel 部署规范与 Serverless 边缘函数最佳实践。')

    const triggerText = textOf(userMessage.blocks)
    const intent = classifyIntent(triggerText)
    // resolveAgentMode 保证返回具体模式（auto 已在此展开），这里的收窄只是类型表达。
    const agentMode = (
      options?.effectiveMode && options.effectiveMode !== 'auto'
        ? options.effectiveMode
        : resolveAgentMode(
            conversation.mode,
            {
              wishEnabled: getSetting<boolean>('agent.wish.enabled', true),
              autoApproveWorkspace: getSetting<boolean>('agent.wish.autoApproveWorkspace', true),
              defaultMode: getSetting<string>('agent.mode', 'auto')
            },
            intent
          )
    ) as Exclude<AgentMode, 'auto'>

    // 用户确认过的长期背景：只在开关打开时注入，且限条数/字数，避免污染上下文。
    const globalInstructions = getSetting<string>('cowork.globalInstructions', '').trim()
    if (globalInstructions) {
      system += `\n\n【全局协作约定】\n${globalInstructions.slice(0, 4000)}`
    }
    // 动态记忆不再拼进 system：见下方 memoryNote（保住 Prompt Cache 恒定前缀）。
    const memoryNoteMemories: string[] = []
    if (getSetting<boolean>('cowork.useMemory', false)) {
      const memories = getSetting<{ title?: unknown; desc?: unknown }[]>('cowork.memories', [])
      for (const item of memories.slice(0, 8)) {
        const title = typeof item.title === 'string' ? item.title.trim() : ''
        const desc = typeof item.desc === 'string' ? item.desc.trim() : ''
        if (title && desc) memoryNoteMemories.push(`${title}：${desc.slice(0, 300)}`)
      }
    }

    // 本轮运行时上下文：随触发词/模式变化的动态内容全部收敛到这里，
    // 最终拼到当前 user 消息块里，不进 system——system 跨步、跨轮保持字节稳定。
    const runtimeSections: string[] = []
    const failedToolsInTurn = new Set<string>()
    const brainAdvice = adviseFromBrain(triggerText)
    if (brainAdvice) {
      runtimeSections.push(`【历史踩坑与经验提醒】\n${brainAdvice}`)
    }

    // 许愿闭环：把当前分支的真实 diff 作为“改动证据”注入，避免模型只凭记忆总结。
    if (
      agentMode === 'wish' &&
      conversation.workingDir &&
      getSetting<boolean>('agent.wish.enabled', true)
    ) {
      const diff = await hooks.git(['diff', '--stat'], conversation.workingDir)
      if (diff) {
        runtimeSections.push(`【当前工作区改动】\n${diff.slice(0, 6000)}`)
      }
    }
    if (agentMode === 'builder') {
      runtimeSections.push('【建造者】直接动手：改代码必须调工具落盘、一次一个文件；优先 patch_file；写完有测试就自验。独立子任务（分模块侦察、独立文件改造）可 spawn_subagent 并行派，最后由你汇总结论。长耗时且可独立推进的任务改用 task_create 异步派后台分身（不阻塞聊天），之后用 task_status 查结果、task_send 追加指令。')
    } else if (agentMode === 'chat') {
      runtimeSections.push('【问答】给结论和核心片段即可，不要为了显得勤快而改文件。')
    } else if (agentMode === 'wish' && getSetting<boolean>('agent.wish.enabled', true)) {
      const acceptance = getSetting<string>('agent.wish.acceptance', '').trim()
      const verifyCommand = getSetting<string>('agent.wish.verifyCommand', '').trim()
      const wishAllowMcp = getSetting<boolean>('agent.wish.allowMcp', true)
      runtimeSections.push(
        [
          '【许愿模式】你是自动交付者，不是咨询顾问。',
          '工作区内读写与命令无需等待用户确认；你必须自己规划、修改、运行验证、读取报错、修复并重跑，直到满足验收。',
          '不得声称“应该可以”或把验证留给用户。没有真实验证证据就不能宣布完成。',
          acceptance ? `默认验收标准：${acceptance}` : '',
          verifyCommand ? `默认验收命令：${verifyCommand}` : '',
          wishAllowMcp
            ? '外部 MCP 工具（mcp__服务__工具）可用：浏览器自动化、抓网页、检索文档、记忆库等；它们已按服务放行，直接调用即可，不要因为“不是本地工具”而放弃。'
            : '外部 MCP 工具已关闭：只能用工作区内的本地读写、补丁与命令工具。',
          '最终必须输出：改动摘要、实际执行的验证命令与结果、剩余风险、回滚方式。',
          '硬边界：只改当前工作区；不读取密钥库/会话数据库；删 .git、删库、清表、格式化磁盘一律停下来等人工确认。'
        ]
          .filter(Boolean)
          .join('\n')
      )
    }

    // 任务契约：把自然语言压成目标/验收/提问边界，是“少问多做”的主要抓手。
    // 寒暄/极短问答不注入，避免每句“你好”都背一段契约。
    // 下沉到运行时消息块：触发词不同则内容不同，放 system 会逐轮击穿缓存前缀。
    const substantive = triggerText.trim().length >= 8 || intent.wantsAction
    const contract = substantive
      ? buildTaskContract(triggerText, agentMode, { workingDirectory: conversation.workingDir })
      : ''
    if (contract) runtimeSections.push(contract)
    // 需求预整理：本地规则先把一句话压成目标/约束/验收/不做/缺口默认，
    // 再发给大模型，避免模型自己猜。寒暄/极短问答内部直接返回空。
    const brief = substantive
      ? buildRequirementBrief(triggerText, agentMode, { workingDirectory: conversation.workingDir })
      : ''
    if (brief) runtimeSections.push(brief)
    const taskPlaybook = substantive ? matchTaskPlaybook(triggerText, agentMode) : ''
    if (taskPlaybook) runtimeSections.push(taskPlaybook)

    // 经验库对所有模式注入：无工程绑定时也加载并注入 scope === 'global' 的高频经验
    let activeLessons: import('@shared/types').Lesson[] = []
    try {
      activeLessons = listLessons({
        projectPath: conversation.workingDir || undefined,
        limit: agentMode === 'wish' ? 12 : 6,
        // 带上本轮任务文本：按关键词相关性重排，让同主题经验优先，
        // 同时把「执行 X 成功通过验收」这类模板经验自动降权
        query: triggerText
      })
    } catch {
      activeLessons = []
    }
    // 经验库同样改为首条 user 消息里的 <memory_context> 块（system 保持恒定）。
    const memoryNoteLessons: string[] = activeLessons.map(
      (lesson) =>
        `[${lesson.scope === 'global' ? '全局' : '项目'}] ${lesson.title}｜${lesson.content.slice(0, 300)}`
    )
    if (pluginDirectives.length > 0) system += `\n已启用技能：${pluginDirectives.join(' ')}`

    /**
     * 动态记忆（长期背景 + 经验库 + Wiki 索引）统一在运行时附加到首条 user 消息，
     * 不写回 DB、不进 system —— 保证 system 与工具清单在跨轮次间字节级恒定，
     * Anthropic / OpenAI 的 Prompt Cache 前缀不会被一条新经验击穿。
     */
    const memoryNote = buildMemoryNote({
      coworkMemories: memoryNoteMemories,
      lessons: memoryNoteLessons
    })

    // 外部技能包（Foxtable 这类 SKILL.md 目录）：只注入路由器索引，
    // 子技能全文由模型按需调 list_skills / read_skill 拉取，避免上下文爆炸。
    // 进程级缓存 60s：命中直接用内存，不扫盘（首字延迟主因之一）。
    try {
      const { getCachedSkillRouterPrompt, scanAllSkillPacks, buildSkillRouterPrompt } =
        await import('../skills/loader')
      const cachedRouter = getCachedSkillRouterPrompt()
      const routerPrompt =
        cachedRouter ?? buildSkillRouterPrompt(await scanAllSkillPacks())
      if (routerPrompt) {
        system += `\n\n【外部技能路由（按需加载）】\n${routerPrompt}\n用法：先看路由器命中哪个技能，再调 read_skill(skillId) 读全文；深度细节按 SKILL.md 里的 references 索引用 read_skill(skillId, doc) 再读。`
      }
    } catch {
      // 技能目录不可读不该炸轮
    }

    // 方法论注入：本轮是复查任务才给打法，平时不打扰。
    // 下沉到运行时消息块：是否注入取决于本轮触发词，放 system 会逐轮击穿缓存。
    if (matchReviewIntent(triggerText)) {
      runtimeSections.push(REVIEW_PLAYBOOK.trim())
    }

    // 会话经验提炼：把历史会话里人工核实过的真实踩坑变成命中即注入的打法。
    // 与 REVIEW_PLAYBOOK 同一机制：只注入一段。
    // 门控用 substantive（长度≥8 或要求动作）而不是"非 chat 模式"：
    // "客户说运费统计少钱了帮我查原因"这类实质任务会被 classifyIntent 判成 chat，
    // 用模式过滤会把真任务挡掉；而"这是啥"这类寒暄本身就过不了 substantive。
    //
    // 但打法注入不能共用 substantive：真实多轮排障里用户最常发的恰恰是短纠错句
    // （"还是不对""文件乱码了""没解决""编译报错了"），它们短于 8 字且不含动作词，
    // 共用门控会被全部静默丢弃，等于打法在真实运行时永远不生效。
    // 改为「命中明确踩坑词即注入」——闲聊（"这是啥""这不对"）不含任何触发词，
    // 匹配结果为空，照样不会被注入，误伤面由 pitfalls.ts 的触发词边界负责。
    const pitfallPlaybook = matchPitfallPlaybook(triggerText)
    if (pitfallPlaybook) runtimeSections.push(pitfallPlaybook)

    // 许愿任务要留出“改—跑—读错—再改”的空间；32k 预算常在长测试日志后把任务目标裁掉。
    const configuredBudget = getSetting<number>(BUDGET_KEY, DEFAULT_BUDGET_TOKENS)
    const budget =
      agentMode === 'wish' && getSetting<boolean>('agent.wish.enabled', true)
        ? Math.max(configuredBudget, 64_000)
        : configuredBudget
    // Codex 式沙箱档：只读复查时模型根本看不到写工具，比逐个审批更彻底。
    // 许愿模式本身是“自动交付”模式，不应被通用只读复查开关静默降级；
    // 用户若切到许愿模式，就明确表示要落盘和验证。
    const readOnly = agentMode !== 'wish' && getSetting<boolean>('agent.readOnly', false)
    if (readOnly) system += '\n\n【只读复查】只允许读取与搜索文件，禁止写入、修改与执行命令；输出问题清单即可，不要尝试改动。'
    // 协同 / 代码视图：只调表达与默认动作顺序，绝不改工具清单或审批范围。
    // 优先用本轮显式传入的 workMode；没有时回退到落库的 usageMode，历史消息无记录则不注入。
    const workModeDirective = buildWorkModeDirective({
      workMode: options?.workMode ?? userMessage.usageMode ?? null,
      workingDirectory: conversation.workingDir,
      readOnly,
      conversationMode: agentMode
    })
    if (workModeDirective) runtimeSections.push(workModeDirective)
    // 本轮静态运行时上下文：触发词/模式相关的动态指令全部收敛到这里，
    // 随当前 user 消息下发；system 自此冻结，跨步、跨轮字节不变。
    const staticRuntimeNote = runtimeSections.join('\n\n')
    // 许愿验收失败的用户反馈：以下一轮 user 消息注入，不进 assistant 正文（不污染持久化）。
    let pendingUserFeedback: string | null = null
    // 保险丝灵敏度：连续几次打转就停，默认 3。
    const stuckCfg = getSetting<number>('agent.stuckLimit', 3)
    const effectiveStuckLimit = typeof stuckCfg === 'number' && stuckCfg > 0 ? stuckCfg : 3
    // 步数上限：防止模型换参试错无限烧 Token，默认 50 轮请求后暂停。loopGuard 只拦"打转"，
    // 正常干活 50 步也会触发——这是成本熔断，不是行为判断。到顶复用 guardNotice 提示用户。
    // 目标驱动（agent.unlimitedSteps=true）时跳过熔断：跑到模型自己收手为止，
    // 兜底只剩 loopGuard 打转保险丝与手动停止，与 Claude Code 本体一致。
    const unlimitedSteps = getSetting<boolean>('agent.unlimitedSteps', false)
    const maxStepsCfg =
      agentMode === 'wish' && getSetting<boolean>('agent.wish.enabled', true)
        ? getSetting<number>('agent.wishMaxSteps', 120)
        : getSetting<number>('agent.maxSteps', 50)
    const effectiveMaxSteps = typeof maxStepsCfg === 'number' && maxStepsCfg > 0 ? Math.floor(maxStepsCfg) : 50
    let stepCount = 0
    // 轮内历史缓存：getPathTo 每步查 DB 是 N+1 主因。首步查一次，
    // 后续步直接在内存里追加本轮 tool_use/result，不再重复回 DB。
    let cachedPersisted: Message[] | null = null
    // 许愿长轮收紧轮内保留（3 组），普通轮 6 组：省预算且少估算
    const keepRecentToolResults = agentMode === 'wish' ? 3 : 6
    // 本轮已执行的工具序列，只用于打转检测，不回传模型。
    const toolHistory: ToolRecord[] = []
    const noteToolBatch = async (
      items: { call: { name: string; input: unknown }; result: { isError: boolean } }[]
    ): Promise<string | null> => {
      for (const item of items) {
        toolHistory.push({ sig: callSignature(item.call.name, item.call.input), isError: item.result.isError })
      }
      return await detectStuck(toolHistory, effectiveStuckLimit)
    }
    // 本轮发给模型的工具清单：本地读/写 + spawn + 已启用 MCP 服务的远端工具。
    // MCP 进程首次拉起可能慢（npx 拉包），之后常驻复用；单个服务起不来只跳过不炸轮。
    // Computer Use 工具只在设置开启时挂载（截图免审，其余键鼠操作逐次审批）。
    // MCP schemas 30s 缓存：同会话连续多步不再每次重算 JSON。
    const computerOn = getSetting<boolean>('agent.computerUse', true)
    const mcpCacheKey = `${conversation.workingDir ?? ''}::${readOnly ? 'ro' : 'rw'}`
    const nowMs = Date.now()
    let mcpSchemas: import('../providers/types').ToolSchema[] = []
    if (
      mcpSchemasCache.key === mcpCacheKey &&
      nowMs - mcpSchemasCache.at < 30_000
    ) {
      mcpSchemas = mcpSchemasCache.schemas
    } else {
      try {
        mcpSchemas = await mcpManager.toolSchemas(conversation.workingDir ?? undefined)
      } catch {
        mcpSchemas = []
      }
      mcpSchemasCache = { key: mcpCacheKey, at: nowMs, schemas: mcpSchemas }
    }
    const offeredSchemas = [
      ...toolRegistry.schemas({ readOnly }).filter((t) => computerOn || !isDesktopTool(t.name)),
      SPAWN_SUBAGENT_SCHEMA,
      ...mcpSchemas
    ]
    if (computerOn && !readOnly) {
      system +=
        '\n\n【桌面操作】两套通道并存，优先用无障碍树：' +
        '① 先用 desktop_list_apps 查进程名，desktop_snapshot 取元素的稳定 ref，再用 desktop_click_ref 按 ref 操作（不抢焦点、不受窗口位置与缩放影响，失败会明确报 STALE_REF 可安全重试）；' +
        '② 需要看颜色/布局/图表/自绘界面，或无障碍树读不到（自绘 UI、Canvas）时，用 computer_screenshot 看屏 + computer_click 按截图像素坐标点击，必要时 computer_type / computer_press_key / computer_scroll。' +
        'ref 与快照绑定，界面变化后必须重新 desktop_snapshot 再操作。每次键鼠操作都要用户确认。'
    }
    // 进度通知：子任务起止落到父消息文本里，当下即可见。
    const onNotify = (text: string): void => {
      appendBlock(blocks, { type: 'text', text: `\n\n${text}` })
      emit({
        type: 'text_delta',
        runId,
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        text: `\n\n${text}`
      })
    }

    // 工具 schema 常年 8000-15000 tokens，不计入预算等于预算虚高：这里一次估值（续写复用）
    const toolSchemaTokens = estimateTokens(JSON.stringify(offeredSchemas))
    const toolResultMaxCharsRaw = getSetting<number>('agent.toolResultMaxChars', 4000)
    const effectiveToolResultMaxChars =
      typeof toolResultMaxCharsRaw === 'number' && toolResultMaxCharsRaw > 0 ? toolResultMaxCharsRaw : 4000

    try {
      // 主循环：跑到模型不再调工具为止。防打转靠 loopGuard 行为保险丝，
      // 防无限烧 Token 靠 maxSteps 成本熔断。想停随时点「停止」。
      for (;;) {
        if (controller.signal.aborted) {
          status = 'aborted'
          break
        }
        // 成本熔断：超过 maxSteps 轮请求即暂停，提示用户回复"继续"接力。
        // unlimitedSteps 打开时跳过（目标驱动，只靠打转保险丝 + 手动停止）。
        if (!unlimitedSteps && stepCount >= effectiveMaxSteps) {
          const guardNotice = `\n\n_（已达到单轮步数上限（${effectiveMaxSteps} 步），先停下来请人看一眼，不要继续烧 Token。排除问题后回复「继续」。）_`
          appendBlock(blocks, { type: 'text', text: guardNotice })
          emit({
            type: 'text_delta',
            runId,
            conversationId: conversation.id,
            messageId: assistantMessage.id,
            text: guardNotice
          })
          break
        }
        stepCount++

        if (!cachedPersisted) cachedPersisted = repo.getPathTo(userMessage.id)
        const persisted = cachedPersisted
        // 工具 schema 常年 8000-15000 tokens，不计入预算等于预算虚高：这里复用 try 外一次估值
        // 本轮内存消息计入预算与裁剪：超长 tool_result 不走预算会直接打爆上下文
        const inMemory: Message[] = [{ ...assistantMessage, blocks: [...blocks], role: 'assistant' }]
        // 轮间摘要（可选）：被裁掉的历史先换成语义摘要，避免模型直接“失忆”。
        // 摘要由当前模型异步生成，并缓存在 conversations.summary_json。
        const summarizeEnabled = getSetting<boolean>('agent.context.summarize', false)
        let cachedSummary: repo.ConversationSummary | null = null
        if (summarizeEnabled) {
          cachedSummary = repo.getConversationSummary(conversation.id)
        }
        const buildStepContext = (summaryText?: string): ReturnType<typeof buildContext> =>
          buildContext(persisted, {
            system,
            budgetTokens: budget,
            extraTokens: toolSchemaTokens,
            toolResultMaxChars: effectiveToolResultMaxChars,
            keepRecentToolResults,
            inMemory,
            summary: summaryText
          })
        // 单次构建即带摘要参数：只有摘要被（重新）生成时才重建，避免每步调两次 buildContext
        let context = buildStepContext(cachedSummary?.text)
        if (summarizeEnabled && context.omittedMessages?.length && context.omittedMessages.length > 0) {
          const lastOmitted = context.omittedMessages[context.omittedMessages.length - 1]
          if (!cachedSummary || cachedSummary.coveredMessageId !== lastOmitted.id) {
            const transcript = buildSummaryTranscript(context.omittedMessages)
            if (transcript.trim()) {
              const text = await hooks.summarizeHistory(
                transcript,
                resolved.providerId,
                controller.signal
              )
              if (text) {
                cachedSummary = {
                  coveredMessageId: lastOmitted.id,
                  text,
                  updatedAt: Date.now()
                }
                repo.setConversationSummary(conversation.id, cachedSummary)
                context = buildStepContext(text)
              }
            }
          }
        }
        // 裁剪完成后才读图片：被裁掉的历史轮次里的图永远不进内存
        await hydrateContextImages(context)
        // 中途指导：用户在排队消息上点"指导当前轮"，下一轮请求即带上，不等前面的跑完。
        // carrySteering 承接"上一轮本已准备收尾、但收尾前又收到指导"而续跑的补丁：
        // 那批指导在收尾分支已从 hooks 取走，必须在这里带回来，否则就丢了。
        const freshSteering = [...carrySteering, ...hooks.takeSteeringNotes(conversation.id)]
        carrySteering = []
        for (const note of freshSteering) {
          const trimmed = note.trim()
          if (trimmed && !appliedSteering.includes(trimmed)) appliedSteering.push(trimmed)
        }
        // system 已冻结：裁剪提示下沉到运行时上下文，中途指导独立放到消息末尾以保持高优先级与跨步持久化
        const stepNotices: string[] = []
        if (context.omittedTurns > 0) {
          stepNotices.push(`（最早 ${context.omittedTurns} 轮历史已省略，如需请向用户确认。）`)
        }
        const runtimeStepNote = [staticRuntimeNote, ...stepNotices].filter(Boolean).join('\n\n')

        // 持久化路径 + 本轮执行结果：inMemory 已作为参数纳入 buildContext，
        // context.messages 是裁剪且截断后的完整本轮消息——此处绝不能再拼一份
        // toLLMMessages(inMemory)，否则相同 tool_use_id 重复发送（供应商直接 400），
        // 且第二份是绕过截断的原文。
        let messages: LLMMessage[] = attachMemoryNote(
          [...context.messages],
          memoryNote
        )
        messages = attachRuntimeNote(messages, runtimeStepNote)
        // 许愿验收失败的反馈以 user 角色注入下一轮（见 catch 分支），不污染 assistant 正文
        if (pendingUserFeedback) {
          messages = [...messages, { role: 'user', blocks: [{ type: 'text', text: pendingUserFeedback }] }]
          pendingUserFeedback = null
        }
        // 中途指导始终挂在消息最末尾（跳出 <runtime_context>），并在本轮所有后续步骤中持续生效
        messages = appendSteeringDirective(messages, appliedSteering)

        const toolUses: { id: string; name: string; input: unknown }[] = []

        let stopReason = 'stop'
        const firstByteTimeoutRaw = getSetting<number | undefined>('providers.firstByteTimeoutMs', undefined)
        // 按模型分档：显式配置优先；未配置时推理模型 180s、普通 60s。
        // 放本地而非网关导出，避免旧单测 mock 缺新导出直接炸轮。
        // 白名单见 isReasoningModelForTimeout，漏模型加设置 providers.reasoningPatterns（正则数组）。
        const firstByteTimeoutMs =
          typeof firstByteTimeoutRaw === 'number' && Number.isFinite(firstByteTimeoutRaw)
            ? resolveFirstByteTimeoutMs(firstByteTimeoutRaw)
            : isReasoningModelForTimeout(resolved.model)
              ? 180_000
              : 60_000
        // Anthropic 提示词缓存默认开启；兼容网关不支持时可在设置里关掉
        const promptCache = getSetting<boolean>('provider.anthropic.promptCache', true)
        const streamProcessor = createStreamChunkProcessor(
          emit,
          runId,
          conversation.id,
          assistantMessage.id,
          blocks
        )
        /**
         * 一次流式请求。抽成函数是为了难度路由的保底：路由到弱模型后若首字节即失败
         * （该模型不支持工具调用、模型名 400、鉴权差异等），要能用主模型原地重跑，
         * 而不是让"自动换模型"把整轮对话打死。显式指定供应商时网关不降级，故这里自己兜。
         */
        const runStream = async (providerId: string, model: string): Promise<void> => {
          const stepEffort = resolveEffort(model, effort)
          resolvedEffort = stepEffort
          for await (const chunk of streamWithFallback(
            {
              model,
              system,
              messages,
              tools: offeredSchemas,
              maxTokens: stepEffort.maxTokens,
              reasoningEffort: stepEffort.reasoningEffort,
              promptCache,
              priority: options?.priority ?? 'chat',
              preemptible: options?.preemptible ?? false
            },
            controller.signal,
            providerId,
            { firstByteTimeoutMs }
          )) {
            if (chunk.type === 'text') {
              streamProcessor.handleTextChunk(chunk.text)
            } else if (chunk.type === 'reasoning') {
              streamProcessor.handleReasoningChunk(chunk.text)
            } else if (chunk.type === 'tool_use') {
              toolUses.push({ id: chunk.id, name: chunk.name, input: chunk.input })
            } else if (chunk.type === 'stop') {
              stopReason = chunk.reason
            } else if (chunk.type === 'provider_switch') {
              servedProviderId = chunk.providerId
              servedModel = chunk.model
              emit({
                type: 'provider_switched',
                runId,
                conversationId: conversation.id,
                fromProviderName: chunk.fromProviderName,
                providerName: chunk.providerName,
                model: chunk.model,
                reason: chunk.reason
              })
            } else if (chunk.type === 'retry_status') {
              emit({
                type: 'retry_status',
                runId,
                conversationId: conversation.id,
                providerName: chunk.providerName,
                attempt: chunk.attempt,
                maxAttempts: chunk.maxAttempts,
                waitMs: chunk.waitMs,
                reason: chunk.reason
              })
            } else if (chunk.type === 'usage') {
              lastUsage = chunk.usage
              // 上游只回输出不回输入时，累计输入会恒为 0，UI 上表现为
              // 「累计输入 0 / 累计输出 N」的自相矛盾。这里留痕，便于定位是
              // 网关不返回 prompt_tokens，而不是本地统计算错。
              if (chunk.usage.promptTokens === 0 && chunk.usage.completionTokens > 0) {
                log.warn(
                  `[usage] ${servedProviderId}/${servedModel} 未返回 prompt_tokens（输出 ${chunk.usage.completionTokens}），输入侧统计会失真`
                )
              }
              turnPromptTokens += chunk.usage.promptTokens
              turnCompletionTokens += chunk.usage.completionTokens
              turnCacheReadTokens += chunk.usage.cacheReadTokens ?? 0
              turnCacheWriteTokens += chunk.usage.cacheWriteTokens ?? 0
              requestCount++
              // 渲染端靠这个事件实时刷新 token 用量；只落库不发事件，UI 上的用量就永远是空的
              emit({
                type: 'usage',
                runId,
                conversationId: conversation.id,
                messageId: assistantMessage.id,
                usage: chunk.usage
              })
            }
          }
        }

        try {
          await runStream(resolved.providerId, resolved.model)
        } catch (streamErr) {
          // 只对"路由换过模型 + 一步都没跑成 + 一个字都没产出"的情况回落。
          // 已经产出内容（或已经跑过多步）时重跑会重复输出、重复调工具，宁可如实报错。
          const producedNothing =
            stepCount === 1 &&
            toolUses.length === 0 &&
            !blocks.some((b) => (b.type === 'text' || b.type === 'reasoning') && b.text.trim().length > 0)
          const sameAsMain =
            resolved.providerId === mainTarget.providerId && resolved.model === mainTarget.model
          if (controller.signal.aborted || !route.routed || sameAsMain || !producedNothing) {
            throw streamErr
          }
          log.warn(
            `[agent] 难度路由到 ${resolved.providerName}/${resolved.model} 首次请求失败，回落主模型 ${mainTarget.providerName}/${mainTarget.model}`,
            streamErr
          )
          const fallbackNote = `\n\n_（${route.tier === 'simple' ? '简单' : route.tier === 'complex' ? '复杂' : '标准'}任务原已切到 ${resolved.model}，该模型首次请求失败，已回落主模型 ${mainTarget.model} 重跑。）_\n\n`
          appendBlock(blocks, { type: 'text', text: fallbackNote })
          emit({
            type: 'text_delta',
            runId,
            conversationId: conversation.id,
            messageId: assistantMessage.id,
            text: fallbackNote
          })
          resolved = mainTarget
          servedProviderId = mainTarget.providerId
          servedModel = mainTarget.model
          await runStream(mainTarget.providerId, mainTarget.model)
        }
        streamProcessor.flush()

        finalStopReason = stopReason

        for (const call of toolUses) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
          emit({
            type: 'tool_use',
            runId,
            conversationId: conversation.id,
            messageId: assistantMessage.id,
            toolUseId: call.id,
            name: call.name,
            input: call.input
          })
        }

        if (toolUses.length === 0) {
          const autoVerify = getSetting<boolean>('agent.wish.autoVerify', true)
          const maxRetries = getSetting<number>('agent.wish.verifyRetries', 3)
          if (
            agentMode === 'wish' &&
            autoVerify &&
            conversation.workingDir &&
            // 额度没用完，或上一轮刚做完最后一次修复（wishFixPending）都必须验收：
            // 后者是差一修复的核心——最后一次修复同样要跑完收尾验收才算闭环。
            (wishRetryCount < maxRetries || wishFixPending) &&
            !wishVerified
          ) {
            const verifyCmd = await findWishVerifyCommand(conversation.workingDir, triggerText)
            if (verifyCmd) {
              // Ticket 3：执行前先过硬红线与命令安全审计（triggerText 不可信，
              // 匹配出的 verifyCmd 必须当命令重新审计；命中即拒绝执行并如实回告）
              const hardVerdict = auditHardLines(verifyCmd)
              const secVerdict = auditCommandSecurity(verifyCmd)
              if (hardVerdict || secVerdict.isDangerous) {
                const reason = hardVerdict?.reason ?? secVerdict.reason ?? '命中安全审计'
                const auditNote = `\n\n_（验收命令 \`${verifyCmd}\` 未通过安全审计（${reason}），已拒绝自动执行。）_`
                appendBlock(blocks, { type: 'text', text: auditNote })
                emit({ type: 'text_delta', runId, conversationId: conversation.id, messageId: assistantMessage.id, text: auditNote })
                wishRetryCount = maxRetries // 不再重试：审计拒绝不是测试失败
                break
              }
              const { exec } = await import('node:child_process')
              const { promisify } = await import('node:util')
              const execAsync = promisify(exec)
              const customShell = getSetting<string>('code.defaultShell', '').trim()
              const shell = customShell || (process.platform === 'win32' ? 'powershell.exe' : '/bin/sh')
              try {
                await execAsync(verifyCmd, {
                  cwd: conversation.workingDir,
                  timeout: 45000,
                  maxBuffer: 10 * 1024 * 1024,
                  shell,
                  // 中断透传：用户点停止时验收命令一并被杀，不再不可取消
                  signal: controller.signal
                })
                wishVerified = true
                wishFixPending = false
                if (getSetting<boolean>('agent.wish.evolve', true)) {
                  // 只认"真的写进去了"的工具调用：write_file / patch_file / multi_patch_file。
                  // create_file 不是本仓库工具，已移除；run_command 改文件无法可靠识别路径，不猜。
                  //
                  // 仅过滤 tool_use 不够：模型发起了 patch_file 但补丁没命中、或审批被拒，
                  // 也会留下一条 tool_use。必须用 toolUseId 对照 tool_result.isError，
                  // 只统计真正写入成功的路径，否则经验库里会记上根本没改过的文件。
                  const failedToolUseIds = new Set(
                    blocks
                      .filter(
                        (b): b is Extract<ContentBlock, { type: 'tool_result' }> =>
                          b.type === 'tool_result' && b.isError === true
                      )
                      .map((b) => b.toolUseId)
                  )
                  const modifiedFiles = Array.from(
                    new Set(
                      blocks
                        .filter(
                          (b): b is Extract<ContentBlock, { type: 'tool_use' }> =>
                            b.type === 'tool_use' &&
                            (b.name === 'write_file' || b.name === 'patch_file' || b.name === 'multi_patch_file') &&
                            // 写入失败（补丁未命中/审批被拒/参数非法）的不算改动
                            !failedToolUseIds.has(b.id)
                        )
                        .map((b) => (b.input as any)?.path || (b.input as any)?.TargetFile || (b.input as any)?.file)
                        .filter((p): p is string => typeof p === 'string' && p.length > 0)
                    )
                  )
                  // 决策逻辑抽到纯函数，便于真测试；这里只负责落库。
                  const draft = deriveLesson({
                    triggerText,
                    verifyCmd,
                    retryCount: wishRetryCount,
                    modifiedFiles,
                    firstErrorOutput: firstVerifyError
                  })
                  if (draft) {
                    const existing = lessonForTask(conversation.id)
                    upsertLesson({
                      id: existing?.id,
                      title: draft.title,
                      content: draft.content,
                      projectPath: conversation.workingDir,
                      scope: 'project',
                      sourceTaskId: conversation.id,
                      confidence: draft.confidence
                    })
                  }
                }
                break
              } catch (testErr: any) {
                // 用户主动停止：直接退出自愈重试，不误触发修复迭代
                if (controller.signal.aborted) break
                const errOutput = (testErr.stderr || testErr.stdout || testErr.message || String(testErr)).slice(0, 4000)
                // 只留首轮：第一次失败的报错才是"最原始的坑"，后续重试的报错已被模型改动污染
                if (firstVerifyError === null) firstVerifyError = errOutput
                // 这一次验收失败意味着上一轮的修复没成功；先清标记，避免它反复触发验收
                wishFixPending = false
                if (wishRetryCount >= maxRetries) {
                  // 额度用尽：最后一轮修复已经验收过且仍失败，如实收尾，不再循环。
                  //
                  // 必须 appendBlock 落库，不能只 emit：只推流的话，用户切会话或刷新后
                  // 这条提示就消失了，消息末尾只剩模型那句"再修一次"，容易被误读成修通了。
                  //
                  // 旧回归用例断言的是"user 角色的报错反馈原文不得漏进助手正文"，
                  // 并不禁止持久化状态提示；因此这里刻意不复用 fixFeedback 的标题
                  // 「自动验收未通过」，改用「自愈额度已用尽」把状态与报错反馈区分开。
                  wishVerifyExhausted = true
                  const exhaustedNote = `\n\n_（自愈额度已用尽（${maxRetries} 次）：最后一次验收仍未通过，请人工确认后处理。）_`
                  appendBlock(blocks, { type: 'text', text: exhaustedNote })
                  emit({
                    type: 'text_delta',
                    runId,
                    conversationId: conversation.id,
                    messageId: assistantMessage.id,
                    text: exhaustedNote
                  })
                  break
                }
                wishRetryCount++
                const fixFeedback = `【许愿模式自动验收未通过（第 ${wishRetryCount}/${maxRetries} 次）】\n执行验收命令 \`${verifyCmd}\` 失败，错误输出：\n\`\`\`\n${errOutput}\n\`\`\`\n请仔细分析报错并调用工具修复，直至验收通过。`
                appendBlock(blocks, {
                  type: 'text',
                  text: `\n\n_（自动执行验收命令 \`${verifyCmd}\` 失败，正在进行第 ${wishRetryCount}/${maxRetries} 次自愈重试...）_`
                })
                emit({
                  type: 'text_delta',
                  runId,
                  conversationId: conversation.id,
                  messageId: assistantMessage.id,
                  text: `\n\n_（自动执行验收命令 \`${verifyCmd}\` 失败，正在进行第 ${wishRetryCount}/${maxRetries} 次自愈重试...）_`
                })
                // 标记"已注入修复、待验收"：即使这一轮把额度用满，
                // 下一轮也必须回到验收分支跑完收尾验收（差一修复）
                wishFixPending = true
                // 失败反馈以 user 角色注入下一轮：不进 assistant 正文，不污染最终持久化
                pendingUserFeedback = fixFeedback
                continue
              }
            }
          }
          // 收尾前兜住"迟到指导"：steering 是本次请求已经带上的一批，
          // 但用户完全可能在模型流式生成期间才点"指导当前任务"——那批只进了 hooks 的暂存区，
          // 本次请求已经发出去、不可能再带上。若此时直接 break，本轮就此结束，
          // 用户看到的是"点了指导，任务毫无变化"。
          // 所以收尾前再取一次：真有新到的指导就不收尾，再跑一步把它送进模型。
          if (!controller.signal.aborted && steerResumeCount < MAX_STEER_RESUMES) {
            const lateSteering = hooks.takeSteeringNotes(conversation.id)
            if (lateSteering.length > 0) {
              steerResumeCount++
              carrySteering = lateSteering
              const steerNotice = `\n\n_（收到中途指导，按你的新要求继续处理。）_`
              appendBlock(blocks, { type: 'text', text: steerNotice })
              emit({
                type: 'text_delta',
                runId,
                conversationId: conversation.id,
                messageId: assistantMessage.id,
                text: steerNotice
              })
              continue
            }
          }
          break
        }

        const configuredConcurrency = getSetting<number>('agent.toolConcurrency', 8)
        const invokeOne = (call: { id: string; name: string; input: unknown }): Promise<{
          call: { id: string; name: string; input: unknown }
          result: ToolOutcome
        }> => {
          return hooks.invokeTool(
            runId,
            assistantMessage.id,
            call,
            conversation.id,
            conversation.workingDir,
            emit,
            controller,
            onNotify,
            (promptTokens, completionTokens, requests) => {
              turnPromptTokens += promptTokens
              turnCompletionTokens += completionTokens
              requestCount += requests
            }
          ).then((result) => ({ call, result }))
        }

        type Settled = { call: { id: string; name: string; input: unknown }; result: ToolOutcome }
        // 只读工具与独立子智能体（spawn_subagent）先并发跑，写工具与命令随后串行；结果始终按原 tool_use 顺序回填。
        const canRunToolConcurrently = (call: { name: string }): boolean => {
          if (call.name === SPAWN_TOOL_NAME) return true
          const tool = toolRegistry.get(call.name)
          return isReadOnlyToolName(call.name) && !!tool && !tool.requiresApproval
        }
        const outcomes = await runToolBatch(toolUses, {
          concurrency: normalizeToolConcurrency(configuredConcurrency),
          canRunConcurrently: canRunToolConcurrently,
          invoke: async (call) => (await invokeOne(call)).result
        })
        const settled: Settled[] = toolUses.map((call, index) => ({
          call,
          result: outcomes[index]
        }))

        for (const { call, result } of settled) {
          if (result.isError) {
            failedToolsInTurn.add(call.name)
            recordToBrain(triggerText, call.name, true, String(result.content ?? '').slice(0, 400))
          } else if (failedToolsInTurn.delete(call.name)) {
            recordToBrain(triggerText, call.name, false, `${call.name} 调整后执行成功`)
          }
          // 工具结果截图落盘后只保留相对路径，避免把数 MB base64 写进 SQLite 与渲染进程内存。
          const storedImage = result.image
            ? await saveDataUrlImage(conversation.id, result.image)
            : undefined
          blocks.push({
            type: 'tool_result',
            toolUseId: call.id,
            content: result.content,
            isError: result.isError,
            ...(storedImage ? { image: storedImage } : {})
          })
          emit({
            type: 'tool_result',
            runId,
            conversationId: conversation.id,
            messageId: assistantMessage.id,
            toolUseId: call.id,
            content: result.content,
            isError: result.isError,
            ...(storedImage ? { image: storedImage } : {})
          })
        }

        // 保险丝：打转就地暂停，不再浪费后面的步数。
        const stuckReason = await noteToolBatch(settled)
        if (stuckReason) {
          const guardNotice = `\n\n_（${stuckReason}本轮已暂停，排除问题后回复「继续」。）_`
          appendBlock(blocks, { type: 'text', text: guardNotice })
          emit({
            type: 'text_delta',
            runId,
            conversationId: conversation.id,
            messageId: assistantMessage.id,
            text: guardNotice
          })
          repo.updateMessage(assistantMessage.id, {
            blocks: [...blocks],
            usage: hooks.composeUsage(lastUsage, turnPromptTokens, turnCompletionTokens, requestCount, stopReason, turnCacheReadTokens, turnCacheWriteTokens)
          })
          break
        }

        // 阶段性落库，进程意外退出时仍能看到已完成的部分
        repo.updateMessage(assistantMessage.id, {
          blocks: [...blocks],
          usage: hooks.composeUsage(lastUsage, turnPromptTokens, turnCompletionTokens, requestCount, stopReason, turnCacheReadTokens, turnCacheWriteTokens)
        })
      }

      // 思考耗尽预算：先自动续一次（跳过思考直接要正文），实在要不到才提示手动继续。
      // 否则下一轮会把同样的历史重想一遍，再次撞上 8192 上限。
      const hasText = blocks.some((b) => b.type === 'text' && b.text.trim().length > 0)
      const hasReasoning = blocks.some((b) => b.type === 'reasoning' && b.text.trim().length > 0)
      let truncatedByThinking =
        (finalStopReason === 'length' || finalStopReason === 'max_tokens') &&
        !hasText &&
        hasReasoning
      if (truncatedByThinking && !controller.signal.aborted) {
        for (let attempt = 0; attempt < 2 && truncatedByThinking; attempt++) {
          const persistedNow = cachedPersisted ?? repo.getPathTo(userMessage.id)
          const inMemoryNow: Message[] = [{ ...assistantMessage, blocks: [...blocks], role: 'assistant' }]
          const contextNow = buildContext(persistedNow, {
            system,
            budgetTokens: budget,
            extraTokens: toolSchemaTokens,
            toolResultMaxChars: effectiveToolResultMaxChars,
            keepRecentToolResults,
            inMemory: inMemoryNow
          })
          await hydrateContextImages(contextNow)
          // contextNow.messages 已含裁剪截断后的 inMemoryNow，禁止再拼第二份
          //（同主循环：重复 tool_use_id 会 400，且绕过截断）。
          for (const note of hooks.takeSteeringNotes(conversation.id)) {
            const trimmed = note.trim()
            if (trimmed && !appliedSteering.includes(trimmed)) appliedSteering.push(trimmed)
          }
          const contMessages: LLMMessage[] = appendSteeringDirective(
            attachRuntimeNote(
              attachMemoryNote([...contextNow.messages], memoryNote),
              staticRuntimeNote
            ),
            appliedSteering
          )
          const continued: { id: string; name: string; input: unknown }[] = []
          let contStop = 'stop'
          // 续写沿用实际服务模型的档位映射，避免降级后用错上限。
          const contEffort = resolveEffort(servedModel, effort)
          const contPromptCache = getSetting<boolean>('provider.anthropic.promptCache', true)
          const contStreamProcessor = createStreamChunkProcessor(
            emit,
            runId,
            conversation.id,
            assistantMessage.id,
            blocks
          )
          for await (const chunk of streamWithFallback(
            {
              model: servedModel,
              system: system + SKIP_THINKING_SUFFIX,
              messages: contMessages,
              tools: offeredSchemas,
              maxTokens: contEffort.maxTokens,
              reasoningEffort: contEffort.reasoningEffort,
              promptCache: contPromptCache,
              priority: options?.priority ?? 'chat',
              preemptible: options?.preemptible ?? false
            },
            controller.signal,
            servedProviderId
          )) {
            if (chunk.type === 'text') {
              contStreamProcessor.handleTextChunk(chunk.text)
            } else if (chunk.type === 'reasoning') {
              contStreamProcessor.handleReasoningChunk(chunk.text)
            } else if (chunk.type === 'tool_use') {
              continued.push({ id: chunk.id, name: chunk.name, input: chunk.input })
            } else if (chunk.type === 'stop') {
              contStop = chunk.reason
            } else if (chunk.type === 'usage') {
              lastUsage = chunk.usage
              turnPromptTokens += chunk.usage.promptTokens
              turnCompletionTokens += chunk.usage.completionTokens
              turnCacheReadTokens += chunk.usage.cacheReadTokens ?? 0
              turnCacheWriteTokens += chunk.usage.cacheWriteTokens ?? 0
              requestCount++
              emit({ type: 'usage', runId, conversationId: conversation.id, messageId: assistantMessage.id, usage: chunk.usage })
            }
          }
          contStreamProcessor.flush()
          for (const call of continued) {
            blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
            emit({ type: 'tool_use', runId, conversationId: conversation.id, messageId: assistantMessage.id, toolUseId: call.id, name: call.name, input: call.input })
          }
          const contConcurrency = normalizeToolConcurrency(getSetting<number>('agent.toolConcurrency', 8))
          const contOutcomes = await runToolBatch(continued, {
            concurrency: contConcurrency,
            canRunConcurrently: (call) => {
              if (call.name === SPAWN_TOOL_NAME) return true
              const tool = toolRegistry.get(call.name)
              return isReadOnlyToolName(call.name) && !!tool && !tool.requiresApproval
            },
            invoke: (call) =>
              hooks.invokeTool(runId, assistantMessage.id, call, conversation.id, conversation.workingDir, emit, controller, onNotify,
                (promptTokens, completionTokens, requests) => {
                  turnPromptTokens += promptTokens
                  turnCompletionTokens += completionTokens
                  requestCount += requests
                })
          })
          const contPairs: { call: { id: string; name: string; input: unknown }; result: ToolOutcome }[] = []
          for (let i = 0; i < continued.length; i++) {
            const call = continued[i]
            const result = contOutcomes[i]
            const storedImage = result.image
              ? await saveDataUrlImage(conversation.id, result.image)
              : undefined
            blocks.push({ type: 'tool_result', toolUseId: call.id, content: result.content, isError: result.isError, ...(storedImage ? { image: storedImage } : {}) })
            emit({ type: 'tool_result', runId, conversationId: conversation.id, messageId: assistantMessage.id, toolUseId: call.id, content: result.content, isError: result.isError, ...(storedImage ? { image: storedImage } : {}) })
            contPairs.push({ call, result })
          }
          const contStuck = await noteToolBatch(contPairs)
          if (contStuck) {
            const guardNotice = `\n\n_（${contStuck}本轮已暂停，排除问题后回复「继续」。）_`
            appendBlock(blocks, { type: 'text', text: guardNotice })
            emit({ type: 'text_delta', runId, conversationId: conversation.id, messageId: assistantMessage.id, text: guardNotice })
            finalStopReason = contStop
            repo.updateMessage(assistantMessage.id, {
              blocks: [...blocks],
              usage: hooks.composeUsage(lastUsage, turnPromptTokens, turnCompletionTokens, requestCount, contStop, turnCacheReadTokens, turnCacheWriteTokens)
            })
            break
          }
          finalStopReason = contStop
          const gotText = blocks.some((b) => b.type === 'text' && b.text.trim().length > 0)
          // P0 修复：只要本轮续写执行了工具就必须回传，哪怕同时输出了前导正文；
          // 否则工具结果躺在 blocks 里从未回传给模型（attempt 上限保底不死循环）。
          truncatedByThinking =
            ((contStop === 'length' || contStop === 'max_tokens') && !gotText) || continued.length > 0
          repo.updateMessage(assistantMessage.id, {
            blocks: [...blocks],
            usage: hooks.composeUsage(lastUsage, turnPromptTokens, turnCompletionTokens, requestCount, contStop, turnCacheReadTokens, turnCacheWriteTokens)
          })
        }
      }
      const stillTruncated =
        (finalStopReason === 'length' || finalStopReason === 'max_tokens') &&
        !blocks.some((b) => b.type === 'text' && b.text.trim().length > 0) &&
        blocks.some((b) => b.type === 'reasoning' && b.text.trim().length > 0)
      if (stillTruncated) {
        const truncationNotice =
          `\n\n⚠️ **【智能截断保护】** 大模型的思考推导过程耗尽了单次最大 Token 预算（${resolvedEffort.maxTokens} tokens），在输出正式正文前被中断。\n\n💡 **已为您就绪断点续写机制**：请点击下方「⚡ 智能继续生成」或发送「继续」，大模型将跳过思考直接无缝吐出剩余正文与代码。`
        appendBlock(blocks, { type: 'text', text: truncationNotice })
        emit({
          type: 'text_delta',
          runId,
          conversationId: conversation.id,
          messageId: assistantMessage.id,
          text: truncationNotice
        })
      }

      if (blocks.length === 0) {
        appendBlock(blocks, {
          type: 'text',
          text: '（模型返回了空回复。可能是当前模型不支持工具调用，请换一个模型或关闭工具后重试。）'
        })
      }

      // 自愈额度用尽仍未通过验收：不给"成功"的错觉。
      // 只追加说明 + 记日志，不动 status / errorText —— 调度器自己会重跑验收命令判成败，
      // 而 status=done 配 errorText 会让前端显示成"成功却带错误"的矛盾态。
      if (wishVerifyExhausted && !wishVerified) {
        log.warn('[agent] 许愿模式自愈额度用尽，验收未通过', {
          runId,
          conversationId: conversation.id
        })
      }
    } catch (error) {
      if (controller.signal.aborted) {
        status = 'aborted'
      } else {
        status = 'error'
        errorText = describeError(error)
        log.error('[agent] 生成失败', error)
        emit({
          type: 'run_error',
          runId,
          conversationId: conversation.id,
          messageId: assistantMessage.id,
          error: errorText
        })
      }
    }

    if (status === 'done' && activeLessons.length > 0) {
      const fullResponseText = blocks
        .map((b) => (b.type === 'text' || b.type === 'reasoning' ? b.text : ''))
        .join(' ')
      const fullContextText = `${triggerText} ${fullResponseText}`
      const hitIds = activeLessons
        .filter((l) => {
          const title = l.title.trim()
          if (!title) return false
          if (fullResponseText.includes(title)) return true
          const words = title
            .split(/[\s,，:：_\-—/|]+/)
            .map((w) => w.trim())
            .filter((w) => w.length >= 4)
          return (
            words.length > 0 &&
            words.some((w) => fullResponseText.includes(w) && fullContextText.includes(w))
          )
        })
        .map((l) => l.id)
      if (hitIds.length > 0) {
        markLessonsUsed(hitIds)
      }
    }

    repo.updateMessage(assistantMessage.id, {
      blocks,
      status,
      error: errorText,
      usage: hooks.composeUsage(lastUsage, turnPromptTokens, turnCompletionTokens, requestCount, finalStopReason, turnCacheReadTokens, turnCacheWriteTokens),
      model: servedModel,
      providerId: servedProviderId
    })
    // 只有当 activeLeaf 仍停在本回合的起点（用户消息）时才推进到新回复。
    // 生成期间用户可能已切换分支，直接覆盖会悄悄改掉用户的选择。
    if (repo.getActiveLeaf(conversation.id) === userMessage.id) {
      repo.setActiveLeaf(conversation.id, assistantMessage.id)
    }
    repo.touchConversation(conversation.id)

    emit({
      type: 'message_done',
      runId,
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      status
    })

    // 只在成功回合之后做后台记忆工作：绝不占用「用户发消息 → 首字响应」的关键路径。
    // 计数与攒批统一收敛在 scheduleBackgroundMemoryWork 内部。
    if (status === 'done') {
      const assistantTextForMemory = blocks
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join(' ')
        .slice(0, 8_000)
      scheduleBackgroundMemoryWork(triggerText, assistantTextForMemory)
    }
}
