import { EPISODES } from '../../../core/contracts/spec.js'
import { existsSync } from 'node:fs'
import { companionExtractionSkill, episodePaths, workExtractionSkill } from '../../shared/resources/episodes.js'
import { isEpisodeId, requireEpisode } from '../../../core/modules/memory/episodes.js'
import { emptyResident } from '../../../core/modules/memory/resident.js'
import { formatResidentMemory, residentSearchRecords } from '../../../core/modules/memory/algorithms/resident-format.js'
import { collectWorkTopics, normalizeWorkTopics } from '../../../core/modules/memory/algorithms/work-topics.js'
import {
  companionExtractionPrompt, episodeTools, workEpisodeTools, extractionPrompt, workExtractionPrompt,
  parseExtractionBatch, isInvalidExtraction, quotedFact, searchEpisodes,
} from '../../../core/modules/memory/episode-tools.js'
import { sourceKey } from '../../shared/adapters/memory/episode-events.js'
import { episodeClient, profileIdentity } from '../../shared/storage/memory/episode-client.js'
import { createResidentStore } from '../../shared/storage/memory/resident.js'
import { streamCompletion } from '../../shared/models/agent-loop.js'
import { safeEpisodeText } from '../../shared/adapters/memory/algorithms/redact.js'

const localDate = at => new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short' }).format(new Date(at))

function promptResidentView(doc) {
  if (!doc) return undefined
  const topicField = item => (Array.isArray(item.workTopics) ? { workTopics: [...item.workTopics] } : {})
  return {
    preferences: (doc.preferences ?? []).map(item => ({ id: item.id, revision: item.revision, scope: item.scope, rule: item.rule, ...topicField(item) })),
    pitfalls: (doc.pitfalls ?? []).map(item => ({ id: item.id, revision: item.revision, scenario: item.scenario, mistake: item.mistake, fix: item.fix, ...topicField(item) })),
    workflows: (doc.workflows ?? []).map(item => ({ id: item.id, revision: item.revision, trigger: item.trigger, steps: item.steps, ...topicField(item) })),
  }
}

export async function extractZonedMemory(messages, { signal, responseRetries, resident, useCompanionSkill = false }, complete) {
  const safe = messages.filter(({ text }) => safeEpisodeText(text))
  if (!safe.length) return { resident: [], classifications: [], events: [] }
  const work = safe.some(message => message.role)
  const prompt = work
    ? workExtractionPrompt(workExtractionSkill())
    : useCompanionSkill
      ? companionExtractionPrompt(companionExtractionSkill())
      : extractionPrompt
  const payload = {
    ...(resident !== undefined && {
      resident: promptResidentView(resident),
      ...(work && { workTopics: collectWorkTopics(resident) }),
    }),
    messages: safe.map(({ text, at, role }, i) => work
      ? { line: i + 1, role, sentOn: localDate(at), text }
      : { line: i + 1, date: localDate(at), text }),
  }
  const input = JSON.stringify(payload)
  for (let attempt = 0; ; attempt++) {
    const hint = attempt ? '\n上次结果格式或引文有误。请只输出合法 JSON（含 resident、classifications 或 events 数组），逐字核对原文，省略依据不足的条目。' : ''
    const raw = await complete(prompt + hint, input, signal)
    signal.throwIfAborted()
    try { return parseExtractionBatch(raw, safe, safeEpisodeText, work ? resident : undefined) }
    catch (error) {
      // Only a received, invalid response can be skipped. Unavailable models keep their place.
      if (!raw || responseRetries == null || !isInvalidExtraction(error)) throw error
      if (attempt >= responseRetries) return { resident: [], classifications: [], events: [] }
    }
  }
}

export async function extractEpisodes(messages, options, complete) {
  const result = await extractZonedMemory(messages, options, complete)
  return result.events
}

export function createEpisodeMemory({ resources, enabled, getProvider, getPi }) {
  const ownerId = profileIdentity(resources.paths)
  const store = episodeClient(resources.paths, ownerId)
  const residentStore = createResidentStore(resources, ownerId, active)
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
  async function extract(messages, options) {
    const currentResident = active() ? residentStore.read() : emptyResident()
    const batch = await extractZonedMemory(messages, { ...options, resident: currentResident, useCompanionSkill: true }, complete)
    if (batch.resident.length && active()) residentStore.apply(batch.resident)
    return batch.events
  }
  return {
    ownerId, enabled: active, store, residentStore, extract,
    residentSummary() {
      if (!active()) return formatResidentMemory(null, EPISODES.maxResidentChars)
      return formatResidentMemory(residentStore.read(), EPISODES.maxResidentChars)
    },
    async maintain() {
      if (active() && existsSync(episodePaths(resources, ownerId).root)) await store.snapshot()
    },
    beginTurn(event, entry, signal) {
      return createEpisodeTurn({
        text: entry.content, sourceId: sourceKey(event, entry), signal, enabled: active,
        current: () => store, residentStore, previous: event.previous, markHandled: () => { entry.memoryHandled = true },
        async lookup(args) {
          const { records, generation } = await store.snapshot()
          const residentRecords = residentSearchRecords(residentStore.read(), { source: 'companion' })
          const combined = [
            ...residentRecords.map(record => ({ ...record, __resident: true })),
            ...records.map(record => ({ ...record, source: 'companion' })),
          ]
          return searchEpisodes(combined, args).map(({ __resident, ...record }) =>
            __resident ? { resident: true, record } : { store, generation, record })
        },
      })
    },
  }
}

function splitWorkflowSteps(content) {
  return String(content ?? '')
    .split(/\r?\n|[；;]|(?:\s*→\s*)/)
    .map(step => step.replace(/^\s*\d+[.)、．]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, EPISODES.maxResidentSteps)
}

// Every turn gets a fresh set of visible records. The agent chooses the operation;
// the host binds the caller, the original user text and the destination store.
export function createEpisodeTurn({
  text, sourceId, sourceRole, signal, enabled, current, residentStore,
  previous, lookup, markHandled, onChange, onResidentChange,
}) {
  const seen = new Map()
  const tools = sourceRole ? workEpisodeTools : episodeTools
  let skipped = false, handledPrevious
  const check = store => {
    signal.throwIfAborted()
    requireEpisode(enabled(store), 'EPISODE_DISABLED')
  }
  function resolveQuotation(quoteText, role, allowCurrent = true) {
    requireEpisode(quoteText && safeEpisodeText(quoteText), 'EPISODE_QUOTE')
    let matchedCurrent = false
    if (allowCurrent && text && (!role || role === sourceRole)) {
      requireEpisode(safeEpisodeText(text), 'EPISODE_EXCLUDED')
      matchedCurrent = text.includes(quoteText)
    }
    if (matchedCurrent) return { speaker: sourceRole, usedPrevious: null }
    const prior = handledPrevious ?? previous?.(quoteText, role)
    requireEpisode(prior && !skipped && (!role || (prior.sourceRole ?? 'user') === role), 'EPISODE_QUOTE')
    requireEpisode(safeEpisodeText(prior.text), 'EPISODE_EXCLUDED')
    requireEpisode(prior.text.includes(quoteText), 'EPISODE_QUOTE')
    return { speaker: prior.sourceRole ?? 'user', usedPrevious: prior }
  }
  async function run(name, args) {
    check()
    const schema = tools.find(tool => tool.function.name === name)?.function.parameters
    requireEpisode(schema && args && typeof args === 'object' && !Array.isArray(args)
      && Object.keys(args).every(k => Object.hasOwn(schema.properties, k)), 'INVALID_ARGUMENTS')
    const role = args.sourceRole
    requireEpisode(role === undefined || (sourceRole && ['user', 'assistant'].includes(role)), 'INVALID_ARGUMENTS')
    if (name === 'resident_list') {
      requireEpisode(['all', ...EPISODES.residentZones].includes(args.zone), 'INVALID_ARGUMENTS')
      const doc = residentStore ? residentStore.read() : emptyResident()
      const stripHistory = ({ history, ...rest }) => rest
      const workTopics = collectWorkTopics(doc)
      if (args.zone === 'all') {
        return {
          ok: true, revision: doc.revision, workTopics,
          preferences: doc.preferences.map(stripHistory),
          pitfalls: doc.pitfalls.map(stripHistory),
          workflows: doc.workflows.map(stripHistory),
        }
      }
      return { ok: true, revision: doc.revision, workTopics, zone: args.zone, items: (doc[args.zone] ?? []).map(stripHistory) }
    }
    if (name === 'resident_upsert' || name === 'resident_remove') {
      requireEpisode(!skipped, 'EPISODE_EXCLUDED')
      requireEpisode(text && typeof args.quote === 'string' && args.quote.length <= EPISODES.maxQuote, 'EPISODE_QUOTE')
    }
    if (name === 'resident_upsert') {
      requireEpisode(residentStore, 'EPISODE_UNAVAILABLE')
      requireEpisode(EPISODES.residentZones.includes(args.zone), 'INVALID_ARGUMENTS')
      const key = typeof args.key === 'string' ? args.key.trim() : ''
      const content = typeof args.content === 'string' ? args.content.trim() : ''
      const mistake = typeof args.mistake === 'string' ? args.mistake.trim() : ''
      const targetId = typeof args.id === 'string' ? args.id.trim() : ''
      const fromId = args.fromId === undefined ? '' : typeof args.fromId === 'string' ? args.fromId.trim() : null
      requireEpisode(key && content && (!targetId || isEpisodeId(targetId)) && fromId !== null && (!fromId || isEpisodeId(fromId)), 'INVALID_ARGUMENTS')
      const workTopics = normalizeWorkTopics(args.workTopics, {
        maxItems: EPISODES.maxWorkTopics, maxChars: EPISODES.maxWorkTopicChars, strict: false, code: 'INVALID_ARGUMENTS',
      })
      requireEpisode([key, content, mistake, ...(workTopics ?? [])].every(v => !v || safeEpisodeText(v)), 'EPISODE_EXCLUDED')
      const rawQuote = args.quote.trim()
      const { speaker, usedPrevious } = resolveQuotation(rawQuote, role)
      if (args.zone === 'preferences' && sourceRole) requireEpisode(speaker === 'user', 'EPISODE_QUOTE')
      const evidence = [{ ...(sourceId && !usedPrevious && { sourceId }), ...(speaker && { role: speaker }), quote: rawQuote.replace(/\r\n?/g, '\n') }]
      const extra = { ...(workTopics !== undefined && { workTopics }), ...(fromId && { fromId }) }
      let change
      if (args.zone === 'preferences') {
        change = { op: targetId ? 'update' : 'add', zone: 'preferences', ...(targetId && { id: targetId }), scope: key, rule: content, ...extra, evidence }
      } else if (args.zone === 'pitfalls') {
        requireEpisode(mistake, 'INVALID_ARGUMENTS')
        change = { op: targetId ? 'update' : 'add', zone: 'pitfalls', ...(targetId && { id: targetId }), scenario: key, mistake, fix: content, ...extra, evidence }
      } else {
        const steps = splitWorkflowSteps(content)
        requireEpisode(steps.length >= 1, 'INVALID_ARGUMENTS')
        change = { op: targetId ? 'update' : 'add', zone: 'workflows', ...(targetId && { id: targetId }), trigger: key, steps, ...extra, evidence }
      }
      const result = residentStore.apply([change])
      if (usedPrevious) { handledPrevious = usedPrevious; usedPrevious.markHandled() }
      markHandled()
      onResidentChange?.(result.doc)
      return { ok: true, revision: result.doc.revision, zone: args.zone }
    }
    if (name === 'resident_remove') {
      requireEpisode(residentStore, 'EPISODE_UNAVAILABLE')
      requireEpisode(EPISODES.residentZones.includes(args.zone) && isEpisodeId(args.id), 'INVALID_ARGUMENTS')
      requireEpisode(!role || role === 'user', 'EPISODE_QUOTE')
      requireEpisode(text && safeEpisodeText(text), 'EPISODE_EXCLUDED')
      const rawQuote = args.quote.trim()
      requireEpisode(rawQuote && text.includes(rawQuote), 'EPISODE_QUOTE')
      const result = residentStore.apply([{
        op: 'remove', zone: args.zone, id: args.id,
        evidence: [{ ...(sourceId && { sourceId }), ...(sourceRole && { role: 'user' }), quote: rawQuote.replace(/\r\n?/g, '\n') }],
      }])
      markHandled()
      onResidentChange?.(result.doc)
      return { ok: true, revision: result.doc.revision, zone: args.zone }
    }
    if (name === EPISODES.searchTool) {
      const found = await lookup(args)
      check()
      for (const item of found) {
        if (item.resident) continue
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
      const workTopics = normalizeWorkTopics(args.workTopics, {
        maxItems: EPISODES.maxWorkTopics, maxChars: EPISODES.maxWorkTopicChars, strict: false, code: 'INVALID_ARGUMENTS',
      })
      if (workTopics !== undefined) {
        requireEpisode(workTopics.every(safeEpisodeText), 'EPISODE_EXCLUDED')
        input.workTopics = workTopics
      }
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
    onChange?.(store, result)
    check(store)
    // One user message can contain multiple facts saved by separate tool calls.
    if (priorInput && priorInput !== handledPrevious) {
      priorInput.markHandled()
      handledPrevious = priorInput
    }
    markHandled()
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
