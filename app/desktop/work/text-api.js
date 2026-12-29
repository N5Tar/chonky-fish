import { rejectModel } from '../providers/errors.js'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { containsCredential } from '../providers/algorithms/credential-filter.js'

const limits = DESKTOP.work.textGeneration

export function generatorEndpoint(kind, value, legacyHttp = false) {
  if (Object.hasOwn(limits.endpoints, kind)) return limits.endpoints[kind]
  if (kind !== 'compatible' || typeof value !== 'string' || value.length > DESKTOP.work.maxPathChars || !URL.canParse(value)) {
    rejectModel('url')
  }
  const url = new URL(value)
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !((local || legacyHttp) && url.protocol === 'http:'))) {
    rejectModel('secureUrl')
  }
  return url.href.replace(/\/+$/, '')
}

export function generatorApi({ kind, endpoint, key }, signal) {
  const anthropic = kind === 'anthropic'
  async function request(path, body) {
    const headers = { 'Content-Type': 'application/json' }
    if (anthropic) Object.assign(headers, { 'x-api-key': key, 'anthropic-version': '2023-06-01' })
    else if (key) headers.Authorization = 'Bearer ' + key
    const response = await fetch(endpoint + path, { signal, redirect: 'error', headers,
      ...(body && { method: 'POST', body: JSON.stringify(body) }) })
    if (!response.ok) {
      await response.body?.cancel()
      rejectModel('http', { status: response.status })
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      if ((bytes += chunk.length) > limits.maxBytes) rejectModel('bodySize')
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    // Never surface a reflected credential, even in an advertised model id.
    return JSON.parse(text)
  }
  return {
    async models() {
      const data = (await request('/models')).data
      if (!Array.isArray(data)) rejectModel('noModels')
      const ids = data.map(item => item?.id).filter(id => typeof id === 'string' && id.length > 0 &&
        id.length <= limits.modelChars && !/[\s\x00-\x1f\x7f]/.test(id) && !containsCredential(id, key))
      const models = [...new Set(ids)].sort().slice(0, limits.models)
      if (!models.length) rejectModel('empty')
      return models
    },
    async generate(model, prompt, maxTokens = limits.maxTokens) {
      const data = await request(anthropic ? '/messages' : '/chat/completions', {
        model, messages: [{ role: 'user', content: prompt }], ...(anthropic && { max_tokens: maxTokens }),
      })
      const choice = data.choices?.[0]
      if (data.stop_reason === 'max_tokens' || choice?.finish_reason === 'length') rejectModel('truncated')
      const value = anthropic ? data.content?.filter(block => block.type === 'text').map(block => block.text).join('') :
        choice?.message?.content
      if (typeof value !== 'string' || !value.trim() || containsCredential(value, key)) rejectModel('noResult')
      return value
    },
  }
}
