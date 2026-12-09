import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import type { AutonomyLevel } from '../../shared/types'
import type { InjectionFinding, InjectionLevel } from './injectionDetector'
import type { ToolRecord } from './loopGuard'
import type { SafetyCategory, SafetyTier, SafetyVerdict } from './safety'

export interface CCoreNativeFfi {
  libPath: string
  setUserDataDir(dir: string): void
  auditHardLines(command: string): SafetyVerdict | null
  classifyToolCall(
    tool: string,
    path: string,
    command: string,
    autonomy: AutonomyLevel,
    workspace: string,
    userDataDir?: string
  ): SafetyVerdict
  isCommandSafe(command: string, workspace: string, userDataDir?: string): boolean
  scanInjectionRules(text: string): InjectionFinding
  detectStuck(history: ToolRecord[], limit: number): string | null
}

const TIERS: readonly SafetyTier[] = ['auto', 'soft', 'hard', 'blocked']
const INJ_LEVELS: readonly InjectionLevel[] = ['none', 'low', 'high']

function resolveSharedLibPath(): string | null {
  if (process.env.SHANGBO_CCORE_LIB_PATH && existsSync(process.env.SHANGBO_CCORE_LIB_PATH)) {
    return process.env.SHANGBO_CCORE_LIB_PATH
  }
  const libName =
    process.platform === 'win32'
      ? 'shangbo_core.dll'
      : process.platform === 'darwin'
        ? 'libshangbo_core.dylib'
        : 'libshangbo_core.so'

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

function readCString(buf: Buffer): string {
  // 先定位 C 写入的结束符再截断：若 C 端根本没写这块缓冲区（如 tierIdx=0 提前返回），
  // 按整块长度解码会读到未初始化内存，宁可返回空串也不要吐出脏数据。
  const zero = buf.indexOf(0)
  if (zero === -1) return ''
  return buf.toString('utf8', 0, zero)
}

function autonomyToCode(autonomy: AutonomyLevel): number {
  if (autonomy === 'strict') return 0
  if (autonomy === 'trusted') return 2
  return 1
}

let cachedFfi: CCoreNativeFfi | null | undefined

/**
 * Loads pure C ABI shared library (.dll / .so / .dylib) in-process via optional `koffi`.
 * Returns null gracefully if `koffi` or the compiled shared library is unavailable.
 */
export function getCCoreNativeFfi(): CCoreNativeFfi | null {
  if (cachedFfi !== undefined) return cachedFfi
  const libPath = resolveSharedLibPath()
  if (!libPath) {
    cachedFfi = null
    return null
  }
  try {
    const req = createRequire(import.meta.url)
    // Optional dependency: if not installed, caller falls back transparently to RPC daemon.
    const koffi = req('koffi') as {
      load: (path: string) => { func: (sig: string) => (...args: unknown[]) => unknown }
    }
    const lib = koffi.load(libPath)
    const abiVersion = lib.func('int shangbo_abi_version()') as () => number
    if (abiVersion() !== 1) {
      cachedFfi = null
      return null
    }

    const fnSetUserData = lib.func('void shangbo_set_user_data_dir(const char *dir)') as (
      dir: string
    ) => void
    const fnAudit = lib.func(
      'int shangbo_audit_hard_lines(const char *cmd, _Out_ uint8_t *reason, size_t rcap, _Out_ uint8_t *cat, size_t ccap)'
    ) as (cmd: string, reason: Buffer, rcap: number, cat: Buffer, ccap: number) => number
    const fnClassify = lib.func(
      'int shangbo_classify_tool(const char *tool, const char *path, const char *cmd, int autonomy, const char *ws, _Out_ uint8_t *reason, size_t rcap, _Out_ uint8_t *cat, size_t ccap, _Out_ int *auto_ok)'
    ) as (
      tool: string,
      path: string,
      cmd: string,
      autonomy: number,
      ws: string,
      reason: Buffer,
      rcap: number,
      cat: Buffer,
      ccap: number,
      autoOk: Int32Array
    ) => number
    const fnIsSafe = lib.func('int shangbo_is_command_safe(const char *cmd, const char *ws)') as (
      cmd: string,
      ws: string
    ) => number
    const fnScanInj = lib.func(
      'int shangbo_scan_injection(const char *text, _Out_ uint8_t *reason, size_t rcap)'
    ) as (text: string, reason: Buffer, rcap: number) => number
    const fnDetectStuck = lib.func(
      'int shangbo_detect_stuck(const char **sigs, const int *is_errors, int count, int limit, _Out_ uint8_t *reason, size_t rcap)'
    ) as (
      sigs: string[],
      errs: Int32Array,
      count: number,
      limit: number,
      reason: Buffer,
      rcap: number
    ) => number

    // 每次调用独占一块缓冲区。原实现复用模块级 reasonBuf/catBuf，理由是
    // 「JS 主线程单线程」，但 cCoreBridge 暴露的 5 个 API 都是 async，多个调用
    // 会交错进出 C 函数，共享缓冲区一旦被另一路覆写就会读到别人的结果；
    // 且 allocUnsafe 不保证清零，C 端未写满时还会把脏字节当字符串读出来。
    // 一次小分配的开销可忽略，正确性优先。
    const scratch = () => ({ reason: Buffer.alloc(2560), cat: Buffer.alloc(64) })
    const autoBuf = new Int32Array(1)
    let lastUserDataDir = ''

    const syncUserDataDir = (dir?: string) => {
      const next = dir ?? ''
      if (next !== lastUserDataDir) {
        fnSetUserData(next)
        lastUserDataDir = next
      }
    }

    cachedFfi = {
      libPath,
      setUserDataDir: syncUserDataDir,
      auditHardLines(command: string): SafetyVerdict | null {
        const { reason: reasonBuf, cat: catBuf } = scratch()
        const tierIdx = fnAudit(command, reasonBuf, reasonBuf.length, catBuf, catBuf.length)
        if (tierIdx === 0) return null
        return {
          tier: TIERS[tierIdx] ?? 'hard',
          category: (readCString(catBuf) || 'system') as SafetyCategory,
          reason: readCString(reasonBuf),
          autoApprovable: false
        }
      },
      classifyToolCall(tool, path, command, autonomy, workspace, userDataDir): SafetyVerdict {
        syncUserDataDir(userDataDir)
        const { reason: reasonBuf, cat: catBuf } = scratch()
        const tierIdx = fnClassify(
          tool,
          path,
          command,
          autonomyToCode(autonomy),
          workspace,
          reasonBuf,
          reasonBuf.length,
          catBuf,
          catBuf.length,
          autoBuf
        )
        return {
          tier: TIERS[tierIdx] ?? 'soft',
          category: (readCString(catBuf) || 'system') as SafetyCategory,
          reason: readCString(reasonBuf),
          autoApprovable: autoBuf[0] !== 0
        }
      },
      isCommandSafe(command, workspace, userDataDir): boolean {
        syncUserDataDir(userDataDir)
        return fnIsSafe(command, workspace) !== 0
      },
      scanInjectionRules(text: string): InjectionFinding {
        const { reason: reasonBuf } = scratch()
        const levelIdx = fnScanInj(text, reasonBuf, reasonBuf.length)
        return {
          level: INJ_LEVELS[levelIdx] ?? 'none',
          reason: readCString(reasonBuf),
          via: 'rule'
        }
      },
      detectStuck(history: ToolRecord[], limit: number): string | null {
        const recent = history.slice(-limit)
        const sigs = recent.map((r) => r.sig)
        const errs = new Int32Array(recent.length)
        for (let i = 0; i < recent.length; i++) errs[i] = recent[i].isError ? 1 : 0
        const { reason: reasonBuf } = scratch()
        const hit = fnDetectStuck(sigs, errs, recent.length, limit, reasonBuf, reasonBuf.length)
        if (!hit) return null
        const msg = readCString(reasonBuf)
        return msg || null
      }
    }
    return cachedFfi
  } catch {
    cachedFfi = null
    return null
  }
}
