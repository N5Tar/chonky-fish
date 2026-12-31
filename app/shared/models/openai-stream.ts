/**
 * OpenAI 兼容接口客户端：流式请求重试、错误格式化与 SSE 解析。
 * baseUrl 指向厂商的 API 根，例如 https://api.openai.com/v1 或 https://api.deepseek.com。
 */

export interface HttpLikeError extends Error {
  status?: number
  detail?: string
  code?: string
}

export interface FetchWithRetryOptions {
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly retries?: number
  readonly retryDelayMs?: number
}

export interface SseReaderLike {
  read(): Promise<{ readonly value?: Uint8Array; readonly done: boolean }>
  releaseLock?(): void
}

export interface SseBodyLike {
  getReader(): SseReaderLike
}

const RETRYABLE_ERROR_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
])
const RETRYABLE_ERROR_TEXT_RE = /other side closed|socket hang up|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function asErrorRecord(value: unknown): { name?: unknown; code?: unknown; message?: unknown; cause?: unknown } | null {
  return value !== null && typeof value === 'object' ? value : null
}

function extractErrorMessage(detail: unknown): string {
  const raw = String(detail || '').trim()
  if (!raw) return ''
  if (raw.charCodeAt(0) === 123) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed)) {
        const nested = isRecord(parsed.error) ? parsed.error.message : undefined
        const msg = nested || parsed.message
        if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 220)
      }
    } catch { /* non-JSON body */ }
  }
  return raw.slice(0, 220)
}

export function formatHttpError(status: number, detail?: unknown): string {
  const msg = extractErrorMessage(detail)
  if (status === 401) {
    return '鉴权失败 (401)：API Key 无效，或与当前 API 根地址不匹配' + (msg ? '（' + msg + '）' : '')
  }
  if (status === 404) {
    return '接口或模型不存在 (404)：请检查 API 根地址和所选模型名称' + (msg ? '（' + msg + '）' : '')
  }
  return '模型接口 ' + status + (msg ? '：' + msg : '')
}

export function formatFetchError(error: unknown): string {
  const record = asErrorRecord(error)
  const base = String(record?.message || error || 'fetch failed')
  const cause = asErrorRecord(record?.cause)
  if (!cause) return base
  const parts = [cause.code, cause.message].filter(Boolean)
  return parts.length ? `${base} (${parts.join(': ')})` : base
}

export function isRetryableNetworkError(error: unknown): boolean {
  const record = asErrorRecord(error)
  if (!record || record.name === 'AbortError') return false
  const cause = asErrorRecord(record.cause)
  if (typeof record.code === 'string' && RETRYABLE_ERROR_CODES.has(record.code)) return true
  if (typeof cause?.code === 'string' && RETRYABLE_ERROR_CODES.has(cause.code)) return true
  const text = `${String(record.message || '')} ${String(cause?.message || '')}`
  return RETRYABLE_ERROR_TEXT_RE.test(text)
}

export function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason || new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function withConnectionClose(headers: HeadersInit | undefined): Record<string, string> {
  // Normalize all Fetch header forms, then keep the plain-object contract for injected transports.
  const next = new Headers(headers)
  next.set('connection', 'close')
  return Object.fromEntries(next.entries())
}

/** 仅在未收到响应头前对瞬断/连接超时做有限重试，重试时附带 connection: close 避免复用失效连接。 */
export async function fetchWithRetry(
  url: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  { fetchImpl = fetch, signal, retries = 2, retryDelayMs = 300 }: FetchWithRetryOptions = {},
): Promise<Response> {
  let attempt = 0
  while (true) {
    try {
      const headers = attempt > 0 ? withConnectionClose(init.headers) : init.headers
      return await fetchImpl(url, { ...init, headers, signal })
    } catch (error) {
      if (asErrorRecord(error)?.name === 'AbortError' || signal?.aborted) throw error
      if (attempt < retries && isRetryableNetworkError(error)) {
        attempt += 1
        await waitMs(retryDelayMs * attempt, signal)
        continue
      }
      const wrapped: HttpLikeError = new Error(formatFetchError(error))
      wrapped.cause = asErrorRecord(error)?.cause || error
      throw wrapped
    }
  }
}

function recordFromSlice(buffer: string, start: number, end: number): unknown {
  if (end - start < 5 || !buffer.startsWith('data:', start)) return null
  const data = buffer.slice(start + 5, end).trim()
  if (!data || data === '[DONE]') return null
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}

/** 逐条产出 SSE `data:` 里的 JSON 记录；跳过 [DONE] 和坏行。 */
export async function* readSseRecords(body: SseBodyLike): AsyncGenerator<unknown, void, undefined> {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let start = 0
      let index = buffer.indexOf('\n', start)
      while (index !== -1) {
        const end = index > start && buffer.charCodeAt(index - 1) === 13 ? index - 1 : index
        const record = recordFromSlice(buffer, start, end)
        if (record) yield record
        start = index + 1
        index = buffer.indexOf('\n', start)
      }
      if (start > 0) buffer = start === buffer.length ? '' : buffer.slice(start)
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      const end = buffer.charCodeAt(buffer.length - 1) === 13 ? buffer.length - 1 : buffer.length
      const record = recordFromSlice(buffer, 0, end)
      if (record) yield record
    }
  } finally {
    reader.releaseLock?.()
  }
}
