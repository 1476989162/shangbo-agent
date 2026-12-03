// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { Message } from '@shared/types'
import MessageItem from './MessageItem.vue'
import { useViewerStore } from '../stores/viewer'

let mounted: Array<{ unmount: () => void }> = []

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  for (const w of mounted) w.unmount()
  mounted = []
})

function makeAssistantMessage(blocks: Message['blocks'], status: Message['status'] = 'done'): Message {
  return {
    id: 'm1',
    conversationId: 'c1',
    parentId: 'u1',
    role: 'assistant',
    blocks,
    status,
    error: null,
    providerId: null,
    model: 'deepseek',
    usage: null,
    createdAt: 1,
    updatedAt: 2
  }
}

describe('MessageItem 折叠详情懒挂载与落盘工具截图', () => {
  it('折叠态的思考与已完成工具不挂载内部 detail DOM，展开后再挂载', async () => {
    const msg = makeAssistantMessage([
      { type: 'reasoning', text: '一大段内部推导过程' },
      { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } },
      { type: 'tool_result', toolUseId: 't1', content: 'HUGE_TOOL_OUTPUT_BODY', isError: false },
      { type: 'text', text: '结论正文' }
    ])

    const wrapper = mount(MessageItem, {
      props: { message: msg, isLast: false, workMode: 'cowork' }
    })
    mounted.push(wrapper)
    await nextTick()

    // 折叠态不挂载任何 .activity-detail
    expect(wrapper.findAll('.activity-detail')).toHaveLength(0)
    expect(wrapper.html()).not.toContain('HUGE_TOOL_OUTPUT_BODY')

    // 模拟展开工具 details
    const toolDetails = wrapper.find('details.tool-activity').element as HTMLDetailsElement
    toolDetails.open = true
    toolDetails.dispatchEvent(new Event('toggle'))
    await nextTick()

    expect(wrapper.findAll('.activity-detail')).toHaveLength(1)
    expect(wrapper.html()).toContain('HUGE_TOOL_OUTPUT_BODY')
  })

  it('代码视图下命令类工具默认折叠，展开后还能再收起（自动展开不被误记为用户意图）', async () => {
    const msg = makeAssistantMessage([
      { type: 'tool_use', id: 't1', name: 'run_command', input: { command: 'npm run typecheck' } },
      { type: 'tool_result', toolUseId: 't1', content: 'exit code 2', isError: false }
    ])

    const wrapper = mount(MessageItem, {
      props: { message: msg, isLast: true, workMode: 'code' }
    })
    mounted.push(wrapper)
    await nextTick()

    const details = wrapper.find('details.tool-activity').element as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(wrapper.findAll('.activity-detail')).toHaveLength(0)
    expect(wrapper.html()).not.toContain('exit code 2')

    // 用户点开
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await nextTick()
    expect(wrapper.findAll('.activity-detail')).toHaveLength(1)
    expect(wrapper.html()).toContain('exit code 2')

    // 用户收起：必须真的能收起，不能被记成"曾经展开"而卡住
    details.open = false
    details.dispatchEvent(new Event('toggle'))
    await nextTick()
    expect(details.open).toBe(false)
    expect(wrapper.findAll('.activity-detail')).toHaveLength(0)
  })

  it('工具截图优先通过 shangbo-image:// 懒加载，旧消息默认折叠、最新消息自动展开', async () => {
    const msg = makeAssistantMessage([
      { type: 'tool_use', id: 't1', name: 'computer_screenshot', input: {} },
      {
        type: 'tool_result',
        toolUseId: 't1',
        content: '屏幕截图',
        isError: false,
        image: { mimeType: 'image/png', file: 'c1/shot-1.png' }
      }
    ])

    // 历史旧消息：默认折叠，不把历史截图直接挂进 DOM 解码
    const oldWrap = mount(MessageItem, {
      props: { message: msg, isLast: false, workMode: 'cowork' }
    })
    mounted.push(oldWrap)
    await nextTick()
    expect(oldWrap.find('img.activity-image').exists()).toBe(false)

    // 最新消息：自动展开并通过 shangbo-image:// 渲染
    const lastWrap = mount(MessageItem, {
      props: { message: msg, isLast: true, workMode: 'cowork' }
    })
    mounted.push(lastWrap)
    await nextTick()
    const img = lastWrap.find('img.activity-image')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('shangbo-image://img/c1/shot-1.png')
    expect(img.attributes('loading')).toBe('lazy')
  })
})

describe('viewer store 标签回收与内存保护', () => {
  it('标签数封顶 8 个、大图不使用整串 base64 做 id，关闭工作台时释放网页与大图标签', () => {
    const viewer = useViewerStore()
    const bigDataUrl = `data:image/png;base64,${'A'.repeat(2000)}`
    viewer.openImage('截图', bigDataUrl)
    expect(viewer.tabs[0].id.length).toBeLessThan(120)

    for (let i = 0; i < 12; i++) {
      viewer.openWeb(`https://example.com/${i}`)
    }
    expect(viewer.tabs.length).toBeLessThanOrEqual(8)

    viewer.close()
    expect(viewer.isOpen).toBe(false)
    expect(viewer.tabs.some((t) => t.kind === 'web' || t.kind === 'image')).toBe(false)
  })
})
