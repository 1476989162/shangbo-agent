// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import type { Conversation } from '@shared/types'
import { useChatStore } from '../stores/chat'
import Sidebar from './Sidebar.vue'

function makeConversation(id: string, workingDir: string | null): Conversation {
  return {
    id,
    title: `会话 ${id}`,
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
}

/** 只 mock Sidebar + chat store 启动路径真正碰到的 IPC。 */
function installMock(conversations: Conversation[]): void {
  const shangboMock = {
    conversation: {
      list: vi.fn(async () => conversations),
      create: vi.fn(),
      rename: vi.fn(),
      remove: vi.fn(),
      messages: vi.fn(async () => ({ messages: [], activeLeafId: null })),
      setLeaf: vi.fn(async () => true),
      setWorkingDir: vi.fn(),
      setMode: vi.fn(),
      export: vi.fn()
    },
    chat: {
      send: vi.fn(),
      abort: vi.fn(),
      stopConversation: vi.fn(),
      steerQueued: vi.fn(),
      approve: vi.fn(async () => true),
      regenerate: vi.fn(),
      editQueued: vi.fn(),
      cancelQueued: vi.fn(),
      runtimeState: vi.fn(async () => ({
        conversationId: conversations[0]?.id ?? 'c1',
        runId: null,
        streamingMessageId: null,
        queued: 0,
        todos: [],
        liveBlocks: [],
        approvals: []
      })),
      onEvent: vi.fn(),
      offEvent: vi.fn()
    },
    provider: {
      list: vi.fn(async () => []),
      upsert: vi.fn(),
      remove: vi.fn(),
      test: vi.fn(),
      fetchModels: vi.fn(),
      autopilotProbe: vi.fn(),
      autopilotVerify: vi.fn()
    },
    settings: {
      getAll: vi.fn(async () => ({})),
      set: vi.fn(async () => true)
    },
    app: {
      info: vi.fn(async () => ({ username: 'Administrator' })),
      contextStatics: vi.fn(),
      getGitBranch: vi.fn(async () => ''),
      getGitDiff: vi.fn(),
      getGitStatus: vi.fn(),
      toggleDevTools: vi.fn(),
      openPath: vi.fn(),
      execCommand: vi.fn(),
      setWindowTheme: vi.fn(),
      hideWindow: vi.fn(),
      quit: vi.fn()
    },
    dialog: { pickFolder: vi.fn() },
    update: {
      status: vi.fn(async () => ({ status: 'idle' })),
      onEvent: vi.fn(),
      offEvent: vi.fn()
    }
  }
  const g = globalThis as unknown as { window?: Record<string, unknown> }
  if (!g.window) g.window = {}
  g.window.shangbo = shangboMock
}

async function mountSidebar(): Promise<ReturnType<typeof mount>> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useChatStore()
  await store.bootstrap()
  const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
  await wrapper.vm.$nextTick()
  return wrapper
}

/** v-show 折叠时 style.display 为 'none'。 */
function bodyDisplay(wrapper: ReturnType<typeof mount>, index: number): string {
  const bodies = wrapper.findAll('.group-conversations')
  return (bodies[index].element as HTMLElement).style.display
}

describe('Sidebar 项目树手风琴', () => {
  beforeEach(() => {
    installMock([makeConversation('c1', 'G:\\proj-a'), makeConversation('c2', 'G:\\proj-b')])
  })

  it('默认全折叠，展开一个自动收起其它', async () => {
    const wrapper = await mountSidebar()
    const headers = wrapper.findAll('.project-header')
    expect(headers.length).toBe(2)

    // 默认：两个分组都折叠
    expect(bodyDisplay(wrapper, 0)).toBe('none')
    expect(bodyDisplay(wrapper, 1)).toBe('none')

    // 展开第一个
    await headers[0].trigger('click')
    expect(bodyDisplay(wrapper, 0)).not.toBe('none')
    expect(bodyDisplay(wrapper, 1)).toBe('none')

    // 展开第二个：第一个自动收起
    await headers[1].trigger('click')
    expect(bodyDisplay(wrapper, 0)).toBe('none')
    expect(bodyDisplay(wrapper, 1)).not.toBe('none')

    // 再点已展开的第二个：收起，回到全折叠
    await headers[1].trigger('click')
    expect(bodyDisplay(wrapper, 0)).toBe('none')
    expect(bodyDisplay(wrapper, 1)).toBe('none')
  })

  it('搜索时命中分组全部摊开，清空搜索恢复手风琴', async () => {
    const wrapper = await mountSidebar()
    const input = wrapper.find('input[placeholder="搜索项目与会话…"]')
    expect(input.exists()).toBe(true)

    await input.setValue('会话')
    expect(bodyDisplay(wrapper, 0)).not.toBe('none')
    expect(bodyDisplay(wrapper, 1)).not.toBe('none')

    await input.setValue('')
    expect(bodyDisplay(wrapper, 0)).toBe('none')
    expect(bodyDisplay(wrapper, 1)).toBe('none')
  })
})
