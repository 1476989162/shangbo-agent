import type {
  AgentMode,
  AgentEvent,
  AppInfo,
  ApprovalDecision,
  AutonomousRun,
  AutonomousTask,
  AutonomousTaskInput,
  CCoreEngineStatus,
  ContextStatics,
  Conversation,
  Lesson,
  Message,
  Provider,
  ProviderInput,
  ProviderTestResult,
  ActiveSessionSummary,
  GitRollbackResult,
  SendPayload,
  WorkspaceDiffSnapshot
} from './types'

/** 导出会话的结果，与主进程 exporter.ts 的 ExportResult 对应。 */
export interface ExportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  message?: string
}

/** 暴露给渲染进程的完整 API 契约；preload 必须逐项实现，渲染进程只依赖此类型。 */
export interface ShangboApi {
  conversation: {
    list(): Promise<Conversation[]>
    create(
      input?:
        | string
        | {
            title?: string
            workingDir?: string | null
            projectId?: string | null
            mode?: AgentMode | null
          }
    ): Promise<Conversation>
    rename(id: string, title: string): Promise<Conversation | null>
    remove(id: string): Promise<boolean>
    messages(id: string): Promise<{ messages: Message[]; activeLeafId: string | null }>
    setLeaf(conversationId: string, leafId: string): Promise<boolean>
    setWorkingDir(id: string, dir: string | null): Promise<Conversation | null>
    setMode(id: string, mode: AgentMode | null): Promise<Conversation | null>
    setModel(id: string, providerId: string | null, model: string | null): Promise<Conversation | null>
    export(id: string): Promise<ExportResult>
  }

  chat: {
    send(payload: SendPayload): Promise<{ runId: string }>
    abort(runId: string): Promise<boolean>
    /** 停止整个会话：中断正在跑的 + 清空排队。渲染层"停止"按钮走这里。 */
    stopConversation(conversationId: string): Promise<{ abortedRun: string | null; clearedQueued: number }>
    /** 排队消息转"指导当前轮"，注入正在跑回合的上下文。 */
    steerQueued(conversationId: string, userMessageId: string): Promise<boolean>
    approve(decision: ApprovalDecision): Promise<boolean>
    regenerate(assistantMessageId: string): Promise<{ runId: string }>
    /** 编辑一条排队中（尚未开跑）的消息文本。 */
    editQueued(conversationId: string, userMessageId: string, content: string): Promise<boolean>
    /** 撤回一条排队中的消息，同时删除其已落库的记录与图片。 */
    cancelQueued(conversationId: string, userMessageId: string): Promise<boolean>
    /** 某会话的实时运行态快照；切回会话时用它重建运行态并对账。 */
    runtimeState(conversationId: string): Promise<import('./types').ConversationRuntimeState>
    /** 获取当前所有活跃会话（运行中 / 等待审批 / 排队中）的并发态势快照。 */
    activeSessions(): Promise<ActiveSessionSummary[]>
    onEvent(handler: (event: AgentEvent) => void): void
    offEvent(): void
  }

  provider: {
    list(): Promise<Provider[]>
    upsert(input: ProviderInput): Promise<Provider>
    remove(id: string): Promise<boolean>
    test(id: string): Promise<ProviderTestResult>
    fetchModels(input: ProviderInput): Promise<string[]>
    /** 真实硬件探测 + 本地推理引擎健康 + 推荐模型 */
    autopilotProbe(): Promise<{
      hardware: {
        platform: string
        totalMemGB: number
        cpuCount: number
        gpuTier: string
        gpuMemGB: number | null
        gpuName?: string
        source: string
        vramNote?: string
      }
      health: {
        running: boolean
        loaded?: boolean
        model?: string
        maxContext?: number
        images?: boolean
        error?: string
        source?: 'health' | 'models'
        note?: string
      }
      pick: {
        model: string
        quant: string
        contextK: number
        kv: string
        expectedTps: string
        level: string
        comparesWith: string
        reason: string
      }
    }>
    /** 发一个真实最小问题验证本地模型可用性 */
    autopilotVerify(input: {
      baseUrl: string
      model: string
      apiKey?: string
    }): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }>
  }

  settings: {
    getAll(): Promise<Record<string, unknown>>
    set(key: string, value: unknown): Promise<boolean>
  }

  app: {
    info(): Promise<AppInfo>
    contextStatics(): Promise<ContextStatics>
    getGitBranch(dir: string | null): Promise<string>
    listGitBranches(dir: string | null): Promise<string[]>
    switchGitBranch(dir: string | null, branch: string): Promise<{ ok: boolean; branch?: string; error?: string }>
    getGitDiff(dir: string | null): Promise<string>
    getGitStatus(dir: string | null): Promise<string>
    getGitDiffSummary(dir: string | null, maxPatchBytes?: number): Promise<WorkspaceDiffSnapshot>
    rollbackGitFiles(dir: string | null, opts?: { files?: string[]; includeUntracked?: boolean }): Promise<GitRollbackResult>
    toggleDevTools(): Promise<boolean>
    openPath(path: string): Promise<string>
    execCommand(command: string, dir?: string | null): Promise<{ stdout: string; stderr: string; exitCode: number }>
    /** 让原生标题栏跟随应用主题，避免深色界面配浅色窗口按钮。 */
    setWindowTheme(theme: 'light' | 'dark'): Promise<boolean>
    hideWindow(): Promise<boolean>
    quit(): Promise<boolean>
  }

  browser: {
    clearData(): Promise<boolean>
    chromeStatus(): Promise<{ connected: boolean }>
    chromeDetails(): Promise<{ connected: boolean; browser?: string; webSocketDebuggerUrl?: string }>
    launchChrome(): Promise<
      | { ok: true; alreadyRunning: true; browser?: string; message: string }
      | { ok: true; alreadyRunning: false; profileDir: string; browser?: string }
      | { ok: false; error: string }
    >
  }

  computer: {
    probe(): Promise<{
      agentDesktop: { available: boolean; binary: string | null; reason?: string }
      nutJs: { available: boolean; error?: string }
      emergencyStop: { accelerator: string; displayLabel: string; registered: boolean }
    }>
  }

  backup: {
    exportConfig(): Promise<{ ok: boolean; path?: string; message?: string }>
    importConfig(): Promise<{ ok: boolean; message?: string }>
    exportAllConversations(): Promise<{ ok: boolean; path?: string; message?: string }>
  }

  dialog: {
    /** 系统目录选择对话框，取消返回 null。 */
    pickFolder(): Promise<string | null>
  }

  file: {
    /** 受限读文件：仅当前会话工程目录内，返回 base64 / 文本 / 文档 HTML。 */
    read(
      conversationId: string,
      relPath: string
    ): Promise<{
      name: string
      mime: string
      size: number
      text: string | null
      dataUrl: string | null
      html: string | null
      truncated: boolean
    }>
    /** 受限列目录：默认当前工程目录。 */
    list(
      conversationId: string,
      relPath?: string
    ): Promise<{ dir: string; entries: { name: string; isDirectory: boolean; size: number }[] }>
    /** 用系统默认应用打开（仅工程目录内）。 */
    open(conversationId: string, relPath: string): Promise<boolean>
  }

  usage: {
    getStats(days: number): Promise<import('./types').UsageSummaryStats>
  }

  mcp: {
    /** 各 MCP 服务实时状态（是否启用、进程是否活着、工具清单）。 */
    status(): Promise<import('./types').McpServerStatus[]>
  }

  update: {
    /** 当前更新状态机快照，渲染层打开设置页时先拉一次。 */
    status(): Promise<import('./types').UpdateState>
    /** 主动检查更新。manual 由 preload 固定为 true，渲染层无法伪装成自动检查。 */
    check(): Promise<import('./types').UpdateState>
    /** 下载已发现的更新（未处于 available 状态时主进程会拒绝）。 */
    download(): Promise<import('./types').UpdateState>
    /** 退出并安装已下载完成的更新；未 ready 时不执行。 */
    install(): Promise<import('./types').UpdateState>
    onEvent(handler: (state: import('./types').UpdateState) => void): void
    offEvent(): void
  }

  remote: {
    /** 远程状态（开关、连接状态、在线手机数），设置页轮询/订阅用。 */
    status(): Promise<{ enabled: boolean; status: string; detail: string }>
    /** 申请配对：返回二维码文本（含中转地址+配对码+桌面公钥指纹）。 */
    pair(phoneName?: string): Promise<{ qrText: string; code: string; expiresAt: number; fingerprint: string }>
    /** 已配对设备列表。 */
    devices(): Promise<{ id: string; name: string; createdAt: number; lastSeenAt: number | null }[]>
    /** 待确认的配对请求：手机扫码后需桌面人工确认。 */
    pending(): Promise<{ deviceName: string; phonePubB64: string; phoneToken: string; fingerprint: string; receivedAt: number }[]>
    /** 确认配对：派生会话密钥并通知中转放行手机。 */
    confirmPairing(phoneToken: string): Promise<{ deviceId: string; fingerprint: string }>
    /** 拒绝配对：丢弃请求并断开该手机。 */
    denyPairing(phoneToken: string): Promise<boolean>
    /** 吊销设备。 */
    revoke(id: string): Promise<boolean>
    /** 一键断开所有远程设备并关闭远程功能。 */
    disconnect(): Promise<boolean>
    /** 本机中转身份指纹：填到中转 RELAY_ALLOWED_DESKTOPS 后，中转只服务本机。 */
    identity(): Promise<{ publicKeyB64: string; fingerprint: string }>
    onEvent(handler: (status: string, detail: string) => void): void
    offEvent(): void
  }

  autonomous: {
    list(): Promise<AutonomousTask[]>
    save(input: AutonomousTaskInput): Promise<AutonomousTask>
    remove(id: string): Promise<boolean>
    setEnabled(id: string, enabled: boolean): Promise<AutonomousTask | null>
    runNow(id: string): Promise<{ runRecordId: string; conversationId: string }>
    runs(taskId?: string): Promise<AutonomousRun[]>
    pause(): Promise<boolean>
    resume(): Promise<boolean>
    status(): Promise<{ paused: boolean; enabled: boolean }>
  }

  lessons: {
    list(projectPath?: string | null): Promise<Lesson[]>
    save(input: {
      id?: string
      scope?: 'global' | 'project'
      projectPath?: string | null
      title: string
      content: string
      confidence?: number
    }): Promise<Lesson>
    remove(id: string): Promise<boolean>
  }

  cCore: {
    status(): Promise<CCoreEngineStatus>
    audit(command: string): Promise<unknown>
  }
}
