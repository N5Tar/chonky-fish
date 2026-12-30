/**
 * 读取并解析 HTTP JSON 请求体；上限、空体、编码、取消和超限处理策略由调用方指定。
 */
const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

function bodyError(message, status, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) })
}

export function readStreamBytes(request, maxBytes, { signal, onLimit = 'destroy', tooLargeError }) {
  const useIterator = typeof request.iterator === 'function' && (typeof request.on !== 'function' || (onLimit === 'stop' && !signal))
  if (useIterator) {
    return (async () => {
      if (signal?.aborted) throw signal.reason
      const chunks = []
      let size = 0
      for await (const part of request.iterator({ destroyOnReturn: false })) {
        if (signal?.aborted) throw signal.reason
        const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
        size += chunk.length
        if (size > maxBytes) {
          if (onLimit === 'drain') { chunks.length = 0; continue }
          throw tooLargeError()
        }
        chunks.push(chunk)
      }
      if (signal?.aborted) throw signal.reason
      if (onLimit === 'drain' && size > maxBytes) throw tooLargeError()
      return Buffer.concat(chunks, size)
    })()
  }
  let onAbort
  let settled = false
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    onAbort = () => finish(reject, signal.reason)
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.on('data', part => {
      if (settled || signal?.aborted) return
      if (tooLarge) return
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
      size += chunk.length
      if (size > maxBytes) {
        if (onLimit === 'drain') {
          tooLarge = true
          chunks.length = 0
          return
        }
        finish(reject, tooLargeError())
        if (onLimit === 'destroy') request.destroy?.()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled || signal?.aborted) return
      if (tooLarge) { finish(reject, tooLargeError()); return }
      finish(resolve, Buffer.concat(chunks, size))
    })
    request.on('error', error => finish(reject, error))
  }).finally(() => signal?.removeEventListener('abort', onAbort))
}

export async function readJsonBody(request, maxBytes, {
  signal,
  empty = 'object',
  trimEmpty = true,
  fatalUtf8 = false,
  onLimit = 'destroy',
  requireObject = false,
  tooLargeMessage = 'too large',
  tooLargeCode = 'LIMIT_EXCEEDED',
  invalidMessage = 'invalid json',
  invalidCode = 'INVALID_JSON',
  nonObjectMessage = 'JSON body must be an object',
} = {}) {
  const bytes = await readStreamBytes(request, maxBytes, {
    signal,
    onLimit,
    tooLargeError: () => bodyError(tooLargeMessage, 413, tooLargeCode),
  })
  if (empty !== 'error' && bytes.length === 0) return empty === 'null' ? null : {}
  const text = fatalUtf8 ? utf8Fatal.decode(bytes) : bytes.toString('utf8')
  if (empty !== 'error' && trimEmpty && !text.trim()) return empty === 'null' ? null : {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw bodyError(invalidMessage, 400, invalidCode)
  }
  if (requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw bodyError(nonObjectMessage, 400, invalidCode)
  }
  return parsed
}
