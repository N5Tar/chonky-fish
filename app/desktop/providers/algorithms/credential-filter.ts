export interface CredentialToolCall {
  readonly id?: string
  readonly function?: {
    readonly name?: string
    readonly arguments?: string
  }
}

export interface CredentialMessage {
  readonly content?: unknown
  readonly tool_calls?: readonly CredentialToolCall[]
}

export interface CredentialFilter {
  check(text: unknown): void
  write(chunk: string, final?: boolean): string
  redact<T>(value: T): T | string
  finish(message?: CredentialMessage | null): string
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

// Local providers sometimes require a one-character placeholder. Treat short
// placeholders as tokens, so a "k" does not block every "work" tool argument.
export function containsCredential(text: unknown, secret: string | undefined | null): boolean {
  if (!secret || typeof text !== 'string') return false
  const first = text.indexOf(secret)
  if (first === -1) return false
  const len = secret.length
  if (len >= 4) return true
  const textLen = text.length
  for (let start = first; start !== -1; start = text.indexOf(secret, start + 1)) {
    const before = start > 0 && isAsciiAlnum(text.charCodeAt(start - 1))
    const after = start + len < textLen && isAsciiAlnum(text.charCodeAt(start + len))
    if (!before && !after) return true
  }
  return false
}

// A compatible endpoint may reflect the Authorization value in an error, a
// reply, or even tool arguments. Hold back a possible prefix across deltas.
export function credentialFilter(
  secret: string | undefined | null,
  onDelta?: (delta: string, full: string) => void,
): CredentialFilter {
  let pending = ''
  let full = ''
  const secretLen = secret ? secret.length : 0
  const secretFirst = secretLen > 0 ? secret!.charCodeAt(0) : -1
  const reject = (): never => { throw new Error('服务响应包含连接凭据，已阻止显示。') }
  function check(text: unknown): void {
    if (containsCredential(text, secret)) reject()
  }
  function write(chunk: string, final = false): string {
    const value = pending ? pending + chunk : chunk
    if (secretLen > 0 && containsCredential(value, secret)) reject()
    const valueLen = value.length
    let end = valueLen
    if (secretLen > 0 && !final) {
      for (let i = valueLen > secretLen - 1 ? valueLen - secretLen + 1 : 0; i < valueLen; i++) {
        if (value.charCodeAt(i) !== secretFirst) continue
        let matches = true
        for (let k = 1, rem = valueLen - i; k < rem; k++) {
          if (value.charCodeAt(i + k) !== secret!.charCodeAt(k)) { matches = false; break }
        }
        if (matches) { end = i; break }
      }
    }
    pending = end === valueLen ? '' : value.slice(end)
    const delta = end === valueLen ? value : value.slice(0, end)
    if (delta && onDelta) {
      full += delta
      try { onDelta(delta, full) } catch { /* Listener failure must not replay the request. */ }
    }
    return delta
  }
  return {
    check,
    write,
    redact<T>(value: T): T | string {
      return secret && typeof value === 'string' ? value.replaceAll(secret, '••••') : value
    },
    finish(message?: CredentialMessage | null): string {
      check(message?.content)
      const calls = message?.tool_calls
      if (calls) {
        for (let i = 0; i < calls.length; i++) {
          const call = calls[i]!
          check(call.id)
          check(call.function?.name)
          check(call.function?.arguments)
        }
      }
      return write('', true)
    },
  }
}
