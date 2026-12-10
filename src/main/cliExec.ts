import { app } from 'electron'
import { closeDatabase, getDb } from './db'
import { createConversation } from './db/repo'
import { ensureDefaultProviders } from './providers/store'
import { cCoreBridge } from './agent/cCoreBridge'
import { agentRuntime } from './agent/runtime'
import { mcpManager } from './mcp/manager'
import type { StreamEvent } from '../shared/types'

export interface CliExecOptions {
  prompt: string
  cwd: string
}

export function parseCliExecArgs(argv: string[]): CliExecOptions | null {
  const idx = argv.indexOf('--exec')
  if (idx === -1 || idx + 1 >= argv.length) return null
  const prompt = argv[idx + 1]?.trim() ?? ''
  if (!prompt) return null
  const cwdIdx = argv.indexOf('--cwd')
  const cwd = cwdIdx !== -1 && argv[cwdIdx + 1] ? argv[cwdIdx + 1] : process.cwd()
  return { prompt, cwd }
}

export async function runCliExecMode(opts: CliExecOptions): Promise<void> {
  await app.whenReady()
  getDb()
  ensureDefaultProviders()
  try {
    cCoreBridge.ensureDaemon()
  } catch {
    // 忽略守护进程预热异常，按运行时默认路径继续
  }

  const conv = createConversation({
    title: `CLI: ${opts.prompt.slice(0, 32)}`,
    workingDir: opts.cwd,
    mode: 'wish'
  })

  let exitCode = 0
  const done = new Promise<void>((resolve) => {
    const emit = (event: StreamEvent): void => {
      if (event.type === 'text_delta' && event.text) {
        process.stdout.write(event.text)
      } else if (event.type === 'run_error') {
        exitCode = 1
        process.stderr.write(`\n[shangbo error] ${event.error}\n`)
      } else if (event.type === 'run_end') {
        resolve()
      }
    }

    agentRuntime.send(
      {
        conversationId: conv.id,
        parentMessageId: null,
        content: opts.prompt
      },
      emit
    )
  })

  await done
  process.stdout.write('\n')
  mcpManager.shutdownSync()
  cCoreBridge.stopDaemon()
  closeDatabase()
  app.exit(exitCode)
}
