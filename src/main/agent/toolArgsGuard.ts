/**
 * 工具调用参数守卫。
 *
 * 背景（用户实测）：模型偶尔把工具参数塞进 `__raw` / `_raw` 包装里，
 * 或者输出未转义的 JSON 被 provider 兜底成 `{"__raw": "..."}`（见
 * providers/http.ts、providers/anthropic.ts）。工具拿不到真正的 path/content
 * 就会失败；如果失败信息只说“参数错误”，模型往往会原样再错一次，
 * 连错 3 次触发 loopGuard 保险丝，白烧 Token。
 *
 * 这里在工具执行前拦一道：识别出「根本不是合法参数结构」的调用，
 * 回灌一条**可直接照抄的纠正指令**——告诉它该传哪些字段、怎么转义——
 * 让它下一步就能自愈，而不是继续猜。
 *
 * 只处理“结构性畸形”，不替模型补业务参数；业务字段缺失仍交给各工具自己校验，
 * 避免这里和 toolRegistry 的校验规则重复、漂移。
 */

export interface GuardHit {
  /** 给模型看的纠正指令（中文、可执行）。 */
  correction: string
}

/** provider 解析工具参数失败时的兜底键。 */
const WRAPPER_KEYS = ['__raw', '_raw'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 检查工具入参是否为“包装过的畸形参数”。
 * 命中返回纠正指令；正常参数（即使业务字段不全）返回 null。
 */
export function detectMalformedToolArgs(input: unknown, toolName = ''): GuardHit | null {
  if (!isPlainObject(input)) return null

  const keys = Object.keys(input)
  const wrapper = keys.find((k) => (WRAPPER_KEYS as readonly string[]).includes(k))
  if (!wrapper) return null

  // 只有“几乎只有包装键”才算畸形。若同时带了正经字段，交给工具自己校验，
  // 不在这里误伤（例如某些 MCP 工具可能真的有个叫 _raw 的业务字段）。
  const meaningful = keys.filter((k) => !(WRAPPER_KEYS as readonly string[]).includes(k))
  if (meaningful.length > 0) return null

  const rawText = String(input[wrapper] ?? '')
  const correction = [
    '工具调用参数格式错误：参数必须是 JSON 对象，字段名与值按工具 schema 的顶层字段直接传入，',
    `不能使用 "${wrapper}" 这类包装键。`,
    '请把内容放到正确的字段里，例如 write_file 用 {"path": "...", "content": "..."}；',
    'content 中的换行、引号、反斜杠必须按 JSON 规则转义（\\n、\\"、\\\\），',
    '不要先手写一层 JSON 字符串再塞进某个字段。',
    // write_file 的 __raw 多半是单次输出过长被截断：给出「先骨架后 patch_file」的可照抄自救步骤。
    toolName === 'write_file'
      ? '\n参数 JSON 不完整（通常由单次输出过长截断导致），请勿重试整份写入；先用 write_file 写骨架，再用 patch_file 分段补全。'
      : '',
    rawText ? `\n收到的畸形参数片段：${rawText.slice(0, 300)}` : ''
  ].join('')

  return { correction }
}
