<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Message } from '@shared/types'
import { useChatStore } from '../stores/chat'
import { useViewerStore } from '../stores/viewer'
import { buildChildrenByParentId, getBranchInfo, hasAssistantReply as hasReply, isMessageQueued } from '../lib/messageIndex'
import type { BranchInfo } from '../stores/chat'
import { t } from '../i18n'
import MessageItem from './MessageItem.vue'
import ApprovalPanel from './ApprovalPanel.vue'
import ComposerPanel from './ComposerPanel.vue'
import ChatStatusPanel from './ChatStatusPanel.vue'
import GitDiffDrawer from './GitDiffDrawer.vue'
import logoImg from '../assets/logo.png'

interface ComposerPanelExpose {
  editMessage(payload: { content: string; parentId: string | null }): void
  setDraft(text: string): void
}

const emit = defineEmits<{ openSettings: [tab?: string] }>()
const store = useChatStore()
const viewer = useViewerStore()
const composerRef = ref<ComposerPanelExpose | null>(null)

const scrollEl = ref<HTMLElement | null>(null)
const columnEl = ref<HTMLElement | null>(null)
const pinnedToBottom = ref(true)
/**
 * 打开话题后的「钉底」标记：消息是异步拉取的，图片、代码块渲染后还会继续撑高，
 * 只在切换瞬间滚一次必然停在半路。钉底期间内容一长高就滚到底，
 * 直到用户主动上滚（滚轮/上翻键/向下拖屏）才解除。
 */
const followBottom = ref(false)
let columnObserver: ResizeObserver | null = null
let touchStartY = 0

/** 工作区 Git Diff / 回滚抽屉开关 */
const diffDrawerOpen = ref(false)

/** 当前会话可选的供应商::模型下拉项（支持本地 CLI 与云端模型按会话独立绑定） */
const sessionModelOptions = computed(() =>
  store.usableProviders.flatMap((p) =>
    p.models.map((m) => ({
      value: `${p.id}::${m}`,
      label: p.kind === 'local-cli' ? `CLI · ${m}` : `${p.name} · ${m}`
    }))
  )
)

const currentSessionModelValue = computed(() => {
  const conv = store.activeConversation
  if (conv?.providerId && conv?.model) return `${conv.providerId}::${conv.model}`
  return ''
})

async function onSessionModelChange(event: Event): Promise<void> {
  const conv = store.activeConversation
  if (!conv) return
  const raw = (event.target as HTMLSelectElement).value
  if (!raw) {
    await store.setConversationModel(conv.id, null, null)
    return
  }
  const sep = raw.indexOf('::')
  if (sep <= 0) return
  await store.setConversationModel(conv.id, raw.slice(0, sep), raw.slice(sep + 2))
}

/** 导出结果的一行临时提示，几秒后自动消失。 */
const exportHint = ref<string | null>(null)
let exportTimer: ReturnType<typeof setTimeout> | null = null

const INITIAL_VISIBLE_MESSAGES = 24
const LOAD_MORE_STEP = 24

const path = computed(() => store.activePath)
const visibleLimit = ref(INITIAL_VISIBLE_MESSAGES)
const hiddenMessageCount = computed(() => Math.max(0, path.value.length - visibleLimit.value))
const visiblePath = computed(() =>
  hiddenMessageCount.value > 0 ? path.value.slice(-visibleLimit.value) : path.value
)

async function loadEarlierMessages(): Promise<void> {
  // 用户要看更早的消息，先解除钉底，否则内容一变高就被拉回底部
  followBottom.value = false
  const el = scrollEl.value
  const prevHeight = el?.scrollHeight ?? 0
  const prevTop = el?.scrollTop ?? 0
  visibleLimit.value += LOAD_MORE_STEP
  await nextTick()
  if (el) {
    el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
  }
}

const lastAssistantId = computed(() => {
  for (let index = path.value.length - 1; index >= 0; index--) {
    if (path.value[index].role === 'assistant') return path.value[index].id
  }
  return null
})

/**
 * parentId → 子消息索引：模板里每条消息都要算分支/回复态，
 * 直接全表扫描是 O(N²)，这里一次建 Map、全 O(1) 查表。
 */
const childrenByParentId = computed(() => buildChildrenByParentId(store.messages))

/**
 * 计算某条助手消息的分支导航信息：
 * 同一条用户消息下的所有助手回复按时间排序，当前这条位于第几个。
 */
function branchInfo(message: Message): BranchInfo | null {
  return getBranchInfo(message, childrenByParentId.value)
}

/** 用最后一条消息尾部块长度做 O(1) 滚动触发器，避免长消息每来一个 token 就遍历全量 500+ 块。 */
const contentTick = computed(() => {
  const last = path.value[path.value.length - 1]
  if (!last) return '0'
  const count = last.blocks.length
  const tail = last.blocks[count - 1]
  let tailLen = 0
  if (tail) {
    if (tail.type === 'text' || tail.type === 'reasoning') tailLen = tail.text.length
    else if (tail.type === 'tool_result') tailLen = tail.content.length
  }
  return `${last.id}:${count}:${tailLen}`
})

let smoothScrolling = false

function onScroll(): void {
  if (smoothScrolling) return
  const element = scrollEl.value
  if (!element) return
  // 钉底期间内容长高也会触发 scroll，不能据此判定用户离开了底部
  if (followBottom.value) return
  pinnedToBottom.value = element.scrollHeight - element.scrollTop - element.clientHeight < 90
}

function scrollToBottom(): void {
  const element = scrollEl.value
  if (element) element.scrollTop = element.scrollHeight
}

function scrollToBottomSmooth(): void {
  const element = scrollEl.value
  if (!element) return
  smoothScrolling = true
  pinnedToBottom.value = true
  element.scrollTo({
    top: element.scrollHeight,
    behavior: 'smooth'
  })
  setTimeout(() => {
    smoothScrolling = false
    const el = scrollEl.value
    if (el) {
      pinnedToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 90
    }
  }, 400)
}

let pendingScrollRaf1: number | null = null
let pendingScrollRaf2: number | null = null

function cancelPendingScroll(): void {
  if (pendingScrollRaf1 !== null) {
    cancelAnimationFrame(pendingScrollRaf1)
    pendingScrollRaf1 = null
  }
  if (pendingScrollRaf2 !== null) {
    cancelAnimationFrame(pendingScrollRaf2)
    pendingScrollRaf2 = null
  }
}

/**
 * 合并同一渲染周期内的滚动请求：流式高频增量复用单个动画帧，避免每个 token
 * 堆叠多次强制重排（减少渲染进程与 GPU 进程无谓合成开销）。
 */
function scrollToBottomAfterLayout(twoFrames = false): void {
  if (pendingScrollRaf1 !== null || pendingScrollRaf2 !== null) return
  pendingScrollRaf1 = requestAnimationFrame(() => {
    pendingScrollRaf1 = null
    if (!twoFrames) {
      if (pinnedToBottom.value) scrollToBottom()
      return
    }
    pendingScrollRaf2 = requestAnimationFrame(() => {
      pendingScrollRaf2 = null
      if (pinnedToBottom.value) scrollToBottom()
    })
  })
}

/** 进入钉底：切话题、新建会话时调用，内容异步渲染完也会跟到底。 */
function pinToBottom(): void {
  followBottom.value = true
  pinnedToBottom.value = true
  cancelPendingScroll()
  scrollToBottomAfterLayout(true)
}

/** 用户主动上滚时解除钉底，交还给常规的「贴底才跟随」逻辑。 */
function onUserScrollIntent(event: Event): void {
  if (!followBottom.value) return
  if (event.type === 'wheel') {
    if ((event as WheelEvent).deltaY >= 0) return
  } else if (event.type === 'keydown') {
    const key = (event as KeyboardEvent).key
    if (key !== 'ArrowUp' && key !== 'PageUp' && key !== 'Home') return
  }
  followBottom.value = false
  const element = scrollEl.value
  if (element) {
    pinnedToBottom.value = element.scrollHeight - element.scrollTop - element.clientHeight < 90
  }
}

function onTouchStart(event: TouchEvent): void {
  touchStartY = event.touches[0]?.clientY ?? 0
}

function onTouchMove(event: TouchEvent): void {
  // 手指向下拖 = 内容上滚 = 用户想看更早的消息
  const y = event.touches[0]?.clientY ?? 0
  if (y - touchStartY > 6) onUserScrollIntent(event)
}

watch([contentTick, () => path.value.length], () => {
  if (!pinnedToBottom.value) return
  scrollToBottomAfterLayout(false)
})

watch(
  () => store.activeConversationId,
  () => {
    visibleLimit.value = INITIAL_VISIBLE_MESSAGES
    pinToBottom()
  }
)

function onEdit(payload: { content: string; parentId: string | null }): void {
  composerRef.value?.editMessage(payload)
}

function applySuggestion(text: string): void {
  composerRef.value?.setDraft(text)
}

async function onAutoContinue(messageId: string): Promise<void> {
  await store.autoContinue(messageId)
}

async function exportConversation(): Promise<void> {
  const result = await store.exportConversation()
  if (result.canceled) return
  exportHint.value = result.ok ? `已导出至 ${result.path}` : `导出失败：${result.message ?? '未知错误'}`
  if (exportTimer) clearTimeout(exportTimer)
  exportTimer = setTimeout(() => (exportHint.value = null), 4000)
}

onMounted(() => {
  if (!columnEl.value) return
  columnObserver = new ResizeObserver(() => {
    if (followBottom.value) scrollToBottomAfterLayout(false)
  })
  columnObserver.observe(columnEl.value)
})

onBeforeUnmount(() => {
  if (exportTimer) clearTimeout(exportTimer)
  cancelPendingScroll()
  columnObserver?.disconnect()
  columnObserver = null
})

/** 项目目录按钮上显示的短名：取路径最后一段，未绑定时提示选择。 */
const folderLabel = computed(() => {
  const dir = store.activeConversation?.workingDir
  if (!dir) return '未绑定工程目录'
  const segments = dir.split(/[\\/]/).filter(Boolean)
  return segments[segments.length - 1] ?? dir
})

function formatRelativeTime(timestamp: number): string {
  const diff = Date.now() - timestamp
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}天前`
  return `${Math.floor(days / 30)}个月前`
}

/**
 * 这条用户消息是否已经有助手回复挂在它下面。
 * 排队中的消息主进程尚未创建助手节点，用它区分
 * 「已发送、正在等回复」与「还在队列里没轮到」。
 */
function hasAssistantReply(userMessageId: string): boolean {
  return hasReply(userMessageId, childrenByParentId.value)
}

/**
 * 是否显示「排队中 + 指导/撤回」那一行。
 * 以主进程下发的 status 为准：排队落库是 'queued'，开跑或被转成中途指导后改回 'done'。
 * 旧判据用"没有助手回复"推断，指导送达后消息永远没有助手回复，
 * 刷新就会重新显示成排队中，再点一次会重复注入同一句指导。
 */
function isQueued(message: Message): boolean {
  return isMessageQueued(message)
}

const suggestions = [
  '分析当前工作区目录结构，并总结架构特点与核心模块',
  '检查 Git 提交状态与分支变更情况',
  '整理最近待办需求，生成一份 Markdown 任务计划表'
]

const modeLabel = computed(() => {
  if (store.agentMode === 'auto') return t('mode.auto')
  if (store.agentMode === 'wish') return t('mode.wish')
  if (store.agentMode === 'builder') return t('mode.builder')
  return t('mode.chat')
})

const autonomyLabel = computed(() => {
  if (store.autonomy === 'strict') return t('autonomy.strict')
  if (store.autonomy === 'trusted') return t('autonomy.trusted')
  return t('autonomy.balanced')
})

const capabilities = [
  {
    glyph: '◉',
    title: '懂你说什么',
    desc: '把一句话还原成目标、约束与验收标准，能推断的不再反问。'
  },
  {
    glyph: '◆',
    title: '少问多做',
    desc: '工作区内自主读写与验证；只有不可逆操作和外部副作用才停下来。'
  },
  {
    glyph: '✦',
    title: '红线不越',
    desc: '格式化磁盘永久拒绝；删 .git、删库必须你本人逐次确认。'
  }
]
</script>

<template>
  <main class="chat" :class="{ 'code-mode': store.viewMode === 'code' }">
    <!-- 顶部导航栏 -->
    <header class="chat-header">
      <!-- 必须位于拖拽区之外：Windows 原生标题栏会吞掉拖拽父容器内的点击。 -->
      <button
        class="btn-icon expand-sidebar-btn"
        title="折叠或展开侧边栏"
        @click="store.sidebarCollapsed = !store.sidebarCollapsed"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.3" />
          <line x1="6" y1="2" x2="6" y2="14" stroke="currentColor" stroke-width="1.3" />
        </svg>
      </button>
      <div class="header-left">
        <div class="breadcrumb">
          <span v-if="store.activeConversation?.workingDir" class="dir-badge">
            📁 {{ folderLabel }}
            <span class="crumb-separator">/</span>
          </span>
          <h1 class="chat-title">{{ store.activeConversation?.title ?? '尚搏 Agent' }}</h1>
        </div>
      </div>

      <div class="header-actions">
        <span class="header-mode-pill" :title="`当前模式：${modeLabel}；执行自治：${autonomyLabel}`">
          <span class="header-mode-dot" />
          {{ modeLabel }}
          <span class="header-mode-sep">·</span>
          <span class="header-autonomy">{{ autonomyLabel }}</span>
        </span>

        <select
          v-if="store.activeConversation && sessionModelOptions.length > 0"
          class="session-model-select"
          :value="currentSessionModelValue"
          title="为当前会话独立绑定模型或本机 CLI（多会话并行互不干扰）"
          @change="onSessionModelChange"
        >
          <option value="">跟随全局模型</option>
          <option v-for="opt in sessionModelOptions" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>

        <button
          v-if="store.activeConversation?.workingDir"
          class="btn btn-ghost tiny"
          title="查看当前工作区 Git Diff 并支持带备份安全回滚"
          @click="diffDrawerOpen = true"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M5 3v10M11 3v6m0 0a2 2 0 100 4 2 2 0 000-4zM5 3a2 2 0 100-4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            <circle cx="5" cy="4" r="1.5" stroke="currentColor" stroke-width="1.2" />
            <circle cx="5" cy="12" r="1.5" stroke="currentColor" stroke-width="1.2" />
          </svg>
          变更 / 回滚
        </button>

        <span v-if="exportHint" class="export-hint subtle">{{ exportHint }}</span>

        <button
          v-if="path.length > 0"
          class="btn btn-ghost tiny"
          :disabled="store.isStreaming"
          title="导出当前会话分支为 Markdown"
          @click="exportConversation"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M4 12h8M8 3v6M5.5 6.5L8 9l2.5-2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          导出
        </button>

        <button
          class="btn btn-ghost tiny workbench-toggle-btn"
          :class="{ active: viewer.isOpen && !viewer.collapsed }"
          title="打开或折叠 尚搏 工作台"
          @click="viewer.isOpen ? viewer.toggleCollapsed() : viewer.openWorkbench('new-tab')"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.3" />
            <line x1="9" y1="2" x2="9" y2="14" stroke="currentColor" stroke-width="1.3" />
          </svg>
          {{ t('workbench.title') }}
          <span v-if="viewer.sessionArtifacts.length > 0" class="badge-count">
            {{ viewer.sessionArtifacts.length }}
          </span>
        </button>

        <button class="btn btn-ghost tiny" title="打开系统设置" @click="emit('openSettings', 'preferences')">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.3" />
            <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
          </svg>
        </button>
      </div>
    </header>

    <!-- 主内容滚动区域 -->
    <div
      ref="scrollEl"
      class="chat-scroll"
      @scroll="onScroll"
      @wheel="onUserScrollIntent"
      @touchstart="onTouchStart"
      @touchmove="onTouchMove"
      @keydown="onUserScrollIntent"
    >
      <div ref="columnEl" class="chat-column">
        <!-- 欢迎仪表盘 (对话为空时展示) -->
        <section v-if="path.length === 0" class="dashboard-welcome">
          <div class="welcome-hero">
            <div class="hero-halo" aria-hidden="true" />
            <span class="hero-mark brand-mark">
              <img :src="logoImg" class="welcome-brand-logo" alt="尚搏" />
            </span>
            <div class="hero-copy">
              <p class="hero-eyebrow">SHANGBO AGENT · 数智太极</p>
              <h2 class="hero-title">欢迎回来，{{ store.userName }}</h2>
              <p class="hero-sub">
                说人话就行。我会自己判断该聊、该查还是该动手；不确定的地方按最合理的默认值继续，
                最后把假设交代清楚。
              </p>
              <div class="hero-tags">
                <span>自然语言理解</span>
                <span>自主执行</span>
                <span>安全红线</span>
              </div>
            </div>
          </div>

          <div class="capability-grid">
            <div v-for="item in capabilities" :key="item.title" class="capability-card">
              <span class="capability-glyph">{{ item.glyph }}</span>
              <div class="capability-copy">
                <h3>{{ item.title }}</h3>
                <p>{{ item.desc }}</p>
              </div>
            </div>
          </div>

          <!-- 最近会话列表 -->
          <div v-if="store.recentSessions.length > 0" class="sessions-section">
            <h3 class="section-title">最近会话</h3>
            <div class="sessions-list">
              <div
                v-for="session in store.recentSessions.slice(0, 5)"
                :key="session.id"
                class="session-card"
                :class="{ active: session.id === store.activeConversationId }"
                @click="store.openConversation(session.id)"
              >
                <div class="session-left">
                  <span
                    class="session-status-badge"
                    :class="session.status"
                  >
                    <span class="status-indicator-dot" />
                    {{ session.status === 'needs_input' ? '等待操作' : session.status === 'in_progress' ? '正在生成' : '已就绪' }}
                  </span>
                  <span class="session-card-title">{{ session.title }}</span>
                </div>

                <div class="session-right">
                  <span class="session-project-tag" :title="session.projectDir ?? '通用项目'">
                    {{ session.projectName }}
                  </span>
                  <span class="session-time subtle">{{ formatRelativeTime(session.updatedAt) }}</span>
                  <svg class="session-arrow" width="12" height="12" viewBox="0 0 16 16" fill="none">
                    <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </div>
              </div>
            </div>
          </div>

          <!-- 快速灵感建议条目 -->
          <div class="quick-suggestions">
            <h3 class="section-title">从这里开始</h3>
            <div class="suggestion-grid">
              <div
                v-for="(item, index) in suggestions"
                :key="index"
                class="suggestion-chip"
                @click="applySuggestion(item)"
              >
                <span class="chip-spark">✦</span>
                <span class="chip-text">{{ item }}</span>
              </div>
            </div>
          </div>
        </section>

        <!-- 正常对话消息流 (时间正序，提问在上，回答紧随其后；长会话窗口化分页加载) -->
        <template v-else>
          <div v-if="hiddenMessageCount > 0" class="load-earlier-row">
            <button class="btn btn-ghost tiny load-earlier-btn" @click="loadEarlierMessages">
              加载更早的 {{ Math.min(hiddenMessageCount, LOAD_MORE_STEP) }} 条消息（共 {{ hiddenMessageCount }} 条未展开）
            </button>
          </div>
          <MessageItem
            v-for="message in visiblePath"
            :key="message.id"
            :message="message"
            :is-last="message.id === lastAssistantId && !store.isStreaming"
            :branch="branchInfo(message)"
            :queued="isQueued(message)"
            :work-mode="store.viewMode"
            @regenerate="store.regenerate"
            @switch-branch="store.switchBranch"
            @edit="onEdit"
            @auto-continue="onAutoContinue"
            @edit-queued="store.editQueued"
            @cancel-queued="store.cancelQueued"
            @steer-queued="store.steerQueued"
          />
        </template>
      </div>
    </div>

    <!-- 底部操作与通知区域 -->
    <div class="chat-footer">
      <div class="chat-column">
        <!-- 工具审批卡片 (整合 Freebuff 级安全审计与护栏) -->
        <ApprovalPanel
          v-if="store.approval"
          :approval="store.approval"
          @decide="store.decideApproval"
        />

        <!-- 任务清单、重试/降级/错误通知与回到底部按钮 -->
        <ChatStatusPanel
          :todos="store.todoItems"
          :retry="store.retryInfo"
          :switch-notice="store.switchNotice"
          :error="store.lastError"
          :can-scroll-to-bottom="!pinnedToBottom && path.length > 0"
          :streaming="store.isStreaming"
          @stop="store.stop()"
          @dismiss-switch-notice="store.dismissSwitchNotice()"
          @dismiss-error="store.dismissError()"
          @scroll-to-bottom="scrollToBottomSmooth"
        />
        <!-- 输入区、编辑提示与待发图片预览已拆至 ComposerPanel.vue -->
        <ComposerPanel ref="composerRef" @open-settings="emit('openSettings', $event)" />

        <p class="footer-note subtle">
          {{ store.usableProviders.length === 0 ? '提示：请在设置中配置有效 API Key 以激活 Agent 能力' : '回答基于本机 Agent 工作区上下文生成' }}
        </p>
      </div>
    </div>
    <GitDiffDrawer
      :open="diffDrawerOpen"
      :working-dir="store.activeConversation?.workingDir ?? null"
      @close="diffDrawerOpen = false"
    />
  </main>
</template>

<style scoped>
.chat {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--bg);
  position: relative;
}

/*
 * 代码视图的排版差异：对话栏放宽、正文改等宽字体、隐藏欢迎仪表盘里的大块装饰。
 * 只改视觉，不改变任何工具权限——权限由自治等级与安全分级决定。
 */
.chat.code-mode .chat-column {
  max-width: none;
  padding: 0 32px;
}

.chat.code-mode :deep(.message-assistant .markdown) {
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.62;
}

/* 顶部导航 */
.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: var(--titlebar-height);
  padding: 0 20px;
  flex: none;
  border-bottom: 1px solid var(--border);
  -webkit-app-region: drag;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  -webkit-app-region: no-drag;
}

.btn-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  transition: all 0.12s ease;
}

.breadcrumb {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dir-badge {
  font-size: 12px;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 4px;
}

.crumb-separator {
  color: var(--text-subtle);
  margin-left: 2px;
}

.chat-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  -webkit-app-region: no-drag;
}

.export-hint {
  font-size: 11px;
}

/* 滚动区 */
.chat-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 0;
}

.chat-column {
  max-width: var(--content-max);
  margin: 0 auto;
  padding: 0 20px;
  display: flex;
  flex-direction: column;
}

/* 欢迎仪表盘 */
.dashboard-welcome {
  display: flex;
  flex-direction: column;
  padding: 34px 0 20px;
  gap: 26px;
}

.welcome-hero {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 20px;
  padding: 26px 26px 24px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background:
    linear-gradient(135deg, color-mix(in srgb, var(--accent-2) 6%, var(--bg-elevated)), var(--bg-elevated) 46%),
    var(--bg-elevated);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}

.hero-halo {
  position: absolute;
  top: -120px;
  right: -80px;
  width: 320px;
  height: 320px;
  border-radius: 50%;
  background: radial-gradient(circle, color-mix(in srgb, var(--accent-2) 13%, transparent), transparent 66%);
  pointer-events: none;
}

.hero-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 58px;
  height: 58px;
  flex: none;
  margin-top: 2px;
  box-shadow: 0 0 0 1px var(--border-strong);
}

.hero-copy {
  position: relative;
  min-width: 0;
}

.hero-eyebrow {
  margin: 0 0 6px;
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.22em;
  color: var(--accent-strong);
  text-transform: uppercase;
}

.hero-title {
  margin: 0;
  font-size: 25px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text);
}

.hero-sub {
  margin: 8px 0 0;
  max-width: 560px;
  font-size: 13px;
  line-height: 1.75;
  color: var(--text-muted);
}

.hero-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 14px;
}

.hero-tags span {
  padding: 3px 9px;
  font-size: 11px;
  border-radius: var(--radius-full);
  color: var(--accent-strong);
  background: var(--accent-soft);
  border: 1px solid color-mix(in srgb, var(--accent-2) 26%, transparent);
}

.capability-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.capability-card {
  display: flex;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: color-mix(in srgb, var(--bg-elevated) 82%, transparent);
  transition: border-color 0.15s ease, transform 0.15s ease;
}

.capability-card:hover {
  border-color: color-mix(in srgb, var(--accent-2) 38%, var(--border));
  transform: translateY(-1px);
}

.capability-glyph {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-size: 13px;
}

.capability-copy h3 {
  margin: 0 0 3px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}

.capability-copy p {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

.welcome-brand-logo {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: inherit;
}

.sessions-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.section-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.2px;
}

.sessions-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.session-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  cursor: pointer;
  transition: all 0.15s ease;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}

.session-card:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.06);
}

.session-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.session-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 500;
  background: var(--surface);
  color: var(--text-muted);
}

.session-status-badge.needs_input {
  background: var(--warning-soft);
  color: var(--warning);
}

.session-status-badge.in_progress {
  background: var(--success-soft);
  color: var(--success);
}

.status-indicator-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background: currentColor;
}

.session-card-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.session-right {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
}

.session-project-tag {
  font-size: 11.5px;
  font-family: var(--font-mono), var(--font-sans);
  color: var(--text-subtle);
  background: var(--surface);
  padding: 2px 6px;
  border-radius: var(--radius-sm);
}

.session-time {
  font-size: 11px;
}

.session-arrow {
  color: var(--text-subtle);
}

/* 快速建议 Chips */
.quick-suggestions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 2px;
}

.suggestion-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.suggestion-chip {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 13px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 12px;
  line-height: 1.6;
  color: var(--text);
  cursor: pointer;
  transition: all 0.12s ease;
}

.suggestion-chip:hover {
  background: var(--surface-hover);
  border-color: color-mix(in srgb, var(--accent-2) 42%, var(--border));
}

.chip-spark {
  color: var(--accent);
  flex: none;
  line-height: 1.5;
}

/* 现代工程输入胶囊 */
.chat-footer {
  flex: none;
  padding: 0 0 16px;
  position: relative;
}

.footer-note {
  margin: 6px 0 0;
  font-size: 11px;
  text-align: center;
}

/* 顶栏模式徽标 */
.header-mode-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  font-size: 11.5px;
  color: var(--text-muted);
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--bg-elevated) 70%, transparent);
  white-space: nowrap;
}

.header-mode-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent-2);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent-2) 16%, transparent);
}

.header-mode-sep {
  color: var(--text-subtle);
}

.header-autonomy {
  color: var(--accent-strong);
}

.workbench-toggle-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.workbench-toggle-btn.active {
  color: var(--primary, #3b82f6);
  background: var(--surface-hover);
}
.badge-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 9999px;
  font-size: 10px;
  background: var(--primary, #3b82f6);
  color: #fff;
  font-weight: 600;
  line-height: 1;
}

.load-earlier-row {
  display: flex;
  justify-content: center;
  padding: 4px 0 18px;
}

.load-earlier-btn {
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.session-model-select {
  max-width: 168px;
  height: 26px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.12));
  background: var(--bg-elevated, transparent);
  color: var(--text-primary, inherit);
  font-size: 11.5px;
  cursor: pointer;
}

@media (max-width: 900px) {
  .capability-grid,
  .suggestion-grid {
    grid-template-columns: 1fr;
  }
}
</style>
