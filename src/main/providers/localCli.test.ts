import { describe, expect, it } from 'vitest'
import {
  buildCliArgs,
  buildCliPrompt,
  localCliAdapter,
  parseCliOutputLine,
  parseLocalCliModel,
  SUPPORTED_LOCAL_CLIS
} from './localCli'

describe('localCliAdapter helpers', () => {
  it('parses CLI backend name and optional submodel', () => {
    expect(parseLocalCliModel('claude')).toEqual({ cli: 'claude', subModel: null })
    expect(parseLocalCliModel('claude:sonnet')).toEqual({ cli: 'claude', subModel: 'sonnet' })
    expect(parseLocalCliModel('codex:o3')).toEqual({ cli: 'codex', subModel: 'o3' })
    expect(parseLocalCliModel('opencode:gpt-5')).toEqual({ cli: 'opencode', subModel: 'gpt-5' })
    expect(parseLocalCliModel('qoder')).toEqual({ cli: 'qoder', subModel: null })
    expect(() => parseLocalCliModel('unknown-cli')).toThrow(/不支持的本地 CLI/)
  })

  it('builds safe argv arrays without shell concatenation', () => {
    expect(buildCliArgs('claude', 'sonnet', 'fix bug')).toEqual([
      '-p',
      'fix bug',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'sonnet'
    ])
    expect(buildCliArgs('codex', null, 'run tests')).toEqual(['exec', '--json', 'run tests'])
  })

  it('builds compact prompt from single or multi-turn messages', () => {
    expect(
      buildCliPrompt(undefined, [{ role: 'user', blocks: [{ type: 'text', text: 'hello' }] }])
    ).toBe('hello')
    expect(
      buildCliPrompt('be concise', [
        { role: 'user', blocks: [{ type: 'text', text: 'q1' }] },
        { role: 'assistant', blocks: [{ type: 'text', text: 'a1' }] }
      ])
    ).toBe('[System]\nbe concise\n\n[User]\nq1\n\n[Assistant]\na1')
  })

  it('parses Claude stream-json text, thinking, and usage events', () => {
    expect(
      parseCliOutputLine(
        'claude',
        JSON.stringify({
          type: 'stream_event',
          event: { delta: { type: 'text_delta', text: '你好' } }
        })
      )
    ).toEqual([{ type: 'text', text: '你好' }])

    expect(
      parseCliOutputLine(
        'claude',
        JSON.stringify({
          type: 'stream_event',
          event: { delta: { type: 'thinking_delta', thinking: '先看文件' } }
        })
      )
    ).toEqual([{ type: 'reasoning', text: '先看文件' }])

    expect(
      parseCliOutputLine(
        'claude',
        JSON.stringify({ type: 'result', usage: { input_tokens: 120, output_tokens: 45 } })
      )
    ).toEqual([{ type: 'usage', usage: { promptTokens: 120, completionTokens: 45, totalTokens: 165 } }])
  })

  it('parses Codex JSONL agent_message, reasoning, and turn usage events', () => {
    expect(
      parseCliOutputLine(
        'codex',
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } })
      )
    ).toEqual([{ type: 'text', text: 'Done' }])

    expect(
      parseCliOutputLine(
        'codex',
        JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Plan' } })
      )
    ).toEqual([{ type: 'reasoning', text: 'Plan' }])

    expect(
      parseCliOutputLine(
        'codex',
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 20 } })
      )
    ).toEqual([{ type: 'usage', usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100 } }])
  })

  it('falls back cleanly to plain text for non-JSON lines', () => {
    expect(parseCliOutputLine('opencode', 'plain stdout line')).toEqual([
      { type: 'text', text: 'plain stdout line\n' }
    ])
  })
})

describe('localCliAdapter listModels', () => {
  it('always returns a usable, de-duplicated model list', async () => {
    const models = await localCliAdapter.listModels({
      baseUrl: '',
      apiKey: 'local-cli',
      signal: new AbortController().signal
    })
    expect(models.length).toBeGreaterThan(0)
    for (const model of models) expect(SUPPORTED_LOCAL_CLIS).toContain(model)
    expect(new Set(models).size).toBe(models.length)
  }, 30_000)
})
