/**
 * 主进程与渲染进程共享的领域模型。
 * 所有跨进程数据结构都必须在此定义，禁止各层自行定义影子类型。
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** queued：排队中的用户消息（已落库但尚未开跑），崩溃重启时收敛为 aborted。 */
export type MessageStatus = 'pending' | 'streaming' | 'done' | 'error' | 'aborted' | 'queued'

/**
 * Agent 工作模式：
 * - auto：智能模式，按本轮自然语言自动判定为 chat / builder / wish；
 * - chat：只讨论，不主动落盘；
 * - builder：常规建造者，工作区内安全操作按自治等级放行；
 * - wish：许愿模式，在工作区内自动执行、自动验证，系统级不可逆操作仍然硬拒绝。
 */
export type AgentMode = 'auto' | 'chat' | 'builder' | 'wish'

/**
 * 自治等级：决定「哪些操作可以不经人工确认」。
 * - strict：所有写操作与命令都确认；
 * - balanced：工作区内的读写与安全命令自动放行，其余确认；
 * - trusted：常规软风险操作自动放行，硬红线仍必须人工确认。
 */
export type AutonomyLevel = 'strict' | 'balanced' | 'trusted'

/** 侧边栏的协同 / 代码视图模式；用于统计时区分用户实际选择的工作方式。 */
export type UsageMode = 'cowork' | 'code'

/**
 * 桌面操控类工具名（受「设置 → 电脑控制」总开关约束）。
 *
 * 两套通道并存：
 * - computer_*：截图 + 像素坐标，负责「看外观」；
 * - desktop_*：无障碍树 + 稳定 ref，负责「稳准地操作控件」。
 * 统一判定，避免新增工具时漏掉总开关（漏掉就等于绕过用户设置）。
 */
export function isDesktopTool(name: string): boolean {
  return name.startsWith('computer_') || name.startsWith('desktop_')
}

/** 工具结果附图：落盘后只存 file 相对路径，发往模型前按需水合 dataUrl。 */
export interface ToolResultImage {
  mimeType: string
  file?: string
  dataUrl?: string
}

/** 助手的回复不是纯字符串，而是有序内容块序列（文本 / 思考 / 工具调用 / 工具结果 / 图片）。 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean; image?: ToolResultImage }
  /**
   * 图片块。二者至少要有一个：
   * - file：已落盘的相对路径（持久化形态，DB 只存它，体积不膨胀）
   * - dataUrl：内存态直传，仅在发往模型前短暂存在，不入库
   * 两者皆空时由各 provider 降级为纯文本（见 providers/types.ts 的 textOf）。
   */
  | { type: 'image'; mimeType: string; file?: string; dataUrl?: string }

export interface Usage {
  /** 末次请求的输入 tokens——多步工具循环时，这才是单次请求上下文的真实规模 */
  promptTokens: number
  /** 末次请求的输出 tokens */
  completionTokens: number
  /** 整轮累计总 tokens（输入+输出），用于聚合统计；单步请求时等于末次规模 */
  totalTokens?: number
  /** 整轮（含多次工具请求）累计输入 tokens；单次请求时不填 */
  totalPromptTokens?: number
  /** 整轮累计输出 tokens；单次请求时不填 */
  totalCompletionTokens?: number
  /** 产出这条消息所用的 LLM 请求数；单次请求时不填 */
  requests?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  finishReason?: string
}

/** 真实的每日 Token 统计汇总项 (从本地 SQLite 数据库真实聚合) */
export interface DailyUsageStat {
  date: string
  fullDate: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  toolCallsCount: number
  coworkTokens: number
  codeTokens: number
  /** 旧数据没有记录视图模式，单独统计，避免强行归入协同或代码。 */
  legacyTokens: number
}

/** 周期 Token 用量汇总数据 */
export interface UsageSummaryStats {
  days: number
  /** 按整轮累计口径统计的输入与输出；totalTokens 始终等于两者之和。 */
  promptTokens: number
  completionTokens: number
  totalTokens: number
  coworkTokens: number
  codeTokens: number
  /** 旧数据没有记录视图模式，单独统计，避免强行归入协同或代码。 */
  legacyTokens: number
  toolCallsCount: number
  /** 未记录视图模式、无法精确归类的历史消息数。 */
  legacyModeRows: number
  /** 只有末次拆分、没有累计拆分，因而按末次口径回退的旧消息数。 */
  fallbackUsageRows: number
  /** 供应商只返回输出、输入为 0 的记录数；这类记录无法反推真实输入。 */
  zeroInputUsageRows: number
  dailyList: DailyUsageStat[]
}

export interface Conversation {
  id: string
  title: string
  projectId: string | null
  /**
   * 该对话绑定的本机项目目录。绑定后：
   * 工具收到相对路径时基于它解析，run_command 以它为默认工作目录，
   * 系统提示里也会告诉模型当前目录，让它围绕项目展开操作。
   */
  workingDir: string | null
  providerId: string | null
  model: string | null
  systemPrompt: string | null
  /** 会话级工作模式；null 表示跟随全局 agent.mode。自主任务会固定为 wish。 */
  mode: AgentMode | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

/* ------------------------------------------------------------------ */
/* 许愿式自主任务与经验进化                                             */
/* ------------------------------------------------------------------ */

export type AutonomousSchedule = 'manual' | 'interval'
export type AutonomousRunStatus = 'running' | 'verifying' | 'success' | 'failed' | 'skipped'

export interface AutonomousTask {
  id: string
  name: string
  /** 用户愿望：目标、约束与期望产物。 */
  prompt: string
  /** 可验证的验收标准。 */
  acceptance: string
  workingDir: string
  schedule: AutonomousSchedule
  intervalMinutes: number | null
  /** 模型完成后由主进程执行的真实验收命令；为空时只依赖模型自检。 */
  verifyCommand: string
  maxVerifyAttempts: number
  enabled: boolean
  conversationId: string | null
  nextRunAt: number | null
  lastRunAt: number | null
  lastStatus: string | null
  lastError: string | null
  failureCount: number
  maxSteps: number
  maxRunsPerDay: number
  createdAt: number
  updatedAt: number
}

export interface AutonomousTaskInput {
  id?: string
  name: string
  prompt: string
  acceptance?: string
  workingDir: string
  schedule?: AutonomousSchedule
  intervalMinutes?: number | null
  verifyCommand?: string
  maxVerifyAttempts?: number
  enabled?: boolean
  maxSteps?: number
  maxRunsPerDay?: number
}

export interface AutonomousRun {
  id: string
  taskId: string
  conversationId: string | null
  runId: string | null
  status: AutonomousRunStatus
  summary: string
  error: string | null
  startedAt: number
  finishedAt: number | null
}

/** 成功任务沉淀出的可复用经验，按项目路径或全局范围注入后续任务。 */
export interface Lesson {
  id: string
  scope: 'global' | 'project'
  projectPath: string | null
  title: string
  content: string
  sourceTaskId: string | null
  sourceRunId: string | null
  confidence: number
  useCount: number
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

/**
 * 消息以树形存储（parentId 指向父消息），而非线性数组。
 * 「编辑后重发」「重新生成」「会话分支」全部依赖这一结构，后期无法低成本改造。
 */
export interface Message {
  id: string
  conversationId: string
  parentId: string | null
  role: Role
  blocks: ContentBlock[]
  status: MessageStatus
  error: string | null
  providerId: string | null
  model: string | null
  usage: Usage | null
  /**
   * 产生这条消息时用户选择的协同 / 代码模式。
   * 旧数据没有该字段，统计时只能按是否绑定项目目录近似归类。
   */
  usageMode?: UsageMode | null
  createdAt: number
  updatedAt: number
}

/** 一个会话当前激活的叶子消息，决定渲染哪一条分支。 */
export interface ConversationState {
  conversationId: string
  activeLeafId: string | null
}

/* ------------------------------------------------------------------ */
/* 模型供应商                                                          */
/* ------------------------------------------------------------------ */

export type ProviderKind = 'openai-compatible' | 'openai-responses' | 'anthropic' | 'local-cli'

export interface Provider {
  id: string
  name: string
  kind: ProviderKind
  baseUrl: string
  /** 密钥不以明文入库；此处仅记录是否已配置。真实密钥由 safeStorage 保管。 */
  hasApiKey: boolean
  models: string[]
  enabled: boolean
  /** 数值越小优先级越高，网关按优先级路由与降级。 */
  priority: number
  /**
   * 随请求额外发送的 HTTP 头。部分网关/中转需要自定义头
   * （如 opencode 要求 x-opencode-session、企业代理要求追踪头），在此按供应商配置。
   * 自定义头优先级高于适配器默认头。
   */
  headers: Record<string, string>
  createdAt: number
  updatedAt: number
}

export interface ProviderInput {
  id?: string
  name: string
  kind: ProviderKind
  baseUrl: string
  apiKey?: string
  models: string[]
  enabled: boolean
  priority: number
  headers?: Record<string, string>
}

export interface ProviderTestResult {
  ok: boolean
  latencyMs: number
  message: string
}

/** MCP 服务实时状态（设置页列表的数据源，状态全部实测而来）。 */
export interface McpServerStatus {
  id: string
  name: string
  enabled: boolean
  /** ready=进程活着且工具已拉回；error=起不来或缺东西；disabled=开关关了。 */
  state: 'ready' | 'error' | 'disabled'
  toolCount: number
  tools: { name: string; description?: string }[]
  error?: string
  kind: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
}

/* ------------------------------------------------------------------ */
/* Agent 运行时事件                                                     */
/* ------------------------------------------------------------------ */

/**
 * 随消息发送的图片附件（IPC 线格式）。
 * 刻意不传 base64：粘贴的截图动辄数 MB，编成 base64 既膨胀 33% 又会在
 * IPC、结构化克隆、DB 写入上反复搬运。改为传原始字节，由主进程落盘，
 * 渲染层与 DB 之间只传递路径。
 */
export interface ImageAttachment {
  /** 仅允许常见图片类型，如 image/png、image/jpeg、image/webp、image/gif */
  mimeType: string
  /** 原始字节 */
  data: Uint8Array
}

/** 落盘后的图片引用：DB 里的 image 块与运行时的请求都用它，file 为相对路径。 */
export interface StoredImage {
  mimeType: string
  /** 形如 `<conversationId>/<uuid>.png`，相对于 userData/images */
  file: string
}

/** 上下文窗口的静态开销（不含会话消息），由主进程实测后回传。 */
export interface ContextStatics {
  /** 本地工具 schema 序列化后的 token 估算 */
  systemTools: number
  /** MCP 工具 schema 序列化后的 token 估算 */
  mcp: number
  skills: number
  /** 本轮实际拼装的系统提示长度 */
  systemPrompt: number
  memory: number
}

/**
 * 模型端点的工作优先级（由高到低）。主进程内部用于 providers/scheduler.ts
 * 的排队与抢占；渲染端不需要传，缺省按前台 chat 处理。
 */
export type WorkPriority = 'approval' | 'chat' | 'task' | 'proactive' | 'compaction' | 'background'

export interface SendPayload {
  conversationId: string
  /** 新消息挂载到哪个父消息下；为 null 表示作为根消息（新分支起点）。 */
  parentMessageId: string | null
  content: string
  /** 随消息一起发送的图片（如从剪贴板粘贴的截图），以原始字节表达。 */
  images?: ImageAttachment[]
  providerId?: string
  model?: string
  /** 发送时侧边栏的协同 / 代码模式，用于让 Token 统计按真实选择归类。 */
  viewMode?: UsageMode
  /** 开启隔离分支 (Worktree) */
  worktree?: boolean
  /** 主进程内部：该轮请求的模型调度优先级（自主任务/后台任务用）。 */
  priority?: WorkPriority
  /** 主进程内部：是否允许为前台任务抢占让路并重新入队。 */
  preemptible?: boolean
}

/** 主进程内部使用的发送请求：图片已落盘，只剩路径。 */
export interface AgentSendRequest extends Omit<SendPayload, 'images'> {
  images?: StoredImage[]
}

/** 模型维护的任务清单项；todo_write 每次提交完整清单覆盖旧值。 */
export interface TodoItem {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export type AgentEvent =
  | {
      type: 'run_start'
      runId: string
      conversationId: string
      userMessageId: string
      assistantMessageId: string
      /**
       * 刚落库的用户消息。图片此时已带 file 路径，渲染层可直接用它渲染气泡，
       * 无需自己猜内容——也避免乐观渲染与真实落库结果出现偏差。
       */
      userMessage: Message
    }
  | { type: 'text_delta'; runId: string; conversationId: string; messageId: string; text: string }
  | {
      type: 'reasoning_delta'
      runId: string
      conversationId: string
      messageId: string
      text: string
    }
  | {
      type: 'tool_use'
      runId: string
      conversationId: string
      messageId: string
      toolUseId: string
      name: string
      input: unknown
    }
  | {
      type: 'tool_result'
      runId: string
      conversationId: string
      messageId: string
      toolUseId: string
      content: string
      isError: boolean
      image?: ToolResultImage
    }
  | {
      type: 'approval_required'
      runId: string
      conversationId: string
      messageId: string
      toolUseId: string
      name: string
      input: unknown
      reason: string
      /**
       * critical：硬红线（删 .git / 删库 / 无 WHERE 删除 / 强制推送等），
       * 必须人工逐次确认，任何自动放行与「始终允许」都不生效。
       */
      severity?: 'normal' | 'critical'
      /** 该审批是否允许被自治等级自动放行；硬红线恒为 false。 */
      autoApprovable?: boolean
    }
  | {
      type: 'subagent_start'
      runId: string
      conversationId: string
      messageId: string
      toolUseId: string
      task: string
    }
  | {
      type: 'subagent_done'
      runId: string
      conversationId: string
      messageId: string
      toolUseId: string
      task: string
      isError: boolean
    }
  | { type: 'usage'; runId: string; conversationId: string; messageId: string; usage: Usage }
  | {
      type: 'provider_switched'
      runId: string
      conversationId: string
      fromProviderName: string
      providerName: string
      model: string
      reason: string
    }
  | {
      type: 'retry_status'
      runId: string
      conversationId: string
      providerName: string
      attempt: number
      maxAttempts: number
      waitMs: number
      reason: string
    }
  | {
      type: 'message_done'
      runId: string
      conversationId: string
      messageId: string
      status: MessageStatus
    }
  | {
      type: 'run_error'
      runId: string
      conversationId: string
      messageId: string
      error: string
    }
  | {
      type: 'run_end'
      runId: string
      conversationId: string
      /** 该会话（含正在跑的）还剩几个排队项。会话被删除时为 0。 */
      queued: number
    }
  /**
   * 轮次进入等待队列：同会话已有回合在跑，本轮排在它后面。
   * 渲染层据此把消息标成「排队中」，而不是凭空消失。
   */
  | {
      type: 'run_queued'
      runId: string
      conversationId: string
      userMessageId: string
      /** 前面还有几个回合在等（含正在跑的那个） */
      position: number
      userMessage: Message
    }
  | {
      type: 'todo_update'
      runId: string
      conversationId: string
      messageId: string
      items: TodoItem[]
    }
  /** 后台分身（AlterEgo）完成 / 失败 / 等待审批时向主会话（Meta）汇报。 */
  | {
      type: 'delegated_task_report'
      /** 父会话 id，不是分身自己的隐藏子会话 */
      conversationId: string
      taskId: string
      childConversationId: string
      state: 'running' | 'waiting_for_approval' | 'idle' | 'failed' | 'canceled'
      report: string
      error?: string
    }

export interface ApprovalDecision {
  runId: string
  toolUseId: string
  approved: boolean
  /** 允许后是否对该工具永久放行。 */
  alwaysAllow?: boolean
}

/**
 * 某会话的实时运行态快照（主进程权威来源）。
 *
 * 渲染层切走会话期间只维护内存里的运行态，一旦渲染层状态丢失或消息内容
 * 落后于主进程，切回来就会显示「没有进度」。openConversation 用这份快照
 * 重建运行态，不依赖历史事件是否被完整收到。
 */
export interface ConversationRuntimeState {
  conversationId: string
  /** 正在跑（或排队中最新）的 runId；null 表示该会话空闲。 */
  runId: string | null
  /** 正在流式输出的助手消息 id，用于切回来后继续渲染「生成中」。 */
  streamingMessageId: string | null
  /** 该会话队列里还剩几项（不含正在跑的那一轮）。 */
  queued: number
  /** 正在跑那一轮的实时任务清单。 */
  todos: TodoItem[]
  /**
   * 正在流式输出的助手消息的实时内容块。
   * 流式正文只在工具批次边界落库，切回会话时 DB 里可能还是空的，
   * 靠这份内存副本才能立刻看到已生成的内容，而不是「还在跑但一片空白」。
   */
  liveBlocks: ContentBlock[]
  /** 该会话挂起中的审批（切走期间弹窗不会丢）。 */
  approvals: {
    runId: string
    toolUseId: string
    name: string
    input: unknown
    reason: string
    severity: 'normal' | 'critical'
    autoApprovable: boolean
  }[]
}

/* ------------------------------------------------------------------ */
/* 应用信息                                                            */
/* ------------------------------------------------------------------ */

export interface AppInfo {
  name: string
  version: string
  electron: string
  node: string
  chrome: string
  platform: string
  userDataPath: string
  dbPath: string
  username?: string
  /** 安装目录（app.getAppPath 上级）。E盘Program Files场景靠它定位。 */
  installPath?: string
  /** 安装目录是否可写。false=Program Files类目录，自动更新会静默失败。 */
  installWritable?: boolean
  /** 更新日志路径（electron-log文件），设置页“导出更新日志”用。 */
  logPath?: string
  /** 更新通道：github=走Releases，generic=被SHANGBO_UPDATE_FEED_URL覆盖，none=开发态。 */
  updateChannel?: 'github' | 'generic' | 'none'
  /** C 语言原生内核引擎状态与架构 */
  cCoreEngine?: CCoreEngineStatus
}

export interface CCoreEngineStatus {
  available: boolean
  daemonRunning: boolean
  executablePath: string | null
  version: string
  engine: string
  metrics?: {
    totalCalls: number
    successCalls: number
    failedCalls: number
    averageLatencyMs: number
  }
}

/* ------------------------------------------------------------------ */
/* 应用自更新                                                          */
/* ------------------------------------------------------------------ */

/**
 * 更新状态机。只允许以下迁移：
 * unsupported | idle → checking → available | notAvailable | error
 * available → downloading → ready → installing
 * 任意中间态出错都回到 error，手动重试可从 error 重新进入 checking。
 */
export type UpdateStatus =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'notAvailable'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error'

export interface UpdateState {
  status: UpdateStatus
  /** 当前已安装版本，来自主进程 app.getVersion()。 */
  currentVersion: string
  /** 远端版本，仅在 available/downloading/ready 时有意义。 */
  newVersion?: string
  releaseNotes?: string
  releaseDate?: string
  /** 下载进度百分比 0–100。 */
  percent?: number
  /** 已下载字节数。 */
  transferred?: number
  /** 总字节数。 */
  total?: number
  /** error 状态下的可读原因。 */
  error?: string
  /** unsupported 状态下的说明（开发态没有 app-update.yml）。 */
  reason?: string
  /** 最近一次成功发起检查的时间戳。 */
  checkedAt?: number
  /** 本次状态生成时间戳，渲染层用它丢弃乱序到达的旧事件。 */
  updatedAt: number
}

/* ------------------------------------------------------------------ */
/* 多会话态势板与 Git Diff / 安全回滚（T3 控制面）                       */
/* ------------------------------------------------------------------ */

export type ActiveSessionStatus = 'waiting_approval' | 'running' | 'queued'

export interface ActiveSessionSummary {
  conversationId: string
  title: string
  workingDir: string | null
  providerId: string | null
  model: string | null
  runId: string | null
  queued: number
  pendingApprovals: number
  status: ActiveSessionStatus
}

export type GitDiffFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'

export interface GitDiffFile {
  path: string
  status: GitDiffFileStatus
  staged: boolean
  insertions: number
  deletions: number
}

export interface WorkspaceDiffSnapshot {
  isGitRepo: boolean
  branch: string
  clean: boolean
  files: GitDiffFile[]
  patch: string
  truncated: boolean
}

export interface GitRollbackResult {
  ok: boolean
  restoredFiles: string[]
  removedUntracked: string[]
  backupRef: string | null
  error?: string
}
