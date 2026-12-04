// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ImageLightbox from './ImageLightbox.vue'

describe('ImageLightbox 灯箱缩放', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('渲染百分比并支持按钮缩放与 Esc 关闭', async () => {
    const wrapper = mount(ImageLightbox, { props: { src: 'shangbo-image://img/a.png' } })
    await nextTick()
    expect(wrapper.text()).toContain('100%')

    const btns = wrapper.findAll('.lightbox-btn')
    // ＋ － 重置 1:1 ✕
    await btns[0].trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('125%')

    await btns[1].trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('100%')

    await wrapper.trigger('keydown', { key: 'Escape' } as unknown as KeyboardEvent)
    // 组件内监听的是 window keydown（capture），这里直接发 window 事件
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(wrapper.emitted('close')).toBeTruthy()
    wrapper.unmount()
  })

  it('双击切换缩放、点击空白关闭', async () => {
    const wrapper = mount(ImageLightbox, { props: { src: 'x.png' } })
    await nextTick()
    const img = wrapper.find('.image-lightbox-img')
    await img.trigger('dblclick')
    await nextTick()
    expect(wrapper.text()).toContain('250%')

    await wrapper.find('.image-lightbox-mask').trigger('click')
    // @click.self 才会关：直接点 mask 本体
    await nextTick()
    expect(wrapper.emitted('close')).toBeTruthy()
    wrapper.unmount()
  })
})
