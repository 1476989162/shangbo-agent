import { describe, expect, it } from 'vitest'
import { localCliAdapter } from './localCli'

// 真实端到端冒烟：真正 spawn 本机已登录的 CLI，验证子进程链路、流式解析与收尾。
// 依赖本机 CLI 与登录态，默认跳过；手动验证用：
//   SHANGBO_LIVE_CLI=1 npx vitest run src/main/providers/localCli.live.test.ts
const LIVE = process.env.SHANGBO_LIVE_CLI === '1'

describe.skipIf(!LIVE)('localCliAdapter live smoke', () => {
  it(
    'streams real output from local claude CLI',
    async () => {
      const controller = new AbortController()
      const chunks: string[] = []
      let sawStop = false
      for await (const chunk of localCliAdapter.stream(
        {
          model: 'claude',
          messages: [{ role: 'user', blocks: [{ type: 'text', text: '只回答两个字：收到' }] }]
        },
        { baseUrl: '', apiKey: 'local-cli', signal: controller.signal }
      )) {
        if (chunk.type === 'text') chunks.push(chunk.text)
        if (chunk.type === 'stop') sawStop = true
      }
      expect(chunks.join('').length).toBeGreaterThan(0)
      expect(sawStop).toBe(true)
    },
    120_000
  )
})
