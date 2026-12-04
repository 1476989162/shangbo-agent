// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { Message } from '@shared/types'
import MessageItem from './MessageItem.vue'

let mounted: Array<{ unmount: () => void }> = []
beforeEach(() => setActivePinia(createPinia()))
afterEach(() => {
  for (const w of mounted) w.unmount()
  mounted = []
})

function userMsg(): Message {
  return {
    id: 'u1',
    conversationId: 'c1',
    parentId: null,
    role: 'user',
    blocks: [
      { type: 'image', file: 'c1/shot-1.png', mimeType: 'image/png' } as unknown as Message['blocks'][number],
      { type: 'text', text: '看这张图' }
    ],
    status: 'done',
    error: null,
    providerId: null,
    model: null,
    usage: null,
    createdAt: 1,
    updatedAt: 2
  }
}

describe('主界面图片点击放大', () => {
  it('点用户图片直接弹出灯箱（而不是只能进右侧）', async () => {
    const wrapper = mount(MessageItem, { props: { message: userMsg(), isLast: true } })
    mounted.push(wrapper)
    await nextTick()
    const img = wrapper.find('img.user-image')
    expect(img.exists()).toBe(true)
    await img.trigger('click')
    await nextTick()
    // 灯箱出现，百分比 100%
    expect(wrapper.find('.image-lightbox-mask').exists()).toBe(true)
    expect(wrapper.text()).toContain('100%')
  })
})
