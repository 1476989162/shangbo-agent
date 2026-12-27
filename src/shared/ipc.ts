/** 所有 IPC 通道名的唯一来源，主进程与 preload 必须同时引用此文件。 */
export const IPC = {
  conversationList: 'conversation:list',
  conversationCreate: 'conversation:create',
  conversationRename: 'conversation:rename',
  conversationDelete: 'conversation:delete',
  conversationMessages: 'conversation:messages',
  conversationSetLeaf: 'conversation:setLeaf',
  conversationSetWorkingDir: 'conversation:setWorkingDir',
  conversationSetMode: 'conversation:setMode',
  conversationSetModel: 'conversation:setModel',
  conversationExport: 'conversation:export',

  chatSend: 'chat:send',
  chatAbort: 'chat:abort',
  chatStopConversation: 'chat:stopConversation',
  chatSteerQueued: 'chat:steerQueued',
  chatApprove: 'chat:approve',
  chatRegenerate: 'chat:regenerate',

  chatEditQueued: 'chat:editQueued',
  chatCancelQueued: 'chat:cancelQueued',
  /** 某会话的实时运行态快照（切回会话时重建运行态用）。 */
  chatRuntimeState: 'chat:runtimeState',
  /** 全局多会话并发态势板（正在运行 / 等待审批 / 排队中）。 */
  chatActiveSessions: 'chat:activeSessions',

  agentEvent: 'agent:event',

  providerList: 'provider:list',
  providerUpsert: 'provider:upsert',
  providerDelete: 'provider:delete',
  providerTest: 'provider:test',
  providerFetchModels: 'provider:fetchModels',
  /** Model Autopilot：真实硬件探测 + 本地引擎健康状态 */
  providerAutopilotProbe: 'providers:autopilotProbe',
  /** Model Autopilot：真题验活（发一个真实的最小问题） */
  providerAutopilotVerify: 'providers:autopilotVerify',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  appInfo: 'app:info',
  appContextStatics: 'app:contextStatics',
  appGitBranch: 'git:branch',
  appGitBranches: 'git:branches',
  appGitSwitchBranch: 'git:switchBranch',
  appGitDiff: 'git:diff',
  appGitStatus: 'git:status',
  appGitDiffSummary: 'git:diffSummary',
  appGitRollback: 'git:rollback',
  appWindowTheme: 'app:windowTheme',
  windowHide: 'window:hide',
  windowQuit: 'window:quit',
  browserClearData: 'browser:clearData',
  browserChromeStatus: 'browser:chromeStatus',
  browserChromeDetails: 'browser:chromeDetails',
  browserLaunchChrome: 'browser:launchChrome',
  computerProbe: 'computer:probe',
  appToggleDevTools: 'app:toggleDevTools',
  appOpenPath: 'app:openPath',
  appExecCommand: 'app:execCommand',
  configExport: 'config:export',
  configImport: 'config:import',
  conversationsExportAll: 'conversations:exportAll',

  dialogPickFolder: 'dialog:pickFolder',
  usageGetStats: 'usage:getStats',

  /** 右侧查看器：受限读文件（仅当前工程目录内，私有目录禁入）。 */
  fileRead: 'file:read',
  /** 右侧查看器：列目录（默认当前工程目录）。 */
  fileList: 'file:list',
  /** 用系统默认应用打开文件（仅当前工程目录内）。 */
  fileOpen: 'file:open',

  mcpStatus: 'mcp:status',

  updateStatus: 'update:status',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  updateEvent: 'update:event',

  remoteStatus: 'remote:status',
  remotePair: 'remote:pair',
  remoteDevices: 'remote:devices',
  remotePending: 'remote:pending',
  remoteConfirmPairing: 'remote:confirm-pairing',
  remoteDenyPairing: 'remote:deny-pairing',
  remoteRevoke: 'remote:revoke',
  remoteDisconnect: 'remote:disconnect',
  /** 本机中转身份指纹：用户据此配置服务器白名单。 */
  remoteIdentity: 'remote:identity',
  remoteEvent: 'remote:event',
  autonomousList: 'autonomous:list',
  autonomousSave: 'autonomous:save',
  autonomousDelete: 'autonomous:delete',
  autonomousSetEnabled: 'autonomous:setEnabled',
  autonomousRunNow: 'autonomous:runNow',
  autonomousRuns: 'autonomous:runs',
  autonomousPause: 'autonomous:pause',
  autonomousResume: 'autonomous:resume',
  autonomousStatus: 'autonomous:status',
  lessonsList: 'lessons:list',
  lessonsSave: 'lessons:save',
  lessonsDelete: 'lessons:delete',

  /** C 语言原生核心引擎 (C-Core) 状态与审计 */
  cCoreStatus: 'cCore:status',
  cCoreAudit: 'cCore:audit'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
