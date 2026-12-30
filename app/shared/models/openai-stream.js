/**
 * OpenAI 兼容接口客户端：流式请求重试、错误格式化与 SSE 解析。
 * baseUrl 指向厂商的 API 根，例如 https://api.openai.com/v1 或 https://api.deepseek.com。
 */

function extractErrorMessage(detail) {
  const raw = String(detail || '').trim()
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw)
    const msg = parsed?.error?.message || parsed?.message
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 220)
  } catch { /* non-JSON body */ }
  return raw.slice(0, 220)
}

export function formatHttpError(status, detail) {
  const msg = extractErrorMessage(detail)
  if (status === 401) {
    return '鉴权失败 (401)：API Key 无效，或与当前 API 根地址不匹配' + (msg ? '（' + msg + '）' : '')
  }
  if (status === 404) {
    return '接口或模型不存在 (404)：请检查 API 根地址和所选模型名称' + (msg ? '（' + msg + '）' : '')
  }
  return '模型接口 ' + status + (msg ? '：' + msg : '')
}

export function formatFetchError(error) {
  const base = String(error?.message || error || 'fetch failed')
  const cause = error?.cause
  if (!cause) return base
  const parts = [cause.code, cause.message].filter(Boolean)
  return parts.length ? `${base} (${parts.join(': ')})` : base
}

export function isRetryableNetworkError(error) {
  if (!error || error.name === 'AbortError') return false
  const codes = [error.code, error.cause?.code]
  if (codes.some(code => ['UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code))) {
    return true
  }
  const text = `${error.message || ''} ${error.cause?.message || ''}`
  return /other side closed|socket hang up|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/i.test(text)
}

function waitMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || new DOMException('Aborted', 'AbortError')); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new DOMException('Aborted', 'AbortError')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 仅在未收到响应头前对瞬断/连接超时做有限重试，重试时附带 connection: close 避免复用失效连接。 */
export async function fetchWithRetry(url, init = {}, { fetchImpl = fetch, signal, retries = 2, retryDelayMs = 300 } = {}) {
  let attempt = 0
  while (true) {
    try {
      const headers = attempt > 0 ? { ...(init.headers || {}), connection: 'close' } : init.headers
      return await fetchImpl(url, { ...init, headers, signal })
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      if (attempt < retries && isRetryableNetworkError(error)) {
        attempt += 1
        await waitMs(retryDelayMs * attempt, signal)
        continue
      }
      const wrapped = new Error(formatFetchError(error))
      wrapped.cause = error?.cause || error
      throw wrapped
    }
  }
}

/** 逐条产出 SSE `data:` 里的 JSON 记录；跳过 [DONE] 和坏行。 */
export async function* readSseRecords(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = body.getReader()
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      let line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      const record = recordFromLine(line)
      if (record) yield record
      index = buffer.indexOf('\n')
    }
  }
  buffer += decoder.decode()
  if (buffer.trim()) {
    const record = recordFromLine(buffer.replace(/\r$/, ''))
    if (record) yield record
  }
}

function recordFromLine(line) {
  if (!line.startsWith('data:')) return null
  const data = line.slice(5).trim()
  if (!data || data === '[DONE]') return null
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}
