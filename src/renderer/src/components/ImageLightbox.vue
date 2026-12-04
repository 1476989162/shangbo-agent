<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { clampScale, wheelScale } from '../lib/imageZoom'

const props = defineProps<{
  src: string
  alt?: string
  /** 是否显示“在右侧打开”按钮（聊天区图片需要，右侧面板自身不需要） */
  showOpenInViewer?: boolean
}>()

const emit = defineEmits<{
  close: []
  openInViewer: []
}>()

const scale = ref(1)
const offsetX = ref(0)
const offsetY = ref(0)
const dragging = ref(false)
const maskRef = ref<HTMLElement | null>(null)
let dragStartX = 0
let dragStartY = 0
let dragBaseX = 0
let dragBaseY = 0

function zoomIn(): void {
  scale.value = clampScale(scale.value * 1.25)
}

function zoomOut(): void {
  scale.value = clampScale(scale.value / 1.25)
}

function resetZoom(): void {
  scale.value = 1
  offsetX.value = 0
  offsetY.value = 0
}

function fitZoom(): void {
  resetZoom()
}

function toggleZoom(): void {
  scale.value = scale.value > 1.5 ? 1 : 2.5
  if (scale.value === 1) {
    offsetX.value = 0
    offsetY.value = 0
  }
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  scale.value = wheelScale(scale.value, event.deltaY)
  if (scale.value === 1) {
    offsetX.value = 0
    offsetY.value = 0
  }
}

function onMouseDown(event: MouseEvent): void {
  if (scale.value <= 1) return
  dragging.value = true
  dragStartX = event.clientX
  dragStartY = event.clientY
  dragBaseX = offsetX.value
  dragBaseY = offsetY.value
  event.preventDefault()
}

function onMouseMove(event: MouseEvent): void {
  if (!dragging.value) return
  offsetX.value = dragBaseX + (event.clientX - dragStartX)
  offsetY.value = dragBaseY + (event.clientY - dragStartY)
}

function endDrag(): void {
  dragging.value = false
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    emit('close')
  } else if (event.key === '+' || event.key === '=') {
    zoomIn()
  } else if (event.key === '-' || event.key === '_') {
    zoomOut()
  } else if (event.key === '0') {
    resetZoom()
  }
}

onMounted(() => {
  maskRef.value?.focus()
  window.addEventListener('keydown', onKeydown, true)
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', endDrag)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('mouseup', endDrag)
})
</script>

<template>
  <div
    ref="maskRef"
    class="image-lightbox-mask"
    tabindex="0"
    role="dialog"
    aria-label="图片放大预览"
    @click.self="$emit('close')"
  >
    <div class="image-lightbox-toolbar" @click.stop>
      <span class="image-lightbox-scale">{{ Math.round(scale * 100) }}%</span>
      <button class="lightbox-btn" title="放大 (+)" @click="zoomIn">＋</button>
      <button class="lightbox-btn" title="缩小 (-)" @click="zoomOut">－</button>
      <button class="lightbox-btn" title="重置 (0)" @click="resetZoom">重置</button>
      <button class="lightbox-btn" title="1:1" @click="fitZoom">1:1</button>
      <button
        v-if="props.showOpenInViewer"
        class="lightbox-btn primary"
        title="在右侧工作台中打开"
        @click="$emit('openInViewer')"
      >
        右侧打开
      </button>
      <button class="lightbox-btn danger" title="关闭 (Esc)" @click="$emit('close')">✕</button>
    </div>
    <div class="image-lightbox-body" @wheel.prevent="onWheel">
      <img
        :src="props.src"
        :alt="props.alt ?? '图片预览'"
        class="image-lightbox-img"
        :class="{ dragging, zoomed: scale > 1 }"
        :style="{ transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})` }"
        draggable="false"
        @mousedown="onMouseDown"
        @dblclick="toggleZoom"
        @click.stop
      />
    </div>
    <div class="image-lightbox-hint">滚轮缩放 · 放大后拖拽平移 · 双击切换缩放 · Esc 关闭</div>
  </div>
</template>

<style scoped>
.image-lightbox-mask {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  background: rgba(0, 0, 0, 0.82);
  outline: none;
  user-select: none;
}
.image-lightbox-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 14px;
  justify-content: center;
}
.image-lightbox-scale {
  color: #fff;
  font-size: 12px;
  min-width: 48px;
  text-align: center;
  opacity: 0.85;
}
.lightbox-btn {
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(255, 255, 255, 0.08);
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}
.lightbox-btn:hover {
  background: rgba(255, 255, 255, 0.2);
}
.lightbox-btn.primary {
  border-color: #22d3ee;
  color: #a5f3fc;
}
.lightbox-btn.danger {
  border-color: rgba(255, 255, 255, 0.35);
}
.image-lightbox-body {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 8px 16px;
  cursor: zoom-out;
}
.image-lightbox-img {
  max-width: min(92vw, 1200px);
  max-height: 76vh;
  object-fit: contain;
  border-radius: 8px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
  cursor: zoom-in;
  transition: transform 0.08s ease-out;
}
.image-lightbox-img.zoomed {
  cursor: grab;
  max-width: none;
  max-height: none;
  width: auto;
  height: auto;
  max-width: 92vw;
  max-height: 76vh;
}
.image-lightbox-img.dragging {
  cursor: grabbing;
}
.image-lightbox-hint {
  text-align: center;
  color: rgba(255, 255, 255, 0.55);
  font-size: 11px;
  padding: 8px 0 12px;
}
</style>
