import { ProviderHttpError } from './sse'
import { withAgentHeaders, type ProviderContext } from './types'

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`
}

export function parseJsonArgs(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    return { __raw: trimmed }
  }
}

export async function readErrorBody(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return '<无法读取响应体>'
  }
}

export async function fetchProviderOrThrow(
  url: string,
  init: RequestInit,
  providerLabel: string
): Promise<Response> {
  const response = await fetch(url, init)
  if (!response.ok) {
    throw new ProviderHttpError(
      response.status,
      await readErrorBody(response),
      providerLabel,
      response.headers.get('retry-after')
    )
  }
  return response
}

export async function fetchProviderModels(
  url: string,
  authHeaders: Record<string, string>,
  context: ProviderContext,
  providerLabel: string
): Promise<string[]> {
  const response = await fetchProviderOrThrow(
    url,
    {
      headers: {
        ...authHeaders,
        ...withAgentHeaders(context.headers)
      },
      signal: context.signal
    },
    providerLabel
  )
  const payload = (await response.json()) as { data?: { id: string }[] }
  return (payload.data ?? []).map((item) => item.id).sort()
}
