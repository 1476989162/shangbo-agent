<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  fileUrlToAbsolutePath,
  handleViewerLinkClick,
  highlighterReady,
  highlighterVersion,
  renderMarkdown,
  resolveViewerRelPath
} from '../lib/markdown'
import { isDark } from '../lib/theme'
import { useChatStore } from '../stores/chat'
import { useViewerStore } from '../stores/viewer'
import ImageLightbox from './ImageLightbox.vue'

const STREAM_RENDER_INTERVAL_MS = 64

const props = defineProps<{
  source: string
  /** 流式过程中关闭语法高亮：每个增量都重新高亮代价过高。 */
  streaming?: boolean
}>()

const chat = useChatStore()
const viewer = useViewerStore()
const root = ref<HTMLElement | null>(null)
const previewImage = ref<string | null>(null)

function openPreviewInViewer(): void {
  if (!previewImage.value) return
  try {
    viewer.openImage('图片预览', previewImage.value)
  } catch {
    // 右侧打不开也不影响灯箱继续看
  }
}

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

function openExternalSystem(absPath: string): void {
  try {
    void (window as unknown as { shangbo?: { app?: { openPath?: (p: string) => unknown } } }).shangbo?.app?.openPath?.(
      absPath
    )
  } catch {
    // 系统打开失败也不打断当前浏览
  }
}

function onClick(event: MouseEvent): void {
  const imgTarget = (event.target as HTMLElement | null)?.closest?.('img') as HTMLImageElement | null
  if (imgTarget) {
    const raw = imgTarget.getAttribute('src') ?? ''
    // 远端 / 已落盘协议图：直接灯箱放大
    if (/^(https?:\/\/|data:|blob:|shangbo-image:\/\/)/i.test(raw)) {
      previewImage.value = imgTarget.src
      event.preventDefault()
      event.stopPropagation()
      return
    }
    // 本地相对路径图（如 outputs/xxx.png）：走 file 通道进右侧查看器，
    // 用户点一下就能看大图，不用再复制路径去文件面板里翻。
    const convo = chat.activeConversationId
    if (convo) {
      const abs = fileUrlToAbsolutePath(raw.trim())
      const candidate = abs ?? raw.trim().replace(/^file:\/\/\/?/i, '')
      const rel = resolveViewerRelPath(candidate, chat.activeConversation?.workingDir ?? null)
      if (rel) {
        void viewer.openFile(convo, rel)
        event.preventDefault()
        event.stopPropagation()
        return
      }
      // 工程外绝对路径图（如 file:///F:/...）：走系统默认看图程序，点一下就能开
      if (abs) {
        openExternalSystem(abs)
        event.preventDefault()
        event.stopPropagation()
        return
      }
    }
    // 兜底：给灯箱一次机会（可能仍是坏图，但不比现在更差）
    if (imgTarget.src) {
      previewImage.value = imgTarget.src
      event.preventDefault()
      event.stopPropagation()
      return
    }
  }
  const handled = handleViewerLinkClick(
    event,
    {
      openWeb: (url) => viewer.openWeb(url),
      openFile: (id, rel) => viewer.openFile(id, rel),
      openExternalPath: (abs) => openExternalSystem(abs)
    },
    chat.activeConversationId,
    chat.activeConversation?.workingDir ?? null
  )
  if (handled) event.preventDefault()
}
</script>

<template>
  <div ref="root" class="markdown" v-html="html" @click="onClick" />
  <ImageLightbox
    v-if="previewImage"
    :src="previewImage"
    alt="图片预览"
    :show-open-in-viewer="true"
    @close="previewImage = null"
    @open-in-viewer="openPreviewInViewer"
  />
</template>

<style scoped>
.markdown :deep(img) {
  cursor: zoom-in;
}
.markdown :deep(a[data-viewer]) {
  cursor: pointer;
  text-decoration: underline;
  word-break: break-all;
}
</style>
