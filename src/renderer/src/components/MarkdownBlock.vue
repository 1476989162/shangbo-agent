<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  handleViewerLinkClick,
  highlighterReady,
  highlighterVersion,
  renderMarkdown
} from '../lib/markdown'
import { isDark } from '../lib/theme'
import { useChatStore } from '../stores/chat'
import { useViewerStore } from '../stores/viewer'

const STREAM_RENDER_INTERVAL_MS = 64

const props = defineProps<{
  source: string
  /** 流式过程中关闭语法高亮：每个增量都重新高亮代价过高。 */
  streaming?: boolean
}>()

const chat = useChatStore()
const viewer = useViewerStore()
const root = ref<HTMLElement | null>(null)

/**
 * 流式按帧节流：每个 text_delta 都同步跑 markdown-it + DOMPurify 会把渲染进程
 * CPU 与 GC 打满；流式期间最多每 64ms 重算一次，流式结束立刻无延迟刷新完整高亮态。
 */
const renderedSource = ref(props.source)
let throttleTimer: ReturnType<typeof setTimeout> | null = null
let lastRenderAt = 0

function flushSource(): void {
  if (throttleTimer) {
    clearTimeout(throttleTimer)
    throttleTimer = null
  }
  renderedSource.value = props.source
  lastRenderAt = Date.now()
}

watch(
  () => props.source,
  (next) => {
    if (!props.streaming) {
      flushSource()
      return
    }
    const elapsed = Date.now() - lastRenderAt
    if (elapsed >= STREAM_RENDER_INTERVAL_MS) {
      renderedSource.value = next
      lastRenderAt = Date.now()
      return
    }
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null
        renderedSource.value = props.source
        lastRenderAt = Date.now()
      }, STREAM_RENDER_INTERVAL_MS - elapsed)
    }
  }
)

watch(
  () => props.streaming,
  (streaming) => {
    if (!streaming) flushSource()
  }
)

onBeforeUnmount(() => {
  if (throttleTimer) {
    clearTimeout(throttleTimer)
    throttleTimer = null
  }
})

/**
 * 单个 Shiki 语言按需加载完成后，只让真正含围栏代码块的实例补高亮，
 * 避免长对话里数百个纯文本块一起无效重算。
 */
const refreshKey = ref(0)
watch([highlighterReady, highlighterVersion], ([ready]) => {
  if (!ready || props.streaming) return
  if (!renderedSource.value.includes('```') && !renderedSource.value.includes('~~~')) return
  refreshKey.value++
})

const html = computed(() => {
  void refreshKey.value
  return renderMarkdown(renderedSource.value, {
    highlight: !props.streaming,
    dark: isDark.value
  })
})

function onClick(event: MouseEvent): void {
  const handled = handleViewerLinkClick(
    event,
    { openWeb: (url) => viewer.openWeb(url), openFile: (id, rel) => viewer.openFile(id, rel) },
    chat.activeConversationId,
    chat.activeConversation?.workingDir ?? null
  )
  if (handled) event.preventDefault()
}
</script>

<template>
  <div ref="root" class="markdown" v-html="html" @click="onClick" />
</template>
