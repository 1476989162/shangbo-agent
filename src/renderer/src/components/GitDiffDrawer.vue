<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GitDiffFile, GitRollbackResult, WorkspaceDiffSnapshot } from '@shared/types'

const props = defineProps<{
  open: boolean
  workingDir: string | null
}>()

const emit = defineEmits<{ close: [] }>()

const loading = ref(false)
const rollingBack = ref(false)
const snapshot = ref<WorkspaceDiffSnapshot | null>(null)
const selectedPaths = ref<Set<string>>(new Set())
const includeUntracked = ref(false)
const confirmStep = ref(false)
const lastResult = ref<GitRollbackResult | null>(null)
const errorText = ref<string | null>(null)
const copiedBackup = ref(false)

const files = computed<GitDiffFile[]>(() => snapshot.value?.files ?? [])

const diffLines = computed(() => {
  const raw = snapshot.value?.patch ?? ''
  if (!raw) return []
  return raw.split('\n').map((line, index) => {
    let kind: 'add' | 'del' | 'hunk' | 'meta' | 'ctx' = 'ctx'
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) kind = 'meta'
    else if (line.startsWith('@@')) kind = 'hunk'
    else if (line.startsWith('+')) kind = 'add'
    else if (line.startsWith('-')) kind = 'del'
    return { index, line, kind }
  })
})

const selectedCount = computed(() => selectedPaths.value.size)

async function refresh(): Promise<void> {
  if (!props.workingDir) {
    snapshot.value = null
    return
  }
  loading.value = true
  errorText.value = null
  confirmStep.value = false
  try {
    const res = await window.shangbo.app.getGitDiffSummary(props.workingDir)
    snapshot.value = res
    // 默认勾选所有已跟踪的变更文件，不默认勾选未跟踪文件
    const next = new Set<string>()
    for (const f of res.files) {
      if (f.status !== 'untracked') next.add(f.path)
    }
    selectedPaths.value = next
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

watch(
  () => [props.open, props.workingDir] as const,
  ([isOpen]) => {
    if (isOpen) {
      lastResult.value = null
      copiedBackup.value = false
      void refresh()
    }
  },
  { immediate: true }
)

function togglePath(path: string): void {
  const next = new Set(selectedPaths.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  selectedPaths.value = next
  confirmStep.value = false
}

function toggleAll(): void {
  if (selectedPaths.value.size === files.value.length) {
    selectedPaths.value = new Set()
  } else {
    selectedPaths.value = new Set(files.value.map((f) => f.path))
  }
  confirmStep.value = false
}

async function executeRollback(): Promise<void> {
  if (!props.workingDir || selectedPaths.value.size === 0) return
  if (!confirmStep.value) {
    confirmStep.value = true
    return
  }
  rollingBack.value = true
  errorText.value = null
  try {
    const res = await window.shangbo.app.rollbackGitFiles(props.workingDir, {
      files: [...selectedPaths.value],
      includeUntracked: includeUntracked.value
    })
    lastResult.value = res
    confirmStep.value = false
    if (!res.ok) {
      errorText.value = res.error ?? '回滚失败'
    } else {
      await refresh()
    }
  } catch (err) {
    errorText.value = err instanceof Error ? err.message : String(err)
  } finally {
    rollingBack.value = false
  }
}

async function copyRestoreCommand(): Promise<void> {
  const sha = lastResult.value?.backupRef
  if (!sha) return
  try {
    await navigator.clipboard.writeText(`git stash apply ${sha}`)
    copiedBackup.value = true
    setTimeout(() => {
      copiedBackup.value = false
    }, 2000)
  } catch {
    // 忽略剪贴板权限异常
  }
}

function statusBadge(status: GitDiffFile['status']): string {
  switch (status) {
    case 'added':
      return 'A'
    case 'deleted':
      return 'D'
    case 'renamed':
      return 'R'
    case 'untracked':
      return '?'
    default:
      return 'M'
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="diff-drawer-backdrop" @click.self="emit('close')">
      <section class="diff-drawer" role="dialog" aria-label="工作区 Git 变更与回滚">
        <header class="diff-header">
          <div class="diff-title-group">
            <h3>工作区变更与安全回滚</h3>
            <span v-if="snapshot?.isGitRepo && snapshot.branch" class="branch-pill">
              {{ snapshot.branch }}
            </span>
          </div>
          <div class="diff-header-actions">
            <button class="btn btn-ghost tiny" :disabled="loading" @click="refresh">
              {{ loading ? '刷新中…' : '刷新' }}
            </button>
            <button class="btn btn-ghost tiny" @click="emit('close')">关闭</button>
          </div>
        </header>

        <div v-if="errorText" class="diff-banner diff-banner-error">
          {{ errorText }}
        </div>

        <div v-if="lastResult?.ok" class="diff-banner diff-banner-ok">
          <span>
            已回滚 {{ lastResult.restoredFiles.length }} 个已跟踪文件
            <template v-if="lastResult.removedUntracked.length > 0">
              、清理 {{ lastResult.removedUntracked.length }} 个未跟踪文件
            </template>
          </span>
          <button
            v-if="lastResult.backupRef"
            class="btn btn-ghost tiny"
            :title="`备份提交：${lastResult.backupRef}`"
            @click="copyRestoreCommand"
          >
            {{ copiedBackup ? '已复制恢复命令' : `复制恢复命令 (${lastResult.backupRef.slice(0, 7)})` }}
          </button>
        </div>

        <div v-if="!workingDir" class="diff-empty">
          当前会话尚未绑定本地工程目录。
        </div>
        <div v-else-if="snapshot && !snapshot.isGitRepo" class="diff-empty">
          当前工作区目录不是 Git 仓库，无法读取变更与回滚。
        </div>
        <div v-else-if="snapshot && snapshot.clean" class="diff-empty">
          工作区干净，暂无未提交的代码变更。
        </div>

        <div v-else-if="snapshot" class="diff-body">
          <!-- 文件列表 -->
          <div class="diff-files-panel">
            <div class="diff-files-bar">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  :checked="files.length > 0 && selectedCount === files.length"
                  @change="toggleAll"
                />
                <span>变更文件（{{ files.length }}）</span>
              </label>
              <label class="checkbox-label muted">
                <input v-model="includeUntracked" type="checkbox" />
                <span>允许删除选中的未跟踪文件</span>
              </label>
            </div>

            <div class="diff-file-list">
              <label
                v-for="file in files"
                :key="file.path"
                class="diff-file-row"
              >
                <input
                  type="checkbox"
                  :checked="selectedPaths.has(file.path)"
                  @change="togglePath(file.path)"
                />
                <span class="file-status" :class="`st-${file.status}`">
                  {{ statusBadge(file.status) }}
                </span>
                <span class="file-path" :title="file.path">{{ file.path }}</span>
                <span class="file-stats">
                  <span v-if="file.insertions > 0" class="stat-add">+{{ file.insertions }}</span>
                  <span v-if="file.deletions > 0" class="stat-del">-{{ file.deletions }}</span>
                </span>
              </label>
            </div>
          </div>

          <!-- Unified Diff 预览 -->
          <div class="diff-patch-panel">
            <div class="diff-patch-bar">
              <span>Diff 预览</span>
              <span v-if="snapshot.truncated" class="muted">（内容过长已截断）</span>
            </div>
            <pre v-if="diffLines.length > 0" class="diff-code"><code
              v-for="item in diffLines"
              :key="item.index"
              class="diff-line"
              :class="`line-${item.kind}`"
            >{{ item.line }}
</code></pre>
            <div v-else class="diff-empty-small">仅有未跟踪文件或二进制改动，无文本 diff。</div>
          </div>
        </div>

        <footer v-if="snapshot?.isGitRepo && !snapshot.clean" class="diff-footer">
          <span class="muted">
            回滚前自动执行 <code>git stash create</code> 生成备份 SHA，误回滚可找回。
          </span>
          <div class="diff-footer-actions">
            <button
              v-if="confirmStep"
              class="btn btn-ghost tiny"
              @click="confirmStep = false"
            >
              取消
            </button>
            <button
              class="btn tiny"
              :class="confirmStep ? 'btn-danger-solid' : 'btn-primary'"
              :disabled="rollingBack || selectedCount === 0"
              @click="executeRollback"
            >
              {{
                rollingBack
                  ? '回滚中…'
                  : confirmStep
                    ? `确认回滚这 ${selectedCount} 个文件`
                    : `安全回滚选中 (${selectedCount})`
              }}
            </button>
          </div>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.diff-drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 900;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  justify-content: flex-end;
}

.diff-drawer {
  width: min(760px, 92vw);
  height: 100%;
  background: var(--bg-panel, #ffffff);
  color: var(--text-primary, #111827);
  border-left: 1px solid var(--border-subtle, #e5e7eb);
  display: flex;
  flex-direction: column;
  box-shadow: -12px 0 36px rgba(0, 0, 0, 0.18);
}

.diff-header {
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-subtle, #e5e7eb);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.diff-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
}

.diff-title-group h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.branch-pill {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-subtle, #f3f4f6);
  border: 1px solid var(--border-subtle, #e5e7eb);
}

.diff-header-actions,
.diff-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.diff-banner {
  padding: 8px 18px;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.diff-banner-error {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.diff-banner-ok {
  background: rgba(16, 185, 129, 0.12);
  color: #059669;
}

.diff-empty,
.diff-empty-small {
  padding: 36px 18px;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted, #6b7280);
}

.diff-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.diff-files-panel {
  border-bottom: 1px solid var(--border-subtle, #e5e7eb);
  max-height: 36%;
  display: flex;
  flex-direction: column;
}

.diff-files-bar,
.diff-patch-bar {
  padding: 8px 18px;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: var(--bg-subtle, #f9fafb);
  border-bottom: 1px solid var(--border-subtle, #e5e7eb);
}

.checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.muted {
  color: var(--text-muted, #6b7280);
  font-size: 11px;
}

.diff-file-list {
  overflow-y: auto;
  padding: 6px 12px;
}

.diff-file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 6px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}

.diff-file-row:hover {
  background: var(--bg-hover, rgba(0, 0, 0, 0.04));
}

.file-status {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.st-modified { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.st-added { background: rgba(16, 185, 129, 0.16); color: #047857; }
.st-deleted { background: rgba(239, 68, 68, 0.16); color: #b91c1c; }
.st-untracked { background: rgba(99, 102, 241, 0.16); color: #4338ca; }
.st-renamed { background: rgba(59, 130, 246, 0.16); color: #1d4ed8; }

.file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.file-stats {
  display: inline-flex;
  gap: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  flex-shrink: 0;
}

.stat-add { color: #059669; }
.stat-del { color: #dc2626; }

.diff-patch-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.diff-code {
  flex: 1;
  margin: 0;
  padding: 10px 14px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  background: var(--bg-code, #0f172a);
  color: #e2e8f0;
}

.diff-line { display: block; white-space: pre; }
.line-add { background: rgba(16, 185, 129, 0.18); color: #86efac; }
.line-del { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
.line-hunk { color: #38bdf8; font-weight: 600; }
.line-meta { color: #94a3b8; }

.diff-footer {
  padding: 12px 18px;
  border-top: 1px solid var(--border-subtle, #e5e7eb);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.btn-danger-solid {
  background: #dc2626;
  color: #ffffff;
  border: 1px solid #b91c1c;
}
</style>
