import { EPISODES } from '../../contracts/spec.ts'
import { isEpisodeId, requireEpisode } from './episodes.ts'
import { residentEntryKey } from './algorithms/resident-format.ts'
import { CONTROL_CHARS, normalizeWorkTopics, sameWorkTopics, workTopicKey } from './algorithms/work-topics.ts'
import type {
  ResidentApplyOptions,
  ResidentApplyResult,
  ResidentChange,
  ResidentDocument,
  ResidentEntry,
  ResidentEvidence,
  ResidentPitfallFields,
  ResidentPreferenceFields,
  ResidentSnapshot,
  ResidentWorkflowFields,
  ResidentZone,
  WorkTopicOptions,
} from './types.ts'

const RESIDENT_ZONES = new Set<string>(EPISODES.residentZones)
// Quotes live in JSON (not line-delimited frontmatter) and routinely span lines or contain tabs.
const QUOTE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/u

const topicLimits = (strict = true): WorkTopicOptions => ({
  maxItems: EPISODES.maxWorkTopics,
  maxChars: EPISODES.maxWorkTopicChars,
  strict,
  code: 'INVALID_RESIDENT',
})

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

const clean = (s: unknown, limit: number): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= limit && s === s.trim() && !CONTROL_CHARS.test(s)

const cleanQuote = (s: unknown, limit: number): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= limit && s === s.trim() && !QUOTE_CONTROL_CHARS.test(s)

const isResidentZone = (zone: unknown): zone is ResidentZone =>
  typeof zone === 'string' && RESIDENT_ZONES.has(zone)

export function emptyResident(): ResidentDocument {
  return { version: EPISODES.version, revision: 0, preferences: [], pitfalls: [], workflows: [] }
}

export function validateResidentEvidence(list: unknown): ResidentEvidence[] {
  requireEpisode(Array.isArray(list) && list.length > 0 && list.length <= EPISODES.maxResidentEvidence, 'INVALID_RESIDENT')
  return list.map(item => {
    requireEpisode(isObject(item) && cleanQuote(item.quote, EPISODES.maxQuote), 'INVALID_RESIDENT')
    const out: ResidentEvidence = { quote: item.quote }
    if (item.sourceId !== undefined) {
      requireEpisode(isEpisodeId(item.sourceId), 'INVALID_RESIDENT')
      out.sourceId = item.sourceId
    }
    if (item.role !== undefined) {
      requireEpisode(item.role === 'user' || item.role === 'assistant', 'INVALID_RESIDENT')
      out.role = item.role
    }
    return out
  })
}

function validatePreferenceFields(entry: Record<string, unknown>): ResidentPreferenceFields {
  requireEpisode(clean(entry.scope, EPISODES.maxField) && clean(entry.rule, EPISODES.maxResidentRule), 'INVALID_RESIDENT')
  return { scope: entry.scope, rule: entry.rule }
}

function validatePitfallFields(entry: Record<string, unknown>): ResidentPitfallFields {
  requireEpisode(
    clean(entry.scenario, EPISODES.maxField)
    && clean(entry.mistake, EPISODES.maxResidentRule)
    && clean(entry.fix, EPISODES.maxResidentRule),
    'INVALID_RESIDENT',
  )
  return { scenario: entry.scenario, mistake: entry.mistake, fix: entry.fix }
}

function validateWorkflowFields(entry: Record<string, unknown>): ResidentWorkflowFields {
  requireEpisode(
    clean(entry.trigger, EPISODES.maxField)
    && Array.isArray(entry.steps)
    && entry.steps.length >= 1
    && entry.steps.length <= EPISODES.maxResidentSteps,
    'INVALID_RESIDENT',
  )
  const steps: string[] = []
  for (const step of entry.steps) {
    requireEpisode(clean(step, EPISODES.maxResidentRule), 'INVALID_RESIDENT')
    steps.push(step)
  }
  return { trigger: entry.trigger, steps }
}

function validateSnapshotBase(snap: unknown): {
  raw: Record<string, unknown>
  revision: number
  workTopics?: string[]
  evidence: ResidentEvidence[]
  updatedAt: string
} {
  requireEpisode(isObject(snap), 'INVALID_RESIDENT')
  requireEpisode(typeof snap.revision === 'number' && Number.isSafeInteger(snap.revision) && snap.revision >= 1, 'INVALID_RESIDENT')
  requireEpisode(typeof snap.updatedAt === 'string' && snap.updatedAt.length <= 40, 'INVALID_RESIDENT')
  const evidence = validateResidentEvidence(snap.evidence)
  const workTopics = normalizeWorkTopics(snap.workTopics, topicLimits(true))
  return { raw: snap, revision: snap.revision, ...(workTopics !== undefined && { workTopics }), evidence, updatedAt: snap.updatedAt }
}

function validateResidentSnapshot(zone: 'preferences', snap: unknown): ResidentSnapshot<'preferences'>
function validateResidentSnapshot(zone: 'pitfalls', snap: unknown): ResidentSnapshot<'pitfalls'>
function validateResidentSnapshot(zone: 'workflows', snap: unknown): ResidentSnapshot<'workflows'>
function validateResidentSnapshot(zone: ResidentZone, snap: unknown): ResidentSnapshot {
  const { raw, revision, workTopics, evidence, updatedAt } = validateSnapshotBase(snap)
  const meta = { revision, ...(workTopics !== undefined && { workTopics }), evidence, updatedAt }
  if (zone === 'preferences') return { ...meta, ...validatePreferenceFields(raw) }
  if (zone === 'pitfalls') return { ...meta, ...validatePitfallFields(raw) }
  return { ...meta, ...validateWorkflowFields(raw) }
}

export function validateResidentEntry(zone: 'preferences', entry: unknown): ResidentEntry<'preferences'>
export function validateResidentEntry(zone: 'pitfalls', entry: unknown): ResidentEntry<'pitfalls'>
export function validateResidentEntry(zone: 'workflows', entry: unknown): ResidentEntry<'workflows'>
export function validateResidentEntry(zone: ResidentZone, entry: unknown): ResidentEntry
export function validateResidentEntry(zone: ResidentZone, entry: unknown): ResidentEntry {
  requireEpisode(isResidentZone(zone) && isObject(entry), 'INVALID_RESIDENT')
  requireEpisode(isEpisodeId(entry.id), 'INVALID_RESIDENT')
  const { raw, revision, workTopics, evidence, updatedAt } = validateSnapshotBase(entry)
  const meta = { id: entry.id, revision, ...(workTopics !== undefined && { workTopics }), evidence, updatedAt }
  if (entry.history !== undefined) {
    requireEpisode(Array.isArray(entry.history) && entry.history.length <= EPISODES.history, 'INVALID_RESIDENT')
  }
  if (zone === 'preferences') {
    const history = entry.history?.map(snap => validateResidentSnapshot('preferences', snap))
    return { ...meta, zone, ...validatePreferenceFields(raw), ...(history !== undefined && { history }) }
  }
  if (zone === 'pitfalls') {
    const history = entry.history?.map(snap => validateResidentSnapshot('pitfalls', snap))
    return { ...meta, zone, ...validatePitfallFields(raw), ...(history !== undefined && { history }) }
  }
  const history = entry.history?.map(snap => validateResidentSnapshot('workflows', snap))
  return { ...meta, zone, ...validateWorkflowFields(raw), ...(history !== undefined && { history }) }
}

export function validateResidentDocument(doc: unknown): ResidentDocument {
  requireEpisode(
    isObject(doc) && doc.version === EPISODES.version && typeof doc.revision === 'number' && Number.isSafeInteger(doc.revision) && doc.revision >= 0,
    'INVALID_RESIDENT',
  )
  const result: ResidentDocument = { version: EPISODES.version, revision: doc.revision, preferences: [], pitfalls: [], workflows: [] }
  const seen = new Set<string>()
  for (const zone of EPISODES.residentZones) {
    const items = doc[zone]
    requireEpisode(Array.isArray(items) && items.length <= EPISODES.maxResidentItemsPerZone, 'INVALID_RESIDENT')
    if (zone === 'preferences') {
      for (const item of items) {
        const valid = validateResidentEntry('preferences', item)
        requireEpisode(!seen.has(valid.id), 'INVALID_RESIDENT')
        seen.add(valid.id)
        result.preferences.push(valid)
      }
    } else if (zone === 'pitfalls') {
      for (const item of items) {
        const valid = validateResidentEntry('pitfalls', item)
        requireEpisode(!seen.has(valid.id), 'INVALID_RESIDENT')
        seen.add(valid.id)
        result.pitfalls.push(valid)
      }
    } else {
      for (const item of items) {
        const valid = validateResidentEntry('workflows', item)
        requireEpisode(!seen.has(valid.id), 'INVALID_RESIDENT')
        seen.add(valid.id)
        result.workflows.push(valid)
      }
    }
  }
  return result
}

function mergeEvidence(prior: readonly ResidentEvidence[] | undefined, incoming: readonly ResidentEvidence[]): ResidentEvidence[] {
  const merged: ResidentEvidence[] = []
  const seen = new Set<string>()
  for (const list of [incoming, prior]) {
    if (!list) continue
    for (const item of list) {
      if (!item?.quote || seen.has(item.quote)) continue
      seen.add(item.quote)
      merged.push(item)
      if (merged.length >= EPISODES.maxResidentEvidence) return merged
    }
  }
  return merged
}

function snapshotOf(entry: ResidentEntry): ResidentSnapshot {
  const base = {
    revision: entry.revision,
    ...(entry.workTopics !== undefined && { workTopics: [...entry.workTopics] }),
    evidence: entry.evidence.map(item => ({ ...item })),
    updatedAt: entry.updatedAt,
  }
  if (entry.zone === 'preferences') return { ...base, scope: entry.scope, rule: entry.rule }
  if (entry.zone === 'pitfalls') return { ...base, scenario: entry.scenario, mistake: entry.mistake, fix: entry.fix }
  return { ...base, trigger: entry.trigger, steps: entry.steps }
}

function sameContent(a: ResidentEntry, fields: Record<string, unknown>): boolean {
  if (a.zone === 'preferences') return a.scope === fields.scope && a.rule === fields.rule
  if (a.zone === 'pitfalls') return a.scenario === fields.scenario && a.mistake === fields.mistake && a.fix === fields.fix
  const steps = fields.steps
  return a.trigger === fields.trigger
    && Array.isArray(steps)
    && a.steps.length === steps.length
    && a.steps.every((s, i) => s === steps[i])
}

function entryFieldsFromOp(zone: ResidentZone, op: Record<string, unknown>): Record<string, unknown> {
  if (zone === 'preferences') return { scope: op.scope, rule: op.rule }
  if (zone === 'pitfalls') return { scenario: op.scenario, mistake: op.mistake, fix: op.fix }
  return { trigger: op.trigger, steps: op.steps }
}

function evictOldest(list: { updatedAt: string }[]): void {
  while (list.length > EPISODES.maxResidentItemsPerZone) {
    let oldest = 0
    for (let i = 1; i < list.length; i++) {
      if (list[i].updatedAt < list[oldest].updatedAt) oldest = i
    }
    list.splice(oldest, 1)
  }
}

function validateAndPutEntry(list: ResidentEntry[], zone: ResidentZone, candidate: Record<string, unknown>, idx: number): void {
  const valid = zone === 'preferences'
    ? validateResidentEntry('preferences', candidate)
    : zone === 'pitfalls'
      ? validateResidentEntry('pitfalls', candidate)
      : validateResidentEntry('workflows', candidate)
  if (idx >= 0) list[idx] = valid
  else {
    list.push(valid)
    evictOldest(list)
  }
}

function findIndexByKey(list: readonly ResidentEntry[], zone: ResidentZone, key: string): number {
  return list.findIndex(item => residentEntryKey(zone, item) === key)
}

export function applyResidentChanges(
  doc: ResidentDocument | null | undefined,
  changes: readonly ResidentChange[],
  { createId, now = new Date().toISOString() }: ResidentApplyOptions,
): ResidentApplyResult {
  const current = validateResidentDocument(doc ?? emptyResident())
  if (!Array.isArray(changes) || !changes.length) return { doc: current, changed: false }
  const next: ResidentDocument = {
    version: EPISODES.version,
    revision: current.revision,
    preferences: [...current.preferences],
    pitfalls: [...current.pitfalls],
    workflows: [...current.workflows],
  }
  let changed = false
  for (const op of changes) {
    const rawOp = isObject(op) ? op : null
    const zone = rawOp?.zone
    requireEpisode(isResidentZone(zone), 'INVALID_RESIDENT')
    const list: ResidentEntry[] = next[zone]
    if (op.op === 'remove') {
      const normalizedKey = op.key ? workTopicKey(op.key) : ''
      const idx = list.findIndex(item => item.id === op.id || (normalizedKey !== '' && residentEntryKey(zone, item) === normalizedKey))
      if (idx >= 0) {
        list.splice(idx, 1)
        changed = true
      }
      continue
    }
    if (op.op === 'classify') {
      requireEpisode(isEpisodeId(op.id), 'INVALID_RESIDENT')
      requireEpisode(Number.isSafeInteger(op.expectedRevision) && op.expectedRevision >= 1, 'INVALID_RESIDENT')
      requireEpisode(op.workTopics !== undefined, 'INVALID_RESIDENT')
      const workTopics = normalizeWorkTopics(op.workTopics, topicLimits(false))
      const idx = list.findIndex(item => item.id === op.id)
      requireEpisode(idx >= 0, 'MISSING_RESIDENT')
      const existing = list[idx]
      requireEpisode(existing.revision === op.expectedRevision, 'STALE_RESIDENT')
      requireEpisode(existing.workTopics === undefined, 'ALREADY_CLASSIFIED')
      const history = [snapshotOf(existing), ...(existing.history ?? [])].slice(0, EPISODES.history)
      validateAndPutEntry(list, zone, {
        ...existing,
        revision: existing.revision + 1,
        workTopics,
        updatedAt: now,
        history,
      }, idx)
      changed = true
      continue
    }
    requireEpisode(op.op === 'add' || op.op === 'update', 'INVALID_RESIDENT')
    const fields = entryFieldsFromOp(zone, rawOp!)
    const key = residentEntryKey(zone, fields)
    const incomingTopics = op.workTopics !== undefined ? normalizeWorkTopics(op.workTopics, topicLimits(false)) : undefined
    let inheritedEvidence: ResidentEvidence[] | undefined
    if (op.fromId !== undefined && op.fromId !== '') {
      requireEpisode(isEpisodeId(op.fromId), 'INVALID_RESIDENT')
      const source = list.find(item => item.id === op.fromId)
      requireEpisode(source, 'MISSING_RESIDENT')
      inheritedEvidence = source.evidence
    }
    let idx = op.id ? list.findIndex(item => item.id === op.id) : -1
    if (idx < 0 && key) idx = findIndexByKey(list, zone, key)
    const evidence = validateResidentEvidence(op.evidence)
    if (idx >= 0) {
      const existing = list[idx]
      if (op.id && existing.id === op.id && op.expectedRevision !== undefined) {
        requireEpisode(existing.revision === op.expectedRevision, 'STALE_RESIDENT')
      }
      const priorEvidence = inheritedEvidence && op.fromId !== existing.id
        ? mergeEvidence(inheritedEvidence, existing.evidence)
        : existing.evidence
      const combinedEvidence = mergeEvidence(priorEvidence, evidence)
      const existingQuotes = new Set(existing.evidence.map(item => item.quote))
      const hasNewEvidence = evidence.some(item => !existingQuotes.has(item.quote))
        || (inheritedEvidence ? inheritedEvidence.some(item => !existingQuotes.has(item.quote)) : false)
      const workTopics = incomingTopics !== undefined ? incomingTopics : existing.workTopics
      const candidateFieldsChanged = !sameContent(existing, fields) || !sameWorkTopics(existing.workTopics, workTopics)
      if (candidateFieldsChanged || hasNewEvidence || combinedEvidence.length !== existing.evidence.length) {
        const history = [snapshotOf(existing), ...(existing.history ?? [])].slice(0, EPISODES.history)
        validateAndPutEntry(list, zone, {
          id: existing.id,
          revision: existing.revision + 1,
          ...fields,
          ...(workTopics !== undefined && { workTopics }),
          evidence: combinedEvidence,
          updatedAt: now,
          history,
        }, idx)
        changed = true
      }
    } else {
      const createdEvidence = inheritedEvidence ? mergeEvidence(inheritedEvidence, evidence) : evidence
      validateAndPutEntry(list, zone, {
        id: createId(),
        revision: 1,
        ...fields,
        ...(incomingTopics !== undefined && { workTopics: incomingTopics }),
        evidence: createdEvidence,
        updatedAt: now,
      }, -1)
      changed = true
    }
  }
  if (!changed) return { doc: current, changed: false }
  next.revision += 1
  return { doc: validateResidentDocument(next), changed: true }
}
