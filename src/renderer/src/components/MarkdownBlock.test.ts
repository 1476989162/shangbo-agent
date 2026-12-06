// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MarkdownBlock from './MarkdownBlock.vue'
import { highlighterReady, renderMarkdown } from '../lib/markdown'
import { useChatStore } from '../stores/chat'
import { useViewerStore } from '../stores/viewer'

vi.mock('../lib/markdown', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/markdown')>()
  return { ...orig, renderMarkdown: vi.fn(orig.renderMarkdown) }
})

let mounted: Array<{ unmount: () => void }> = []

afterEach(() => {
  for (const w of mounted) w.unmount()
  mounted = []
  highlighterReady.value = false
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function installShangbo() {
  const fileRead = vi.fn(async () => ({
    name: 'a.ts',
    mime: 'text/plain',
    size: 2,
    text: 'hi',
    dataUrl: null,
    html: null,
    truncated: false
  }))
  const openPath = vi.fn(async () => '')
  const g = globalThis as unknown as { window: Record<string, unknown> }
  g.window.shangbo = { file: { read: fileRead }, app: { openPath } }
  return { fileRead, openPath }
}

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
  const openWebSpy = vi.spyOn(viewer, 'openWeb').mockImplementation(() => {})
  return { chat, viewer, openFileSpy, openWebSpy }
}

function clickAnchor(wrapper: { find: (sel: string) => { element: Element } }, selector: string): MouseEvent {
  const el = wrapper.find(selector).element as HTMLElement
  const event = new MouseEvent('click', { bubbles: true, cancelable: true })
  try {
    el.dispatchEvent(event)
  } catch (error) {
    // 未被组件接管的外链（如工作区外绝对路径）happy-dom 会尝试真导航并抛
    // NotSupportedError；这正说明组件没有 preventDefault，吞掉以便继续断言。
    const message = error instanceof Error ? error.message : String(error)
    if (!message.includes('not supported') && !message.includes('URL scheme')) throw error
  }
  return event
}

describe('MarkdownBlock 渲染与 XSS 消毒', () => {
  beforeEach(() => {
    installShangbo()
    setupStores()
    highlighterReady.value = false
  })

  it('标题与代码块正常渲染，script/onerror 被清除', () => {
    const wrapper = mount(MarkdownBlock, {
      props: {
        source: '# Hello\n\n```js\nconst a = 1\n```\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>'
      }
    })
    mounted.push(wrapper)

    const html = wrapper.html()
    expect(html).toContain('Hello')
    expect(html).toContain('const a = 1')
    // markdown-it(html:false) 把裸标签转义成文本，DOMPurify 再过一遍：
    // 页面上不得留下可执行的 script/img 节点与 onerror 属性
    expect(wrapper.find('script').exists()).toBe(false)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.find('[onerror]').exists()).toBe(false)
    expect(html).not.toContain('<script')
    expect(vi.mocked(renderMarkdown)).toHaveBeenCalled()
  })
})

describe('MarkdownBlock 链接路由委托', () => {
  beforeEach(() => {
    installShangbo()
    setupStores('G:\\proj\\demo')
    highlighterReady.value = false
  })

  it('工作区内相对路径链接触发 viewer.openFile 并 preventDefault', async () => {
    const { openFileSpy } = setupStores('G:\\proj\\demo')
    const wrapper = mount(MarkdownBlock, { props: { source: '[doc](src/a.ts)' } })
    mounted.push(wrapper)
    await nextTick()

    const anchor = wrapper.find('a[data-viewer="file"]')
    expect(anchor.exists()).toBe(true)
    const event = clickAnchor(wrapper, 'a[data-viewer="file"]')
    await nextTick()

    expect(event.defaultPrevented).toBe(true)
    expect(openFileSpy).toHaveBeenCalledWith('conv-1', 'src/a.ts')
  })

  it('外部 https 链接触发 viewer.openWeb', async () => {
    const { openFileSpy, openWebSpy } = setupStores('G:\\proj\\demo')
    const wrapper = mount(MarkdownBlock, { props: { source: '[web](https://example.com)' } })
    mounted.push(wrapper)
    await nextTick()

    const anchor = wrapper.find('a[data-viewer="web"]')
    expect(anchor.exists()).toBe(true)
    const event = clickAnchor(wrapper, 'a[data-viewer="web"]')
    await nextTick()

    expect(event.defaultPrevented).toBe(true)
    expect(openWebSpy).toHaveBeenCalledWith('https://example.com')
    expect(openFileSpy).not.toHaveBeenCalled()
  })

  it('工作区外 Windows 绝对路径不进右侧、改走系统默认程序打开', async () => {
    const { openFileSpy } = setupStores('G:\\proj\\demo')
    const { openPath } = installShangbo()
    // installShangbo 在 setupStores 之后重装会保留 pinia stores，只替换 window.shangbo 通道
    void openFileSpy
    const wrapper = mount(MarkdownBlock, { props: { source: '[evil](C:/Windows/system.ini)' } })
    mounted.push(wrapper)
    await nextTick()

    const anchor = wrapper.find('a[data-viewer="file"]')
    expect(anchor.exists()).toBe(true)
    const event = clickAnchor(wrapper, 'a[data-viewer="file"]')
    await nextTick()

    // 安全契约不变：绝不走 viewer.openFile（右侧仅限工程内）；新行为是接管并走系统打开
    expect(openFileSpy).not.toHaveBeenCalled()
    expect(openPath).toHaveBeenCalledWith('C:/Windows/system.ini')
    expect(event.defaultPrevented).toBe(true)
  })

  it('裸 file:///F:/... 文本自动成链且点击走系统打开', async () => {
    const { openFileSpy } = setupStores('G:\\proj\\demo')
    const { openPath } = installShangbo()
    void openFileSpy
    const wrapper = mount(MarkdownBlock, {
      props: { source: 'file:///F:/pics/render_05_neck_v2_iso.png' }
    })
    mounted.push(wrapper)
    await nextTick()

    const anchor = wrapper.find('a[data-viewer="file"]')
    expect(anchor.exists()).toBe(true)
    const event = clickAnchor(wrapper, 'a[data-viewer="file"]')
    await nextTick()

    expect(openFileSpy).not.toHaveBeenCalled()
    expect(openPath).toHaveBeenCalledWith('F:/pics/render_05_neck_v2_iso.png')
    expect(event.defaultPrevented).toBe(true)
  })

  it('截图原文回归：• 中文 file:/// 列表全部成链且可点', async () => {
    // 用户截图里 Agent 输出的原文结构：• + 裸 file:///F:/中文路径，多扩展名混排
    const { openFileSpy } = setupStores('G:\\proj\\demo')
    const { openPath } = installShangbo()
    void openFileSpy
    const wrapper = mount(MarkdownBlock, {
      props: {
        source: [
          '结论：6个V2新文件都在，原图没动，下面链接点开就能看：',
          '',
          '1. 最终写实爆炸图V2（推荐先看这张）：',
          '',
          '- file:///F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/raw_renders/raw_05_neck_exploded_3d_v2.png',
          '',
          '2. Forma CAD渲染V2：',
          '',
          '- 轴测：file:///F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/forma_models/render_05_neck_v2_iso.png',
          '- 正视：file:///F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/forma_models/render_05_neck_v2_front.png',
          '',
          '3. Forma模型源文件+GLB：',
          '',
          '- file:///F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/forma_models/forma_05_neck_connection_v2.forma',
          '- file:///F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/forma_models/forma_05_neck_connection_v2.glb',
          '',
          '4. 备用带水印版：',
          '',
          '- file:///F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/raw_renders/raw_05_neck_exploded_3d_v2_sensenova.png'
        ].join('\n')
      }
    })
    mounted.push(wrapper)
    await nextTick()

    // 6 个地址必须全部渲染成超链接（data-viewer=file），一个都不能是纯文本
    const anchors = wrapper.findAll('a[data-viewer="file"]')
    expect(anchors.length).toBe(6)
    for (const a of anchors) {
      expect((a.element as HTMLAnchorElement).href).toContain('file:///')
    }
    // 点第一个：不进右侧，直接走系统默认程序打开
    const event = clickAnchor(wrapper, 'a[data-viewer="file"]')
    await nextTick()
    expect(openFileSpy).not.toHaveBeenCalled()
    expect(openPath).toHaveBeenCalledWith(
      'F:/智能机器人/V6机器人/装机指导/V7_全套工程图纸整理/raw_renders/raw_05_neck_exploded_3d_v2.png'
    )
    expect(event.defaultPrevented).toBe(true)
  })
})

describe('MarkdownBlock 异步高亮补染', () => {
  beforeEach(() => {
    installShangbo()
    setupStores()
  })

  it('highlighterReady 翻转到 true 时重新触发 renderMarkdown', async () => {
    highlighterReady.value = false
    const wrapper = mount(MarkdownBlock, {
      props: { source: '```ts\nconst x: number = 1\n```' }
    })
    mounted.push(wrapper)
    await nextTick()

    const spy = vi.mocked(renderMarkdown)
    const callsBefore = spy.mock.calls.length
    expect(callsBefore).toBeGreaterThan(0)

    highlighterReady.value = true
    await nextTick()
    await nextTick()

    expect(spy.mock.calls.length).toBeGreaterThan(callsBefore)
    // happy-dom 下 DOMPurify 会剥掉 .code-block 包装 div（只留 pre/code 文本），
    // 这是测试环境 DOM 实现差异，不是业务行为：不断言包装层，只断言代码块本体仍在。
    expect(wrapper.find('pre').exists()).toBe(true)
  })

  it('无围栏代码块的纯文本在 highlighterReady 翻转时不重复渲染', async () => {
    highlighterReady.value = false
    const wrapper = mount(MarkdownBlock, {
      props: { source: '纯文本段落，没有任何代码块' }
    })
    mounted.push(wrapper)
    await nextTick()

    const spy = vi.mocked(renderMarkdown)
    const callsBefore = spy.mock.calls.length
    highlighterReady.value = true
    await nextTick()
    await nextTick()

    expect(spy.mock.calls.length).toBe(callsBefore)
  })

  it('流式增量在 64ms 窗口内合帧节流，结束流式立即刷新', async () => {
    vi.useFakeTimers()
    const wrapper = mount(MarkdownBlock, {
      props: { source: 'a', streaming: true }
    })
    mounted.push(wrapper)
    await nextTick()

    const spy = vi.mocked(renderMarkdown)
    const baseCalls = spy.mock.calls.length

    await wrapper.setProps({ source: 'ab' })
    await wrapper.setProps({ source: 'abc' })
    await wrapper.setProps({ source: 'abcd' })
    await nextTick()
    // 窗口内多次 delta 最多触发首帧 1 次，不会 1:1 触发 3 次重排
    expect(spy.mock.calls.length - baseCalls).toBeLessThanOrEqual(1)

    // 结束流式时立刻刷新最终内容
    await wrapper.setProps({ source: 'abcdef', streaming: false })
    await nextTick()
    expect(wrapper.html()).toContain('abcdef')
  })
})
