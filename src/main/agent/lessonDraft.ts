/**
 * 许愿模式「经验提炼」纯函数：把一次自愈过程压成可复用的经验条目。
 *
 * 抽成纯函数的原因：写库分支埋在 runAgentLoop 的深层闭包里，无法被测试直接调用，
 * 之前只能用"在测试里手抄一份同样逻辑"的假测试自欺。这里把决策逻辑抽出来，
 * 测试调用的是真实导出函数，删掉实现测试必红。
 */

export interface LessonDraft {
  title: string
  content: string
  confidence: number
}

export interface DeriveLessonInput {
  /** 用户本轮原始诉求 */
  triggerText: string
  /** 验收命令 */
  verifyCmd: string
  /** 自愈重试次数（0 表示一次通过） */
  retryCount: number
  /** 真实改动到的文件（已过滤为写入成功的路径） */
  modifiedFiles: string[]
  /** 首轮失败的真实报错输出（无自愈时为 null） */
  firstErrorOutput: string | null
}

/** 报错输出里最有信息量的行：错误/异常/失败/找不到/未定义 等。 */
const ERROR_HINT = /error|exception|failed|failure|not found|undefined|cannot|无法|错误|异常|失败|不存在|未定义|超时/i

/** 从报错原文里抽关键行，去掉噪音（空行、进度条、纯路径堆栈）。 */
export function extractErrorDigest(raw: string | null, maxLines = 6): string {
  if (!raw) return ''
  const seen = new Set<string>()
  const picked: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim()
    if (!s || s.length < 8) continue
    if (!ERROR_HINT.test(s)) continue
    // 去掉时间戳前缀，保留可读内容
    const cleaned = s.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '').slice(0, 200)
    if (seen.has(cleaned)) continue
    seen.add(cleaned)
    picked.push(cleaned)
    if (picked.length >= maxLines) break
  }
  // 抽不到关键行时退化成首段非空文本，别把最有价值的信息丢掉
  if (picked.length === 0) {
    const first = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 8)
    if (first) picked.push(first.slice(0, 200))
  }
  return picked.join('\n')
}

/**
 * 生成经验条目。返回 null 表示"这次没有可复用信息，不要写库"。
 *
 * 闸门依据：只有「真实踩坑（自愈过）」或「确实改了文件且报错可提炼」才有复用价值。
 * 一次通过且无改动的会话只能写出"执行 X 成功通过验收"这类模板，
 * 会以高置信度挤占每轮只注入 6 条的经验额度，因此不写。
 */
export function deriveLesson(input: DeriveLessonInput): LessonDraft | null {
  const { triggerText, verifyCmd, retryCount, modifiedFiles } = input
  const files = Array.from(new Set(modifiedFiles.filter(Boolean)))
  const digest = extractErrorDigest(input.firstErrorOutput)

  // 一次通过 + 没改文件：无信息量
  if (retryCount <= 0 && files.length === 0) return null
  // 一次通过 + 改了文件：只有文件清单，价值低，仍写但置信度最低（可被真实踩坑经验挤下去）
  // 有自愈：这才是真正值钱的部分——把首轮真实报错记下来
  const lines: string[] = []
  lines.push(`【任务目标】${triggerText.slice(0, 80)}`)
  lines.push(`【验收命令】${verifyCmd}`)
  if (retryCount > 0) {
    lines.push(`【踩坑】首轮验收未过，自愈 ${retryCount} 次后通过。`)
    if (digest) lines.push(`【首轮真实报错】\n${digest}`)
    lines.push('【下次注意】改同类代码前先跑一遍验收；上述报错对应的约束要先满足。')
  }
  if (files.length > 0) {
    lines.push(`【涉及文件】${files.join('、')}`)
  }
  if (retryCount > 0) {
    lines.push(`【收尾】改动后必须重跑 ${verifyCmd} 才算完成。`)
  }

  return {
    title: `${triggerText.slice(0, 30).trim() || '会话'} ${retryCount > 0 ? '踩坑经验' : '改动记录'}`,
    content: lines.join('\n'),
    // 有真实报错的经验才是高置信度；纯改动记录给低分，避免挤占注入额度
    confidence: retryCount > 0 ? 0.85 : 0.45
  }
}
