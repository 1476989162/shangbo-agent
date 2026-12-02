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

export interface ExtractDigestOptions {
  /**
   * 严格模式：只保留真正命中错误关键词的行，抽不到就返回空串，绝不回退首行。
   *
   * 用于「判断这段输出里到底有没有真实报错」的场景。默认的非严格模式会退化成
   * 首行可读文本，而验收成功时的首行固定是命令本身（`$ npm test` 正好 10 个字符），
   * 拿它当"有没有报错"的判据会让闸门恒真、写成死代码。
   */
  strict?: boolean
}

/** 从报错原文里抽关键行，去掉噪音（空行、进度条、纯路径堆栈）。 */
export function extractErrorDigest(
  raw: string | null,
  maxLines = 6,
  options: ExtractDigestOptions = {}
): string {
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
  // 严格模式：没有错误关键词就是"没有报错"，不回退首行（否则闸门恒真）
  if (picked.length === 0 && !options.strict) {
    // 非严格模式：抽不到关键行时退化成首段非空文本，别把最有价值的信息丢掉
    const first = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 8)
    if (first) picked.push(first.slice(0, 200))
  }
  return picked.join('\n')
}

/** 定时任务重试时写进 run.summary 的失败段标记。 */
const VERIFY_FAILURE_MARK = /^验收失败（第 \d+ 次）：/

/**
 * 从 run.summary 里取出「首轮验收失败的原始输出」。
 *
 * 为什么从这里取：定时任务在失败时会把自己的验收输出追加进 run.summary，
 * 而验收通过时拿到的 result.output 只有"通过"这一件事——真正的报错不在里面。
 * 拿通过输出抽报错，只会抽出命令行本身。返回空串表示本轮一次通过、没有踩坑记录。
 */
export function extractFirstVerifyFailure(summary: string | null): string {
  if (!summary) return ''
  const lines = summary.split(/\r?\n/)
  const start = lines.findIndex((line) => VERIFY_FAILURE_MARK.test(line.trim()))
  if (start < 0) return ''
  // 失败段一直延续到下一段失败标记（或结尾）；只取第一段，它是最原始的坑
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => VERIFY_FAILURE_MARK.test(line.trim()))
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim()
}

export interface ScheduledLessonDraft {
  scope: 'project'
  projectPath: string
  title: string
  content: string
  sourceTaskId: string
  confidence: number
}

export interface DeriveScheduledLessonInput {
  /** 任务名 */
  name: string
  /** 验收标准（自然语言） */
  acceptance: string
  /** 验收命令 */
  verifyCommand: string
  /** 任务工作目录 */
  workingDir: string
  /** 任务 id，作为经验来源标记 */
  taskId: string
  /** 本轮 run 的 summary（含历次「验收失败（第 N 次）」记录） */
  runSummary: string | null
}

/**
 * 定时任务的经验条目。返回 null 表示"这次没有可复用信息，不要写库"。
 *
 * 与 agentLoop 的 deriveLesson 是两条独立链路，共用同一套判据：
 * 只有能提炼出真实报错时才写。定时任务的关键区别是——报错在 run.summary 的
 * 失败段里，而不是在"通过时"的验收输出里（那里只有命令行本身）。
 */
export function deriveScheduledLesson(input: DeriveScheduledLessonInput): ScheduledLessonDraft | null {
  const acceptance = input.acceptance.trim()
  const verify = input.verifyCommand.trim()
  if (!acceptance && !verify) return null
  // 只从本轮失败重试记录里取真实报错；一次通过的任务没有踩坑，不写经验。
  const failureOutput = extractFirstVerifyFailure(input.runSummary)
  // 严格模式：抽不到错误关键词就返回空串，绝不回退成命令行
  const digest = extractErrorDigest(failureOutput, 6, { strict: true })
  if (!digest) return null
  const lines = [
    `任务：${input.name}`,
    acceptance ? `验收标准：${acceptance}` : '',
    verify ? `验收命令：${verify}` : '',
    `首轮验收失败的真实报错：\n${digest}`,
    `【收尾】改动后必须重跑 ${verify || '验收命令'} 才算完成。`
  ].filter(Boolean)
  return {
    scope: 'project',
    projectPath: input.workingDir,
    title: `已完成：${input.name}`,
    content: lines.join('\n'),
    sourceTaskId: input.taskId,
    // 低于 agentLoop 的真踩坑经验（0.85），避免抢占注入额度
    confidence: 0.6
  }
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
