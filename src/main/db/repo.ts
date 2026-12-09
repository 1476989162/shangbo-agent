import { randomUUID } from 'node:crypto'
import log from 'electron-log/main'
import type Database from 'better-sqlite3'
import { getDb } from './index'
import type {
  AgentMode,
  ContentBlock,
  Conversation,
  Message,
  MessageStatus,
  Role,
  UsageMode,
  Usage
} from '../../shared/types'

const stmtCache = new WeakMap<Database.Database, Map<string, Database.Statement<unknown[], unknown>>>()

function prepareCached(sql: string): Database.Statement<unknown[], unknown> {
  const db = getDb()
  let cache = stmtCache.get(db)
  if (!cache) {
    cache = new Map()
    stmtCache.set(db, cache)
  }
  let stmt = cache.get(sql)
  if (!stmt) {
    stmt = db.prepare(sql)
    cache.set(sql, stmt)
  }
  return stmt
}

/* ------------------------------------------------------------------ */
/* 行映射                                                              */
/* ------------------------------------------------------------------ */

interface ConversationRow {
  id: string
  title: string
  project_id: string | null
  working_dir: string | null
  provider_id: string | null
  model: string | null
  system_prompt: string | null
  mode: string | null
  summary_json: string | null
  created_at: number
  updated_at: number
  archived_at: number | null
}

/** 轮间摘要缓存：覆盖到哪个消息 + 摘要正文。 */
export interface ConversationSummary {
  /** 摘要覆盖到的最后一条消息 id；之后的轮次仍需原文。 */
  coveredMessageId: string
  text: string
  updatedAt: number
}

interface MessageRow {
  id: string
  conversation_id: string
  parent_id: string | null
  role: string
  blocks: string
  status: string
  error: string | null
  provider_id: string | null
  model: string | null
  usage: string | null
  usage_mode: string | null
  created_at: number
  updated_at: number
}

function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    projectId: row.project_id,
    workingDir: row.working_dir,
    providerId: row.provider_id,
    model: row.model,
    systemPrompt: row.system_prompt,
    mode: (row.mode as AgentMode | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at
  }
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentId: row.parent_id,
    role: row.role as Role,
    blocks: JSON.parse(row.blocks) as ContentBlock[],
    status: row.status as MessageStatus,
    error: row.error,
    providerId: row.provider_id,
    model: row.model,
    usage: row.usage ? (JSON.parse(row.usage) as Usage) : null,
    usageMode: (row.usage_mode as UsageMode | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/* ------------------------------------------------------------------ */
/* 会话                                                                */
/* ------------------------------------------------------------------ */

export function listConversations(): Conversation[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM conversations
       WHERE archived_at IS NULL
       ORDER BY updated_at DESC`
    )
    .all() as ConversationRow[]
  return rows.map(toConversation)
}

export function getConversation(id: string): Conversation | null {
  const row = prepareCached('SELECT * FROM conversations WHERE id = ?').get(id) as
    | ConversationRow
    | undefined
  return row ? toConversation(row) : null
}

export function createConversation(input?: Partial<Conversation>): Conversation {
  const now = Date.now()
  const id = input?.id ?? randomUUID()
  getDb()
    .prepare(
      `INSERT INTO conversations
         (id, title, project_id, working_dir, provider_id, model, system_prompt, mode, created_at, updated_at)
       VALUES (@id, @title, @projectId, @workingDir, @providerId, @model, @systemPrompt, @mode, @createdAt, @updatedAt)`
    )
    .run({
      id,
      title: input?.title ?? '新对话',
      projectId: input?.projectId ?? null,
      workingDir: input?.workingDir ?? null,
      providerId: input?.providerId ?? null,
      model: input?.model ?? null,
      systemPrompt: input?.systemPrompt ?? null,
      mode: input?.mode ?? null,
      createdAt: now,
      updatedAt: now
    })
  prepareCached('INSERT OR IGNORE INTO conversation_state (conversation_id, active_leaf_id) VALUES (?, NULL)')
    .run(id)
  return getConversation(id)!
}

export function updateConversation(
  id: string,
  patch: Partial<
    Pick<Conversation, 'title' | 'providerId' | 'model' | 'systemPrompt' | 'workingDir' | 'mode'>
  >
): void {
  const current = getConversation(id)
  if (!current) return
  getDb()
    .prepare(
      `UPDATE conversations
       SET title = @title, provider_id = @providerId, model = @model,
           system_prompt = @systemPrompt, working_dir = @workingDir, mode = @mode,
           updated_at = @updatedAt
       WHERE id = @id`
    )
    .run({
      id,
      // null 是合法值（如清除会话级 systemPrompt / 供应商绑定 / 项目目录），不能用 ?? 吞掉
      title: patch.title !== undefined ? patch.title : current.title,
      providerId: patch.providerId !== undefined ? patch.providerId : current.providerId,
      model: patch.model !== undefined ? patch.model : current.model,
      systemPrompt: patch.systemPrompt !== undefined ? patch.systemPrompt : current.systemPrompt,
      workingDir: patch.workingDir !== undefined ? patch.workingDir : current.workingDir,
      mode: patch.mode !== undefined ? patch.mode : current.mode,
      updatedAt: Date.now()
    })
}

/** 首次产生对话内容时用首条用户消息生成标题，之后不再自动覆盖。 */
export function touchConversation(id: string): void {
  prepareCached('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id)
}

/** 读取会话的轮间摘要缓存；损坏或缺失时返回 null。 */
export function getConversationSummary(id: string): ConversationSummary | null {
  const row = prepareCached('SELECT summary_json FROM conversations WHERE id = ?').get(id) as
    | { summary_json: string | null }
    | undefined
  if (!row?.summary_json) return null
  try {
    const parsed = JSON.parse(row.summary_json) as Partial<ConversationSummary>
    if (typeof parsed.coveredMessageId !== 'string' || typeof parsed.text !== 'string') return null
    return {
      coveredMessageId: parsed.coveredMessageId,
      text: parsed.text,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
    }
  } catch {
    return null
  }
}

/** 写入轮间摘要缓存。 */
export function setConversationSummary(id: string, summary: ConversationSummary): void {
  prepareCached('UPDATE conversations SET summary_json = ? WHERE id = ?')
    .run(JSON.stringify(summary), id)
}

export function deleteConversation(id: string): void {
  // messages / conversation_state 由外键级联清理
  prepareCached('DELETE FROM conversations WHERE id = ?').run(id)
}

export function setActiveLeaf(conversationId: string, leafId: string | null): void {
  getDb()
    .prepare(
      `INSERT INTO conversation_state (conversation_id, active_leaf_id) VALUES (?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id`
    )
    .run(conversationId, leafId)
}

export function getActiveLeaf(conversationId: string): string | null {
  const row = prepareCached('SELECT active_leaf_id FROM conversation_state WHERE conversation_id = ?')
    .get(conversationId) as { active_leaf_id: string | null } | undefined
  return row?.active_leaf_id ?? null
}

/* ------------------------------------------------------------------ */
/* 消息树                                                              */
/* ------------------------------------------------------------------ */

export function getMessage(id: string): Message | null {
  const row = prepareCached('SELECT * FROM messages WHERE id = ?').get(id) as
    | MessageRow
    | undefined
  return row ? toMessage(row) : null
}

export function listMessages(conversationId: string): Message[] {
  const rows = prepareCached('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC')
    .all(conversationId) as MessageRow[]
  return rows.map(toMessage)
}

export function listChildren(messageId: string): Message[] {
  const rows = prepareCached('SELECT * FROM messages WHERE parent_id = ? ORDER BY created_at ASC')
    .all(messageId) as MessageRow[]
  return rows.map(toMessage)
}

/**
 * 该会话当前仍在流式输出的助手消息 id（切回会话时恢复「生成中」状态用）。
 * 流式正文只在工具批次边界落库，中途 DB 里的正文是空的，因此「有没有在跑」
 * 只能靠消息状态判断，不能靠有没有正文判断。
 */
export function findStreamingAssistantMessageId(conversationId: string): string | null {
  const row = getDb()
    .prepare(
      `SELECT id FROM messages
       WHERE conversation_id = ? AND role = 'assistant' AND status = 'streaming'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(conversationId) as { id: string } | undefined
  return row?.id ?? null
}

/** 该会话树上最新一条消息的 id（排队消息落库时作为临时挂载点）。 */
export function getLatestMessageId(conversationId: string): string | null {
  const row = getDb()
    .prepare(
      'SELECT id FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 1'
    )
    .get(conversationId) as { id: string } | undefined
  return row?.id ?? null
}

function countToolUses(blocks: ContentBlock[]): number {
  let count = 0
  for (const block of blocks) {
    if (block.type === 'tool_use') count++
  }
  return count
}

export function insertMessage(input: {
  id?: string
  conversationId: string
  parentId: string | null
  role: Role
  blocks?: ContentBlock[]
  status?: MessageStatus
  providerId?: string | null
  model?: string | null
  usage?: Usage | null
  usageMode?: UsageMode | null
}): Message {
  const now = Date.now()
  const id = input.id ?? randomUUID()
  const blocks = input.blocks ?? []
  getDb()
    .prepare(
      `INSERT INTO messages
         (id, conversation_id, parent_id, role, blocks, status, provider_id, model, usage, usage_mode, tool_use_count, created_at, updated_at)
       VALUES (@id, @conversationId, @parentId, @role, @blocks, @status, @providerId, @model, @usage, @usageMode, @toolUseCount, @createdAt, @updatedAt)`
    )
    .run({
      id,
      conversationId: input.conversationId,
      parentId: input.parentId,
      role: input.role,
      blocks: JSON.stringify(blocks),
      status: input.status ?? 'done',
      providerId: input.providerId ?? null,
      model: input.model ?? null,
      usage: input.usage ? JSON.stringify(input.usage) : null,
      usageMode: input.usageMode ?? null,
      toolUseCount: countToolUses(blocks),
      createdAt: now,
      updatedAt: now
    })
  return getMessage(id)!
}

export function updateMessage(
  id: string,
  patch: Partial<{
    blocks: ContentBlock[]
    status: MessageStatus
    error: string | null
    usage: Usage | null
    model: string | null
    providerId: string | null
    usageMode: UsageMode | null
  }>
): number {
  // 热路径单条 UPDATE：不再先 getMessage 再 UPDATE（两次 IO + 两次 JSON.parse）。
  // 未传的字段用 COALESCE 保持原值，语义与旧版一致。
  // 返回 affected 行数：0 表示 id 不存在（旧版同样静默，但这里打 warn 方便定位游离写）。
  const blocksJson = patch.blocks !== undefined ? JSON.stringify(patch.blocks) : null
  const toolUseCount = patch.blocks !== undefined ? countToolUses(patch.blocks) : null
  const usageJson =
    patch.usage === undefined ? null : patch.usage ? JSON.stringify(patch.usage) : null
  // usage 三态：undefined=保持，null=清空，对象=覆盖。SQL 无法区分 undefined/null，
  // 用传参标志位表达。
  const usageMode: UsageMode | null | undefined = patch.usageMode
  const result = getDb()
    .prepare(
      `UPDATE messages
       SET blocks = COALESCE(@blocks, blocks),
           tool_use_count = COALESCE(@toolUseCount, tool_use_count),
           status = COALESCE(@status, status),
           error = CASE WHEN @hasError = 1 THEN @error ELSE error END,
           usage = CASE WHEN @hasUsage = 1 THEN @usage ELSE usage END,
           model = COALESCE(@model, model),
           provider_id = COALESCE(@providerId, provider_id),
           usage_mode = CASE WHEN @hasUsageMode = 1 THEN @usageMode ELSE usage_mode END,
           updated_at = @updatedAt
       WHERE id = @id`
    )
    .run({
      id,
      blocks: blocksJson,
      toolUseCount,
      status: patch.status ?? null,
      hasError: patch.error === undefined ? 0 : 1,
      error: patch.error ?? null,
      hasUsage: patch.usage === undefined ? 0 : 1,
      usage: usageJson,
      model: patch.model ?? null,
      providerId: patch.providerId ?? null,
      hasUsageMode: usageMode === undefined ? 0 : 1,
      usageMode: usageMode ?? null,
      updatedAt: Date.now()
    })
  if (result.changes === 0) {
    log.warn(`[db] updateMessage 未命中任何行（游离写）：${id}`)
  }
  return Number(result.changes ?? 0)
}

/**
 * 把一条已落库消息挂到新的父消息下（排队开跑时修正挂载点用）。
 * 只改 parent_id，不碰分支切换（active_leaf 由调用方决定）。
 */
export function reparentMessage(messageId: string, parentId: string | null): void {
  prepareCached('UPDATE messages SET parent_id = ?, updated_at = ? WHERE id = ?')
    .run(parentId, Date.now(), messageId)
}

/**
 * 从指定消息沿 parent_id 回溯到根（与 getActivePath 同逻辑，但起点是任意消息）。
 * runModel 取历史时用它：以本轮 userMessage 为起点，不受排队期间 activeLeaf 漂移影响。
 * 只查链上的行，不再全表加载。
 */
export function getPathTo(messageId: string): Message[] {
  const ids = collectPathIds(messageId)
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(',')
  const rows = getDb().prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`).all(...ids) as MessageRow[]
  const byId = new Map(rows.map((row) => [row.id, toMessage(row)]))
  // collectPathIds 已是 叶子→根 顺序，过滤掉已删除的断点后反转
  const path: Message[] = []
  for (const id of ids) {
    const message = byId.get(id)
    if (!message) break
    path.push(message)
  }
  return path.reverse()
}

/** 删除该消息及其整条子树（分支删除语义）。 */
export function deleteSubtree(messageId: string): void {
  const db = getDb()
  const collect = db.prepare('SELECT id FROM messages WHERE parent_id = ?')
  const remove = db.prepare('DELETE FROM messages WHERE id = ?')

  const walk = (id: string): void => {
    const children = collect.all(id) as { id: string }[]
    for (const child of children) walk(child.id)
    remove.run(id)
  }

  db.transaction(() => walk(messageId))()
}

/**
 * 进程上次退出时（崩溃、断电、强杀）可能留下停在 streaming/pending 的消息，
 * 界面会永远显示"正在思考…"。启动时统一收敛为 aborted。
 * 排队消息（status=queued 的用户消息）同样只在内存队列里有下文——重启后
 * 队列已丢，永远不会有回复，一并标记为 aborted，避免成为永远挂着的孤立旁支。
 */
export function settleOrphanStreamingMessages(): void {
  const result = prepareCached("UPDATE messages SET status = 'aborted' WHERE status IN ('streaming', 'pending')")
    .run()
  if (result.changes > 0) {
    log.info(`[db] 已将 ${result.changes} 条中断的流式消息标记为 aborted`)
  }
  const queued = prepareCached("UPDATE messages SET status = 'aborted' WHERE role = 'user' AND status = 'queued'")
    .run()
  if (queued.changes > 0) {
    log.info(`[db] 已将 ${queued.changes} 条崩溃残留的排队消息标记为 aborted`)
  }
}

/**
 * 用递归 CTE 只查某条链上的消息 id，再按 id 精查整行。
 * 长会话不再 SELECT * 全表 + 全量 JSON.parse，读放大从 O(全会话) 降到 O(链路深度)。
 * 单条 CTE 替代逐跳主键查询：200 深链从 200 次 round-trip 降到 2 次。
 */
function collectPathIds(startId: string): string[] {
  try {
    const rows = getDb()
      .prepare(
        `WITH RECURSIVE chain(id, parent_id) AS (
           SELECT id, parent_id FROM messages WHERE id = ?
           UNION ALL
           SELECT m.id, m.parent_id FROM messages m JOIN chain c ON m.id = c.parent_id
         ) SELECT id FROM chain`
      )
      .all(startId) as { id: string }[]
    // CTE 返回 叶子→根 顺序；去重防环
    const seen = new Set<string>()
    const ids: string[] = []
    for (const r of rows) {
      if (!r?.id || seen.has(r.id)) break
      seen.add(r.id)
      ids.push(r.id)
    }
    if (ids.length > 0) return ids
  } catch {
    // 旧 SQLite 不支持 CTE 时回退逐跳
  }
  const ids: string[] = []
  let cursor: string | null = startId
  const seen = new Set<string>()
  // parent 链深度通常 < 200，这里按 id 逐跳回溯（每次 1 行主键查询），
  // 比递归 CTE 更易读且不受 SQLite 版本限制；断链即停，与旧语义一致
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    ids.push(cursor)
    const row = prepareCached('SELECT parent_id FROM messages WHERE id = ?').get(cursor) as {
      parent_id: string | null
    } | undefined
    if (!row) break
    cursor = row.parent_id
  }
  return ids
}

/**
 * 从指定消息沿 parent_id 回溯到根，得到当前激活分支的完整链路（时间正序）。
 * 每次都从 active_leaf 回溯，因此切换分支无需重写任何消息。
 */
export function getActivePath(conversationId: string): Message[] {
  const leafId = getActiveLeaf(conversationId)
  if (!leafId) return []
  return getPathTo(leafId).filter((m) => m.conversationId === conversationId)
}

/**
 * 聚合真实历史 Token 消耗（100% 来自本地 SQLite 数据库）
 */
export function getUsageStats(days: number): import('../../shared/types').UsageSummaryStats {
  const safeDays = Math.max(1, Math.min(days, 365))
  const now = new Date()
  const dayMs = 24 * 60 * 60 * 1000

  // 1. 初始化连续日期桶
  const dayMap = new Map<
    string,
    {
      date: string
      fullDate: string
      promptTokens: number
      completionTokens: number
      totalTokens: number
      toolCallsCount: number
      coworkTokens: number
      codeTokens: number
      legacyTokens: number
    }
  >()

  for (let i = safeDays - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * dayMs)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    const fullDate = `${y}-${m}-${day}`
    const date = `${d.getMonth() + 1}/${d.getDate()}`
    dayMap.set(fullDate, {
      date,
      fullDate,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      toolCallsCount: 0,
      coworkTokens: 0,
      codeTokens: 0,
      legacyTokens: 0
    })
  }

  // 2. 查询真实 messages 数据
  const startTimestamp = now.getTime() - (safeDays - 1) * dayMs
  const startOfDay = new Date(new Date(startTimestamp).setHours(0, 0, 0, 0)).getTime()
  const endTimestamp = now.getTime()

  interface RawUsageRow {
    created_at: number
    usage: string | null
    usage_mode: string | null
    tool_count: number
  }

  // v10 起 tool_use_count 随消息写入预计算落库，统计查询完全不碰大字段 blocks，
  // 彻底消除扫描全表 JSON 带来的 20MB+ SQLite 原生内存峰值。
  const rows = getDb()
    .prepare(
      `SELECT m.created_at, m.usage, m.usage_mode,
              COALESCE(m.tool_use_count, 0) AS tool_count
       FROM messages m
       WHERE m.created_at >= ? AND m.created_at <= ? AND m.usage IS NOT NULL`
    )
    .all(startOfDay, endTimestamp) as RawUsageRow[]

  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  let coworkTokens = 0
  let codeTokens = 0
  let legacyTokens = 0
  let totalToolCalls = 0
  let legacyModeRows = 0
  let fallbackUsageRows = 0
  let zeroInputUsageRows = 0

  for (const row of rows) {
    if (!row.usage) continue
    let u: {
      promptTokens?: number
      completionTokens?: number
      totalTokens?: number
      totalPromptTokens?: number
      totalCompletionTokens?: number
      requests?: number
    } | null = null
    try {
      u = JSON.parse(row.usage)
    } catch {
      continue
    }
    if (!u) continue

    const lastPromptTokens = u.promptTokens || 0
    const lastCompletionTokens = u.completionTokens || 0
    // 多步工具循环每步都会重新发送上下文，因此计费口径优先使用整轮累计。
    // 缺失累计拆分时退回末次请求，绝不把 totalTokens 与末次输入输出混在一起展示。
    const hasCumulativeSplit =
      typeof u.totalPromptTokens === 'number' && typeof u.totalCompletionTokens === 'number'
    const pTokens = hasCumulativeSplit ? u.totalPromptTokens! : lastPromptTokens
    const cTokens = hasCumulativeSplit ? u.totalCompletionTokens! : lastCompletionTokens
    const itemTotal = pTokens + cTokens
    if (pTokens === 0 && cTokens > 0) zeroInputUsageRows++
    if (
      !hasCumulativeSplit &&
      ((u.requests ?? 0) > 1 ||
        (typeof u.totalTokens === 'number' &&
          u.totalTokens !== lastPromptTokens + lastCompletionTokens))
    ) {
      // 旧版本只存了整轮总量、没存累计输入/输出；保留计数用于 UI 明确提示口径回退。
      fallbackUsageRows++
    }

    // 工具调用次数由 SQL 侧 json_each 预聚合，这里直接取数，不碰 blocks。
    const toolCount = typeof row.tool_count === 'number' ? row.tool_count : 0

    const d = new Date(row.created_at)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    const key = `${y}-${m}-${day}`

    const bucket = dayMap.get(key)
    const recordedMode =
      row.usage_mode === 'cowork' || row.usage_mode === 'code' ? row.usage_mode : null
    if (!recordedMode) legacyModeRows++

    if (bucket) {
      bucket.promptTokens += pTokens
      bucket.completionTokens += cTokens
      bucket.totalTokens += itemTotal
      bucket.toolCallsCount += toolCount
      if (recordedMode === 'code') {
        bucket.codeTokens += itemTotal
      } else if (recordedMode === 'cowork') {
        bucket.coworkTokens += itemTotal
      } else {
        bucket.legacyTokens += itemTotal
      }
    }

    totalTokens += itemTotal
    promptTokens += pTokens
    completionTokens += cTokens
    totalToolCalls += toolCount
    if (recordedMode === 'code') {
      codeTokens += itemTotal
    } else if (recordedMode === 'cowork') {
      coworkTokens += itemTotal
    } else {
      legacyTokens += itemTotal
    }
  }

  return {
    days: safeDays,
    promptTokens,
    completionTokens,
    totalTokens,
    coworkTokens,
    codeTokens,
    legacyTokens,
    toolCallsCount: totalToolCalls,
    legacyModeRows,
    fallbackUsageRows,
    zeroInputUsageRows,
    dailyList: Array.from(dayMap.values())
  }
}
