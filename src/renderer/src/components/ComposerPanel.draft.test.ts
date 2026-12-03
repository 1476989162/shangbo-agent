// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import ComposerPanel from './ComposerPanel.vue'
import { useChatStore } from '../stores/chat'

/**
 * 回归：输入框草稿必须按会话隔离。
 * 之前的实现里 draft 是组件级单值，在 A 会话写完半句话切到 B，
 * B 的输入框里仍是 A 的文字（表现为「全局通用输入框」）。
 */

let mounted: Array<{ unmount: () => void }> = []

beforeEach(() => {
  setActivePinia(createPinia())
  const g = globalThis as unknown as { window: Record<string, unknown> }
  g.window = g.window ?? {}
  g.window.shangbo = {
    settings: { getAll: vi.fn(async () => ({})), set: vi.fn(async () => true) },
    app: { contextStatics: vi.fn(async () => ({ mcp: 0, systemTools: 0, skills: 0, systemPrompt: 0, memory: 0 })) }
  } as unknown as Record<string, unknown>
})

afterEach(() => {
  for (const w of mounted) w.unmount()
  mounted = []
  vi.restoreAllMocks()
})

async function mountComposer() {
  const wrapper = mount(ComposerPanel)
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

function textarea(wrapper: Awaited<ReturnType<typeof mountComposer>>) {
  return wrapper.find('textarea.composer-textarea')
}

function setStoreConversation(id: string | null): void {
  // storeToRefs 不适用（组件内直接用 store），直接改 store 上的 ref 值即可触发 watch
  useChatStore().activeConversationId = id
}

describe('ComposerPanel 草稿按会话隔离', () => {
  it('在 A 写的文字不会出现在 B，切回 A 能捡回来', async () => {
    const wrapper = await mountComposer()
    setStoreConversation('conv-a')
    await nextTick()

    await textarea(wrapper).setValue('A 会话里没发出去的半句话')
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('A 会话里没发出去的半句话')

    // 切到 B：输入框必须是空的
    setStoreConversation('conv-b')
    await nextTick()
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('')

    // 在 B 写自己的内容
    await textarea(wrapper).setValue('B 的内容')
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('B 的内容')

    // 切回 A：A 的草稿还在，B 的文字不串过来
    setStoreConversation('conv-a')
    await nextTick()
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('A 会话里没发出去的半句话')

    setStoreConversation('conv-b')
    await nextTick()
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('B 的内容')
  })

  it('切到从未写过的会话是空的', async () => {
    const wrapper = await mountComposer()
    setStoreConversation('conv-a')
    await nextTick()
    await textarea(wrapper).setValue('只在 A')

    setStoreConversation('conv-new')
    await nextTick()
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('')
  })

  it('清空后切走再切回不会把内容捡回来', async () => {
    const wrapper = await mountComposer()
    setStoreConversation('conv-a')
    await nextTick()
    await textarea(wrapper).setValue('写了一点')
    await textarea(wrapper).setValue('')

    setStoreConversation('conv-b')
    await nextTick()
    setStoreConversation('conv-a')
    await nextTick()
    expect((textarea(wrapper).element as HTMLTextAreaElement).value).toBe('')
  })
})
