import { EPISODES } from '../../contracts/spec.js'
import { isEpisodeId, requireEpisode } from './episodes.js'
import { residentEntryKey } from './algorithms/resident-format.js'
import { normalizeWorkTopics, sameWorkTopics } from './algorithms/work-topics.js'

const RESIDENT_ZONES = new Set(EPISODES.residentZones)
const topicLimits = (strict = true) => ({
  maxItems: EPISODES.maxWorkTopics,
  maxChars: EPISODES.maxWorkTopicChars,
  strict,
  code: 'INVALID_RESIDENT',
})
const clean = (s, limit) => typeof s === 'string' && s.length > 0 && s.length <= limit &&
  s === s.trim() && !/[\u0000-\u001f\u007f]/u.test(s)
// Quotes live in JSON (not line-delimited frontmatter) and routinely span lines or contain tabs.
const cleanQuote = (s, limit) => typeof s === 'string' && s.length > 0 && s.length <= limit &&
  s === s.trim() && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s)

export function emptyResident() {
  return { version: EPISODES.version, revision: 0, preferences: [], pitfalls: [], workflows: [] }
}

export function validateResidentEvidence(list) {
  requireEpisode(Array.isArray(list) && list.length > 0 && list.length <= EPISODES.maxResidentEvidence, 'INVALID_RESIDENT')
  return list.map(item => {
    requireEpisode(item && cleanQuote(item.quote, EPISODES.maxQuote), 'INVALID_RESIDENT')
    const out = { quote: item.quote }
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

function validateZoneFields(zone, entry) {
  if (zone === 'preferences') {
    requireEpisode(clean(entry.scope, EPISODES.maxField) && clean(entry.rule, EPISODES.maxResidentRule), 'INVALID_RESIDENT')
    return { scope: entry.scope, rule: entry.rule }
  }
  if (zone === 'pitfalls') {
    requireEpisode(clean(entry.scenario, EPISODES.maxField) &&
      clean(entry.mistake, EPISODES.maxResidentRule) &&
      clean(entry.fix, EPISODES.maxResidentRule), 'INVALID_RESIDENT')
    return { scenario: entry.scenario, mistake: entry.mistake, fix: entry.fix }
  }
  requireEpisode(clean(entry.trigger, EPISODES.maxField) && Array.isArray(entry.steps) &&
    entry.steps.length >= 1 && entry.steps.length <= EPISODES.maxResidentSteps &&
    entry.steps.every(step => clean(step, EPISODES.maxResidentRule)), 'INVALID_RESIDENT')
  return { trigger: entry.trigger, steps: [...entry.steps] }
}

function validateResidentSnapshot(zone, snap) {
  requireEpisode(snap && typeof snap === 'object', 'INVALID_RESIDENT')
  requireEpisode(Number.isSafeInteger(snap.revision) && snap.revision >= 1, 'INVALID_RESIDENT')
  requireEpisode(typeof snap.updatedAt === 'string' && snap.updatedAt.length <= 40, 'INVALID_RESIDENT')
  const evidence = validateResidentEvidence(snap.evidence)
  const workTopics = normalizeWorkTopics(snap.workTopics, topicLimits(true))
  const fields = validateZoneFields(zone, snap)
  return {
    revision: snap.revision,
    ...fields,
    ...(workTopics !== undefined && { workTopics }),
    evidence,
    updatedAt: snap.updatedAt,
  }
}

export function validateResidentEntry(zone, entry) {
  requireEpisode(RESIDENT_ZONES.has(zone) && entry && typeof entry === 'object', 'INVALID_RESIDENT')
  requireEpisode(isEpisodeId(entry.id), 'INVALID_RESIDENT')
  requireEpisode(Number.isSafeInteger(entry.revision) && entry.revision >= 1, 'INVALID_RESIDENT')
  requireEpisode(typeof entry.updatedAt === 'string' && entry.updatedAt.length <= 40, 'INVALID_RESIDENT')
  const evidence = validateResidentEvidence(entry.evidence)
  const workTopics = normalizeWorkTopics(entry.workTopics, topicLimits(true))
  const fields = validateZoneFields(zone, entry)
  let history
  if (entry.history !== undefined) {
    requireEpisode(Array.isArray(entry.history) && entry.history.length <= EPISODES.history, 'INVALID_RESIDENT')
    history = entry.history.map(snap => validateResidentSnapshot(zone, snap))
  }
  return {
    id: entry.id,
    zone,
    revision: entry.revision,
    ...fields,
    ...(workTopics !== undefined && { workTopics }),
    evidence,
    updatedAt: entry.updatedAt,
    ...(history !== undefined && { history }),
  }
}

export function validateResidentDocument(doc) {
  requireEpisode(doc && doc.version === EPISODES.version && Number.isSafeInteger(doc.revision) && doc.revision >= 0, 'INVALID_RESIDENT')
  const result = { version: EPISODES.version, revision: doc.revision, preferences: [], pitfalls: [], workflows: [] }
  const seen = new Set()
  for (const zone of EPISODES.residentZones) {
    requireEpisode(Array.isArray(doc[zone]) && doc[zone].length <= EPISODES.maxResidentItemsPerZone, 'INVALID_RESIDENT')
    for (const item of doc[zone]) {
      const valid = validateResidentEntry(zone, item)
      requireEpisode(!seen.has(valid.id), 'INVALID_RESIDENT')
      seen.add(valid.id)
      result[zone].push(valid)
    }
  }
  return result
}

function mergeEvidence(prior, incoming) {
  const merged = []
  const seen = new Set()
  for (const item of [...incoming, ...(prior ?? [])]) {
    if (!item?.quote || seen.has(item.quote)) continue
    seen.add(item.quote)
    merged.push(item)
    if (merged.length >= EPISODES.maxResidentEvidence) break
  }
  return merged
}

function entryFields(zone, op) {
  if (zone === 'preferences') return { scope: op.scope, rule: op.rule }
  if (zone === 'pitfalls') return { scenario: op.scenario, mistake: op.mistake, fix: op.fix }
  return { trigger: op.trigger, steps: op.steps }
}

function snapshotOf(zone, entry) {
  return {
    revision: entry.revision,
    ...entryFields(zone, entry),
    ...(entry.workTopics !== undefined && { workTopics: [...entry.workTopics] }),
    evidence: entry.evidence.map(item => ({ ...item })),
    updatedAt: entry.updatedAt,
  }
}

function sameContent(zone, a, b) {
  if (zone === 'preferences') return a.scope === b.scope && a.rule === b.rule
  if (zone === 'pitfalls') return a.scenario === b.scenario && a.mistake === b.mistake && a.fix === b.fix
  return a.trigger === b.trigger && a.steps.length === b.steps.length && a.steps.every((s, i) => s === b.steps[i])
}

export function applyResidentChanges(doc, changes, { createId, now = new Date().toISOString() }) {
  const current = validateResidentDocument(doc ?? emptyResident())
  if (!Array.isArray(changes) || !changes.length) return { doc: current, changed: false }
  const next = {
    version: EPISODES.version,
    revision: current.revision,
    preferences: [...current.preferences],
    pitfalls: [...current.pitfalls],
    workflows: [...current.workflows],
  }
  let changed = false
  for (const op of changes) {
    const { zone } = op ?? {}
    requireEpisode(RESIDENT_ZONES.has(zone), 'INVALID_RESIDENT')
    const list = next[zone]
    if (op.op === 'remove') {
      const idx = list.findIndex(item => item.id === op.id || (op.key && residentEntryKey(zone, item) === op.key.normalize('NFKC').trim().toLowerCase()))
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
      const history = [snapshotOf(zone, existing), ...(existing.history ?? [])].slice(0, EPISODES.history)
      list[idx] = validateResidentEntry(zone, {
        ...existing,
        revision: existing.revision + 1,
        workTopics,
        updatedAt: now,
        history,
      })
      changed = true
      continue
    }
    requireEpisode(op.op === 'add' || op.op === 'update', 'INVALID_RESIDENT')
    const fields = entryFields(zone, op)
    const key = residentEntryKey(zone, fields)
    const incomingTopics = op.workTopics !== undefined ? normalizeWorkTopics(op.workTopics, topicLimits(false)) : undefined
    let inheritedEvidence
    if (op.fromId !== undefined && op.fromId !== '') {
      requireEpisode(isEpisodeId(op.fromId), 'INVALID_RESIDENT')
      const source = list.find(item => item.id === op.fromId)
      requireEpisode(source, 'MISSING_RESIDENT')
      inheritedEvidence = source.evidence
    }
    let idx = op.id ? list.findIndex(item => item.id === op.id) : -1
    if (idx < 0 && key) idx = list.findIndex(item => residentEntryKey(zone, item) === key)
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
      const hasNewEvidence = evidence.some(item => !existing.evidence.some(prev => prev.quote === item.quote)) ||
        (inheritedEvidence ? inheritedEvidence.some(item => !existing.evidence.some(prev => prev.quote === item.quote)) : false)
      const workTopics = incomingTopics !== undefined ? incomingTopics : existing.workTopics
      const candidateFieldsChanged = !sameContent(zone, existing, fields) || !sameWorkTopics(existing.workTopics, workTopics)
      if (candidateFieldsChanged || hasNewEvidence || combinedEvidence.length !== existing.evidence.length) {
        const history = [snapshotOf(zone, existing), ...(existing.history ?? [])].slice(0, EPISODES.history)
        const candidate = validateResidentEntry(zone, {
          id: existing.id,
          revision: existing.revision + 1,
          ...fields,
          ...(workTopics !== undefined && { workTopics }),
          evidence: combinedEvidence,
          updatedAt: now,
          history,
        })
        list[idx] = candidate
        changed = true
      }
    } else {
      const createdEvidence = inheritedEvidence ? mergeEvidence(inheritedEvidence, evidence) : evidence
      const created = validateResidentEntry(zone, {
        id: createId(),
        revision: 1,
        ...fields,
        ...(incomingTopics !== undefined && { workTopics: incomingTopics }),
        evidence: createdEvidence,
        updatedAt: now,
      })
      list.push(created)
      while (list.length > EPISODES.maxResidentItemsPerZone) {
        let oldest = 0
        for (let i = 1; i < list.length; i++) {
          if (list[i].updatedAt < list[oldest].updatedAt) oldest = i
        }
        list.splice(oldest, 1)
      }
      changed = true
    }
  }
  if (changed) next.revision += 1
  return { doc: validateResidentDocument(next), changed }
}
