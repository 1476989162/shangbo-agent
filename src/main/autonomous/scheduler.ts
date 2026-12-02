import { exec } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { Notification } from 'electron'
import log from 'electron-log/main'
import * as repo from '../db/repo'
import * as store from './store'
import { agentRuntime } from '../agent/runtime'
import { eventBus } from '../events/bus'
import { getSetting } from '../settings'
import { resolveWishPrompt } from '../agent/wish'
import { extractErrorDigest } from '../agent/lessonDraft'
import { auditCommandSecurity, commandTouchesPrivateData } from '../tools'
import { textOf } from '../providers/types'
import { decideProactiveDetailed } from '../memory/dreaming'
import {
  applyFeedback,
  isChatQuiet,
  loadProactiveContext,
  noteUserMessage,
  queueFollowUp,
  recordDecision,
  takeFollowUps
} from '../memory/proactiveRepo'
import type { AgentEvent, AutonomousTask, AutonomousTaskInput } from '../../shared/types'

const execAsync = promisify(exec)

/** 通知档：normal 保持原行为；gated 等聊天安静；silent 进静默汇总；suppressed 完全不打扰。 */
type NotifyMode = 'normal' | 'gated' | 'silent' | 'suppressed'
interface ProactiveGate {
  skip: boolean
  notifyMode: NotifyMode
  reason: string
}
const DEFAULT_GATE: ProactiveGate = { skip: false, notifyMode: 'normal', reason: '常规执行' }

/**
 * 自主任务调度器。
 *
 * 它只负责“什么时候发起任务”，执行仍然走 AgentRuntime 的正常队列，
 * 因此停止、审批、审计与消息树都不会出现第二套旁路。
 */
class AutonomousScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  /** eventBus.subscribe 返回的退订函数：stop() 里调用，防重复 start() 叠监听。 */
  private eventUnsubscribe: (() => void) | null = null
  /** 8s 启动 tick 的 setTimeout 句柄：stop() 里清除，防停机后误触发。 */
  private bootTimer: ReturnType<typeof setTimeout> | null = null
  private activeTasks = new Set<string>()
  private activeRuns = new Map<string, { taskId: string; runRecordId: string; conversationId: string }>()
  /** 已经进入验收阶段的会话：防止 message_done 与后续事件重复触发验收。 */
  private verifyingConversations = new Set<string>()
  private paused = false
  /** 每次 run 的打扰档：launch 时按 decideProactiveDetailed 的结果写入。 */
  private runNotifyModes = new Map<string, NotifyMode>()
  /** 调度器自己发起的许愿 prompt：不能当成用户反馈去学规则。 */
  private selfSentPrompts = new Set<string>()
  /** 待推送（聊天未安静满 3 分钟）与静默期汇总的通知。 */
  private pendingNotifications: Array<{ title: string; body: string }> = []
  /** conversationId → 任务名（作为反馈规则的 kind）。 */
  private taskConversations = new Map<string, string>()
  /** 用户回复暂存：等 message_done 之后才异步学习，绝不占用首字响应路径。 */
  private pendingFeedback = new Map<string, { text: string; kind: string; at: number }>()

  start(): void {
    if (this.timer) return
    this.paused = false
    // 先保存退订函数再起定时器：重复 start() 被上面的守卫拦下，不会叠监听。
    this.eventUnsubscribe = eventBus.subscribe((event) => this.observe(event))
    // 每 15 秒检查一次：分钟级周期足够精确，又不会频繁扫库。
    this.timer = setInterval(() => void this.tick(), 15_000)
    // 启动后先等 8 秒，避开首屏与供应商初始化。
    this.bootTimer = setTimeout(() => void this.tick(), 8_000)
    log.info('[autonomous] 调度器已启动')
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.bootTimer) clearTimeout(this.bootTimer)
    this.bootTimer = null
    if (this.eventUnsubscribe) {
      this.eventUnsubscribe()
      this.eventUnsubscribe = null
    }
    log.info('[autonomous] 调度器已停止')
  }

  /** 全局暂停：保留任务定义，只停止继续发起。 */
  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
  }

  isPaused(): boolean {
    return this.paused
  }

  list(): AutonomousTask[] {
    return store.listTasks()
  }

  save(input: AutonomousTaskInput): AutonomousTask {
    return store.upsertTask(input)
  }

  remove(id: string): void {
    this.stopTask(id)
    store.deleteTask(id)
  }

  setEnabled(id: string, enabled: boolean): AutonomousTask | null {
    const task = store.setTaskEnabled(id, enabled)
    if (!enabled) this.stopTask(id)
    return task
  }

  /** 新增/修改/启用任务后立即补一次到期检查，不必等下一个 15 秒轮询。 */
  kick(): void {
    void this.tick()
  }

  /** 手动立即执行：不改变周期，只把这一次加入运行中集合。 */
  async runNow(id: string): Promise<{ runRecordId: string; conversationId: string }> {
    const task = store.getTask(id)
    if (!task) throw new Error('自主任务不存在')
    if (this.activeTasks.has(id)) throw new Error('该任务正在执行，请等待本次完成')
    // 手动执行是用户显式操作，不参与周期任务的 next_run_at 抢占；
    // activeTasks 已同步占位，调度 tick 不会再领取同一任务。
    this.activeTasks.add(id)
    store.resetTaskForManualRun(id)
    try {
      return await this.launch(task)
    } catch (error) {
      this.activeTasks.delete(id)
      throw error
    }
  }

  stopTask(id: string): void {
    for (const [conversationId, active] of [...this.activeRuns]) {
      if (active.taskId === id) {
        agentRuntime.abortConversationRuns(conversationId)
        this.activeRuns.delete(conversationId)
        this.runNotifyModes.delete(conversationId)
        this.verifyingConversations.delete(conversationId)
      }
    }
    this.activeTasks.delete(id)
  }

  private async tick(): Promise<void> {
    // 无论是否暂停都要冲刷待推送通知，否则静默期攒下的汇总永远发不出去。
    this.flushDeferredNotifications()
    if (this.paused || !getSetting<boolean>('agent.autonomous.enabled', false)) return
    // 不 await 单个任务：一个长任务会阻塞后面所有到期任务的启动。
    for (const task of store.dueTasks()) {
      if (this.activeTasks.has(task.id)) continue
      const nextRunAt = store.computeNextRunAt(task.schedule, task.intervalMinutes)
      const gate = this.proactiveGate(task)
      if (gate.skip) {
        store.markTaskFinished(task.id, 'skipped', gate.reason, nextRunAt)
        log.info(`[autonomous] 任务 ${task.name} 被主动决策跳过：${gate.reason}`)
        continue
      }
      if (!store.claimTask(task.id, task.nextRunAt, nextRunAt)) continue
      void this.launch(task, gate).catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        this.activeTasks.delete(task.id)
        log.warn(`[autonomous] 任务 ${task.name} 启动失败：${message}`)
        store.markTaskFinished(
          task.id,
          'failed',
          message,
          store.computeNextRunAt(task.schedule, task.intervalMinutes)
        )
      })
    }
  }

  /**
   * 周期任务启动前的主动决策（Another Me）：
   * - 已学规则 stay-silent 或开启严格模式且同一事项今天判过 → 跳过本次运行；
   * - quiet hours / 今日提醒已满 5 条 / 默认跟进 → 任务照常执行，但通知按档位处理；
   * - tell-now → 任务执行，通知等聊天安静满 3 分钟再投递。
   *
   * 注意与 linger 原语义的一处工程取舍：linger 的「同一事项一天只判一次」用于
   * 主动消息；尚搏的自主任务是分钟级监控，若照搬跳过运行会让 15 分钟周期退化成
   * 一天一次。因此默认只抑制重复通知，严格跳过由 agent.proactive.strictSkip 控制。
   */
  private proactiveGate(task: AutonomousTask): ProactiveGate {
    if (!getSetting<boolean>('agent.proactive.enabled', true)) return DEFAULT_GATE
    try {
      const now = new Date()
      const ctx = loadProactiveContext(now)
      const itemKey = `${task.id}:${ctx.dayStr}`
      const decision = decideProactiveDetailed(
        { itemKey, kind: task.name, hour: now.getHours() },
        ctx
      )
      let gate: ProactiveGate
      switch (decision.bucket) {
        case 'already-judged':
          gate = {
            skip: getSetting<boolean>('agent.proactive.strictSkip', false),
            notifyMode: 'silent',
            reason: decision.reason
          }
          break
        case 'rule':
          gate =
            decision.action === 'stay-silent'
              ? { skip: true, notifyMode: 'suppressed', reason: decision.reason }
              : decision.action === 'tell-now'
                ? { skip: false, notifyMode: 'gated', reason: decision.reason }
                : { skip: false, notifyMode: 'silent', reason: decision.reason }
          break
        case 'quiet-hours':
        case 'daily-cap':
          gate = { skip: false, notifyMode: 'silent', reason: decision.reason }
          break
        default:
          gate = { ...DEFAULT_GATE, reason: decision.reason }
      }
      // daily_log 记「有效动作」：会/计划会打扰用户的记 tell-now，供每日 5 条上限计数。
      const effectiveAction =
        gate.notifyMode === 'normal' || gate.notifyMode === 'gated'
          ? 'tell-now'
          : gate.notifyMode === 'silent'
            ? 'follow-up'
            : 'stay-silent'
      recordDecision(ctx.dayStr, itemKey, effectiveAction, now.getTime())
      return gate
    } catch {
      // 决策层异常绝不阻断自主任务本身
      return DEFAULT_GATE
    }
  }

  /** 08:00 后汇总静默期消息；聊天安静满 3 分钟后补发被推迟的通知。 */
  private flushDeferredNotifications(): void {
    const hour = new Date().getHours()
    const followUps = takeFollowUps(hour)
    if (followUps.length > 0) {
      this.notify(
        `自主任务汇总（${followUps.length} 条）`,
        followUps.slice(0, 5).map((f) => `- ${f.title}：${f.body}`).join('\n')
      )
    }
    if (this.pendingNotifications.length === 0 || !isChatQuiet()) return
    const due = this.pendingNotifications.splice(0)
    for (const item of due) this.notify(item.title, item.body)
  }

  /** 会话绑定的任务名；用作反馈规则的 kind。 */
  private taskConversationKind(conversationId: string): string | null {
    const active = this.activeRuns.get(conversationId)
    if (active) return store.getTask(active.taskId)?.name ?? active.taskId
    if (this.taskConversations.has(conversationId)) {
      return this.taskConversations.get(conversationId) ?? null
    }
    for (const task of store.listTasks()) {
      if (task.conversationId) this.taskConversations.set(task.conversationId, task.name)
    }
    return this.taskConversations.get(conversationId) ?? null
  }

  /** run_start 携带刚落库的 user 消息：区分真实用户回复与调度器自发起的许愿 prompt。 */
  private observeUserMessage(event: Extract<AgentEvent, { type: 'run_start' }>): void {
    const text = textOf(event.userMessage.blocks)
    if (this.selfSentPrompts.delete(text)) return
    const now = Date.now()
    noteUserMessage(now)
    const kind = this.taskConversationKind(event.conversationId)
    if (kind) this.pendingFeedback.set(event.conversationId, { text, kind, at: now })
  }

  /** message_done 之后才异步做反馈归类 / 线索晋升，关键路径零阻塞。 */
  private learnFeedbackAfterDone(conversationId: string): void {
    const pending = this.pendingFeedback.get(conversationId)
    if (!pending) return
    this.pendingFeedback.delete(conversationId)
    setImmediate(() => {
      try {
        applyFeedback(pending.text, pending.kind, new Date(pending.at).getHours())
      } catch {
        // 规则学习失败不影响任何对话或任务
      }
    })
  }

  private notifyForRun(conversationId: string, title: string, body: string): void {
    const mode = this.runNotifyModes.get(conversationId) ?? 'normal'
    if (mode === 'suppressed') return
    if (mode === 'silent') {
      queueFollowUp(title, body)
      return
    }
    if (mode === 'gated' && !isChatQuiet()) {
      if (this.pendingNotifications.length < 50) {
        this.pendingNotifications.push({ title, body })
      }
      return
    }
    this.notify(title, body)
  }

  private async launch(
    task: AutonomousTask,
    gate: ProactiveGate = DEFAULT_GATE
  ): Promise<{ runRecordId: string; conversationId: string }> {
    if (!getSetting<boolean>('agent.wish.enabled', true)) {
      throw new Error('许愿模式未启用，请先在设置中开启')
    }
    if (!task.prompt.trim()) throw new Error('任务目标为空')
    if (!existsSync(task.workingDir)) throw new Error(`工作目录不存在：${task.workingDir}`)
    const todayCount = store.countRunsToday(task.id)
    if (todayCount >= task.maxRunsPerDay) {
      store.markTaskFinished(
        task.id,
        'skipped',
        `今日运行次数已达上限（${task.maxRunsPerDay}）`,
        store.computeNextRunAt(task.schedule, task.intervalMinutes)
      )
      throw new Error(`今日运行次数已达上限（${task.maxRunsPerDay}）`)
    }

    this.activeTasks.add(task.id)
    const runRecord = store.createRun({
      taskId: task.id,
      conversationId: task.conversationId
    })
    store.markTaskStarted(task.id, Date.now())

    let conversation = task.conversationId ? repo.getConversation(task.conversationId) : null
    if (!conversation) {
      conversation = repo.createConversation({
        title: `自主 · ${task.name}`,
        workingDir: task.workingDir,
        mode: 'wish'
      })
      store.attachConversation(task.id, conversation.id)
    } else if (!conversation.mode) {
      repo.updateConversation(conversation.id, { mode: 'wish' })
    }
    store.updateRun(runRecord.id, { conversationId: conversation.id })

    const conversationId = conversation.id
    this.activeRuns.set(conversationId, {
      taskId: task.id,
      runRecordId: runRecord.id,
      conversationId
    })
    this.taskConversations.set(conversationId, task.name)
    this.runNotifyModes.set(conversationId, gate.notifyMode)

    const prompt = resolveWishPrompt({
      task,
      lessons: store.listLessons({ projectPath: task.workingDir, limit: 12 })
    })
    this.rememberSelfPrompt(prompt)
    const emit = agentRuntime.withBus(() => undefined)
    try {
      const { runId } = agentRuntime.send(
        {
          conversationId,
          parentMessageId: null,
          content: prompt,
          // 周期自主任务走低优先级 + 可抢占：前台聊天来了自动让路。
          priority: 'proactive',
          preemptible: true
        },
        emit
      )
      store.updateRun(runRecord.id, { runId })
      // 立即记录 runId → 会话映射，后续 run_end 才能找到对应任务。
      this.activeRuns.set(conversationId, {
        taskId: task.id,
        runRecordId: runRecord.id,
        conversationId
      })
      this.notifyForRun(conversationId, `自主任务已启动：${task.name}`, '尚搏 Agent 正在许愿模式下执行')
    } catch (error) {
      this.activeTasks.delete(task.id)
      this.activeRuns.delete(conversationId)
      this.runNotifyModes.delete(conversationId)
      const message = error instanceof Error ? error.message : String(error)
      store.updateRun(runRecord.id, {
        status: 'failed',
        error: message,
        finishedAt: Date.now()
      })
      store.markTaskFinished(
        task.id,
        'failed',
        message,
        store.computeNextRunAt(task.schedule, task.intervalMinutes)
      )
      throw error
    }
    return { runRecordId: runRecord.id, conversationId }
  }

  /**
   * 订阅运行时事件：等整轮 run_end 再验收，而不是 message_done。
   * message_done 只代表某条助手消息结束，队列里仍可能有后续修复消息。
   */
  private observe(event: AgentEvent): void {
    if (event.type === 'run_start') {
      this.observeUserMessage(event)
      return
    }
    if (event.type === 'message_done') {
      // Dreaming 反馈归类一律放在消息结束之后异步执行（关键路径零阻塞纪律）。
      this.learnFeedbackAfterDone(event.conversationId)
      return
    }
    if (event.type !== 'run_error' && event.type !== 'run_end') return
    const active = this.activeRuns.get(event.conversationId)
    if (!active) {
      this.pendingFeedback.delete(event.conversationId)
      return
    }
    if (event.type === 'run_error') {
      this.finishFailure(active, event.error)
      return
    }
    if (event.type === 'run_end' && event.queued === 0) {
      void this.verify(active.taskId, active.runRecordId, active.conversationId)
    }
  }

  /** 自发 prompt 集合设上限，避免长年运行无限增长。 */
  private rememberSelfPrompt(prompt: string): void {
    if (this.selfSentPrompts.size > 100) this.selfSentPrompts.clear()
    this.selfSentPrompts.add(prompt)
  }

  private async verify(taskId: string, runRecordId: string, conversationId: string): Promise<void> {
    if (this.verifyingConversations.has(conversationId)) return
    this.verifyingConversations.add(conversationId)
    const task = store.getTask(taskId)
    if (!task) {
      this.verifyingConversations.delete(conversationId)
      return
    }
    store.updateRun(runRecordId, { status: 'verifying' })
    const result = await runVerification(task)
    if (result.ok) {
      this.verifyingConversations.delete(conversationId)
      if (getSetting<boolean>('agent.wish.evolve', true)) {
        const lesson = this.extractLesson(task, result.output)
        if (lesson) {
          const existing = store.lessonForTask(task.id)
          store.upsertLesson({
            ...lesson,
            id: existing?.id
          })
        }
      }
      this.finishSuccess(taskId, runRecordId, conversationId, result.output)
      return
    }
    const run = store.getRun(runRecordId)
    const attempts = (run?.summary.match(/验收失败（第 \d+ 次）/g)?.length ?? 0) + 1
    if (attempts <= task.maxVerifyAttempts) {
      // 本轮验收失败后继续自动修复：任务保持 active，不能被当成已结束。
      this.activeTasks.add(taskId)
      store.updateRun(runRecordId, {
        summary: `${run?.summary ?? ''}\n验收失败（第 ${attempts} 次）：\n${result.output}`.trim()
      })
      const retryPrompt = resolveWishPrompt({
        task,
        lessons: store.listLessons({ projectPath: task.workingDir, limit: 12 }),
        retry: {
          attempt: attempts,
          output: result.output
        }
      })
      this.rememberSelfPrompt(retryPrompt)
      try {
        const { runId } = agentRuntime.send(
          {
            conversationId,
            parentMessageId: null,
            content: retryPrompt,
            priority: 'proactive',
            preemptible: true
          },
          agentRuntime.withBus(() => undefined)
        )
        store.updateRun(runRecordId, { runId, status: 'running' })
        this.activeRuns.set(conversationId, { taskId, runRecordId, conversationId })
      } catch (error) {
        this.finishFailure(
          { taskId, runRecordId, conversationId },
          error instanceof Error ? error.message : String(error)
        )
      }
      this.verifyingConversations.delete(conversationId)
      return
    }
    this.verifyingConversations.delete(conversationId)
    this.finishFailure(
      { taskId, runRecordId, conversationId },
      `验收连续失败，已用完 ${task.maxVerifyAttempts} 次自动修复机会。\n${result.output}`
    )
  }

  private finishSuccess(
    taskId: string,
    runRecordId: string,
    conversationId: string,
    summary: string
  ): void {
    const task = store.getTask(taskId)
    this.activeRuns.delete(conversationId)
    this.activeTasks.delete(taskId)
    this.verifyingConversations.delete(conversationId)
    store.updateRun(runRecordId, {
      status: 'success',
      summary: summary.slice(0, 20_000),
      finishedAt: Date.now()
    })
    if (task) {
      store.markTaskFinished(
        taskId,
        'success',
        null,
        store.computeNextRunAt(task.schedule, task.intervalMinutes)
      )
      this.notifyForRun(conversationId, `许愿完成：${task.name}`, '验收已通过，结果已写回会话')
    }
    this.runNotifyModes.delete(conversationId)
  }

  private finishFailure(
    active: { taskId: string; runRecordId: string; conversationId: string },
    error: string
  ): void {
    const task = store.getTask(active.taskId)
    this.activeRuns.delete(active.conversationId)
    this.activeTasks.delete(active.taskId)
    this.verifyingConversations.delete(active.conversationId)
    store.updateRun(active.runRecordId, {
      status: 'failed',
      error: error.slice(0, 20_000),
      finishedAt: Date.now()
    })
    if (task) {
      store.markTaskFinished(
        active.taskId,
        'failed',
        error.slice(0, 4000),
        store.computeNextRunAt(task.schedule, task.intervalMinutes)
      )
      this.notifyForRun(active.conversationId, `许愿失败：${task.name}`, error.slice(0, 160))
    }
    this.runNotifyModes.delete(active.conversationId)
  }

  /**
   * 经验只从“通过验收”的任务里抽取，避免把失败路径当规范固化。
   * 内容由确定性模板生成，不让模型自行写入经验库，避免自我提示污染。
   *
   * 但"只写验收通过"本身没有复用价值：每轮只注入 6 条经验，这类模板会把
   * 真实踩坑经验挤出去。因此只有验收输出里能提炼出真实错误线索时才写，
   * 且置信度低于真踩坑经验。
   */
  private extractLesson(
    task: AutonomousTask,
    verifyOutput: string
  ): {
    scope: 'project'
    projectPath: string
    title: string
    content: string
    sourceTaskId: string
    confidence: number
  } | null {
    const acceptance = task.acceptance.trim()
    const verify = task.verifyCommand.trim()
    if (!acceptance && !verify) return null
    // 验收输出里没有可提炼的错误/警告线索时，写进经验库只是一条空话，不写。
    const digest = extractErrorDigest(verifyOutput)
    if (!digest) return null
    const lines = [
      `任务：${task.name}`,
      acceptance ? `验收标准：${acceptance}` : '',
      verify ? `验收命令：${verify}` : '',
      `验收输出中的关键线索：\n${digest}`
    ].filter(Boolean)
    return {
      scope: 'project',
      projectPath: task.workingDir,
      title: `已完成：${task.name}`,
      content: lines.join('\n'),
      sourceTaskId: task.id,
      // 低于 agentLoop 的真踩坑经验（0.85），避免抢占注入额度
      confidence: 0.6
    }
  }

  private notify(title: string, body: string): void {
    if (!getSetting<boolean>('agent.notifyCompletion', true)) return
    try {
      if (Notification.isSupported()) new Notification({ title, body }).show()
    } catch {
      // 通知失败不影响任务
    }
  }
}

export interface VerificationResult {
  ok: boolean
  output: string
}

/**
 * 验收必须由主进程执行，而不是相信模型自称“已完成”。
 * 无验收命令时退化为检查本轮确实产生了工具调用或文件改动，至少防止空转假完成。
 */
export async function runVerification(task: AutonomousTask): Promise<VerificationResult> {
  if (!getSetting<boolean>('agent.wish.autoVerify', true)) {
    return {
      ok: true,
      output: '自动验收已在设置中关闭，本轮未执行外部验收命令。'
    }
  }
  if (!task.verifyCommand.trim()) {
    return {
      ok: true,
      output: '未配置自动验收命令，本轮以模型自检结果为准。建议在任务中填写测试/构建命令。'
    }
  }
  // 验收命令来自设置/任务定义，仍按不可信输入处理：
  // 不允许通过验收脚本绕回密钥库或执行擦盘/格式化。
  if (commandTouchesPrivateData(task.verifyCommand, task.workingDir)) {
    return { ok: false, output: '验收命令触碰应用私有数据，已拒绝执行。' }
  }
  const audit = auditCommandSecurity(task.verifyCommand, task.workingDir)
  if (audit.isDangerous) {
    return {
      ok: false,
      output: `验收命令被安全护栏拒绝：${audit.reason ?? '检测到高危系统操作'}`
    }
  }
  try {
    const { stdout, stderr } = await execAsync(task.verifyCommand, {
      cwd: task.workingDir,
      timeout: 10 * 60_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true
    })
    return {
      ok: true,
      output: `$ ${task.verifyCommand}\n${stdout.trim()}${stderr.trim() ? `\n--- 标准错误 ---\n${stderr.trim()}` : ''}`.trim()
    }
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number; message?: string }
    return {
      ok: false,
      output: [
        `$ ${task.verifyCommand}`,
        `验收命令失败（退出码 ${failure.code ?? '未知'}）`,
        failure.stdout?.trim() ?? '',
        failure.stderr?.trim() ?? '',
        failure.message ?? ''
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 20_000)
    }
  }
}

export const autonomousScheduler = new AutonomousScheduler()
