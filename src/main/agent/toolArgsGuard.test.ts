import { describe, expect, it } from 'vitest'
import { detectMalformedToolArgs } from './toolArgsGuard'

describe('detectMalformedToolArgs', () => {
  it('捕获 provider 的 __raw 兜底包装并给出可执行纠正', () => {
    const hit = detectMalformedToolArgs({ __raw: '{"path":"a.html","content":"bad' })
    expect(hit).not.toBeNull()
    expect(hit!.correction).toContain('__raw')
    expect(hit!.correction).toContain('"path"')
    expect(hit!.correction).toContain('"content"')
    expect(hit!.correction).toContain('转义')
    expect(hit!.correction).toContain('畸形参数片段')
  })

  it('捕获 _raw 包装', () => {
    expect(detectMalformedToolArgs({ _raw: 'xxx' })).not.toBeNull()
  })

  it('正常参数不命中', () => {
    expect(
      detectMalformedToolArgs({ path: 'G:\\a.html', content: '<!DOCTYPE html>' })
    ).toBeNull()
  })

  it('包装键与其他正经字段并存时不误伤，交给工具自己校验', () => {
    expect(detectMalformedToolArgs({ __raw: 'x', path: 'a.html' })).toBeNull()
  })

  it('非对象入参不处理（交给工具校验）', () => {
    expect(detectMalformedToolArgs('just a string')).toBeNull()
    expect(detectMalformedToolArgs(null)).toBeNull()
    expect(detectMalformedToolArgs(['a'])).toBeNull()
  })

  it('空 __raw 也命中但不含片段回显', () => {
    const hit = detectMalformedToolArgs({ __raw: '' })
    expect(hit).not.toBeNull()
    expect(hit!.correction).not.toContain('畸形参数片段')
  })
})
