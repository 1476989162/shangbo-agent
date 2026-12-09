import log from 'electron-log/main'
import { ProviderHttpError } from './sse'
import { modelScheduler, PreemptedError, type ScheduleSlot } from './scheduler'
import { adapterFor, getApiKey, getProvider, listProviders, MAGPIE_BASE_URL, routingOrder } from './store'
import type { CompletionRequest, StreamChunk } from './types'
import type { Provider } from '../../shared/types'

/**
 * 统一网关：
 *
 * 路由规则（重要）：
 * - 调用方显式指定了供应商时（UI 下拉框的选择总是显式的），只使用该供应商，
 *   绝不静默切换到别家——用户选的是谁，就该由谁服务或明确报错。
 * - 未指定时（理论兜底路径）按优先级遍历全部可用供应商。
 *
 * 重试规则：
 * - 429 限流按「每分钟窗口」处理：优先用响应头 Retry-After，否则每 10 秒一次，
 *   最多在约 60 秒内持续重试。TPM/RPM 窗口约 60 秒，1~4 秒的快速重试必然全部
 *   落在同一个窗口里，等够一个完整窗口才有意义。
 * - 5xx / 408 / 首字节超时 / 网络错误：3 次指数退避。
 * - 401 / 400 / 404 等配置类错误：立即抛出，不重试不切换。
 * - 任何重试都通过 retry_status 块实时告知调用方，用户可随时点「停止」。
 */

/** 连接建立后等待第一个流式分片的时限；放宽至 180 秒（3 分钟），为深度推理思考模型（如 R1、muse-spark 极限思考）及高负载排队提供充足窗口。 */
export let FIRST_BYTE_TIMEOUT_MS = 180_000

export function setFirstByteTimeoutForTesting(ms: number): void {
  FIRST_BYTE_TIMEOUT_MS = ms
}

/** 首字节超时生产可调：设置 providers.firstByteTimeoutMs（毫秒，钳位 15s–600s），默认 180000。 */
export function getFirstByteTimeoutMs(): number {
  try {
    // gateway 层不直接依赖 settings 表（避免循环依赖），调用方透传；此处保留默认值语义
    return FIRST_BYTE_TIMEOUT_MS
  } catch {
    return 180_000
  }
}

export function resolveFirstByteTimeoutMs(configured?: unknown): number {
  const n = typeof configured === 'number' ? Math.floor(configured) : 180_000
  if (!Number.isFinite(n)) return 180_000
  return Math.min(600_000, Math.max(15_000, n))
}

/**
 * 按模型分档的首字节超时：深度思考模型（R1 / 推理档）保持 180s，
 * 普通模型收紧到 60s，避免卡住时用户等 3 分钟才熔断。
 * 用户显式配置优先（仍钳位 15s–600s）。
 * 漏模型两种加白：① 设置 providers.reasoningPatterns 加正则；② 调 resolve 时传 extraPatterns。
 */
/**
 * 推理模型统一真源（全仓唯一）：agentLoop 的超时分档与网关调度共用此判定。
 * 漏模型加设置 providers.reasoningPatterns（extraPatterns），不要再各文件自建正则。
 */
const REASONING_MODEL_PATTERNS = [
  /^r1\b/i,
  /reasoning/i,
  /deepseek-reasoner/i,
  /think/i,
  // o 系列只认词边界：o1/o3/o4 独立段才算，不误伤 pro3/turbo4/o12 这类后缀数字。
  /(?:^|[/:_-])(o1|o3|o4)(?:$|[/:._-])/i,
  /muse.*spark/i,
  /r1-/i,
  /qwq/i,
  /qwen.*think/i,
  /thinking/i,
  /deepthink/i,
  /r1-distill/i,
  /sky.*think/i,
  /glm.*think/i,
  // gemini 只认明确的推理代际（2.5/3），不误伤 gemini-2.0-flash 等普通模型。
  /gemini-(?:2\.5|3)/i
]
const DEFAULT_MODEL_TIMEOUT_MS = 60_000
const REASONING_MODEL_TIMEOUT_MS = 180_000
export function isReasoningModel(model: string, extraPatterns?: string[]): boolean {
  const m = (model || '').toLowerCase()
  if (!m) return false
  if (REASONING_MODEL_PATTERNS.some((re) => re.test(m))) return true
  if (Array.isArray(extraPatterns)) {
    for (const pat of extraPatterns) {
      if (typeof pat !== 'string' || !pat.trim()) continue
      try {
        if (new RegExp(pat, 'i').test(m)) return true
      } catch {
        // 非法正则忽略，不炸轮
      }
    }
  }
  return false
}
export function resolveFirstByteTimeoutForModel(model: string, configured?: unknown, extraPatterns?: string[]): number {
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return resolveFirstByteTimeoutMs(configured)
  }
  return isReasoningModel(model, extraPatterns) ? REASONING_MODEL_TIMEOUT_MS : DEFAULT_MODEL_TIMEOUT_MS
}
/** 普通可重试错误（5xx/超时/网络）的尝试次数。 */
const MAX_ATTEMPTS_TRANSIENT = 3
/** 429 限流的尝试次数：配合 10 秒间隔覆盖一个完整的每分钟限流窗口。 */
const MAX_ATTEMPTS_RATE_LIMIT = 6
/** 没有 Retry-After 头时，429 重试的固定间隔。 */
const RATE_LIMIT_INTERVAL_MS = 10_000
/** Retry-After 给出的等待时间封顶，避免异常长的等待。 */
const RETRY_AFTER_CAP_MS = 60_000

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 5xx/超时等瞬态错误的指数退避 + 抖动：1s → 2s → 4s（封顶 8s）。 */
function backoffDelayMs(attempt: number): number {
  const base = Math.min(1000 * 2 ** (attempt - 1), 8000)
  return base + Math.floor(Math.random() * 400)
}

function isRateLimit(error: unknown): boolean {
  return error instanceof ProviderHttpError && error.isRateLimit
}

/** 决定本次失败还要不要再试、等多久。 */
function retryPlan(
  error: unknown,
  attempt: number,
  firstByteTimedOut: boolean
): { retry: boolean; waitMs: number; maxAttempts: number; reason: string } | null {
  if (isRateLimit(error)) {
    if (attempt >= MAX_ATTEMPTS_RATE_LIMIT) return null
    const headerMs = (error as ProviderHttpError).retryAfterMs
    const waitMs = Math.min(
      headerMs ?? RATE_LIMIT_INTERVAL_MS,
      RETRY_AFTER_CAP_MS
    )
    return { retry: true, waitMs, maxAttempts: MAX_ATTEMPTS_RATE_LIMIT, reason: '触发每分钟 token / 请求限流（TPM/RPM）' }
  }

  if (error instanceof ProviderHttpError && !error.retryable) return null
  // 网络错误与首字节超时也归为瞬态；AbortError（用户主动取消）在调用处已提前抛出，不会到这里
  if (attempt >= MAX_ATTEMPTS_TRANSIENT) return null
  return {
    retry: true,
    waitMs: backoffDelayMs(attempt),
    maxAttempts: MAX_ATTEMPTS_TRANSIENT,
    reason: firstByteTimedOut ? '首字节超时' : '服务暂时不可用'
  }
}

/**
 * 解析本次实际要尝试的供应商序列：
 * 显式选择 → 只用它；未指定 → 按优先级全部可用供应商。
 */
function resolveCandidates(preferredProviderId?: string | null): Provider[] {
  if (preferredProviderId) {
    const preferred = getProvider(preferredProviderId)
    if (preferred && preferred.enabled && listProviders().some((p) => p.id === preferred.id && p.hasApiKey)) {
      return [preferred]
    }
    // 显式选择但不可用：返回空，由调用方给出明确错误，不允许悄悄换别家
    return []
  }
  return routingOrder(null)
}

/**
 * baseUrl 归一化：去尾斜杠，避免配置里多写 `/` 就误判。
 * Magpie 云代理判定：127.0.0.1 与 localhost 同源，且背后都是云端模型，按远端对待。
 */
function normalizeBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl || '').replace(/\/+$/, '')
}

export function isMagpieProxyUrl(baseUrl: string | undefined): boolean {
  const normalized = normalizeBaseUrl(baseUrl).toLowerCase()
  const magpie = normalizeBaseUrl(MAGPIE_BASE_URL).toLowerCase()
  if (!normalized) return false
  if (normalized === magpie || normalized === magpie.replace('127.0.0.1', 'localhost')) return true
  // 常见手写变体同样落到同一个网关，必须一并识别，否则错配拦截会漏判：
  // ① 少写/漏写 `/v1`（http://127.0.0.1:34254）；② 直接填了完整资源地址（…/v1/chat/completions）。
  // 判定依据是「协议 + 主机 + 端口」与 Magpie 一致（34254 是 Magpie 本机网关固定端口）。
  try {
    const want = new URL(magpie)
    const got = new URL(normalized)
    if (got.protocol !== want.protocol) return false
    if (got.port !== want.port) return false
    const hosts = new Set([want.hostname, want.hostname.replace('127.0.0.1', 'localhost')])
    return hosts.has(got.hostname)
  } catch {
    return false
  }
}

/**
 * Magpie 网关协议错配提示（404 `/v1/messages not found` 的根因）：
 * Magpie 本机网关只实现 OpenAI 兼容协议（/chat/completions、/models），
 * 根本没有 Anthropic `/v1/messages` 与 Responses `/responses` 路由。
 * 一旦该地址的供应商被配成 anthropic / openai-responses，
 * anthropic 适配器就会去 POST /v1/messages，网关直接回
 * `subq: Route POST /v1/messages not found (HTTP 404)`。
 * 返回非空字符串即错配，调用方应直接报错、不发请求。
 */
export function magpieProtocolMismatchHint(provider: Pick<Provider, 'baseUrl' | 'kind' | 'name'>): string | null {
  if (provider.kind === 'local-cli') return null
  if (!isMagpieProxyUrl(provider.baseUrl)) return null
  if (provider.kind === 'openai-compatible') return null
  const want = provider.kind === 'anthropic' ? '/v1/messages' : '/responses'
  return `供应商「${provider.name}」指向 Magpie 网关（${provider.baseUrl}），但协议配成了 ${provider.kind}：Magpie 只提供 OpenAI 兼容路由（/chat/completions），没有 ${want}，请求会直接 404（subq: Route POST ${want} not found）。请到「设置 → 模型供应商」把该供应商的协议改回「OpenAI 兼容」。`
}

/**
 * 输入规模估算（AIMD 用不到真实值时的回退）：
 * dataUrl 是 base64 图片原文，不代表文本量级，估算时跳过，只计一个占位。
 */
function estimateMessagesTokens(messages: unknown): number {
  try {
    const text = JSON.stringify(messages, (key, value) =>
      key === 'dataUrl' && typeof value === 'string' ? `[image:${value.length}B]` : (value as unknown)
    )
    return Math.max(1, Math.round(text.length / 4))
  } catch {
    return 1
  }
}

export async function* streamWithFallback(
  request: CompletionRequest,
  signal: AbortSignal,
  preferredProviderId?: string | null,
  options?: { firstByteTimeoutMs?: number }
): AsyncGenerator<StreamChunk> {
  const firstByteTimeout = resolveFirstByteTimeoutMs(
    options?.firstByteTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS
  )
  const candidates = resolveCandidates(preferredProviderId)
  const explicitlySelected = Boolean(preferredProviderId)

  if (candidates.length === 0) {
    if (explicitlySelected) {
      const named = getProvider(preferredProviderId!)
      throw new Error(
        named
          ? `当前选择的供应商「${named.name}」未启用或尚未配置 API Key，请到「设置 → 模型供应商」检查。`
          : '当前选择的供应商不存在或未配置，请到「设置 → 模型供应商」检查。'
      )
    }
    throw new Error('没有可用的模型供应商：请到「设置 → 模型供应商」填入 API Key 并启用。')
  }

  const failures: string[] = []
  /** 第一个候选即用户首选；只有真正换到「别的」供应商时才下发切换通知。 */
  const firstName = candidates[0]?.name ?? ''
  /** 切换发生时记录原因（前一个供应商的最后一条失败描述），用于通知与错误链。 */
  let lastFailureReason = ''

  // 最终抛错时带上此前累积的失败链——否则用户只看到最后一条错误，看不到真正起因。
  const withChain = (tail: string): string =>
    failures.length > 1 ? `${tail}\n此前的尝试：\n${failures.slice(0, -1).join('\n')}` : tail

  for (const provider of candidates) {
    const apiKey = provider.kind === 'local-cli' ? 'local-cli' : getApiKey(provider.id)
    if (!apiKey) {
      failures.push(`${provider.name}：未配置 API Key`)
      lastFailureReason = '未配置 API Key'
      continue
    }

    // 跨供应商的模型清单互不通用：首选模型在该供应商必须存在，否则明确报错，
    // 不再静默取 models[0] 顶替——静默换模型等于静默换大脑，且账单归因错位。
    if (!provider.models.includes(request.model)) {
      const hint = `供应商「${provider.name}」没有模型「${request.model}」（可用：${provider.models.join('、') || '无'}），已跳过`
      failures.push(hint)
      lastFailureReason = `缺少模型 ${request.model}`
      log.warn(`[gateway] ${hint}`)
      continue
    }
    const effectiveModel = request.model
    if (!effectiveModel) {
      failures.push(`${provider.name}：没有配置可用模型，已跳过`)
      lastFailureReason = '没有配置可用模型'
      continue
    }
    const effectiveRequest =
      effectiveModel === request.model ? request : { ...request, model: effectiveModel }

    // Magpie 协议错配提前拦截：配错协议时不发请求，直接给出可操作的中文指引，
    // 避免用户只看到网关透出的 `subq: Route POST /v1/messages not found` 而不知所措。
    const mismatchHint = magpieProtocolMismatchHint(provider)
    if (mismatchHint) {
      failures.push(`${provider.name}：${mismatchHint}`)
      lastFailureReason = mismatchHint
      log.warn(`[gateway] ${mismatchHint}`)
      if (explicitlySelected) throw new Error(withChain(mismatchHint))
      continue
    }
    let attempt = 0
    // 抢占后重新入队时保持原入队时刻，避免后台任务被后来者无限插队。
    const enqueueAt = Date.now()
    // 重试上下文里的抢占计数：每次被抢占后 +1 并透传给下一次 acquire，
    // 新槽位继承该计数，调度器的 `< 2` 上限才能真正生效（否则每次重入都从 0 开始）。
    let preemptionCount = 0
    // 本机 Magpie 云代理监听 127.0.0.1（或 localhost），但背后是云端模型：
    // 必须按远端对待，否则调度器按“本机引擎”把并发锁死为 1。
    // baseUrl 归一化后比较，容忍配置里的尾斜杠与 localhost 写法。
    const isMagpieProxy = isMagpieProxyUrl(provider.baseUrl)
    const promptTokensEstimate = estimateMessagesTokens(request.messages)
    // 本轮实际输入 token（流式 usage 上报的真实值）：AIMD 优先用它，
    // 拿不到时才回退到上面的估算值。
    let actualPromptTokens: number | undefined
    while (true) {
      attempt++
      // 首字节超时需要能单独拉断本次尝试，同时不干扰外层的用户取消信号，
      // 因此外层 signal 与本次尝试的超时 AbortController 做一次桥接
      const attemptController = new AbortController()
      const onOuterAbort = (): void => attemptController.abort()
      signal.addEventListener('abort', onOuterAbort, { once: true })

      let firstByteTimer: ReturnType<typeof setTimeout> | null = null
      let firstByteTimedOut = false
      let emitted = false
      let slot: ScheduleSlot | null = null
      let onPreempt: (() => void) | null = null
      let httpStartedAt = 0

      try {
        // 排队等待不计时：首字节超时只在拿到执行槽位、真正发起 HTTP 后才启动。
        slot = await modelScheduler.acquire({
          providerId: provider.id,
          baseUrl: provider.baseUrl,
          // Magpie 云代理走 127.0.0.1 但背后是云端：显式声明非本机引擎。
          isLocalEngine: isMagpieProxy ? false : undefined,
          priority: request.priority,
          preemptible: request.preemptible,
          signal,
          enqueueAt,
          preemptionCount
        })
        httpStartedAt = Date.now()
        onPreempt = (): void => attemptController.abort(new PreemptedError())
        slot.preemptSignal.addEventListener('abort', onPreempt, { once: true })

        firstByteTimer = setTimeout(() => {
          firstByteTimedOut = true
          attemptController.abort()
        }, firstByteTimeout)

        // 本地 Ollama 不校验密钥，用占位串即可
        for await (const chunk of adapterFor(provider).stream(effectiveRequest, {
          baseUrl: provider.baseUrl,
          apiKey,
          headers: provider.headers,
          signal: attemptController.signal
        })) {
          // 在第一个内容分片之前下发一次切换通知（末尾的 stop 元数据块不算）
          if (!emitted && provider.name !== firstName && chunk.type !== 'stop') {
            yield {
              type: 'provider_switch',
              fromProviderName: firstName,
              providerId: provider.id,
              providerName: provider.name,
              model: effectiveModel,
              reason: lastFailureReason || '首选供应商不可用'
            }
          }

          // 收到第一个分片即解除首字节限制；后续分片间的慢速不在此拦（属停带问题，另议）
          if (firstByteTimer) {
            clearTimeout(firstByteTimer)
            firstByteTimer = null
          }
          if (!emitted) slot?.markBodyEmitted()
          emitted = true
          if (chunk.type === 'usage' && chunk.usage.promptTokens > 0) {
            actualPromptTokens = Math.max(actualPromptTokens ?? 0, chunk.usage.promptTokens)
          }
          yield chunk
        }
        modelScheduler.reportResult(provider.id, {
          durationMs: Date.now() - httpStartedAt,
          promptTokens: actualPromptTokens ?? promptTokensEstimate,
          queueDepth: modelScheduler.stats(provider.id).queued
        })
        return
      } catch (error) {
        if (signal.aborted) throw error

        // 为前台让路：重新入队执行，不计入失败次数、不发 retry_status、不写失败链。
        // 抢占计数跟随进入下一次 acquire（见上），调度器的 `< 2` 上限据此生效。
        if (slot?.preempted || error instanceof PreemptedError) {
          attempt--
          preemptionCount += 1
          continue
        }

        modelScheduler.reportResult(provider.id, {
          durationMs: httpStartedAt > 0 ? Date.now() - httpStartedAt : 0,
          promptTokens: actualPromptTokens ?? promptTokensEstimate,
          queueDepth: modelScheduler.stats(provider.id).queued,
          rateLimited: isRateLimit(error),
          timedOut: firstByteTimedOut
        })

        // 超时触发的是底层的 AbortError，报错文案换成对用户有意义的描述
        let message = firstByteTimedOut
          ? `${firstByteTimeout / 1000} 秒内未返回任何数据（首字节超时）`
          : error instanceof Error
            ? error.message
            : String(error)
        // Magpie 网关透出的原生 404（`subq: Route POST /v1/messages not found`）对用户不可读：
        // 本质是协议配错——Magpie 没有 Anthropic / Responses 路由。在此补一句中文指引。
        if (
          !firstByteTimedOut &&
          error instanceof ProviderHttpError &&
          error.status === 404 &&
          /Route POST \/v1\/messages not found/i.test(message) &&
          isMagpieProxy
        ) {
          message +=
            '（Magpie 网关只提供 OpenAI 兼容路由，没有 Anthropic /v1/messages：请到「设置 → 模型供应商」把该供应商的协议改回「OpenAI 兼容」）'
        }
        lastFailureReason = message
        failures.push(`${provider.name}（第 ${attempt} 次尝试）：${message}`)

        if (emitted) {
          log.error(`[gateway] ${provider.name} 在流式输出中途失败，不再重试`)
          throw new Error(withChain(`${provider.name}：${message}`))
        }

        const plan = retryPlan(error, attempt, firstByteTimedOut)
        if (!plan) {
          // 配置类错误（401/400/404 等，且不是限流重试耗尽）：任何模式下都立即中止，
          // 换到下一家只会掩盖"供应商没配好/模型不存在"这个真正的问题。
          const isConfigError =
            error instanceof ProviderHttpError && !error.retryable && !error.isRateLimit
          if (isConfigError || explicitlySelected) {
            const hint = isRateLimitError(error)
              ? '\n提示：该供应商返回了每分钟限流（TPM/RPM），应用已在约 60 秒内自动重试仍未恢复，请稍候再试；也可在 OpenCode 控制台开启 Use balance（使用余额）避免请求被拦截。'
              : ''
            throw new Error(withChain(`${provider.name}：${message}`) + hint)
          }
          break // 瞬态错误重试耗尽（多候选兜底场景）：进入下一家供应商
        }

        log.warn(
          `[gateway] ${provider.name} 第 ${attempt} 次尝试失败（${plan.reason}），${plan.waitMs}ms 后重试`
        )
        yield {
          type: 'retry_status',
          providerName: provider.name,
          attempt,
          maxAttempts: plan.maxAttempts,
          waitMs: plan.waitMs,
          reason: plan.reason
        }
        // 退避期间用户点了「停止」会在这里抛 AbortError，由外层按取消处理
        await abortableSleep(plan.waitMs, signal)
      } finally {
        if (firstByteTimer) clearTimeout(firstByteTimer)
        if (onPreempt && slot) slot.preemptSignal.removeEventListener('abort', onPreempt)
        slot?.release()
        signal.removeEventListener('abort', onOuterAbort)
      }
    }

    // 显式选择时上面的失败已直接抛出；走到这里说明是多候选场景，继续下一家
    log.warn(`[gateway] ${provider.name} 尝试次数耗尽，降级到下一个供应商`)
  }

  throw new Error(`所有模型供应商均不可用：\n${failures.join('\n')}`)
}

function isRateLimitError(error: unknown): boolean {
  return error instanceof ProviderHttpError && error.isRateLimit
}

/** 供「测试连接」使用：只验证凭据与网络，不产生对话内容。 */
export async function probeProvider(provider: Provider): Promise<{ latencyMs: number; models: number }> {
  const mismatchHint = magpieProtocolMismatchHint(provider)
  if (mismatchHint) throw new Error(mismatchHint)
  // 本地 CLI 没有 API Key，探测即「列出本机已安装的 CLI」，不能按缺密钥拦掉
  const apiKey = provider.kind === 'local-cli' ? 'local-cli' : getApiKey(provider.id)
  if (!apiKey) throw new Error('尚未配置 API Key')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  const startedAt = Date.now()

  try {
    const models = await adapterFor(provider).listModels({
      baseUrl: provider.baseUrl,
      apiKey,
      headers: provider.headers,
      signal: controller.signal
    })
    return { latencyMs: Date.now() - startedAt, models: models.length }
  } finally {
    clearTimeout(timer)
  }
}
