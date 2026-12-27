import { EPISODES } from '../../../core/contracts/spec.js'
import { existsSync } from 'node:fs'
import { episodePaths, workExtractionSkill } from '../../shared/resources/episodes.js'
import { requireEpisode } from '../../../core/modules/memory/episodes.js'
import { episodeTools, workEpisodeTools, extractionPrompt, workExtractionPrompt, parseExtraction, isInvalidExtraction, quotedFact, searchEpisodes } from '../../../core/modules/memory/episode-tools.js'
import { sourceKey } from '../../shared/adapters/memory/episode-events.js'
import { episodeClient, profileIdentity } from '../../shared/storage/memory/episode-client.js'
import { streamCompletion } from '../../shared/models/agent-loop.js'
import { safeEpisodeText } from '../../shared/adapters/memory/algorithms/redact.js'

const localDate = at => new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short' }).format(new Date(at))

export async function extractEpisodes(messages, { signal, responseRetries }, complete) {
  const safe = messages.filter(({ text }) => safeEpisodeText(text))
  if (!safe.length) return []
  const work = safe.some(message => message.role)
  const prompt = work ? workExtractionPrompt(workExtractionSkill()) : extractionPrompt
  const input = JSON.stringify({ messages: safe.map(({ text, at, role }, i) => work
    ? { line: i + 1, role, sentOn: localDate(at), text }
    : { line: i + 1, date: localDate(at), text }) })
  for (let attempt = 0; ; attempt++) {
    const hint = attempt ? '\n上次结果格式或引文有误。请只输出包含 events 数组的 JSON，逐字核对原文，省略依据不足的条目。' : ''
    const raw = await complete(prompt + hint, input, signal)
    signal.throwIfAborted()
    try { return parseExtraction(raw, safe, safeEpisodeText) }
    catch (error) {
      // Only a received, invalid response can be skipped. Unavailable models keep their place.
      if (!raw || responseRetries == null || !isInvalidExtraction(error)) throw error
      if (attempt >= responseRetries) return []
    }
  }
}

export function createEpisodeMemory({ resources, enabled, getProvider, getPi }) {
  const ownerId = profileIdentity(resources.paths)
  const store = episodeClient(resources.paths, ownerId)
  function active() {
    try { return enabled() && ownerId === profileIdentity(resources.paths) }
    catch { return false }
  }
  async function complete(prompt, text, signal) {
    const timeout = AbortSignal.timeout(EPISODES.extractionTimeoutMs)
    const bounded = AbortSignal.any([timeout, signal])
    const provider = getProvider()
    if (!provider) {
      const pi = getPi()
      if (!pi) throw new Error('NO_EPISODE_MODEL')
      return (await pi.send(text, { signal: bounded, extractionPrompt: prompt })).text
    }
    const { baseUrl, model, apiKey } = provider
    const result = await streamCompletion({ baseUrl, model, apiKey, signal: bounded, tools: [],
      messages: [{ role: 'system', content: prompt }, { role: 'user', content: text }] })
    if (result.finishReason !== 'stop' || result.toolCalls.length) throw new Error('EPISODE_INCOMPLETE')
    return result.content
  }
  const extract = (messages, options) => extractEpisodes(messages, options, complete)
  return {
    ownerId, enabled: active, store, extract,
    async maintain() {
      if (active() && existsSync(episodePaths(resources, ownerId).root)) await store.snapshot()
    },
    beginTurn(event, entry, signal) {
      return createEpisodeTurn({
        text: entry.content, sourceId: sourceKey(event, entry), signal, enabled: active,
        current: () => store, previous: event.previous, markHandled: () => { entry.memoryHandled = true },
        async lookup(args) {
          const { records, generation } = await store.snapshot()
          return searchEpisodes(records, args).map(record => ({ store, generation, record: { ...record, source: 'companion' } }))
        },
      })
    },
  }
}

// Every turn gets a fresh set of visible records. The agent chooses the operation;
// the host binds the caller, the original user text and the destination store.
export function createEpisodeTurn({ text, sourceId, sourceRole, signal, enabled, current, previous, lookup, markHandled, onChange }) {
  const seen = new Map()
  const tools = sourceRole ? workEpisodeTools : episodeTools
  let skipped = false, handledPrevious
  const check = store => {
    signal.throwIfAborted()
    requireEpisode(enabled(store), 'EPISODE_DISABLED')
  }
  async function run(name, args) {
    check()
    const schema = tools.find(tool => tool.function.name === name)?.function.parameters
    requireEpisode(schema && args && typeof args === 'object' && !Array.isArray(args)
      && Object.keys(args).every(k => Object.hasOwn(schema.properties, k)), 'INVALID_ARGUMENTS')
    const role = args.sourceRole
    if (role !== undefined) requireEpisode(schema.properties.sourceRole?.enum.includes(role), 'INVALID_ARGUMENTS')
    if (name === EPISODES.searchTool) {
      const found = await lookup(args)
      check()
      for (const item of found) {
        check(item.store)
        seen.set(item.record.id, item)
      }
      return found.map(item => item.record)
    }
    if (name !== 'memory_history') requireEpisode(text, 'EPISODE_QUOTE')
    if (name === 'memory_skip') {
      if (role === 'assistant') requireEpisode(args.quote, 'EPISODE_QUOTE', 'quote')
      if (args.quote !== undefined && args.quote !== '') {
        const prior = previous?.(args.quote, role)
        requireEpisode(typeof args.quote === 'string' && args.quote.trim() && args.quote.length <= EPISODES.maxQuote
          && prior?.text.includes(args.quote), 'EPISODE_QUOTE', 'quote')
        prior.markHandled()
        // With no explicit speaker, an echoed exclusion applies to both copies.
        if (!role && prior.sourceRole === 'assistant') {
          const echo = previous(args.quote, 'user')
          if (echo?.text === prior.text) echo.markHandled()
        }
      }
      skipped = true
      markHandled()
      return { ok: true, skipped: true }
    }
    const { id, revision } = args
    const target = seen.get(id)
    if (name !== 'memory_write') requireEpisode(target && target.record.revision === revision, 'SEARCH_FIRST')
    if (target) check(target.store)
    if (name === 'memory_history') {
      const history = await target.store.audit(id, revision)
      check(target.store)
      return history
    }
    requireEpisode(!skipped, 'EPISODE_EXCLUDED')
    const store = target?.store ?? current()
    const generation = target?.generation ?? (await store.snapshot()).generation
    check(store)
    let result, priorInput, savedId = id
    if (name === 'memory_write' || name === 'memory_update') {
      if (typeof args.body === 'string' && (role === 'assistant' || !text.includes(args.body))) {
        priorInput = handledPrevious?.text.includes(args.body) && (!role || handledPrevious.sourceRole === role)
          ? handledPrevious : previous?.(args.body, role)
        if (role === 'assistant') requireEpisode(priorInput, 'EPISODE_QUOTE', 'body')
      }
      const source = priorInput?.text ?? text
      const input = quotedFact(args, source, target?.record)
      if (sourceRole) input.sourceRole = priorInput?.sourceRole ?? sourceRole
      requireEpisode(safeEpisodeText(source) && safeEpisodeText(input.action), 'EPISODE_EXCLUDED')
      const basis = sourceKey({ sessionId: sourceId, epoch: id }, { id: input.body })
      if (name === 'memory_write') {
        result = await store.form(generation, null, [{ ...input, sourceId: basis }], undefined, signal)
        savedId = result.value[0]
        requireEpisode(savedId, 'ALREADY_WRITTEN')
      } else result = await store.change(generation, id, revision, { type: 'correct', input, basis }, signal)
    } else {
      const { quote } = args
      requireEpisode(typeof quote === 'string' && quote.trim() && quote.length <= EPISODES.maxQuote && text.includes(quote), 'EPISODE_QUOTE')
      const type = name === 'memory_forget' ? 'forget' : args.operation
      if (name === 'memory_link') {
        requireEpisode(schema.properties.operation.enum.includes(type), 'INVALID_OPERATION')
        requireEpisode(safeEpisodeText(text), 'EPISODE_EXCLUDED')
      }
      const change = { type, quote, basis: sourceId }
      if (type === 'confirm') {
        const prior = seen.get(args.priorId)
        requireEpisode(prior && prior.store === store && prior.generation === generation, 'SEARCH_RELATED_RECORD')
        change.prior = prior.record.id
        change.priorRevision = prior.record.revision
      }
      result = await store.change(generation, id, revision, change, signal)
    }
    check(store)
    // One user message can contain multiple facts saved by separate tool calls.
    if (priorInput && priorInput !== handledPrevious) {
      priorInput.markHandled()
      handledPrevious = priorInput
    }
    markHandled()
    onChange?.(store, result)
    for (const [key, item] of seen) {
      if (item.store !== store) continue
      if (result.records.some(doc => doc.id === key && doc.revision === item.record.revision)) item.generation = result.generation
      else seen.delete(key)
    }
    const saved = result.records.find(doc => doc.id === savedId)
    if (saved) seen.set(savedId, { record: saved, generation: result.generation, store })
    return { ok: true, id: savedId, revision: saved?.revision }
  }
  return async (name, args) => {
    try { return await run(name, args) }
    catch (error) {
      signal.throwIfAborted()
      const code = /^[A-Z_]+$/.test(error.code) ? error.code : 'EPISODE_UNAVAILABLE'
      const field = code === 'EPISODE_QUOTE' && error.field
      const hint = field && tools.find(tool => tool.function.name === name)?.function.parameters.properties[field]?.description
      return { ok: false, error: code, ...(hint && { field, hint }) }
    }
  }
}
