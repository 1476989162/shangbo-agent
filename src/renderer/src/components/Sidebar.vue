<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { UpdateState } from '@shared/types'
import { useChatStore } from '../stores/chat'
import { t } from '../i18n'
import logoImg from '../assets/logo.png'

const emit = defineEmits<{ openSettings: [tab?: string] }>()
const store = useChatStore()

const pendingDeleteId = ref<string | null>(null)
const searchQuery = ref('')
const moreOpen = ref(false)
const userMenuOpen = ref(false)

/** 有新版本可更新时品牌区挂红点：状态由主进程推送，打开即订阅。 */
const updateAvailable = ref(false)
onMounted(async () => {
  try {
    const state = await window.shangbo.update.status()
    updateAvailable.value = state.status === 'available' || state.status === 'downloading' || state.status === 'ready'
  } catch {
    // 忽略：拿不到就不挂红点
  }
  window.shangbo.update.onEvent((state: UpdateState) => {
    updateAvailable.value = state.status === 'available' || state.status === 'downloading' || state.status === 'ready'
  })
  void store.refreshActiveSessions()
})
onBeforeUnmount(() => {
  window.shangbo.update.offEvent()
})

const filteredGroups = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return store.projectGroups

  return store.projectGroups
    .map((group) => ({
      ...group,
      conversations: group.conversations.filter((c) =>
        c.title.toLowerCase().includes(query) || group.name.toLowerCase().includes(query)
      )
    }))
    .filter((group) => group.conversations.length > 0)
})

const hasProvidersConfigured = computed(() => store.usableProviders.length > 0)

/**
 * 手风琴判定：左侧项目树默认全折叠，同一时刻只展开一个分组。
 * 搜索时不折叠——命中结果要能直接看到。
 */
function isExpanded(key: string): boolean {
  if (searchQuery.value.trim()) return true
  return store.isProjectExpanded(key)
}

async function confirmDelete(id: string): Promise<void> {
  await store.removeConversation(id)
  pendingDeleteId.value = null
}

function handleCreateNew(): void {
  void store.createConversation({
    workingDir: store.activeConversation?.workingDir ?? null
  })
}

function handleCreateInProject(dir: string | null): void {
  void store.createConversation({ workingDir: dir })
}

function openTab(tab: string): void {
  userMenuOpen.value = false
  emit('openSettings', tab)
}

function pendingApprovalsOf(conversationId: string): number {
  return store.activeSessions.find((s) => s.conversationId === conversationId)?.pendingApprovals ?? 0
}
</script>

<template>
  <aside class="sidebar">
    <!-- 品牌区：数智太极 · 东方天圆 -->
    <div class="brand-bar">
      <div class="brand-lockup">
        <button
          v-if="updateAvailable"
          class="update-dot"
          title="发现新版本，点击去更新"
          @click="openTab('general')"
        />
        <span class="brand-mark">
          <img :src="logoImg" alt="尚搏" />
        </span>
        <div class="brand-copy">
          <div class="brand-title">尚搏 Agent</div>
          <div class="brand-sub">数智太极 · 东方天圆</div>
        </div>
      </div>
      <button
        class="nav-btn icon-only brand-collapse"
        title="折叠侧边栏"
        @click="store.sidebarCollapsed = !store.sidebarCollapsed"
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
          <rect x="2" y="2" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.3" />
          <line x1="6" y1="2" x2="6" y2="14" stroke="currentColor" stroke-width="1.3" />
        </svg>
      </button>
    </div>

    <!-- 顶部导航控制条：前进后退、模式切换 -->
    <header class="sidebar-top">
      <div class="nav-controls">
        <button
          class="nav-btn icon-only"
          :disabled="!store.canGoBack"
          title="返回上一会话"
          @click="store.goBack()"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
        <button
          class="nav-btn icon-only"
          :disabled="!store.canGoForward"
          title="前进至下一会话"
          @click="store.goForward()"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </div>

      <!-- 协同 Cowork / 代码 Code 视图切换胶囊：改变系统提示倾向与排版，不改审批权限 -->
      <div class="mode-pill">
        <button
          class="mode-btn"
          :class="{ active: store.viewMode === 'cowork' }"
          title="协同视图：边做边讲，每步说明意图与影响，需要取舍时按默认值继续并交代假设"
          @click="store.setViewMode('cowork')"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.3" />
            <path d="M8 5v3l2 2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
          </svg>
          {{ t('nav.cowork') }}
        </button>
        <button
          class="mode-btn"
          :class="{ active: store.viewMode === 'code' }"
          title="代码视图：以代码/路径/命令为第一语言，直接改文件、给完整命令与真实输出，界面加宽并默认展开工具详情"
          @click="store.setViewMode('code')"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M5.5 5L2.5 8L5.5 11M10.5 5L13.5 8L10.5 11" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          {{ t('nav.code') }}
        </button>
      </div>
    </header>

    <!-- 快捷操作项：+ 新建会话、提示词定制、更多操作 -->
    <div class="sidebar-actions">
      <button class="action-btn new-btn" @click="handleCreateNew">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
          <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
        <span>{{ t('nav.newChat') }}</span>
      </button>

      <div class="action-row">
        <button class="action-link" @click="emit('openSettings', 'preferences')">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M2.5 4h11M2.5 8h11M2.5 12h11M5 2.5v3M11 6.5v3M7 10.5v3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
          提示词定制
        </button>

        <button class="action-link more-toggle" @click="moreOpen = !moreOpen">
          <span>更多</span>
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" :class="{ rotated: moreOpen }">
            <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </div>

      <!-- 更多操作下拉菜单 -->
      <div v-if="moreOpen" class="more-menu">
        <button class="menu-item" @click="store.pickFolderAndCreate(); moreOpen = false">
          <span>📁 打开并绑定本地工程…</span>
        </button>
        <button class="menu-item" @click="store.createConversation(); moreOpen = false">
          <span>💬 新建空白会话</span>
        </button>
        <button class="menu-item" @click="store.exportConversation(); moreOpen = false">
          <span>📄 导出当前会话 Markdown</span>
        </button>
        <button class="menu-item" @click="emit('openSettings', 'usage'); moreOpen = false">
          <span>📊 查看 Token 用量统计</span>
        </button>
      </div>

      <!-- 搜索框 -->
      <div class="search-box">
        <svg class="search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none">
          <circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.2" />
          <path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
        </svg>
        <input
          v-model="searchQuery"
          class="search-input"
          type="search"
          placeholder="搜索项目与会话…"
          spellcheck="false"
        />
      </div>
    </div>

    <!-- 多会话并发态势条：有后台 Agent 在跑或等审批时置顶显示，一键直达 -->
    <section v-if="store.activeSessions.length > 0" class="active-sessions-strip">
      <div class="active-strip-head">
        <span>活跃会话</span>
        <span class="active-strip-count">{{ store.activeSessions.length }}</span>
      </div>
      <button
        v-for="item in store.activeSessions"
        :key="item.conversationId"
        class="active-session-pill"
        :class="[`st-${item.status}`, { current: item.conversationId === store.activeConversationId }]"
        :title="`${item.title}${item.model ? ' · ' + item.model : ''}`"
        @click="store.openConversation(item.conversationId)"
      >
        <span class="active-dot" />
        <span class="active-title">{{ item.title }}</span>
        <span v-if="item.pendingApprovals > 0" class="active-badge approval">
          待审批 {{ item.pendingApprovals }}
        </span>
        <span v-else-if="item.model" class="active-badge model">
          {{ item.model }}
        </span>
      </button>
    </section>

    <!-- 按工程项目分组的会话树 -->
    <nav class="project-tree">
      <p v-if="filteredGroups.length === 0" class="empty-hint subtle">
        {{ searchQuery.trim() ? '未找到匹配的会话' : '暂无会话，点击上方新建会话开始' }}
      </p>

      <div v-for="group in filteredGroups" :key="group.key" class="project-group">
        <!-- 项目标题行 -->
        <div class="project-header" @click="store.toggleProjectCollapse(group.key)">
          <div class="header-left">
            <svg
              class="chevron"
              :class="{ collapsed: !isExpanded(group.key) }"
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
            >
              <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span class="project-name" :title="group.dir ?? '通用会话分组'">{{ group.name }}</span>
          </div>

          <div class="header-actions" @click.stop>
            <button
              class="group-add-btn icon-only"
              :title="`在「${group.name}」中新建会话`"
              @click="handleCreateInProject(group.dir)"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
            </button>
          </div>
        </div>

        <!-- 项目下的会话列表 -->
        <div v-show="isExpanded(group.key)" class="group-conversations">
          <div
            v-for="conv in group.conversations"
            :key="conv.id"
            class="tree-item"
            :class="{ active: conv.id === store.activeConversationId }"
            @click="store.openConversation(conv.id)"
          >
            <!-- 小圆圈 bullet -->
            <span class="bullet" :class="{ 'bullet-active': conv.id === store.activeConversationId }">
              <span class="bullet-inner" />
            </span>

            <span class="tree-title" :title="conv.title">{{ conv.title }}</span>

            <!-- 后台待审批标记：高优提醒 -->
            <span
              v-if="pendingApprovalsOf(conv.id) > 0"
              class="approval-dot"
              :title="`有 ${pendingApprovalsOf(conv.id)} 项操作等待审批`"
            >
              {{ pendingApprovalsOf(conv.id) }}
            </span>

            <!-- 后台会话的运行标记：不切过去也能看出它在跑 / 排着队 -->
            <span
              v-else-if="store.isConversationRunning(conv.id)"
              class="run-indicator"
              :class="{ queued: store.queuedCountOf(conv.id) > 0 }"
              :title="
                store.queuedCountOf(conv.id) > 0
                  ? `运行中，另有 ${store.queuedCountOf(conv.id)} 条排队`
                  : '正在生成回复'
              "
            />

            <!-- 删除操作 -->
            <div v-if="pendingDeleteId === conv.id" class="confirm-box" @click.stop>
              <button class="btn btn-ghost tiny btn-danger" @click="confirmDelete(conv.id)">删除</button>
              <button class="btn btn-ghost tiny" @click="pendingDeleteId = null">取消</button>
            </div>
            <button
              v-else
              class="delete-btn icon-only"
              title="删除此会话"
              @click.stop="pendingDeleteId = conv.id"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                <path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8h4.8l.6-8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <!-- 打开本地工程文件夹按钮 -->
      <div class="add-project-row">
        <button class="btn-add-project" @click="store.pickFolderAndCreate()">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path d="M2.5 4a1.5 1.5 0 011.5-1.5h3.2a1.5 1.5 0 011.06.44l1.24 1.24a1.5 1.5 0 001.06.44H12A1.5 1.5 0 0113.5 6v6A1.5 1.5 0 0112 13.5H4A1.5 1.5 0 012.5 12V4z" stroke="currentColor" stroke-width="1.2" />
            <path d="M8 7.5v4M6 9.5h4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
          </svg>
          <span>打开新工程目录…</span>
        </button>
      </div>
    </nav>

    <!-- 底部状态条 (图片2中文化菜单) -->
    <div class="footer-wrapper">
      <!-- 图片2对应的弹出式中文菜单 -->
      <div v-if="userMenuOpen" class="user-popup-menu" @click.stop>
        <div class="user-popup-header">
          <div class="popup-username">{{ store.userName }}</div>
          <div class="popup-gateway">本地推理网关 · {{ hasProvidersConfigured ? '正常运行' : '未就绪' }}</div>
        </div>

        <div class="menu-divider" />

        <button class="popup-item" @click="openTab('preferences')">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.3" />
              <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
            <span>偏好设置</span>
          </div>
          <span class="item-shortcut">Ctrl+,</span>
        </button>

        <button class="popup-item" @click="openTab('preferences')">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.2" />
              <path d="M2 8h12M8 2a9 9 0 000 12M8 2a9 9 0 010 12" stroke="currentColor" stroke-width="1.2" />
            </svg>
            <span>界面语言</span>
          </div>
          <span class="item-hint">简体中文</span>
        </button>

        <button class="popup-item" @click="openTab('providers')">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M8.5 2L3 9h5l-1 5 6.5-7H8.5l1-5z" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>推理端点与网关配置</span>
          </div>
        </button>

        <div class="menu-divider" />

        <button class="popup-item" @click="openTab('usage')">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M3 13V9M7 13V6M11 13V3M15 13H1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
            <span>Token 用量统计</span>
          </div>
        </button>

        <button class="popup-item" @click="openTab('general')">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M3 3h10v10H3zM6 6h4M6 9h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
            </svg>
            <span>查看更新日志</span>
          </div>
        </button>

        <button class="popup-item" @click="openTab('privacy')">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.2" />
              <path d="M8 5v.5M8 7.5v4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
            <span>隐私与安全机制</span>
          </div>
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
            <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>

        <div class="menu-divider" />

        <button class="popup-item text-danger" @click="store.createConversation(); userMenuOpen = false">
          <div class="item-left">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M6 13.5H3.5a1 1 0 01-1-1v-9a1 1 0 011-1H6M10.5 11.5L14 8l-3.5-3.5M14 8H6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>重置当前工作区</span>
          </div>
        </button>
      </div>

      <!-- 底部条 -->
      <footer class="sidebar-footer" @click="userMenuOpen = !userMenuOpen">
        <div class="user-strip">
          <!-- 尚搏企业官方 Logo -->
          <img :src="logoImg" class="shangbo-brand-logo" alt="尚搏 Logo" />

          <span class="user-name">{{ store.userName }}</span>
          <span class="divider">·</span>
          <span class="gateway-tag">网关</span>
          <span
            class="status-dot"
            :class="{ online: hasProvidersConfigured }"
            :title="hasProvidersConfigured ? '网关就绪' : '未配置模型或密钥'"
          />
        </div>

        <button class="settings-chevron icon-only" title="用户与设置选项">
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            :class="{ rotated: userMenuOpen }"
          >
            <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </footer>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--sidebar-bg);
  border-right: 1px solid var(--border);
  user-select: none;
  position: relative;
}

/* 品牌区 */
.brand-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 14px 14px 8px;
  flex: none;
  -webkit-app-region: drag;
}

.brand-lockup {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

/* 有新版本时的红点：点直达设置页更新区 */
.update-dot {
  position: absolute;
  left: 26px;
  top: 0;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #e5484d;
  border: 2px solid var(--sidebar-bg);
  cursor: pointer;
  padding: 0;
  z-index: 1;
}

.brand-mark {
  width: 34px;
  height: 34px;
  flex: none;
  box-shadow: 0 0 0 1px var(--border-strong);
}

.brand-mark img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: inherit;
}

.brand-copy {
  min-width: 0;
}

.brand-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--text);
  white-space: nowrap;
}

.brand-sub {
  margin-top: 1px;
  font-size: 10px;
  letter-spacing: 0.16em;
  color: var(--text-subtle);
  white-space: nowrap;
}

.brand-collapse {
  -webkit-app-region: no-drag;
  flex: none;
}

/* 顶部栏 */
.sidebar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 12px 8px;
  gap: 8px;
  flex: none;
}

.nav-controls {
  display: flex;
  align-items: center;
  gap: 2px;
  -webkit-app-region: no-drag;
}

.nav-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  transition: all 0.12s ease;
}

.nav-btn:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text);
}

.nav-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

/* 模式切换胶囊 */
.mode-pill {
  display: flex;
  align-items: center;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  padding: 2px;
  gap: 2px;
  -webkit-app-region: no-drag;
}

.mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  font-size: 11.5px;
  font-weight: 500;
  border-radius: var(--radius-full);
  color: var(--text-muted);
  transition: all 0.15s ease;
}

.mode-btn:hover {
  color: var(--text);
}

.mode-btn.active {
  background: var(--bg-elevated);
  color: var(--accent-strong);
  box-shadow: var(--shadow-sm), inset 0 0 0 1px color-mix(in srgb, var(--accent-2) 28%, transparent);
}

/* 快捷操作项 */
.sidebar-actions {
  display: flex;
  flex-direction: column;
  padding: 4px 12px 10px;
  gap: 6px;
  flex: none;
}

.new-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 7px 12px;
  background: var(--accent-gradient);
  border: 1px solid color-mix(in srgb, var(--accent-3) 70%, transparent);
  border-radius: var(--radius);
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--accent-contrast);
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition: all 0.15s ease;
}

.new-btn:hover {
  filter: brightness(1.06);
  border-color: var(--accent-3);
}

:root[data-theme='dark'] .new-btn {
  box-shadow: 0 0 14px color-mix(in srgb, var(--accent-2) 25%, transparent);
}

.action-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px;
}

.action-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-muted);
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  transition: all 0.12s ease;
}

.action-link:hover {
  background: var(--surface-hover);
  color: var(--text);
}

.more-toggle svg {
  transition: transform 0.15s ease;
}

.more-toggle svg.rotated {
  transform: rotate(180deg);
}

.more-menu {
  display: flex;
  flex-direction: column;
  padding: 4px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
  gap: 2px;
}

.menu-item {
  display: flex;
  align-items: center;
  padding: 6px 8px;
  font-size: 12px;
  border-radius: var(--radius-sm);
  text-align: left;
  color: var(--text);
  transition: background 0.12s ease;
}

.menu-item:hover {
  background: var(--surface-hover);
}

.search-box {
  position: relative;
  display: flex;
  align-items: center;
  margin-top: 2px;
}

.search-icon {
  position: absolute;
  left: 9px;
  color: var(--text-subtle);
  pointer-events: none;
}

.search-input {
  width: 100%;
  padding: 5px 8px 5px 28px;
  font-size: 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text);
  outline: none;
  transition: border-color 0.15s ease;
}

.search-input:focus {
  border-color: var(--border-strong);
}

/* 项目树 */
.project-tree {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.empty-hint {
  padding: 16px 8px;
  font-size: 12px;
  text-align: center;
}

.project-group {
  display: flex;
  flex-direction: column;
}

.project-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  transition: color 0.12s ease;
}

.project-header:hover {
  color: var(--text);
}

.header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.chevron {
  flex: none;
  transition: transform 0.15s ease;
}

.chevron.collapsed {
  transform: rotate(-90deg);
}

.project-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--font-mono), var(--font-sans);
  letter-spacing: -0.2px;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.group-add-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
  color: var(--text-subtle);
  transition: all 0.12s ease;
}

.group-add-btn:hover {
  color: var(--text);
  background: var(--surface-hover);
}

.group-conversations {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-left: 10px;
  margin-top: 2px;
}

.tree-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: 12.5px;
  color: var(--text);
  transition: background 0.12s ease;
}

.tree-item:hover {
  background: var(--surface-hover);
}

.tree-item.active {
  background: var(--surface);
  box-shadow: inset 0 0 0 1px var(--border);
  font-weight: 500;
}

.tree-item.active::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 6px;
  bottom: 6px;
  width: 2px;
  border-radius: var(--radius-full);
  background: var(--accent);
}

.bullet {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 10px;
  height: 10px;
  flex: none;
}

.bullet-inner {
  width: 4px;
  height: 4px;
  border-radius: var(--radius-full);
  border: 1px solid var(--text-subtle);
}

.bullet.bullet-active .bullet-inner {
  border-color: var(--accent);
  background: var(--accent);
}

.tree-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.delete-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
  opacity: 0;
  color: var(--text-subtle);
  transition: all 0.12s ease;
  flex: none;
}

.tree-item:hover .delete-btn {
  opacity: 1;
}

.delete-btn:hover {
  color: var(--danger);
  background: var(--danger-soft);
}

.confirm-box {
  display: flex;
  gap: 2px;
  flex: none;
}

.tiny {
  padding: 1px 4px;
  font-size: 10px;
  border-radius: var(--radius-sm);
}

.add-project-row {
  margin-top: 8px;
  padding: 0 4px;
}

.btn-add-project {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  font-size: 12px;
  color: var(--text-muted);
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border);
  transition: all 0.12s ease;
}

.btn-add-project:hover {
  color: var(--text);
  border-color: var(--border-strong);
  background: var(--surface-hover);
}

/* 底部状态条与图片2中文弹窗 */
.footer-wrapper {
  position: relative;
  flex: none;
}

.user-popup-menu {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 8px;
  right: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.14);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 200;
}

.user-popup-header {
  padding: 6px 10px 8px;
}

.popup-username {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.popup-gateway {
  font-size: 11px;
  color: var(--text-subtle);
  margin-top: 2px;
}

.menu-divider {
  height: 1px;
  background: var(--border);
  margin: 4px 0;
}

.popup-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 7px 10px;
  font-size: 12.5px;
  color: var(--text);
  border-radius: var(--radius-sm);
  transition: background 0.12s ease;
}

.popup-item:hover {
  background: var(--surface-hover);
}

.item-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.item-shortcut,
.item-hint {
  font-size: 11px;
  color: var(--text-subtle);
}

.text-danger {
  color: var(--danger);
}

.text-danger:hover {
  background: var(--danger-soft);
}

.sidebar-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  cursor: pointer;
  transition: background 0.12s ease;
}

.sidebar-footer:hover {
  background: var(--surface-hover);
}

.user-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text);
}

.shangbo-brand-logo {
  width: 18px;
  height: 18px;
  object-fit: contain;
  border-radius: 4px;
  flex: none;
  filter: grayscale(1) brightness(0.55);
}

:root[data-theme='dark'] .shangbo-brand-logo {
  filter: grayscale(1) brightness(1.7);
}

.user-name {
  font-weight: 500;
}

.divider {
  color: var(--text-subtle);
}

.gateway-tag {
  color: var(--text-muted);
}

/* 后台会话的运行指示灯 */
.run-indicator {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
  animation: run-pulse 1.2s ease-in-out infinite;
}

/* 队列里还有待处理项：改成静态的次级色，区别于「正在生成」 */
.run-indicator.queued {
  background: var(--text-subtle);
  animation: none;
}

@keyframes run-pulse {
  0%, 100% { opacity: 0.3; transform: scale(0.8); }
  50% { opacity: 1; transform: scale(1.1); }
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background: var(--text-subtle);
  flex: none;
}

.status-dot.online {
  background: var(--success);
}

.settings-chevron svg {
  color: var(--text-subtle);
  transition: transform 0.15s ease;
}

.settings-chevron svg.rotated {
  transform: rotate(180deg);
}


/* 多会话并发态势条（T3 控制面） */
.active-sessions-strip {
  margin: 0 10px 8px;
  padding: 8px;
  border-radius: 10px;
  background: var(--bg-elevated, rgba(0, 0, 0, 0.03));
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.active-strip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-subtle, #6b7280);
  padding: 0 2px 2px;
}

.active-strip-count {
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
  font-size: 10px;
}

.active-session-pill {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-primary, inherit);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.active-session-pill:hover,
.active-session-pill.current {
  background: var(--bg-hover, rgba(0, 0, 0, 0.05));
  border-color: var(--border-subtle, rgba(0, 0, 0, 0.08));
}

.active-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  background: #10b981;
}

.active-session-pill.st-waiting_approval .active-dot {
  background: #f59e0b;
}

.active-session-pill.st-queued .active-dot {
  background: #3b82f6;
}

.active-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.active-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  flex-shrink: 0;
}

.active-badge.approval {
  background: rgba(245, 158, 11, 0.18);
  color: #b45309;
  font-weight: 600;
}

.active-badge.model {
  background: var(--bg-subtle, rgba(0, 0, 0, 0.05));
  color: var(--text-subtle, #6b7280);
  max-width: 76px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.approval-dot {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: #f59e0b;
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* P2 动效统一：侧栏交互全走弹簧曲线 */
.nav-btn,.mode-btn,.new-btn,.action-link,.tree-item,.group-add-btn,.delete-btn,.btn-add-project,.sidebar-footer,.popup-item{transition-timing-function:var(--ease-spring,cubic-bezier(0.16,1,0.3,1)) !important;}
</style>