import { routingOrder } from '../providers/store'
import { getSetting } from '../settings'

/**
 * 难度路由（按任务难度自动换子模型）。
 *
 * 设计取向与 zcode 一类产品的差异：
 * - **零额外模型调用**：难度判定是纯本地规则，不为了"判断难不难"再烧一次 token，
 *   也不增加首字延迟（本机关键路径纪律：用户发消息 → 首字不得插入模型调用）。
 * - **只降不升，且只在"明显简单"时降**：降级用弱模型是有质量风险的，所以判定
 *   刻意保守——出现动作动词、代码块、文件路径、命令、长文本、多复杂信号，一律
 *   不降。复杂档只做"用户显式指定"的事，不自动猜。
 * - **模型名可任意写**：只要该模型名出现在当前可用供应商的模型列表里就能用，
 *   纯模型名会自动定位到持有它的供应商（含 `vendor/model` 后缀匹配）。
 * - **可回退**：路由结果只是首选，运行期若该模型首次请求即失败（不支持工具、
 *   鉴权/模型名 400 等），主循环会回落主模型重跑，不让路由把整轮打死。
 */

export type TaskTier = 'simple' | 'standard' | 'complex'

/** 三档各自的设置键。值形如 `providerId::model`，也接受纯模型名。 */
export const TIER_SETTING_KEYS: Record<TaskTier, string> = {
  simple: 'agent.modelRouting.simple',
  standard: 'agent.modelRouting.standard',
  complex: 'agent.modelRouting.complex'
}

export const TIER_LABELS: Record<TaskTier, string> = {
  simple: '简单',
  standard: '标准',
  complex: '复杂'
}

export interface DifficultyVerdict {
  tier: TaskTier
  /** 命中的复杂度分（正数偏难，负数偏易），便于日志与单测断言。 */
  score: number
  reasons: string[]
}

export interface ModelTarget {
  providerId: string
  model: string
  providerName: string
}

export interface RoutedTarget extends ModelTarget {
  tier: TaskTier
  /** true 表示本轮真的换了模型；false 表示跟随主模型。 */
  routed: boolean
  /** 给用户看的一句话原因（落库/提示条复用）。 */
  reason: string
}

/** 复杂信号：命中两类以上才算复杂任务。 */
const COMPLEX_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /重构|架构|改造|迁移|设计模式/i, label: '架构级改造' },
  { re: /排查|定位|诊断|根因|调试|debug|崩溃|异常/i, label: '问题排查' },
  { re: /审查|复查|评审|审计|code\s*review|review/i, label: '审查' },
  { re: /并发|竞态|死锁|内存泄漏|性能|优化/i, label: '性能/并发' },
  { re: /安全|注入|越权|权限|密钥/i, label: '安全' },
  { re: /多文件|跨文件|整个项目|全量|所有文件|多个模块/i, label: '跨文件' },
  { re: /测试失败|单测|单元测试|typecheck|npm test|lint/i, label: '验证链路' },
  { re: /数据库|迁移脚本|schema|api 设计|接口设计/i, label: '数据/接口' }
]

/** 动作动词：出现即说明要动文件/跑命令，至少按标准档处理，绝不降到弱模型。 */
const ACTION_PATTERN =
  /改|修|加|删|写|跑|执行|创建|实现|部署|提交|推送|安装|升级|替换|补|重写|生成|落库|接入|集成/

/** 代码块 / 路径 / 命令：说明上下文是工程任务。 */
const CODE_PATTERN = /```|(?:^|\s)[A-Za-z]:\\|\/(?:src|main|app)\/|\.(?:ts|tsx|js|vue|py|c|h|json|md)\b|npm\s|git\s|pnpm\s|yarn\s|cmd\.exe|powershell/i

/** 纯问答的典型问法（不出现动作动词时才有效）。 */
const QUESTION_PATTERN =
  /是什么|什么意思|为什么|怎么读|区别|翻译|解释|概括|总结|讲一下|介绍一下|几号|几点|星期几|多少钱|多久|怎么|如何|你好|hi\b|hello|谢谢|thanks|在吗|几个字/i

export interface ClassifyOptions {
  /** 许愿模式 / 目标驱动这类长任务：不降档，直接判复杂。 */
  wishMode?: boolean
  unlimitedSteps?: boolean
}

/**
 * 本地难度判定。返回三档之一。
 *
 * 判定顺序（先命中先返回，越靠前越"不降级"）：
 * 1. 许愿模式/不限步数 → 复杂（长任务不能交给弱模型）
 * 2. 超长输入（≥800 字） → 复杂
 * 3. 复杂信号 ≥2 类 → 复杂
 * 4. 动作动词 / 代码块 / 路径命令 → 标准
 * 5. 纯问答且短且无动作 → 简单
 * 6. 其余 → 标准
 */
export function classifyTaskDifficulty(text: string, opts?: ClassifyOptions): DifficultyVerdict {
  const raw = (text ?? '').trim()
  const reasons: string[] = []
  if (!raw) return { tier: 'standard', score: 0, reasons: ['空输入按标准档'] }

  if (opts?.wishMode || opts?.unlimitedSteps) {
    return { tier: 'complex', score: 10, reasons: ['许愿模式/目标驱动：长任务不降档'] }
  }

  const matched = COMPLEX_PATTERNS.filter((p) => p.re.test(raw))
  const hasAction = ACTION_PATTERN.test(raw)
  const hasCode = CODE_PATTERN.test(raw)

  if (raw.length >= 800) {
    reasons.push(`长输入 ${raw.length} 字`)
    return { tier: 'complex', score: 8, reasons }
  }
  if (matched.length >= 2) {
    reasons.push(...matched.map((m) => m.label))
    return { tier: 'complex', score: 4 + matched.length, reasons }
  }

  if (hasAction) reasons.push('含动作动词（要动文件/跑命令）')
  if (hasCode) reasons.push('含代码块/路径/命令')
  if (raw.length >= 300) reasons.push(`较长输入 ${raw.length} 字`)
  if (matched.length === 1) reasons.push(matched[0].label)

  if (hasAction || hasCode || matched.length === 1 || raw.length >= 300) {
    return { tier: 'standard', score: 0, reasons: reasons.length ? reasons : ['一般任务'] }
  }

  if (QUESTION_PATTERN.test(raw) && raw.length <= 200) {
    reasons.push('短问答、无动作、无代码')
    return { tier: 'simple', score: -3, reasons }
  }

  return { tier: 'standard', score: 0, reasons: reasons.length ? reasons : ['一般任务'] }
}

/** 当前可路由的模型清单（已启用且配好密钥的供应商，按优先级顺序）。 */
export function listRoutableModels(): { providerId: string; providerName: string; model: string }[] {
  return routingOrder().flatMap((provider) =>
    provider.models.map((model) => ({ providerId: provider.id, providerName: provider.name, model }))
  )
}

/**
 * 按模型名定位供应商。三级匹配，先精确后宽松，命中即返回（优先级顺序在前者胜出）：
 * 1. 完全相等
 * 2. 忽略大小写相等
 * 3. 以 `/<name>` 结尾（用户只写 `deepseek-v4.1-flash-max` 也能对上
 *    `trae-cn/deepseek-v4.1-flash-max`）
 * 4. 包含（兜底，仍按优先级取第一个）
 */
export function findModelByName(name: string): ModelTarget | null {
  const wanted = (name ?? '').trim()
  if (!wanted) return null
  const candidates = listRoutableModels()
  if (candidates.length === 0) return null
  const lower = wanted.toLowerCase()

  const pick = (pred: (model: string) => boolean): ModelTarget | null => {
    const hit = candidates.find((c) => pred(c.model))
    return hit ? { providerId: hit.providerId, providerName: hit.providerName, model: hit.model } : null
  }

  return (
    pick((m) => m === wanted) ??
    pick((m) => m.toLowerCase() === lower) ??
    pick((m) => m.toLowerCase().endsWith(`/${lower}`)) ??
    pick((m) => m.toLowerCase().includes(lower))
  )
}

/**
 * 自动挑一个 flash 模型（用户没显式指定简单档时的默认降级目标）。
 *
 * 传了主模型时会**优先挑与主模型不同的** flash：否则"自动降级"可能选中主模型自己，
 * 等于什么也没换，还白多一条提示。全都同名时才回退第一个。
 */
export function pickAutoFlashModel(exclude?: ModelTarget): ModelTarget | null {
  const flashes = listRoutableModels().filter((c) => /flash/i.test(c.model))
  if (flashes.length === 0) return null
  const different = exclude
    ? flashes.find((c) => c.providerId !== exclude.providerId || c.model !== exclude.model)
    : undefined
  const hit = different ?? flashes[0]
  return { providerId: hit.providerId, providerName: hit.providerName, model: hit.model }
}

/**
 * 解析一档配置值 → 目标模型。
 *
 * - 空值 → null（跟随主模型）
 * - `providerId::model` → 校验供应商可用且模型在该供应商清单里，否则 null
 * - 纯模型名 → 在全部可用供应商里按名定位，找不到则 null
 *
 * 任何不合法都返回 null（跟随主模型），不抛错：配置写错不该让整轮对话炸掉。
 */
export function resolveConfiguredModel(raw: string | undefined | null): ModelTarget | null {
  const value = (raw ?? '').trim()
  if (!value) return null

  const sep = value.indexOf('::')
  if (sep > 0 && sep < value.length - 2) {
    const providerId = value.slice(0, sep)
    const model = value.slice(sep + 2)
    const provider = routingOrder(providerId).find((p) => p.id === providerId)
    if (!provider) return null
    // 跨供应商模型清单互不通用：不在这家清单里就视为配置失效
    if (!provider.models.includes(model)) return null
    return { providerId: provider.id, providerName: provider.name, model }
  }

  return findModelByName(value)
}

/**
 * 本轮最终目标：先按难度判定档位，再按该档配置解析模型，解析不出来就跟随主模型。
 *
 * 简单档特殊规则：未显式配置且 `agent.modelRouting.autoFlash` 打开时，
 * 自动挑一个名字里带 flash 的模型——这正是"按难度自动调 flash"的开箱默认。
 */
export function planTurnModel(
  main: ModelTarget,
  triggerText: string,
  opts?: ClassifyOptions
): RoutedTarget {
  const verdict = classifyTaskDifficulty(triggerText, opts)
  const follow = (reason: string): RoutedTarget => ({
    ...main,
    tier: verdict.tier,
    routed: false,
    reason
  })

  if (!getSetting<boolean>('agent.modelRouting.enabled', true)) {
    return follow('难度路由未开启，跟随主模型')
  }

  const rawConfigured = getSetting<string>(TIER_SETTING_KEYS[verdict.tier], '')
  const configured = resolveConfiguredModel(rawConfigured)
  // 显式配置了但解析不出来（模型被删、供应商被停用）→ 跟随主模型，不再偷偷换 autoFlash：
  // 静默顶替会掩盖"你的配置已失效"这个事实，用户会以为设置还在生效。
  const explicitlyConfigured = Boolean((rawConfigured ?? '').trim())
  let target = configured
  let why = configured ? `按${TIER_LABELS[verdict.tier]}档配置` : ''

  if (!target && !explicitlyConfigured && verdict.tier === 'simple' && getSetting<boolean>('agent.modelRouting.autoFlash', true)) {
    target = pickAutoFlashModel(main)
    why = target ? '自动选 flash 模型' : ''
  }

  if (!target) {
    return follow(
      explicitlyConfigured
        ? `${TIER_LABELS[verdict.tier]}档配置的模型当前不可用，跟随主模型`
        : `${TIER_LABELS[verdict.tier]}档未配置可用模型，跟随主模型`
    )
  }

  // 解析结果与主模型一致时不算路由，避免提示条空喊
  if (target.providerId === main.providerId && target.model === main.model) {
    return follow('路由目标与主模型相同')
  }

  const detail = verdict.reasons.length > 0 ? `（${verdict.reasons.join('、')}）` : ''
  return {
    ...target,
    tier: verdict.tier,
    routed: true,
    reason: `${TIER_LABELS[verdict.tier]}任务${detail}，${why}`
  }
}
