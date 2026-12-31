import { EPISODES } from '../../../core/contracts/spec.ts'
import { existsSync } from 'node:fs'
import { companionExtractionSkill, episodePaths, workExtractionSkill } from '../../shared/resources/episodes.ts'
import { isEpisodeId, requireEpisode } from '../../../core/modules/memory/episodes.ts'
import { emptyResident } from '../../../core/modules/memory/resident.ts'
import { formatResidentMemory, residentSearchRecords } from '../../../core/modules/memory/algorithms/resident-format.ts'
import { collectWorkTopics, normalizeWorkTopics } from '../../../core/modules/memory/algorithms/work-topics.ts'
import {
  companionExtractionPrompt, episodeTools, workEpisodeTools, extractionPrompt, workExtractionPrompt,
  parseExtractionBatch, isInvalidExtraction, quotedFact, searchEpisodes,
} from '../../../core/modules/memory/episode-tools.ts'
import type {
  EpisodeEvidence,
  EpisodeKind,
  EpisodeSourceRole,
  ExtractedFact,
  ExtractionBatch,
  ExtractionMessage,
  MemoryZone,
  ResidentChange,
  ResidentDocument,
  ResidentFormatResult,
  ResidentSearchRecord,
  ResidentZone,
} from '../../../core/modules/memory/types.ts'
import { sourceKey } from '../../shared/adapters/memory/episode-events.ts'
import type { EpisodeEventRef } from '../../shared/adapters/memory/episode-events.ts'
import { episodeClient, profileIdentity } from '../../shared/storage/memory/episode-client.ts'
import type { EpisodeClient } from '../../shared/storage/memory/episode-client.ts'
import type { EpisodeStoreChange, EpisodeStoreResult } from '../../shared/storage/memory/episodes.ts'
import { createResidentStore } from '../../shared/storage/memory/resident.ts'
import type { ResidentStore } from '../../shared/storage/memory/resident.ts'
import { streamCompletion } from '../../shared/models/agent-loop.ts'
import { safeEpisodeText } from '../../shared/adapters/memory/algorithms/redact.ts'

export interface ExtractionInputMessage extends ExtractionMessage {
  readonly at?: string | number
}

export type ExtractionComplete = (prompt: string, input: string, signal: AbortSignal) => string | Promise<string>

export interface ExtractZonedMemoryOptions {
  readonly signal: AbortSignal
  readonly responseRetries?: number
  readonly resident?: ResidentDocument
  readonly useCompanionSkill?: boolean
}

export interface PreviousMessageMatch {
  readonly text: string
  readonly sourceRole?: EpisodeSourceRole
  markHandled(): void
}

export interface EpisodeTurnStore {
  readonly ownerId?: string
  snapshot(): { readonly generation: string; readonly through?: string | null; readonly records?: readonly EpisodeEvidence[] } | Promise<{ readonly generation: string; readonly through?: string | null; readonly records?: readonly EpisodeEvidence[] }>
  audit(id: string, revision?: number): unknown | Promise<unknown>
  form(
    generation: string,
    through: string | null,
    inputs: readonly ExtractedFact[],
    expectedThrough?: string | null,
    signal?: AbortSignal,
  ): EpisodeStoreResult<string[]> | Promise<EpisodeStoreResult<string[]>>
  change(
    generation: string,
    id: string,
    revision: number,
    change: EpisodeStoreChange,
    signal?: AbortSignal,
  ): EpisodeStoreResult<void> | Promise<EpisodeStoreResult<void>>
}

export type EpisodeLookupRecord = (EpisodeEvidence | ResidentSearchRecord) & {
  readonly zone?: MemoryZone
  readonly source?: string
  readonly sourceRole?: EpisodeSourceRole
  readonly confirmation?: string
  readonly kind?: EpisodeKind
}

export interface EpisodeLookupEntry {
  readonly record: EpisodeLookupRecord
  readonly resident?: boolean
  readonly generation?: string
  readonly store?: EpisodeTurnStore
}

export interface CreateEpisodeTurnOptions {
  readonly text: string
  readonly sourceId?: string
  readonly sourceRole?: EpisodeSourceRole
  readonly signal: AbortSignal
  readonly enabled: (store?: EpisodeTurnStore) => boolean
  readonly current?: () => EpisodeTurnStore
  readonly residentStore?: ResidentStore
  readonly previous?: (quote: string, role?: EpisodeSourceRole) => PreviousMessageMatch | undefined
  readonly lookup?: (args: Record<string, unknown>) => readonly EpisodeLookupEntry[] | Promise<readonly EpisodeLookupEntry[]>
  readonly markHandled: () => void
  readonly onChange?: (store: EpisodeTurnStore, result: EpisodeStoreResult<unknown>) => void
  readonly onResidentChange?: (doc: ResidentDocument) => void
}

export type EpisodeTurnExecutor = (name: string, args: Record<string, unknown>) => Promise<unknown>

export interface EpisodeProviderConfig {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey?: string
}

export interface CreateEpisodeMemoryOptions {
  readonly resources: { readonly paths: { readonly home: string; readonly personalProfile: string } }
  readonly enabled: () => boolean
  readonly getProvider: () => EpisodeProviderConfig | null | undefined
  readonly getPi: () => { send(text: string, options: { readonly signal: AbortSignal; readonly extractionPrompt: string }): Promise<{ readonly text: string }> } | null | undefined
}

export interface EpisodeMemoryService {
  readonly ownerId: string
  enabled(): boolean
  readonly store: EpisodeClient
  readonly residentStore: ResidentStore
  extract(messages: readonly ExtractionInputMessage[], options: { readonly signal: AbortSignal }): Promise<ExtractedFact[]>
  residentSummary(): ResidentFormatResult
  maintain(): Promise<void>
  beginTurn(
    event: EpisodeEventRef & { readonly previous?: CreateEpisodeTurnOptions['previous'] },
    entry: { readonly id: unknown; readonly content: string; memoryHandled?: boolean },
    signal: AbortSignal,
  ): EpisodeTurnExecutor
}

const localDate = (at: string | number | undefined): string =>
  new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short' }).format(at === undefined ? new Date(NaN) : new Date(at))
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const isResidentZone = (zone: unknown): zone is ResidentZone =>
  typeof zone === 'string' && (EPISODES.residentZones as readonly string[]).includes(zone)
const isSourceRole = (role: unknown): role is EpisodeSourceRole => role === 'user' || role === 'assistant'
const isRelationOp = (op: unknown): op is 'confirm' | 'dispute' | 'withdraw' | 'undo' =>
  op === 'confirm' || op === 'dispute' || op === 'withdraw' || op === 'undo'

function promptResidentView(doc: ResidentDocument | undefined) {
  if (!doc) return undefined
  const topicField = (item: { readonly workTopics?: readonly string[] }) =>
    Array.isArray(item.workTopics) ? { workTopics: [...item.workTopics] } : {}
  return {
    preferences: (doc.preferences ?? []).map(item => ({ id: item.id, revision: item.revision, scope: item.scope, rule: item.rule, ...topicField(item) })),
    pitfalls: (doc.pitfalls ?? []).map(item => ({ id: item.id, revision: item.revision, scenario: item.scenario, mistake: item.mistake, fix: item.fix, ...topicField(item) })),
    workflows: (doc.workflows ?? []).map(item => ({ id: item.id, revision: item.revision, trigger: item.trigger, steps: item.steps, ...topicField(item) })),
  }
}

export async function extractZonedMemory(
  messages: readonly ExtractionInputMessage[],
  { signal, responseRetries, resident, useCompanionSkill = false }: ExtractZonedMemoryOptions,
  complete: ExtractionComplete,
): Promise<ExtractionBatch> {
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

export async function extractEpisodes(
  messages: readonly ExtractionInputMessage[],
  options: ExtractZonedMemoryOptions,
  complete: ExtractionComplete,
): Promise<ExtractedFact[]> {
  const result = await extractZonedMemory(messages, options, complete)
  return result.events
}

export function createEpisodeMemory({ resources, enabled, getProvider, getPi }: CreateEpisodeMemoryOptions): EpisodeMemoryService {
  const ownerId = profileIdentity(resources.paths)
  const store = episodeClient(resources.paths, ownerId)
  const residentStore = createResidentStore(resources, ownerId, active)
  function active(): boolean {
    try { return enabled() && ownerId === profileIdentity(resources.paths) }
    catch { return false }
  }
  async function complete(prompt: string, text: string, signal: AbortSignal): Promise<string> {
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
      onDelta: undefined, onToolCallStart: undefined,
      messages: [{ role: 'system', content: prompt }, { role: 'user', content: text }] })
    if (result.finishReason !== 'stop' || result.toolCalls.length) throw new Error('EPISODE_INCOMPLETE')
    return result.content
  }
  async function extract(messages: readonly ExtractionInputMessage[], options: { readonly signal: AbortSignal }): Promise<ExtractedFact[]> {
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
          const combined: Array<EpisodeLookupRecord & { readonly source: string; readonly __resident?: true }> = [
            ...residentRecords.map(record => ({ ...record, source: 'companion', __resident: true as const })),
            ...records.map(record => ({ ...record, source: 'companion' })),
          ]
          return searchEpisodes(combined, args).map(({ __resident, ...record }) =>
            __resident ? { resident: true, record } : { store, generation, record })
        },
      })
    },
  }
}

function splitWorkflowSteps(content: unknown): string[] {
  return String(content ?? '')
    .split(/\r?\n|[；;]|(?:\s*→\s*)/)
    .map(step => step.replace(/^\s*\d+[.)、．]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, EPISODES.maxResidentSteps)
}

function stripHistory<T extends { history?: unknown }>(item: T): Omit<T, 'history'> {
  const { history: _history, ...rest } = item
  return rest
}

// Every turn gets a fresh set of visible records. The agent chooses the operation;
// the host binds the caller, the original user text and the destination store.
export function createEpisodeTurn({
  text, sourceId, sourceRole, signal, enabled, current, residentStore,
  previous, lookup, markHandled, onChange, onResidentChange,
}: CreateEpisodeTurnOptions): EpisodeTurnExecutor {
  const seen = new Map<string, EpisodeLookupEntry>()
  const tools = sourceRole ? workEpisodeTools : episodeTools
  let skipped = false
  let handledPrevious: PreviousMessageMatch | undefined
  const check = (store?: EpisodeTurnStore): void => {
    signal.throwIfAborted()
    requireEpisode(enabled(store), 'EPISODE_DISABLED')
  }
  function resolveQuotation(quoteText: string, role: EpisodeSourceRole | undefined, allowCurrent = true) {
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
  async function run(name: string, args: Record<string, unknown>): Promise<unknown> {
    check()
    const schema = tools.find(tool => tool.function.name === name)?.function.parameters
    requireEpisode(schema && isRecord(args)
      && Object.keys(args).every(k => Object.hasOwn(schema.properties, k)), 'INVALID_ARGUMENTS')
    const rawRole = args.sourceRole
    requireEpisode(rawRole === undefined || (sourceRole && isSourceRole(rawRole)), 'INVALID_ARGUMENTS')
    const role: EpisodeSourceRole | undefined = isSourceRole(rawRole) ? rawRole : undefined
    if (name === 'resident_list') {
      const zone = args.zone
      requireEpisode(zone === 'all' || isResidentZone(zone), 'INVALID_ARGUMENTS')
      const doc = residentStore ? residentStore.read() : emptyResident()
      const workTopics = collectWorkTopics(doc)
      if (zone === 'all') {
        return {
          ok: true, revision: doc.revision, workTopics,
          preferences: doc.preferences.map(stripHistory),
          pitfalls: doc.pitfalls.map(stripHistory),
          workflows: doc.workflows.map(stripHistory),
        }
      }
      return { ok: true, revision: doc.revision, workTopics, zone, items: doc[zone].map(stripHistory) }
    }
    if (name === 'resident_upsert' || name === 'resident_remove') {
      requireEpisode(!skipped, 'EPISODE_EXCLUDED')
      requireEpisode(text && typeof args.quote === 'string' && args.quote.length <= EPISODES.maxQuote, 'EPISODE_QUOTE')
    }
    if (name === 'resident_upsert') {
      requireEpisode(residentStore, 'EPISODE_UNAVAILABLE')
      requireEpisode(isResidentZone(args.zone), 'INVALID_ARGUMENTS')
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
      const rawQuote = (args.quote as string).trim()
      const { speaker, usedPrevious } = resolveQuotation(rawQuote, role)
      if (args.zone === 'preferences' && sourceRole) requireEpisode(speaker === 'user', 'EPISODE_QUOTE')
      const evidence = [{ ...(sourceId && !usedPrevious && { sourceId }), ...(speaker && { role: speaker }), quote: rawQuote.replace(/\r\n?/g, '\n') }]
      const extra = { ...(workTopics !== undefined && { workTopics }), ...(fromId && { fromId }) }
      let change: ResidentChange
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
      requireEpisode(isResidentZone(args.zone) && isEpisodeId(args.id), 'INVALID_ARGUMENTS')
      requireEpisode(!role || role === 'user', 'EPISODE_QUOTE')
      requireEpisode(text && safeEpisodeText(text), 'EPISODE_EXCLUDED')
      const rawQuote = (args.quote as string).trim()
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
      requireEpisode(lookup, 'EPISODE_UNAVAILABLE')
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
        requireEpisode(typeof args.quote === 'string' && args.quote.trim() && args.quote.length <= EPISODES.maxQuote, 'EPISODE_QUOTE', 'quote')
        const prior = previous?.(args.quote, role)
        requireEpisode(prior && prior.text.includes(args.quote), 'EPISODE_QUOTE', 'quote')
        prior.markHandled()
        // With no explicit speaker, an echoed exclusion applies to both copies.
        if (!role && prior.sourceRole === 'assistant') {
          const echo = previous?.(args.quote, 'user')
          if (echo?.text === prior.text) echo.markHandled()
        }
      }
      skipped = true
      markHandled()
      return { ok: true, skipped: true }
    }
    const id = args.id
    const revision = args.revision
    const target = typeof id === 'string' ? seen.get(id) : undefined
    if (name !== 'memory_write') requireEpisode(target && typeof id === 'string' && typeof revision === 'number' && target.record.revision === revision, 'SEARCH_FIRST')
    if (target) check(target.store)
    if (name === 'memory_history') {
      requireEpisode(target?.store && typeof id === 'string' && typeof revision === 'number', 'SEARCH_FIRST')
      const history = await target.store.audit(id, revision)
      check(target.store)
      return history
    }
    requireEpisode(!skipped, 'EPISODE_EXCLUDED')
    const store = target?.store ?? current?.()
    requireEpisode(store, 'EPISODE_UNAVAILABLE')
    const generation = target?.generation ?? (await store.snapshot()).generation
    check(store)
    let result: EpisodeStoreResult<unknown>
    let priorInput: PreviousMessageMatch | undefined
    let savedId = typeof id === 'string' ? id : undefined
    if (name === 'memory_write' || name === 'memory_update') {
      if (typeof args.body === 'string' && (role === 'assistant' || !text.includes(args.body))) {
        priorInput = handledPrevious?.text.includes(args.body) && (!role || handledPrevious.sourceRole === role)
          ? handledPrevious : previous?.(args.body, role)
        if (role === 'assistant') requireEpisode(priorInput, 'EPISODE_QUOTE', 'body')
      }
      const source = priorInput?.text ?? text
      const targetRecord = target?.record
      requireEpisode(typeof args.action === 'string', 'INVALID_EPISODE')
      requireEpisode(args.date === undefined || args.date === null || typeof args.date === 'string', 'INVALID_EPISODE')
      const quoted = quotedFact(
        { topic: args.topic, body: args.body, place: args.place, person: args.person, date: args.date, action: args.action },
        source,
        targetRecord ? { topic: targetRecord.topic, place: targetRecord.place, person: targetRecord.person } : undefined,
      )
      const input: ExtractedFact = { ...quoted, sourceId: '' }
      const workTopics = normalizeWorkTopics(args.workTopics, {
        maxItems: EPISODES.maxWorkTopics, maxChars: EPISODES.maxWorkTopicChars, strict: false, code: 'INVALID_ARGUMENTS',
      })
      if (workTopics !== undefined) {
        requireEpisode(workTopics.every(safeEpisodeText), 'EPISODE_EXCLUDED')
        input.workTopics = workTopics
      }
      if (sourceRole) input.sourceRole = priorInput?.sourceRole ?? sourceRole
      requireEpisode(safeEpisodeText(source) && safeEpisodeText(input.action), 'EPISODE_EXCLUDED')
      const basis = sourceKey({ sessionId: sourceId ?? '', epoch: savedId }, { id: input.body })
      if (name === 'memory_write') {
        const written = await store.form(generation, null, [{ ...input, sourceId: basis }], undefined, signal)
        result = written
        savedId = written.value[0]
        requireEpisode(savedId, 'ALREADY_WRITTEN')
      } else {
        requireEpisode(typeof id === 'string' && typeof revision === 'number', 'SEARCH_FIRST')
        result = await store.change(generation, id, revision, { type: 'correct', input, basis }, signal)
      }
    } else {
      const quote = args.quote
      requireEpisode(typeof quote === 'string' && quote.trim() && quote.length <= EPISODES.maxQuote && text.includes(quote), 'EPISODE_QUOTE')
      const type = name === 'memory_forget' ? 'forget' : args.operation
      if (name === 'memory_link') {
        requireEpisode(isRelationOp(type), 'INVALID_OPERATION')
        requireEpisode(safeEpisodeText(text), 'EPISODE_EXCLUDED')
      }
      requireEpisode(typeof id === 'string' && typeof revision === 'number', 'SEARCH_FIRST')
      let change: EpisodeStoreChange
      if (type === 'forget') {
        change = { type: 'forget' }
      } else if (type === 'confirm') {
        const prior = typeof args.priorId === 'string' ? seen.get(args.priorId) : undefined
        requireEpisode(prior && prior.store === store && prior.generation === generation, 'SEARCH_RELATED_RECORD')
        change = { type: 'confirm', quote, basis: sourceId ?? '', prior: prior.record.id, priorRevision: prior.record.revision }
      } else if (type === 'dispute') {
        change = { type: 'dispute', quote, basis: sourceId ?? '' }
      } else if (type === 'withdraw') {
        change = { type: 'withdraw', basis: sourceId ?? '' }
      } else if (type === 'undo') {
        change = { type: 'undo' }
      } else {
        requireEpisode(false, 'INVALID_OPERATION')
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
    const records = result.records ?? []
    for (const [key, item] of seen) {
      if (item.store !== store) continue
      if (records.some(doc => doc.id === key && doc.revision === item.record.revision)) {
        seen.set(key, { ...item, generation: result.generation })
      } else seen.delete(key)
    }
    const saved = savedId ? records.find(doc => doc.id === savedId) : undefined
    if (saved && savedId) seen.set(savedId, { record: saved, generation: result.generation, store })
    return { ok: true, id: savedId, revision: saved?.revision }
  }
  return async (name, args) => {
    try { return await run(name, args) }
    catch (error) {
      signal.throwIfAborted()
      const rawCode = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : ''
      const code = /^[A-Z_]+$/.test(rawCode) ? rawCode : 'EPISODE_UNAVAILABLE'
      const field = code === 'EPISODE_QUOTE' && error instanceof Error && 'field' in error && typeof error.field === 'string'
        ? error.field : ''
      const hint = field ? tools.find(tool => tool.function.name === name)?.function.parameters.properties[field]?.description : undefined
      return { ok: false, error: code, ...(hint && { field, hint }) }
    }
  }
}
