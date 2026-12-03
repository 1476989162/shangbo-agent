import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 难度路由单测：判定规则、模型名跨供应商定位、配置解析、以及"解析不出就跟随主模型"。
 * providers/store 与 settings 全部 mock，避免碰真实 DB。
 */

const state = vi.hoisted(() => ({
  order: [] as { id: string; name: string; models: string[] }[],
  settings: {} as Record<string, unknown>
}))

vi.mock('../providers/store', () => ({
  routingOrder: (preferredId?: string | null) => {
    const order = state.order
    if (!preferredId) return order
    const hit = order.find((p) => p.id === preferredId)
    return hit ? [hit, ...order.filter((p) => p.id !== preferredId)] : order
  }
}))

vi.mock('../settings', () => ({
  getSetting: (key: string, fallback: unknown) =>
    key in state.settings ? state.settings[key] : fallback
}))

import {
  classifyTaskDifficulty,
  findModelByName,
  planTurnModel,
  pickAutoFlashModel,
  resolveConfiguredModel
} from './modelRouter'

const MAIN = { providerId: 'p-main', model: 'deepseek-v4.1-flash-max', providerName: '主供应商' }

beforeEach(() => {
  state.settings = {}
  state.order = [
    {
      id: 'p-main',
      name: '主供应商',
      models: ['deepseek-v4.1-flash-max', 'trae-cn/deepseek-v4.1-flash-max']
    },
    {
      id: 'p-flash',
      name: 'Flash 供应商',
      models: ['maas-qianwenaiapi/qwen3.8-flash', 'gemini-2.5-flash']
    }
  ]
})

describe('难度判定', () => {
  it('短问答判简单', () => {
    expect(classifyTaskDifficulty('今天几号？').tier).toBe('simple')
    expect(classifyTaskDifficulty('你好').tier).toBe('simple')
    expect(classifyTaskDifficulty('解释一下什么是闭包').tier).toBe('simple')
  })

  it('出现动作动词不降档（要动文件/跑命令）', () => {
    expect(classifyTaskDifficulty('帮我把这个函数改一下').tier).toBe('standard')
    expect(classifyTaskDifficulty('跑一下测试').tier).toBe('standard')
  })

  it('代码块、路径、命令判标准档', () => {
    expect(classifyTaskDifficulty('看看 src/main/agent/agentLoop.ts').tier).toBe('standard')
    expect(classifyTaskDifficulty('执行 npm test 然后告诉我结果').tier).toBe('standard')
    expect(classifyTaskDifficulty('```ts\nconst a = 1\n```').tier).toBe('standard')
  })

  it('两类以上复杂信号判复杂', () => {
    expect(classifyTaskDifficulty('重构这个模块并排查性能问题').tier).toBe('complex')
    expect(classifyTaskDifficulty('审查跨文件改造，注意并发竞态').tier).toBe('complex')
  })

  it('长输入判复杂', () => {
    expect(classifyTaskDifficulty('啊'.repeat(800)).tier).toBe('complex')
  })

  it('许愿模式/目标驱动不降档，直接复杂', () => {
    expect(classifyTaskDifficulty('你好', { wishMode: true }).tier).toBe('complex')
    expect(classifyTaskDifficulty('你好', { unlimitedSteps: true }).tier).toBe('complex')
  })

  it('空输入按标准档兜底', () => {
    expect(classifyTaskDifficulty('').tier).toBe('standard')
    expect(classifyTaskDifficulty('   ').tier).toBe('standard')
  })
})

describe('模型名跨供应商定位', () => {
  it('完整名精确命中', () => {
    expect(findModelByName('gemini-2.5-flash')).toEqual({
      providerId: 'p-flash',
      providerName: 'Flash 供应商',
      model: 'gemini-2.5-flash'
    })
  })

  it('只写后缀也能命中带厂商前缀的模型', () => {
    expect(findModelByName('qwen3.8-flash')?.model).toBe('maas-qianwenaiapi/qwen3.8-flash')
    expect(findModelByName('qwen3.8-flash')?.providerId).toBe('p-flash')
  })

  it('大小写不敏感', () => {
    expect(findModelByName('GEMINI-2.5-FLASH')?.model).toBe('gemini-2.5-flash')
  })

  it('列表里没有就返回 null', () => {
    expect(findModelByName('不存在的模型')).toBeNull()
    expect(findModelByName('')).toBeNull()
  })

  it('自动 flash 取优先级顺序里第一个 flash 模型', () => {
    expect(pickAutoFlashModel()?.model).toBe('deepseek-v4.1-flash-max')
    state.order = [{ id: 'p-flash', name: 'Flash 供应商', models: ['gemini-2.5-flash'] }]
    expect(pickAutoFlashModel()?.model).toBe('gemini-2.5-flash')
  })
})

describe('配置解析', () => {
  it('空值跟随主模型', () => {
    expect(resolveConfiguredModel('')).toBeNull()
    expect(resolveConfiguredModel(undefined)).toBeNull()
  })

  it('providerId::model 形式且模型在该供应商清单内', () => {
    expect(resolveConfiguredModel('p-flash::gemini-2.5-flash')).toEqual({
      providerId: 'p-flash',
      providerName: 'Flash 供应商',
      model: 'gemini-2.5-flash'
    })
  })

  it('providerId::model 里模型不属于该供应商时视为失效', () => {
    expect(resolveConfiguredModel('p-main::gemini-2.5-flash')).toBeNull()
  })

  it('供应商不存在时视为失效', () => {
    expect(resolveConfiguredModel('nope::gemini-2.5-flash')).toBeNull()
  })

  it('纯模型名按名定位供应商', () => {
    expect(resolveConfiguredModel('gemini-2.5-flash')?.providerId).toBe('p-flash')
  })
})

describe('本轮目标决策', () => {
  it('关闭路由时跟随主模型', () => {
    state.settings['agent.modelRouting.enabled'] = false
    const route = planTurnModel(MAIN, '你好')
    expect(route.routed).toBe(false)
    expect(route.model).toBe(MAIN.model)
  })

  it('简单任务未配置时自动挑 flash（开箱默认）', () => {
    const route = planTurnModel(MAIN, '今天几号？')
    expect(route.tier).toBe('simple')
    expect(route.routed).toBe(true)
    expect(route.model).toBe('trae-cn/deepseek-v4.1-flash-max')
  })

  it('关掉 autoFlash 且未配置简单档时跟随主模型', () => {
    state.settings['agent.modelRouting.autoFlash'] = false
    const route = planTurnModel(MAIN, '今天几号？')
    expect(route.routed).toBe(false)
    expect(route.model).toBe(MAIN.model)
  })

  it('显式配置简单档优先于自动 flash', () => {
    state.settings['agent.modelRouting.simple'] = 'p-flash::gemini-2.5-flash'
    const route = planTurnModel(MAIN, '你好')
    expect(route.model).toBe('gemini-2.5-flash')
    expect(route.providerId).toBe('p-flash')
  })

  it('标准档未配置时跟随主模型（不降级）', () => {
    const route = planTurnModel(MAIN, '帮我改一下这个函数')
    expect(route.tier).toBe('standard')
    expect(route.routed).toBe(false)
  })

  it('路由目标与主模型相同时不算路由（不空喊提示）', () => {
    state.settings['agent.modelRouting.simple'] = 'p-main::deepseek-v4.1-flash-max'
    const route = planTurnModel(MAIN, '你好')
    expect(route.routed).toBe(false)
  })

  it('配置失效时安全跟随主模型，不抛错', () => {
    state.settings['agent.modelRouting.simple'] = 'nope::ghost-model'
    const route = planTurnModel(MAIN, '你好')
    expect(route.routed).toBe(false)
    expect(route.model).toBe(MAIN.model)
  })

  it('复杂档按显式配置走', () => {
    state.settings['agent.modelRouting.complex'] = 'p-main::trae-cn/deepseek-v4.1-flash-max'
    const route = planTurnModel(MAIN, '重构这个模块并排查性能问题')
    expect(route.tier).toBe('complex')
    expect(route.model).toBe('trae-cn/deepseek-v4.1-flash-max')
    expect(route.reason).toContain('复杂')
  })
})
