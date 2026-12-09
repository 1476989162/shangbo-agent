import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getWorkspaceDiff, rollbackWorkspaceFiles, sanitizeRepoRelativePath } from './diffRollback'

function gitSync(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

describe('Git Diff 与安全回滚 (main/git/diffRollback)', () => {
  let repoDir = ''

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'shangbo-git-test-'))
    gitSync(['init'], repoDir)
    gitSync(['config', 'user.email', 'test@shangbo.local'], repoDir)
    gitSync(['config', 'user.name', 'Test'], repoDir)
    writeFileSync(join(repoDir, 'app.ts'), 'export const a = 1\n', 'utf8')
    gitSync(['add', '.'], repoDir)
    gitSync(['commit', '-m', 'init'], repoDir)
  })

  afterEach(() => {
    if (repoDir && existsSync(repoDir)) {
      rmSync(repoDir, { recursive: true, force: true })
    }
  })

  it('sanitizeRepoRelativePath 拦截路径穿越、绝对路径和 .git 目录', () => {
    expect(sanitizeRepoRelativePath(repoDir, 'src/a.ts')).toBe('src/a.ts')
    expect(sanitizeRepoRelativePath(repoDir, '../outside.ts')).toBeNull()
    expect(sanitizeRepoRelativePath(repoDir, '.git/config')).toBeNull()
    expect(sanitizeRepoRelativePath(repoDir, '/etc/passwd')).toBeNull()
    expect(sanitizeRepoRelativePath(repoDir, '')).toBeNull()
  })

  it('getWorkspaceDiff 返回分支、已修改文件、未跟踪文件与 unified diff', async () => {
    writeFileSync(join(repoDir, 'app.ts'), 'export const a = 2\nexport const b = 3\n', 'utf8')
    writeFileSync(join(repoDir, 'newFile.ts'), 'export const c = 4\n', 'utf8')

    const snap = await getWorkspaceDiff(repoDir)
    expect(snap.isGitRepo).toBe(true)
    expect(snap.clean).toBe(false)
    expect(snap.branch.length).toBeGreaterThan(0)

    const mod = snap.files.find((f) => f.path === 'app.ts')
    expect(mod).toBeDefined()
    expect(mod?.status).toBe('modified')
    expect(mod?.insertions).toBe(2)
    expect(mod?.deletions).toBe(1)

    const untracked = snap.files.find((f) => f.path === 'newFile.ts')
    expect(untracked).toBeDefined()
    expect(untracked?.status).toBe('untracked')
    expect(snap.patch).toContain('+export const a = 2')
  })

  it('rollbackWorkspaceFiles 恢复已修改文件并生成可找回的 backupRef，默认不删未跟踪文件', async () => {
    writeFileSync(join(repoDir, 'app.ts'), 'export const a = 999\n', 'utf8')
    writeFileSync(join(repoDir, 'scratch.txt'), 'keep me\n', 'utf8')

    const res = await rollbackWorkspaceFiles(repoDir, { files: ['app.ts', 'scratch.txt'] })
    expect(res.ok).toBe(true)
    expect(res.restoredFiles).toEqual(['app.ts'])
    expect(res.removedUntracked).toEqual([])
    expect(res.backupRef).toMatch(/^[0-9a-f]{40}$/)
    // git checkout 的换行由 core.autocrlf 决定（Windows 上常为 CRLF），
    // 断言只关心内容是否被正确恢复，不应绑定平台换行策略。
    const restored = readFileSync(join(repoDir, 'app.ts'), 'utf8').replace(/\r\n/g, '\n')
    expect(restored).toBe('export const a = 1\n')
    expect(existsSync(join(repoDir, 'scratch.txt'))).toBe(true)
  })

  it('rollbackWorkspaceFiles 在显式 includeUntracked=true 时仅删指定未跟踪文件，并拒绝越界路径', async () => {
    writeFileSync(join(repoDir, 'temp.txt'), 'delete me\n', 'utf8')
    const blocked = await rollbackWorkspaceFiles(repoDir, { files: ['../evil.txt'] })
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('拒绝非法或越界路径')

    const res = await rollbackWorkspaceFiles(repoDir, {
      files: ['temp.txt'],
      includeUntracked: true
    })
    expect(res.ok).toBe(true)
    expect(res.removedUntracked).toEqual(['temp.txt'])
    expect(existsSync(join(repoDir, 'temp.txt'))).toBe(false)
  })
})
