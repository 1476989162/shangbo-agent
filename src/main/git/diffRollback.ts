import { execFile } from 'node:child_process'
import { unlink } from 'node:fs/promises'
import { isAbsolute, normalize, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  GitDiffFile,
  GitDiffFileStatus,
  GitRollbackResult,
  WorkspaceDiffSnapshot
} from '../../shared/types'

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_MAX_PATCH_BYTES = 128 * 1024
const MAX_EXEC_BUFFER = 4 * 1024 * 1024

interface GitExecResult {
  ok: boolean
  stdout: string
  stderr: string
}

async function runGit(args: string[], cwd: string, timeout = DEFAULT_TIMEOUT_MS): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: MAX_EXEC_BUFFER,
      windowsHide: true
    })
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : e.message ?? String(err)
    }
  }
}

/**
 * 校验并规范化仓库内相对路径，拦截路径穿越、绝对路径以及 .git 目录篡改。
 * 返回使用正斜杠的规范相对路径（供 git 命令使用），非法则返回 null。
 */
export function sanitizeRepoRelativePath(workingDir: string, rawPath: string): string | null {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  if (isAbsolute(trimmed)) return null

  const root = resolve(workingDir)
  const target = resolve(root, trimmed)
  const rel = relative(root, target)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return null

  const posixRel = normalize(rel).replace(/\\/g, '/')
  if (posixRel === '.git' || posixRel.startsWith('.git/') || posixRel.includes('/.git/')) {
    return null
  }
  return posixRel
}

function parsePorcelainStatus(xy: string): { status: GitDiffFileStatus; staged: boolean } {
  const x = xy[0] ?? ' '
  const y = xy[1] ?? ' '
  if (xy === '??') return { status: 'untracked', staged: false }
  const staged = x !== ' ' && x !== '?'
  const code = y !== ' ' ? y : x
  if (code === 'A') return { status: 'added', staged }
  if (code === 'D') return { status: 'deleted', staged }
  if (code === 'R') return { status: 'renamed', staged }
  return { status: 'modified', staged }
}

function parseNumstat(output: string): Map<string, { insertions: number; deletions: number }> {
  const stats = new Map<string, { insertions: number; deletions: number }>()
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const ins = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0
    const path = parts.slice(2).join('\t').replace(/\\/g, '/')
    stats.set(path, { insertions: ins, deletions: del })
  }
  return stats
}

/**
 * 读取工作区结构化 Git Diff 快照（分支、文件变更列表、增删行数、截断后的统一 diff）。
 * 桌面端与手机远程共用，避免直接把超长裸 diff 撑爆带宽或界面。
 */
export async function getWorkspaceDiff(
  workingDir: string | null | undefined,
  opts: { maxPatchBytes?: number } = {}
): Promise<WorkspaceDiffSnapshot> {
  if (!workingDir?.trim()) {
    return { isGitRepo: false, branch: '', clean: true, files: [], patch: '', truncated: false }
  }

  const check = await runGit(['rev-parse', '--is-inside-work-tree'], workingDir, 3_000)
  if (!check.ok || check.stdout.trim() !== 'true') {
    return { isGitRepo: false, branch: '', clean: true, files: [], patch: '', truncated: false }
  }

  const [branchRes, statusRes, headCheck] = await Promise.all([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workingDir, 3_000),
    runGit(['status', '--porcelain=v1', '-uall'], workingDir),
    runGit(['rev-parse', '--verify', 'HEAD'], workingDir, 3_000)
  ])

  const branch = branchRes.ok ? branchRes.stdout.trim() : ''
  const diffTarget = headCheck.ok ? ['HEAD'] : []

  const [numstatRes, patchRes] = await Promise.all([
    runGit(['diff', '--numstat', ...diffTarget], workingDir),
    runGit(['diff', '--unified=3', ...diffTarget], workingDir)
  ])

  const numstats = parseNumstat(numstatRes.stdout)
  const files: GitDiffFile[] = []

  for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    const xy = rawLine.slice(0, 2)
    let filePath = rawLine.slice(3).trim()
    // 重命名格式：old -> new
    const arrow = filePath.indexOf(' -> ')
    if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim()
    // 去掉 git 对含空格/中文路径加的双引号
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1)
    }
    const normalizedPath = filePath.replace(/\\/g, '/')
    const { status, staged } = parsePorcelainStatus(xy)
    const stat = numstats.get(normalizedPath) ?? { insertions: 0, deletions: 0 }
    files.push({
      path: normalizedPath,
      status,
      staged,
      insertions: stat.insertions,
      deletions: stat.deletions
    })
  }

  const maxBytes = Math.max(1024, opts.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES)
  let patch = patchRes.stdout
  let truncated = false
  if (Buffer.byteLength(patch, 'utf8') > maxBytes) {
    // 按字符安全截断，避免切坏多字节 UTF-8 字符
    const buf = Buffer.from(patch, 'utf8')
    patch = buf.subarray(0, maxBytes).toString('utf8')
    truncated = true
  }

  return {
    isGitRepo: true,
    branch,
    clean: files.length === 0,
    files,
    patch,
    truncated
  }
}

export interface RollbackOptions {
  /** 指定要回滚的相对路径列表；为空或省略时仅恢复所有已跟踪文件的未提交改动。 */
  files?: string[]
  /**
   * 是否允许删除明确列出的未跟踪文件（默认 false）。
   * 安全约束：即使为 true，也绝不执行盲目 git clean，只删除 files 中显式列出且确认为 untracked 的文件。
   */
  includeUntracked?: boolean
  /** 回滚前先用 git stash create 生成匿名备份提交 SHA，便于误操作后找回（默认 true）。 */
  createBackup?: boolean
}

/**
 * 安全回滚工作区变更：
 * 1. 严格校验路径边界，拒绝越界路径与 .git 目录；
 * 2. 回滚前先通过 `git stash create` 生成无副作用备份 SHA（不污染 stash 列表，可 `git stash apply <sha>` 找回）；
 * 3. 仅恢复已跟踪文件，除非显式指定 `includeUntracked: true` 且列出具体未跟踪路径。
 */
export async function rollbackWorkspaceFiles(
  workingDir: string | null | undefined,
  opts: RollbackOptions = {}
): Promise<GitRollbackResult> {
  if (!workingDir?.trim()) {
    return { ok: false, restoredFiles: [], removedUntracked: [], backupRef: null, error: '未绑定工作区目录' }
  }

  const check = await runGit(['rev-parse', '--is-inside-work-tree'], workingDir, 3_000)
  if (!check.ok || check.stdout.trim() !== 'true') {
    return { ok: false, restoredFiles: [], removedUntracked: [], backupRef: null, error: '当前目录不是 Git 仓库' }
  }

  const requestedFiles = opts.files ?? []
  const sanitizedFiles: string[] = []
  for (const f of requestedFiles) {
    const clean = sanitizeRepoRelativePath(workingDir, f)
    if (!clean) {
      return {
        ok: false,
        restoredFiles: [],
        removedUntracked: [],
        backupRef: null,
        error: `拒绝非法或越界路径：${f}`
      }
    }
    sanitizedFiles.push(clean)
  }

  // 查询当前状态以区分 tracked vs untracked
  const snapshot = await getWorkspaceDiff(workingDir, { maxPatchBytes: 1024 })
  const untrackedSet = new Set(snapshot.files.filter((f) => f.status === 'untracked').map((f) => f.path))
  const trackedDirtySet = new Set(snapshot.files.filter((f) => f.status !== 'untracked').map((f) => f.path))

  // 回滚前创建可恢复备份提交（git stash create 不会修改工作区也不会污染 stash 栈）
  let backupRef: string | null = null
  if (opts.createBackup !== false && trackedDirtySet.size > 0) {
    const backupRes = await runGit(['stash', 'create', 'shangbo-rollback-backup'], workingDir)
    if (backupRes.ok && backupRes.stdout.trim()) {
      backupRef = backupRes.stdout.trim()
    }
  }

  const restoredFiles: string[] = []
  const removedUntracked: string[] = []

  if (sanitizedFiles.length === 0) {
    // 未指定具体文件：仅回滚全部已跟踪改动，绝不碰未跟踪文件
    if (trackedDirtySet.size > 0) {
      const res = await runGit(['checkout', '--', '.'], workingDir)
      if (!res.ok) {
        return {
          ok: false,
          restoredFiles: [],
          removedUntracked: [],
          backupRef,
          error: `回滚失败：${res.stderr.trim()}`
        }
      }
      restoredFiles.push(...trackedDirtySet)
    }
    return { ok: true, restoredFiles, removedUntracked, backupRef }
  }

  const trackedTargets = sanitizedFiles.filter((f) => !untrackedSet.has(f))
  const untrackedTargets = sanitizedFiles.filter((f) => untrackedSet.has(f))

  if (trackedTargets.length > 0) {
    const res = await runGit(['checkout', '--', ...trackedTargets], workingDir)
    if (!res.ok) {
      return {
        ok: false,
        restoredFiles: [],
        removedUntracked: [],
        backupRef,
        error: `恢复已跟踪文件失败：${res.stderr.trim()}`
      }
    }
    restoredFiles.push(...trackedTargets)
  }

  if (untrackedTargets.length > 0 && opts.includeUntracked === true) {
    const root = resolve(workingDir)
    for (const rel of untrackedTargets) {
      const abs = resolve(root, rel)
      await unlink(abs)
      removedUntracked.push(rel)
    }
  }

  return { ok: true, restoredFiles, removedUntracked, backupRef }
}
