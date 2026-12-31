/**
 * 读取并解析 HTTP JSON 请求体；上限、空体、编码、取消和超限处理策略由调用方指定。
 */
export const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true })

const JSON_MEDIA_TYPE_RE = /^application\/json(?:;|$)/i
const JSON_UTF8_MEDIA_TYPE_RE = /^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i
const JSON_UTF8_TRIM_MEDIA_TYPE_RE = /^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?\s*$/i
const DIGITS_RE = /^\d+$/

export type StreamChunk = Buffer | Uint8Array | string
export type LimitMode = 'destroy' | 'stop' | 'drain'
export type EmptyBodyMode = 'object' | 'null' | 'error'
export type HeaderValue = string | string[] | undefined
export type HttpHeadersLike = Readonly<Record<string, HeaderValue>>

export interface AsyncStreamIterator<T = unknown> {
  next(): Promise<IteratorResult<T, unknown>>
  return?(value?: unknown): Promise<IteratorResult<T, unknown>>
}

export interface HttpRequestLike {
  readonly method?: string
  readonly url?: string
  readonly headers?: HttpHeadersLike
  iterator?(options?: { readonly destroyOnReturn?: boolean }): AsyncStreamIterator<unknown>
  on?(event: string, listener: (...args: unknown[]) => void): unknown
  off?(event: string, listener: (...args: unknown[]) => void): unknown
  destroy?(error?: Error): unknown
  [Symbol.asyncIterator]?(): AsyncIterator<unknown, unknown, undefined>
}

export interface HttpResponseLike {
  readonly destroyed?: boolean
  readonly writableEnded?: boolean
  writeHead(status: number, headers?: Record<string, string | number>): unknown
  write?(chunk: string | Uint8Array): boolean
  end(chunk?: string | Buffer | Uint8Array): unknown
  once?(event: string, listener: (...args: unknown[]) => void): unknown
  off?(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface CodedStatusError extends Error {
  status?: number
  code?: string
}

export interface ReadStreamBytesOptions {
  readonly signal?: AbortSignal
  readonly onLimit?: LimitMode
  readonly tooLargeError: () => Error
}

export interface ReadJsonBodyOptions {
  readonly signal?: AbortSignal
  readonly empty?: EmptyBodyMode
  readonly trimEmpty?: boolean
  readonly fatalUtf8?: boolean
  readonly onLimit?: LimitMode
  readonly requireObject?: boolean
  readonly tooLargeMessage?: string
  readonly tooLargeCode?: string
  readonly invalidMessage?: string
  readonly invalidCode?: string
  readonly nonObjectMessage?: string
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false
  }
  return true
}

export function readErrorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

export function readErrorMessage(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return undefined
}

export function readHeader(headers: HttpHeadersLike | undefined, name: string): string {
  const value = headers?.[name]
  return typeof value === 'string' ? value : ''
}

export function hasJsonContentType(headers: HttpHeadersLike | undefined): boolean {
  return JSON_MEDIA_TYPE_RE.test(readHeader(headers, 'content-type'))
}

export function hasStrictJsonUtf8ContentType(
  headers: HttpHeadersLike | undefined,
  allowTrailingSpace = false,
): boolean {
  const contentType = readHeader(headers, 'content-type')
  return allowTrailingSpace ? JSON_UTF8_TRIM_MEDIA_TYPE_RE.test(contentType) : JSON_UTF8_MEDIA_TYPE_RE.test(contentType)
}

export function isIdentityContentEncoding(headers: HttpHeadersLike | undefined): boolean {
  const encoding = headers?.['content-encoding']
  return !encoding || encoding === 'identity'
}

export function hasValidContentLength(headers: HttpHeadersLike | undefined, maxBytes: number): boolean {
  const declared = headers?.['content-length']
  if (declared === undefined) return true
  if (typeof declared !== 'string' || !DIGITS_RE.test(declared)) return false
  return Number(declared) <= maxBytes
}

export function isCrossSiteRequest(headers: HttpHeadersLike | undefined): boolean {
  if (readHeader(headers, 'sec-fetch-site') === 'cross-site') return true
  const rawOrigin = readHeader(headers, 'origin')
  if (!rawOrigin) return false
  let origin: URL
  try {
    origin = new URL(rawOrigin)
  } catch {
    return true
  }
  const host = readHeader(headers, 'host')
  return !host || origin.host !== host || (origin.protocol !== 'http:' && origin.protocol !== 'https:')
}

export function codedError(code: string, message = code): CodedStatusError {
  return Object.assign(new Error(message), { code })
}

function bodyError(message: string, status: number, code?: string): CodedStatusError {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) })
}

function toBuffer(part: unknown): Buffer {
  if (Buffer.isBuffer(part)) return part
  if (typeof part === 'string') return Buffer.from(part, 'utf8')
  if (part instanceof Uint8Array) return Buffer.from(part)
  throw new TypeError('Stream chunk must be a Buffer, Uint8Array, or string')
}

function concatChunks(chunks: Buffer[], size: number): Buffer {
  if (chunks.length === 0) return Buffer.alloc(0)
  if (chunks.length === 1) return chunks[0]
  return Buffer.concat(chunks, size)
}

async function readAsyncIterator(
  iterator: AsyncStreamIterator<unknown>,
  maxBytes: number,
  onLimit: LimitMode,
  tooLargeError: () => Error,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  if (signal?.aborted) throw signal.reason
  const chunks: Buffer[] = []
  let size = 0
  let done = false
  let abortListener: (() => void) | undefined
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        abortListener = () => reject(signal.reason)
        signal.addEventListener('abort', abortListener, { once: true })
      })
    : undefined
  try {
    while (true) {
      const next: IteratorResult<unknown, unknown> = abortPromise
        ? await Promise.race([iterator.next(), abortPromise])
        : await iterator.next()
      if (next.done) {
        done = true
        break
      }
      if (signal?.aborted) throw signal.reason
      const chunk = toBuffer(next.value)
      size += chunk.length
      if (!(size <= maxBytes)) {
        if (onLimit === 'drain') {
          chunks.length = 0
          continue
        }
        throw tooLargeError()
      }
      chunks.push(chunk)
    }
    if (signal?.aborted) throw signal.reason
    if (onLimit === 'drain' && !(size <= maxBytes)) throw tooLargeError()
    return concatChunks(chunks, size)
  } finally {
    if (signal && abortListener) signal.removeEventListener('abort', abortListener)
    if (!done && typeof iterator.return === 'function') {
      try {
        void iterator.return().catch(() => {})
      } catch {
        /* ignore iterator cleanup failure */
      }
    }
  }
}

export function readStreamBytes(
  request: HttpRequestLike,
  maxBytes: number,
  { signal, onLimit = 'destroy', tooLargeError }: ReadStreamBytesOptions,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const hasIterator = typeof request.iterator === 'function'
  const hasOn = typeof request.on === 'function'
  if (hasIterator && (!hasOn || (onLimit === 'stop' && !signal))) {
    const iterator = request.iterator?.({ destroyOnReturn: false })
    if (!iterator) throw new TypeError('Stream iterator unavailable')
    return readAsyncIterator(iterator, maxBytes, onLimit, tooLargeError, signal)
  }
  if (!hasOn) {
    const getAsyncIterator = request[Symbol.asyncIterator]
    if (typeof getAsyncIterator !== 'function') {
      return Promise.reject(new TypeError('Request stream is not readable'))
    }
    const iterator = getAsyncIterator.call(request)
    return readAsyncIterator(iterator, maxBytes, onLimit, tooLargeError, signal)
  }

  let onAbort: (() => void) | undefined
  let settled = false
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    const onData = (part: unknown) => {
      if (settled || signal?.aborted || tooLarge) return
      let chunk: Buffer
      try {
        chunk = toBuffer(part)
      } catch (error) {
        finishReject(error)
        return
      }
      size += chunk.length
      if (!(size <= maxBytes)) {
        if (onLimit === 'drain') {
          tooLarge = true
          chunks.length = 0
          return
        }
        finishReject(tooLargeError())
        if (onLimit === 'destroy') request.destroy?.()
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (settled || signal?.aborted) return
      if (tooLarge) {
        finishReject(tooLargeError())
        return
      }
      finishResolve(concatChunks(chunks, size))
    }
    const onError = (error: unknown) => {
      finishReject(error)
    }
    const cleanup = () => {
      request.off?.('data', onData)
      request.off?.('end', onEnd)
    }
    const finishResolve = (value: Buffer) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (reason: unknown) => {
      if (settled) return
      settled = true
      chunks.length = 0
      cleanup()
      reject(reason)
    }
    onAbort = () => finishReject(signal?.reason)
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.on?.('data', onData)
    request.on?.('end', onEnd)
    request.on?.('error', onError)
  }).finally(() => {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  })
}

export async function readJsonBody(
  request: HttpRequestLike,
  maxBytes: number,
  {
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
  }: ReadJsonBodyOptions = {},
): Promise<unknown> {
  const bytes = await readStreamBytes(request, maxBytes, {
    signal,
    onLimit,
    tooLargeError: () => bodyError(tooLargeMessage, 413, tooLargeCode),
  })
  if (empty !== 'error' && bytes.length === 0) return empty === 'null' ? null : {}
  let text: string
  try {
    text = fatalUtf8 ? UTF8_FATAL.decode(bytes) : bytes.toString('utf8')
  } catch {
    throw bodyError(invalidMessage, 400, invalidCode)
  }
  if (empty !== 'error' && trimEmpty && !text.trim()) return empty === 'null' ? null : {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw bodyError(invalidMessage, 400, invalidCode)
  }
  if (requireObject && !isPlainObject(parsed)) {
    throw bodyError(nonObjectMessage, 400, invalidCode)
  }
  return parsed
}
