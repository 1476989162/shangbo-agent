import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { app } from 'electron'

const require = createRequire(import.meta.url)

interface NativeBindings {
  open: (statePath: string) => unknown
  close: (handle: unknown) => void
  advise: (handle: unknown, task: string, toolName: string, outBuf: Buffer, outCap: number) => number
  record: (handle: unknown, task: string, toolName: string, isError: number, summary: string) => void
}

let bindings: NativeBindings | null | undefined
let brainHandle: unknown = null

function resolveLibPath(): string | null {
  if (process.env.MEMAGENT_CORE_LIB_PATH && existsSync(process.env.MEMAGENT_CORE_LIB_PATH)) {
    return process.env.MEMAGENT_CORE_LIB_PATH
  }
  const libName =
    process.platform === 'win32'
      ? 'memagent_core.dll'
      : process.platform === 'darwin'
        ? 'libmemagent_core.dylib'
        : 'libmemagent_core.so'

  const candidates: string[] = []
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'c-core', 'bin', libName))
  }
  candidates.push(resolve(process.cwd(), 'c-core', 'bin', libName))
  if (typeof __dirname === 'string') {
    candidates.push(resolve(__dirname, '../../../c-core/bin', libName))
    candidates.push(resolve(__dirname, '../../c-core/bin', libName))
  }
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

function ensureBrain(): { api: NativeBindings; handle: unknown } | null {
  if (bindings === undefined) {
    const libPath = resolveLibPath()
    if (!libPath) {
      bindings = null
      return null
    }
    const koffi = require('koffi') as {
      load: (p: string) => { func: (sig: string) => (...args: unknown[]) => unknown }
    }
    const lib = koffi.load(libPath)
    bindings = {
      open: lib.func('void* memagent_open(const char* state_path)') as NativeBindings['open'],
      close: lib.func('void memagent_close(void* handle)') as NativeBindings['close'],
      advise: lib.func(
        'int memagent_advise(void* handle, const char* task, const char* tool_name, uint8* out_buf, int out_cap)'
      ) as NativeBindings['advise'],
      record: lib.func(
        'void memagent_record(void* handle, const char* task, const char* tool_name, int is_error, const char* summary)'
      ) as NativeBindings['record']
    }
    const statePath =
      process.env.MEMAGENT_STATE_PATH || join(app.getPath('userData'), 'memagent_brain.state')
    brainHandle = bindings.open(statePath)
  }
  if (!bindings || !brainHandle) return null
  return { api: bindings, handle: brainHandle }
}

export function adviseFromBrain(task: string, toolName = ''): string {
  const ctx = ensureBrain()
  if (!ctx || !task.trim()) return ''
  const buf = Buffer.alloc(4096)
  const n = ctx.api.advise(ctx.handle, task, toolName, buf, buf.length)
  if (n <= 0) return ''
  return buf.subarray(0, n).toString('utf8').trim()
}

export function recordToBrain(
  task: string,
  toolName: string,
  isError: boolean,
  summary: string
): void {
  const ctx = ensureBrain()
  if (!ctx || !summary.trim()) return
  ctx.api.record(ctx.handle, task, toolName, isError ? 1 : 0, summary)
}

export function closeBrain(): void {
  if (bindings && brainHandle) {
    bindings.close(brainHandle)
    brainHandle = null
  }
}
