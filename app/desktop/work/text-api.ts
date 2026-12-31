import { rejectModel } from '../providers/errors.ts'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { containsCredential } from '../providers/algorithms/credential-filter.ts'

const limits = DESKTOP.work.textGeneration
const BAD_MODEL_ID_RE = /[\s\x00-\x1f\x7f]/
const TRAILING_SLASH_RE = /\/+$/
const ENDPOINTS: Readonly<Record<string, string>> = limits.endpoints

export interface GeneratorApiTarget {
  readonly kind: string
  readonly endpoint: string
  readonly key: string
}

interface GeneratorModelsPayload { readonly data?: unknown }
interface GeneratorGeneratePayload {
  readonly stop_reason?: unknown
  readonly choices?: readonly { readonly finish_reason?: unknown; readonly message?: { readonly content?: unknown } }[]
  readonly content?: readonly { readonly type?: unknown; readonly text?: unknown }[]
}

export function generatorEndpoint(kind: unknown, value: unknown, legacyHttp = false): string {
  if (typeof kind === 'string' && Object.hasOwn(ENDPOINTS, kind)) return ENDPOINTS[kind]!
  if (kind !== 'compatible' || typeof value !== 'string' || value.length > DESKTOP.work.maxPathChars || !URL.canParse(value)) {
    rejectModel('url')
  }
  const url = new URL(value)
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !((local || legacyHttp) && url.protocol === 'http:'))) {
    rejectModel('secureUrl')
  }
  return url.href.replace(TRAILING_SLASH_RE, '')
}

export function generatorApi({ kind, endpoint, key }: GeneratorApiTarget, signal?: AbortSignal) {
  const anthropic = kind === 'anthropic'
  async function request(path: string, body?: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (anthropic) {
      headers['x-api-key'] = key
      headers['anthropic-version'] = '2023-06-01'
    } else if (key) {
      headers.Authorization = 'Bearer ' + key
    }
    const response = await fetch(endpoint + path, {
      signal,
      redirect: 'error',
      headers,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      rejectModel('http', { status: response.status })
    }
    if (!response.body) rejectModel('noResult')
    const chunks: Uint8Array[] = []
    let bytes = 0
    for await (const chunk of response.body) {
      if ((bytes += chunk.length) > limits.maxBytes) rejectModel('bodySize')
      chunks.push(chunk)
    }
    // Never surface a reflected credential, even in an advertised model id.
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  return {
    async models(): Promise<string[]> {
      const payload = await request('/models') as GeneratorModelsPayload | null
      const data = payload?.data
      if (!Array.isArray(data)) rejectModel('noModels')
      const ids: string[] = []
      for (const item of data as readonly ({ readonly id?: unknown } | null | undefined)[]) {
        const id = item?.id
        if (typeof id === 'string' && id.length > 0 && id.length <= limits.modelChars &&
            !BAD_MODEL_ID_RE.test(id) && !containsCredential(id, key)) {
          ids.push(id)
        }
      }
      const models = [...new Set(ids)].sort().slice(0, limits.models)
      if (!models.length) rejectModel('empty')
      return models
    },
    async generate(model: string, prompt: string, maxTokens: number = limits.maxTokens): Promise<string> {
      const data = await request(anthropic ? '/messages' : '/chat/completions', {
        model,
        messages: [{ role: 'user', content: prompt }],
        ...(anthropic && { max_tokens: maxTokens }),
      }) as GeneratorGeneratePayload | null
      const choice = data?.choices?.[0]
      if (data?.stop_reason === 'max_tokens' || choice?.finish_reason === 'length') rejectModel('truncated')
      const value = anthropic
        ? data?.content?.filter(block => block.type === 'text').map(block => typeof block.text === 'string' ? block.text : '').join('')
        : choice?.message?.content
      if (typeof value !== 'string' || !value.trim() || containsCredential(value, key)) rejectModel('noResult')
      return value
    },
  }
}
