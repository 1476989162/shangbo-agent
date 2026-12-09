import { spawn } from 'node:child_process'
import { execCliFileAsync, resolveCliNoShell } from '../tools/cliBridge'
import {
  textOf,
  type CompletionRequest,
  type LLMMessage,
  type ProviderAdapter,
  type ProviderContext,
  type StreamChunk
} from './types'

export type LocalCliBackend = 'claude' | 'codex' | 'opencode' | 'qoder'

export const SUPPORTED_LOCAL_CLIS: readonly LocalCliBackend[] = [
  'claude',
  'codex',
  'opencode',
  'qoder'
]

export interface ParsedLocalCliModel {
  cli: LocalCliBackend
  subModel: string | null
}

/**
 * 解析本地 CLI 模型标识：
 * - "claude" / "claude:sonnet" → { cli: 'claude', subModel: null | 'sonnet' }
 * - "codex" / "codex:o3"       → { cli: 'codex', subModel: null | 'o3' }
 * - "opencode" / "opencode:..." → { cli: 'opencode', subModel: ... }
 * - "qoder"                    → { cli: 'qoder', subModel: null }
 */
export function parseLocalCliModel(model: string): ParsedLocalCliModel {
  const trimmed = model.trim()
  const sep = trimmed.indexOf(':')
  const rawCli = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim().toLowerCase()
  const subModel = sep === -1 ? null : trimmed.slice(sep + 1).trim() || null
  if ((SUPPORTED_LOCAL_CLIS as readonly string[]).includes(rawCli)) {
    return { cli: rawCli as LocalCliBackend, subModel }
  }
  throw new Error(
    `不支持的本地 CLI 标识「${model}」（支持：${SUPPORTED_LOCAL_CLIS.join(' / ')}，可选附带 :子模型名）。`
  )
}

/** 将会话消息折叠为传给本地 CLI 的纯文本提示词（不依赖第三方会话文件）。 */
export function buildCliPrompt(system: string | undefined, messages: LLMMessage[]): string {
  const parts: string[] = []
  if (system?.trim()) {
    parts.push(`[System]\n${system.trim()}`)
  }
  for (const msg of messages) {
    const body = textOf(msg.blocks).trim()
    if (!body) continue
    if (messages.length === 1 && msg.role === 'user' && !system?.trim()) {
      return body
    }
    const label = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'Tool'
    parts.push(`[${label}]\n${body}`)
  }
  return parts.join('\n\n').trim()
}

/** 构造各本地 CLI 的非交互流式启动参数（全部经 argv 传递，绝不经 shell 拼接）。 */
export function buildCliArgs(
  cli: LocalCliBackend,
  subModel: string | null,
  prompt: string
): string[] {
  switch (cli) {
    case 'claude': {
      const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
      if (subModel) args.push('--model', subModel)
      return args
    }
    case 'codex': {
      const args = ['exec', '--json']
      if (subModel) args.push('-m', subModel)
      args.push(prompt)
      return args
    }
    case 'opencode': {
      const args = ['run', '--format', 'json']
      if (subModel) args.push('-m', subModel)
      args.push(prompt)
      return args
    }
    case 'qoder': {
      return ['-p', prompt, '-o', 'json']
    }
  }
}

/**
 * 解析本地 CLI 单行输出（兼容 Claude stream-json、Codex JSONL、OpenCode/Qoder JSON 及纯文本兜底）。
 */
export function parseCliOutputLine(cli: LocalCliBackend, rawLine: string): StreamChunk[] {
  const line = rawLine.trim()
  if (!line) return []

  if (!line.startsWith('{')) {
    return [{ type: 'text', text: `${rawLine}\n` }]
  }

  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return [{ type: 'text', text: `${rawLine}\n` }]
  }

  const out: StreamChunk[] = []
  const eventType = typeof obj.type === 'string' ? obj.type : ''

  if (cli === 'claude') {
    // 1. Anthropic-style stream_event delta
    if (eventType === 'stream_event' && obj.event && typeof obj.event === 'object') {
      const ev = obj.event as Record<string, unknown>
      const delta = ev.delta as Record<string, unknown> | undefined
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        out.push({ type: 'text', text: delta.text })
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        out.push({ type: 'reasoning', text: delta.thinking })
      }
      return out
    }
    // 2. Complete assistant message block
    if (eventType === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as { content?: Array<Record<string, unknown>> }
      for (const block of msg.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          out.push({ type: 'text', text: block.text })
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          out.push({ type: 'reasoning', text: block.thinking })
        }
      }
      return out
    }
    // 3. Final result summary with usage
    if (eventType === 'result') {
      const u = obj.usage as Record<string, unknown> | undefined
      if (u) {
        const promptTokens = Number(u.input_tokens ?? 0)
        const completionTokens = Number(u.output_tokens ?? 0)
        if (promptTokens > 0 || completionTokens > 0) {
          out.push({
            type: 'usage',
            usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
          })
        }
      }
      return out
    }
    return out
  }

  if (cli === 'codex') {
    if (
      (eventType === 'item.completed' || eventType === 'item.updated') &&
      obj.item &&
      typeof obj.item === 'object'
    ) {
      const item = obj.item as Record<string, unknown>
      const itemType = typeof item.type === 'string' ? item.type : ''
      const text = typeof item.text === 'string' ? item.text : ''
      if (text) {
        if (itemType === 'reasoning') out.push({ type: 'reasoning', text })
        else if (itemType === 'agent_message' || itemType === 'message') {
          out.push({ type: 'text', text })
        }
      }
      return out
    }
    if (eventType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
      const u = obj.usage as Record<string, unknown>
      const promptTokens = Number(u.input_tokens ?? 0)
      const completionTokens = Number(u.output_tokens ?? 0)
      if (promptTokens > 0 || completionTokens > 0) {
        out.push({
          type: 'usage',
          usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
        })
      }
      return out
    }
    return out
  }

  // OpenCode / Qoder 通用 JSON 事件提取
  const part = (obj.part && typeof obj.part === 'object' ? obj.part : obj) as Record<string, unknown>
  if (typeof part.text === 'string' && part.text) {
    out.push({ type: 'text', text: part.text })
  } else if (typeof obj.result === 'string' && obj.result) {
    out.push({ type: 'text', text: obj.result })
  } else if (typeof obj.content === 'string' && obj.content) {
    out.push({ type: 'text', text: obj.content })
  }
  return out
}

/**
 * 本地 CLI 直连适配器（免 shell、零遥测、不读取第三方认证文件）。
 * 将本机已登录的 Claude Code / Codex / OpenCode / Qoder 作为一等模型后端接入尚搏 Agent，
 * 自动复用树形会话、流式渲染与手机端加密远程控制。
 */
export const localCliAdapter: ProviderAdapter = {
  kind: 'local-cli',

  async *stream(request: CompletionRequest, context: ProviderContext): AsyncGenerator<StreamChunk> {
    const { cli, subModel } = parseLocalCliModel(request.model)
    const prompt = buildCliPrompt(request.system, request.messages)
    if (!prompt) {
      yield { type: 'stop', reason: 'stop' }
      return
    }

    const resolved = resolveCliNoShell(cli)
    const cliArgs = buildCliArgs(cli, subModel, prompt)
    const finalArgs = resolved.entryArg ? [resolved.entryArg, ...cliArgs] : cliArgs
    // 支持在供应商自定义头里通过 x-working-dir 指定默认工作目录（否则继承主进程目录）
    const customCwd = context.headers?.['x-working-dir']?.trim() || undefined

    const child = spawn(resolved.file, finalArgs, {
      cwd: customCwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const onAbort = () => {
      try {
        child.kill()
      } catch {
        // 进程已退出时忽略
      }
    }
    if (context.signal.aborted) {
      onAbort()
      throw new Error('本地 CLI 调用已取消')
    }
    context.signal.addEventListener('abort', onAbort, { once: true })

    // 异步行队列：实时把子进程 stdout 推送给 async generator
    const queue: StreamChunk[] = []
    let notify: (() => void) | null = null
    let done = false
    let exitError: Error | null = null
    let stdoutBuf = ''
    let stderrBuf = ''
    let emittedText = false

    const pushChunk = (chunk: StreamChunk) => {
      if (chunk.type === 'text') emittedText = true
      queue.push(chunk)
      if (notify) {
        const fn = notify
        notify = null
        fn()
      }
    }

    const finish = (err?: Error) => {
      if (err && !exitError) exitError = err
      done = true
      if (notify) {
        const fn = notify
        notify = null
        fn()
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (raw: string) => {
      stdoutBuf += raw
      let nl = stdoutBuf.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).replace(/\r$/, '')
        stdoutBuf = stdoutBuf.slice(nl + 1)
        for (const chunk of parseCliOutputLine(cli, line)) {
          pushChunk(chunk)
        }
        nl = stdoutBuf.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (raw: string) => {
      if (stderrBuf.length < 8192) stderrBuf += raw
    })

    child.on('error', (err) => {
      finish(new Error(`启动本地 CLI「${cli}」失败（请确认已安装并在 PATH 中）：${err.message}`))
    })

    child.on('close', (code) => {
      if (stdoutBuf.trim()) {
        for (const chunk of parseCliOutputLine(cli, stdoutBuf.replace(/\r$/, ''))) {
          pushChunk(chunk)
        }
        stdoutBuf = ''
      }
      if (context.signal.aborted) {
        finish(new Error('本地 CLI 调用已取消'))
        return
      }
      if (code && code !== 0 && !emittedText) {
        const detail = stderrBuf.trim() || `退出码 ${code}`
        finish(new Error(`本地 CLI「${cli}」执行失败：${detail}`))
        return
      }
      finish()
    })

    try {
      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
        while (queue.length > 0) {
          yield queue.shift()!
        }
      }
      if (exitError) throw exitError
      yield { type: 'stop', reason: 'stop' }
    } finally {
      context.signal.removeEventListener('abort', onAbort)
      if (!child.killed && child.exitCode === null) {
        try {
          child.kill()
        } catch {
          // 忽略已退出进程
        }
      }
    }
  },

  async listModels(context: ProviderContext): Promise<string[]> {
    const detected: string[] = []
    await Promise.all(
      SUPPORTED_LOCAL_CLIS.map(async (cli) => {
        try {
          await execCliFileAsync(cli, ['--version'], {
            timeout: 4_000,
            signal: context.signal,
            windowsHide: true
          })
          detected.push(cli)
        } catch {
          // 未安装该 CLI，静默跳过
        }
      })
    )
    return detected.length > 0 ? detected.sort() : [...SUPPORTED_LOCAL_CLIS]
  }
}
