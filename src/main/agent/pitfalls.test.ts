import { describe, expect, it } from 'vitest'
import { matchPitfallPlaybook, PITFALL_PLAYBOOKS } from './pitfalls'

describe('会话经验提炼 (pitfalls)', () => {
  it('每条打法都有触发词、人工核实证据与可执行内容', () => {
    for (const pb of PITFALL_PLAYBOOKS) {
      expect(pb.triggers.length).toBeGreaterThan(0)
      expect(pb.evidence.length).toBeGreaterThan(20)
      expect(pb.body.length).toBeGreaterThan(120)
      expect(pb.body).toContain('【')
      // 证据必须标明是人工核实，不接受正则粗扫数字冒充根因
      expect(pb.evidence).toContain('人工核实')
    }
  })

  it('英文触发词按单词边界匹配，不误伤 device/batch 这类词', () => {
    // dev / bat 已从触发词移除，这里验证即使出现也不该命中构建或编码类
    expect(matchPitfallPlaybook('这个 device 连不上')).toBe('')
    expect(matchPitfallPlaybook('batch insert 怎么写')).toBe('')
    expect(matchPitfallPlaybook('打开 DevTools 看一下')).toBe('')
  })

  it('BOM 不再作为触发词，避免误伤 ERP 物料清单', () => {
    // 业务里的 BOM = 物料清单，不应触发编码打法
    expect(matchPitfallPlaybook('围板箱 BOM 少了南康目的地')).toBe('')
    expect(matchPitfallPlaybook('BOM 综合查询页面打不开')).toBe('')
  })

  it('单字与高频泛词不再误伤日常问答', () => {
    expect(matchPitfallPlaybook('时间挤不出来了')).toBe('')
    expect(matchPitfallPlaybook('高度重视这个问题')).toBe('')
    expect(matchPitfallPlaybook('今天天气怎么样')).toBe('')
    expect(matchPitfallPlaybook('你好')).toBe('')
    expect(matchPitfallPlaybook('')).toBe('')
    expect(matchPitfallPlaybook('   ')).toBe('')
  })

  it('「统计」「符号」这类单字不再误伤普通提问', () => {
    // 回归：曾经"统计代码行数"会抢到 SQL 口径打法、"特殊符号怎么转义"会抢到构建打法。
    // 单字触发词误伤面太大，只保留明确指向错误的组合说法。
    expect(matchPitfallPlaybook('统计一下代码行数')).toBe('')
    expect(matchPitfallPlaybook('代码多少行统计一下')).toBe('')
    expect(matchPitfallPlaybook('特殊符号怎么转义')).toBe('')
    expect(matchPitfallPlaybook('这个符号是什么意思')).toBe('')
    // 指向真实错误时仍要命中
    expect(matchPitfallPlaybook('统计金额少钱了')).toContain('口径')
    expect(matchPitfallPlaybook('报表数字不对')).toContain('口径')
    expect(matchPitfallPlaybook('编译报未解析符号')).toContain('抢同一目录')
  })

  it('具体领域词优先于泛化验证词，不被优先级劫持', () => {
    // 同时含"金额"与"验证"：应命中口径类，而不是验证类
    expect(matchPitfallPlaybook('金额统计不对，修好后再跑通验证')).toContain('口径')
    // 同时含"乱码"与"自测"：应命中编码类
    expect(matchPitfallPlaybook('解决乱码之后自测通过了')).toContain('编码')
  })

  it('各类仍能被正确命中', () => {
    expect(matchPitfallPlaybook('统计金额少钱了')).toContain('口径')
    expect(matchPitfallPlaybook('文件乱码了')).toContain('编码')
    expect(matchPitfallPlaybook('编译报未解析符号')).toContain('抢同一目录')
    expect(matchPitfallPlaybook('布局挤压重叠')).toContain('先量')
    expect(matchPitfallPlaybook('你验证一下测试通过没有')).toContain('先验证你的验证手段')
    expect(matchPitfallPlaybook('这个还是不对')).toContain('先证伪')
  })

  it('打法必须给出可执行动作，且与真实工具能力一致', () => {
    expect(matchPitfallPlaybook('验证通过了吗')).toContain('ERRORLEVEL')
    expect(matchPitfallPlaybook('乱码')).toContain('Set-Content')
    expect(matchPitfallPlaybook('统计不对')).toContain('INNER JOIN')
    // 必须说明本仓库写文件工具固定无 BOM，而不是要求模型写带 BOM
    expect(matchPitfallPlaybook('乱码')).toContain('无 BOM')
  })

  it('同一句多个触发词只返回一段，避免提示膨胀', () => {
    const out = matchPitfallPlaybook('编译失败，乱码，数字也不对')
    expect(out).not.toBe('')
    expect(out.split('【').filter((s) => s.trim())).toHaveLength(1)
  })
})
