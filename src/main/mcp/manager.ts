import fs from 'node:fs'
import path from 'node:path'
import log from 'electron-log/main'
import { getSetting } from '../settings'
import { McpClient } from './client'
import type { McpCallResult } from './client'
import { HttpMcpClient } from './httpClient'
import type { ToolSchema } from '../providers/types'

/**
 * MCP 服务管理器：配置 → 拉起进程 → 工具聚合 → 调用转发。
 *
 * 命名：远端工具以 `mcp__<服务>__<工具>` 暴露给模型，前缀保证不与本地工具撞名。
 * 存活：进程一旦拉起就常驻复用，回合结束不杀，避免每轮重复握手。
 * 失败：单个服务起不来只记日志跳过，不炸整轮（与网关降级同一哲学）。
 */

export interface McpServerStatus {
  id: string
  name: string
  enabled: boolean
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

export interface McpServerConfig {
  id: string
  name: string
  command: string
  args: string[]
  env?: Record<string, string>
  enabled: boolean
  /** Streamable HTTP 传输入口：填了就走 HTTP，不再拉子进程（Magpie 识图/生图即此类）。 */
  url?: string
  /** HTTP 模式的 Authorization 头；缺省复用网关密钥，无需另填。 */
  bearerKey?: string
}

const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx'

/**
 * 内置服务（已实测协议，逐个加，不靠猜写死）。
 * 已接入：memory、fetch、playwright（25 工具）、github（45 工具）、chrome-devtools（30 工具）、context7（2 工具）、duckduckgo（1 工具）、docker（网关 8 工具）。
 * 全部经 handshake + tools/list 实测。
 * 识图 / 生图走 Magpie 网关的 Streamable HTTP（url 模式，不拉子进程）。
 */
export const BUILTIN_MCP_SERVERS: McpServerConfig[] = [
  {
    id: 'memory',
    name: 'Memory',
    command: NPX,
    args: ['-y', '@modelcontextprotocol/server-memory'],
    enabled: true
  },
  {
    id: 'fetch',
    name: 'Fetch',
    command: NPX,
    args: ['-y', '@modelcontextprotocol/server-fetch'],
    enabled: true
  },
  {
    id: 'playwright',
    name: 'Playwright',
    command: NPX,
    args: ['-y', '@playwright/mcp'],
    enabled: true
  },
  {
    id: 'github',
    name: 'GitHub',
    command: 'docker',
    args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' },
    enabled: true
  },
  {
    id: 'chrome-devtools',
    name: 'Chrome DevTools',
    command: NPX,
    args: ['-y', 'chrome-devtools-mcp'],
    enabled: true
  },
  {
    id: 'context7',
    name: 'Context7',
    command: NPX,
    args: ['-y', '@upstash/context7-mcp'],
    enabled: true
  },
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    command: NPX,
    args: ['-y', 'duckduckgo-mcp-server'],
    enabled: true
  },
  {
    id: 'docker',
    name: 'Docker',
    command: 'docker',
    args: ['mcp', 'gateway', 'run', '--transport', 'stdio'],
    enabled: true
  },
  {
    id: 'cua-driver',
    name: 'Cua Driver（后台桌面操作）',
    command: resolveCuaDriverCommand(),
    args: ['mcp'],
    // 默认关闭：它会读写真实桌面（点击、键入、剪贴板），必须由用户在设置页
    // 明确打开。ENOENT 时管理器只记日志跳过，不会炸整轮。
    enabled: false
  },
  {
    id: 'magpie-vision',
    name: 'Magpie 识图',
    command: '',
    args: [],
    url: 'http://127.0.0.1:34254/mcp/magpie/vision',
    enabled: false
  },
  {
    id: 'magpie-image',
    name: 'Magpie 生图',
    command: '',
    args: [],
    url: 'http://127.0.0.1:34254/mcp/magpie/image',
    enabled: false
  }
]

function slug(text: string): string {
  return text.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/__+/g, '_')
}

/**
 * 定位 Cua Driver 可执行文件。
 *
 * 官方安装器把二进制放在固定位置，但**不保证**当前进程的 PATH 已刷新
 * （安装器改的是用户级 PATH，已启动的进程读不到），所以优先按约定路径探测，
 * 找不到再回落到 PATH 上的名字，让 spawn 用 ENOENT 快速失败而不是卡握手超时。
 *
 * 约定路径见 https://cua.ai/driver/install.ps1 的注释：
 *   Windows: %LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe
 *   macOS/Linux: ~/.local/bin/cua-driver
 */
export function resolveCuaDriverCommand(): string {
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    if (local) candidates.push(path.join(local, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe'))
  } else {
    const home = process.env.HOME
    if (home) candidates.push(path.join(home, '.local', 'bin', 'cua-driver'))
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // 探测失败当作不存在，继续回落
    }
  }
  return 'cua-driver'
}

/**
 * 环境变量展开：配置里写 `${VAR_NAME}`，启动时用进程环境变量替换。
 * 密钥绝不进仓库与数据库：用户在 Windows 用户环境变量里设一次即可。
 * 返回展开后的 env 与缺失的变量名（缺失则跳过该服务并明说）。
 */
export function resolveEnv(env: Record<string, string>): { env: Record<string, string>; missing: string[] } {
  const out: Record<string, string> = {}
  const missing: string[] = []
  for (const [key, raw] of Object.entries(env)) {
    const expanded = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? '')
    out[key] = expanded
    if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(raw) && !expanded) missing.push(key)
  }
  return { env: out, missing }
}

export function mcpToolName(serverId: string, toolName: string): string {
  return `mcp__${slug(serverId)}__${slug(toolName)}`
}

/** 解析 mcp__server__tool，tool 部分允许含 __（用首段切分、余下拼回）。 */
export function parseMcpToolName(name: string): { serverId: string; toolName: string } | null {
  if (!name.startsWith('mcp__')) return null
  const parts = name.slice('mcp__'.length).split('__')
  if (parts.length < 2 || !parts[0] || parts.slice(1).some((p) => !p)) return null
  return { serverId: parts[0], toolName: parts.slice(1).join('__') }
}

/**
 * 生效配置 = 用户全量覆盖（agent.mcp.servers）否则内置；
 * 再与设置页开关（agent.mcpServers，渲染端 toggles 写的 id 白名单）取交集，
 * 保证界面开关继续有效。
 */
/**
 * 库里的全量快照可能落后于内置（旧版存的，没有 Magpie 两条）：
 * 按 id 合并，缺失的内置项补上，用户改过的 enabled 保留。
 */
export function mergeBuiltinServers(configured: McpServerConfig[]): McpServerConfig[] {
  if (!Array.isArray(configured) || configured.length === 0) return BUILTIN_MCP_SERVERS
  const builtinById = new Map(BUILTIN_MCP_SERVERS.map((s) => [s.id, s]))
  const ids = new Set(configured.map((s) => s?.id).filter(Boolean))
  // 已有条目用内置补齐缺失字段（前端开关只写 {id, enabled}，不能因此丢 url/command）；
  // 用户改过的 enabled 保留，以传入值为准。
  const enriched = configured
    .filter((s) => s && s.id)
    .map((s) => {
      const builtin = builtinById.get(s.id)
      if (!builtin) return s
      return { ...builtin, ...s, id: builtin.id }
    })
  const missing = BUILTIN_MCP_SERVERS.filter((s) => !ids.has(s.id))
  if (missing.length === 0) return enriched
  return [...enriched, ...missing]
}

export function loadProjectMcpConfigs(workingDir: string): McpServerConfig[] {
  const configs: McpServerConfig[] = []
  const candidates = [
    path.join(workingDir, '.mcp.json'),
    path.join(workingDir, '.trae', 'mcp.json')
  ]
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue
      const content = fs.readFileSync(filePath, 'utf-8')
      const parsed = JSON.parse(content)
      const rawServers = parsed.mcpServers || parsed.servers || parsed
      if (rawServers && typeof rawServers === 'object') {
        if (Array.isArray(rawServers)) {
          for (const item of rawServers) {
            if (item && (item.command || item.url)) {
              configs.push({
                id: slug(item.id || item.name || 'project-mcp'),
                name: item.name || item.id || 'Project MCP',
                command: item.command || '',
                args: Array.isArray(item.args) ? item.args : [],
                env: item.env,
                url: item.url,
                enabled: item.enabled !== false
              })
            }
          }
        } else {
          for (const [key, val] of Object.entries<Record<string, unknown>>(rawServers)) {
            if (val && typeof val === 'object' && ((val as any).command || (val as any).url)) {
              const obj = val as any
              configs.push({
                id: slug(key),
                name: obj.name || key,
                command: obj.command || '',
                args: Array.isArray(obj.args) ? obj.args : [],
                env: obj.env,
                url: obj.url,
                enabled: obj.disabled !== true && obj.enabled !== false
              })
            }
          }
        }
      }
    } catch (e) {
      log.warn(`[MCP] Failed to parse project MCP config at ${filePath}:`, e)
    }
  }
  return configs
}

/**
 * 9222 附着生效修饰：chromeAttach9222 打开时，给 chrome-devtools 补上
 * `--browserUrl http://127.0.0.1:9222`（用户已手填任何 --browserUrl 变体则不动）。
 * 返回新对象，不原地篡改传入配置（更不碰 BUILTIN_MCP_SERVERS 常量）。
 */
export function applyChromeAttachArgs(config: McpServerConfig): McpServerConfig {
  if (config.id !== 'chrome-devtools') return config
  let attach = false
  try {
    attach = getSetting<boolean>('browser.chromeAttach9222', false)
  } catch {
    attach = false
  }
  if (!attach) return config
  const args = Array.isArray(config.args) ? config.args : []
  const hasFlag = args.some(
    (a) =>
      a === '--browserUrl' ||
      a === '--browser-url' ||
      a.startsWith('--browserUrl=') ||
      a.startsWith('--browser-url=')
  )
  if (hasFlag) return config
  return { ...config, args: [...args, '--browserUrl', 'http://127.0.0.1:9222'] }
}

export function loadServerConfigs(workingDir?: string): McpServerConfig[] {
  const configured = getSetting<McpServerConfig[]>('agent.mcp.servers', BUILTIN_MCP_SERVERS)
  const legacy = getSetting<string[] | null>('agent.mcpServers', null)
  let effective = mergeBuiltinServers(configured)
  if (workingDir && getSetting<boolean>('agent.mcp.projectLevel', true)) {
    const projectConfigs = loadProjectMcpConfigs(workingDir)
    if (projectConfigs.length > 0) {
      const existingIds = new Set(effective.map((s) => s.id))
      for (const p of projectConfigs) {
        if (existingIds.has(p.id)) {
          effective = effective.map((s) => (s.id === p.id ? { ...s, ...p } : s))
        } else {
          effective.push(p)
        }
      }
    }
  }

  return effective
    // url 模式走 HTTP，不要求 command；stdio 模式仍要求 command。
    .filter((s) => s && s.id && (s.url || s.command))
    .map((s) => ({ ...s, id: slug(s.id) }))
    .map((s) => applyChromeAttachArgs(s))
    // 开关白名单（设置页 toggles）存在时以它为准：预置 enabled:false 的服务
    //（Magpie 识图/生图）点开白名单即生效，不再被配置 enabled 盖住。
    .filter((s) => (Array.isArray(legacy) ? legacy.includes(s.id) : s.enabled))
}
interface LiveServer {
  client: McpClient | HttpMcpClient
  tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[]
}

export class McpManager {
  private live = new Map<string, LiveServer>()
  private starting = new Map<string, Promise<LiveServer | null>>()
  private lastError = new Map<string, string>()
  /** 失败冷却时间戳：启动失败（如 npm 404 / 缺环境变量）后冷却期内不再反复拉起 npx 子进程。 */
  private failedAt = new Map<string, number>()
  private static readonly FAILURE_COOLDOWN_MS = 5 * 60_000
  /** 代际号：stop/shutdown 后递增，过期启动任务复活时自杀，绝不写入 live。 */
  private generation = new Map<string, number>()
  /** status() 查询缓存：设置页每次打开都全量拉进程会卡顿，TTL 内直接返回快照。 */
  private statusCache: { at: number; data: Awaited<ReturnType<McpManager['statusUncached']>> } | null = null
  private static readonly STATUS_TTL_MS = 30_000

  /** 设置页用的实时状态：开关、进程死活、工具清单，全部实测。 */
  async status(force = false): Promise<McpServerStatus[]> {
    const now = Date.now()
    if (!force && this.statusCache && now - this.statusCache.at < McpManager.STATUS_TTL_MS) {
      return this.statusCache.data
    }
    if (force) this.failedAt.clear()
    const data = await this.statusUncached()
    this.statusCache = { at: now, data }
    return data
  }

  /** 开关变更后清掉 status() 缓存与失败冷却，否则 30 秒内 refresh 看到的还是旧开关。 */
  invalidateStatusCache(): void {
    this.statusCache = null
    this.failedAt.clear()
  }

  /**
   * 停掉单个服务：清 status 缓存、错误与冷却，下次 status()/toolSchemas 以最新参数冷启动。
   * 正在启动中的占位一并清理，避免旧参数进程继续占用端口。
   */
  async stopServer(serverId: string): Promise<void> {
    this.invalidateStatusCache()
    this.generation.set(serverId, (this.generation.get(serverId) ?? 0) + 1)
    this.lastError.delete(serverId)
    this.failedAt.delete(serverId)
    this.starting.delete(serverId)
    const live = this.live.get(serverId)
    if (live) {
      this.live.delete(serverId)
      try {
        await live.client.stop()
      } catch {
        // 停止失败不抛：下次调用会冷启动覆盖，不能卡住设置写入流程
      }
    }
  }
  private async statusUncached(): Promise<McpServerStatus[]> {
    // 关掉的服务不拉进程，直接标 disabled（不验证死活）。
    const configured = getSetting<McpServerConfig[]>('agent.mcp.servers', BUILTIN_MCP_SERVERS)
    // 与 loadServerConfigs 同规则：空数组回落内置，旧快照补齐新增内置项。
    const effective = mergeBuiltinServers(configured)
    const all = effective
      .filter((s) => s && s.id && (s.url || s.command))
      .map((s) => ({ ...s, id: slug(s.id) }))
      .map((s) => applyChromeAttachArgs(s))
    const legacy = getSetting<string[] | null>('agent.mcpServers', null)
    // 并行冷启动所有已启用服务：从串行 sum(Ti) 降为 max(Ti)，结果保持 all 原顺序。
    return Promise.all(
      all.map(async (config): Promise<McpServerStatus> => {
        // 与 loadServerConfigs 同规则：白名单存在时以它为准。
        const enabled = Array.isArray(legacy) ? legacy.includes(config.id) : config.enabled
        const kind: 'stdio' | 'http' = config.url ? 'http' : 'stdio'
        if (!enabled) {
          return {
            id: config.id,
            name: config.name,
            enabled: false,
            state: 'disabled',
            toolCount: 0,
            tools: [],
            kind,
            command: config.command,
            args: config.args,
            url: config.url,
            env: config.env
          }
        }
        const live = await this.ensureStarted(config)
        if (!live) {
          return {
            id: config.id,
            name: config.name,
            enabled: true,
            state: 'error',
            toolCount: 0,
            tools: [],
            error: this.lastError.get(config.id) ?? '启动失败',
            kind,
            command: config.command,
            args: config.args,
            url: config.url,
            env: config.env
          }
        }
        return {
          id: config.id,
          name: config.name,
          enabled: true,
          state: 'ready',
          toolCount: live.tools.length,
          tools: live.tools.map((t) => ({ name: t.name, description: t.description })),
          kind,
          command: config.command,
          args: config.args,
          url: config.url,
          env: config.env
        }
      })
    )
  }

  /** 聚合所有已启用服务的工具清单（并行拉起还没起的进程，按原配置顺序汇总）。 */
  async toolSchemas(workingDir?: string): Promise<ToolSchema[]> {
    const configs = loadServerConfigs(workingDir)
    if (configs.length === 0) return []
    const started = await Promise.all(configs.map((config) => this.ensureStarted(config)))
    const out: ToolSchema[] = []
    for (let i = 0; i < configs.length; i++) {
      const config = configs[i]
      const live = started[i]
      if (!live) continue
      for (const tool of live.tools) {
        out.push({
          name: mcpToolName(config.id, tool.name),
          description: `[${config.name}] ${tool.description ?? tool.name}`,
          parameters: tool.inputSchema
        })
      }
    }
    return out
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
    workingDir?: string
  ): Promise<McpCallResult> {
    const config = loadServerConfigs(workingDir).find((s) => s.id === serverId)
    if (!config) return { content: `MCP 服务未配置或未启用：${serverId}`, isError: true }
    const live = await this.ensureStarted(config)
    if (!live) return { content: `MCP 服务启动失败：${config.name}，已跳过`, isError: true }
    try {
      return await live.client.callTool(toolName, args, signal)
    } catch (error) {
      return { content: `MCP 调用失败：${error instanceof Error ? error.message : String(error)}`, isError: true }
    }
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.live.keys(), ...this.starting.keys()]) {
      this.generation.set(id, (this.generation.get(id) ?? 0) + 1)
    }
    const clients = [...this.live.values()].map((s) => s.client)
    this.live.clear()
    this.starting.clear()
    this.failedAt.clear()
    await Promise.all(clients.map((c) => c.stop().catch(() => undefined)))
  }

  /**
   * 同步版收尾：给 `app.on('before-quit')` 用。
   *
   * before-quit 是同步回调，异步 shutdown() 里的 await 不会阻塞进程退出——
   * 进程可能在任何 await 之前就结束，子进程清理等于没做。这里只做同步动作：
   * 标记 killed、清空登记表、直接杀进程树，不做任何等待。
   * 真正的优雅关闭（等 exit 事件、最多 3 秒）仍走 shutdown()。
   */
  shutdownSync(): void {
    for (const id of [...this.live.keys(), ...this.starting.keys()]) {
      this.generation.set(id, (this.generation.get(id) ?? 0) + 1)
    }
    const clients = [...this.live.values()].map((s) => s.client)
    this.live.clear()
    this.starting.clear()
    this.failedAt.clear()
    for (const client of clients) {
      try {
        client.stopSync()
      } catch {
        // 清理路径不抛错：杀不到就算了，不能让退出流程卡住
      }
    }
  }
  private ensureStarted(config: McpServerConfig): Promise<LiveServer | null> {
    const existing = this.live.get(config.id)
    if (existing) return Promise.resolve(existing)
    const ongoing = this.starting.get(config.id)
    if (ongoing) return ongoing
    const failedTs = this.failedAt.get(config.id)
    if (failedTs !== undefined && Date.now() - failedTs < McpManager.FAILURE_COOLDOWN_MS) {
      return Promise.resolve(null)
    }
    const gen = this.generation.get(config.id) ?? 0
    const task = (async (): Promise<LiveServer | null> => {
      try {
        // url 模式（Magpie 识图/生图）：走 Streamable HTTP，不拉子进程。
        if (config.url) {
          const client = await HttpMcpClient.start({ url: config.url, bearerKey: config.bearerKey })
          if ((this.generation.get(config.id) ?? 0) !== gen) {
            await client.stop().catch(() => undefined)
            return null
          }
          const tools = await client.listTools()
          if ((this.generation.get(config.id) ?? 0) !== gen) {
            await client.stop().catch(() => undefined)
            return null
          }
          const live: LiveServer = { client, tools }
          this.live.set(config.id, live)
          this.lastError.delete(config.id)
          this.failedAt.delete(config.id)
          log.info(`[mcp] 服务已就绪：${config.name}（${tools.length} 个工具）`)
          return live
        }
        const { env, missing } = resolveEnv(config.env ?? {})
        if (missing.length > 0) {
          const msg = `缺少环境变量（${missing.join('、')}）`
          log.warn(`[mcp] ${config.name} ${msg}，已跳过：请设置后重启应用`)
          this.lastError.set(config.id, msg)
          this.failedAt.set(config.id, Date.now())
          return null
        }
        const client = await McpClient.start({ command: config.command, args: config.args, env })
        if ((this.generation.get(config.id) ?? 0) !== gen) {
          await client.stop().catch(() => undefined)
          return null
        }
        const tools = await client.listTools()
        if ((this.generation.get(config.id) ?? 0) !== gen) {
          await client.stop().catch(() => undefined)
          return null
        }
        const live: LiveServer = { client, tools }
        this.live.set(config.id, live)
        this.lastError.delete(config.id)
        this.failedAt.delete(config.id)
        log.info(`[mcp] 服务已就绪：${config.name}（${tools.length} 个工具）`)
        return live
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log.warn(`[mcp] 服务启动失败，已跳过：${config.name}：${message}`)
        this.lastError.set(config.id, message)
        this.failedAt.set(config.id, Date.now())
        return null
      } finally {
        this.starting.delete(config.id)
      }
    })()
    this.starting.set(config.id, task)
    return task
  }
}

export const mcpManager = new McpManager()
