// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MarkdownBlock from './MarkdownBlock.vue'
import { highlighterReady } from '../lib/markdown'
import { useChatStore } from '../stores/chat'
import { useViewerStore } from '../stores/viewer'

let mounted: Array<{ unmount: () => void }> = []

afterEach(() => {
  for (const w of mounted) w.unmount()
  mounted = []
  highlighterReady.value = false
  vi.restoreAllMocks()
})

function setupStores(workingDir: string | null = 'G:\\proj\\demo') {
  setActivePinia(createPinia())
  const chat = useChatStore()
  chat.conversations = [
    {
      id: 'conv-1',
      title: 't',
      projectId: null,
      workingDir,
      providerId: null,
      model: null,
      systemPrompt: null,
      mode: null,
      createdAt: 1,
      updatedAt: 2,
      archivedAt: null
    }
  ]
  chat.activeConversationId = 'conv-1'
  const viewer = useViewerStore()
  const openFileSpy = vi.spyOn(viewer, 'openFile').mockResolvedValue(undefined)
  return { openFileSpy }
}

function clickImg(wrapper: { find: (sel: string) => { element: Element; exists: () => boolean } }): MouseEvent {
  const img = wrapper.find('img')
  expect(img.exists()).toBe(true)
  const event = new MouseEvent('click', { bubbles: true, cancelable: true })
  img.element.dispatchEvent(event)
  return event
}

describe('MarkdownBlock 正文图片点击免复制打开', () => {
  beforeEach(() => {
    setupStores('G:\\proj\\demo')
    highlighterReady.value = false
  })

  it('本地相对路径图直接进右侧查看器，不弹灯箱', async () => {
    const { openFileSpy } = setupStores('G:\\proj\\demo')
    const wrapper = mount(MarkdownBlock, { props: { source: '![示意图](outputs/diagram.png)' } })
    mounted.push(wrapper)
    await nextTick()

    const event = clickImg(wrapper)
    await nextTick()

    expect(event.defaultPrevented).toBe(true)
    expect(openFileSpy).toHaveBeenCalledWith('conv-1', 'outputs/diagram.png')
    // 走 file 通道，不需要灯箱
    expect(wrapper.find('.image-lightbox-mask').exists()).toBe(false)
  })

  it('远端 https 图进灯箱放大，不走 file 通道', async () => {
    const { openFileSpy } = setupStores('G:\\proj\\demo')
    const wrapper = mount(MarkdownBlock, { props: { source: '![远端](https://example.com/a.png)' } })
    mounted.push(wrapper)
    await nextTick()

    clickImg(wrapper)
    await nextTick()

    expect(openFileSpy).not.toHaveBeenCalled()
    expect(wrapper.find('.image-lightbox-mask').exists()).toBe(true)
  })
})
