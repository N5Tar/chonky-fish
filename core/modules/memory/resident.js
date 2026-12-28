import { EPISODES } from '../../contracts/spec.js'
import { isEpisodeId, requireEpisode } from './episodes.js'
import { residentEntryKey } from './algorithms/resident-format.js'

const RESIDENT_ZONES = new Set(EPISODES.residentZones)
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

export function validateResidentEntry(zone, entry) {
  requireEpisode(RESIDENT_ZONES.has(zone) && entry && typeof entry === 'object', 'INVALID_RESIDENT')
  requireEpisode(isEpisodeId(entry.id), 'INVALID_RESIDENT')
  requireEpisode(Number.isSafeInteger(entry.revision) && entry.revision >= 1, 'INVALID_RESIDENT')
  requireEpisode(typeof entry.updatedAt === 'string' && entry.updatedAt.length <= 40, 'INVALID_RESIDENT')
  const evidence = validateResidentEvidence(entry.evidence)
  if (zone === 'preferences') {
    requireEpisode(clean(entry.scope, EPISODES.maxField) && clean(entry.rule, EPISODES.maxResidentRule), 'INVALID_RESIDENT')
    return { id: entry.id, zone, revision: entry.revision, scope: entry.scope, rule: entry.rule, evidence, updatedAt: entry.updatedAt }
  }
  if (zone === 'pitfalls') {
    requireEpisode(clean(entry.scenario, EPISODES.maxField) &&
      clean(entry.mistake, EPISODES.maxResidentRule) &&
      clean(entry.fix, EPISODES.maxResidentRule), 'INVALID_RESIDENT')
    return { id: entry.id, zone, revision: entry.revision, scenario: entry.scenario, mistake: entry.mistake, fix: entry.fix, evidence, updatedAt: entry.updatedAt }
  }
  requireEpisode(clean(entry.trigger, EPISODES.maxField) && Array.isArray(entry.steps) &&
    entry.steps.length >= 1 && entry.steps.length <= EPISODES.maxResidentSteps &&
    entry.steps.every(step => clean(step, EPISODES.maxResidentRule)), 'INVALID_RESIDENT')
  return { id: entry.id, zone, revision: entry.revision, trigger: entry.trigger, steps: [...entry.steps], evidence, updatedAt: entry.updatedAt }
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
    requireEpisode(op.op === 'add' || op.op === 'update', 'INVALID_RESIDENT')
    const fields = entryFields(zone, op)
    const key = residentEntryKey(zone, fields)
    let idx = op.id ? list.findIndex(item => item.id === op.id) : -1
    if (idx < 0 && key) idx = list.findIndex(item => residentEntryKey(zone, item) === key)
    const evidence = validateResidentEvidence(op.evidence)
    if (idx >= 0) {
      const existing = list[idx]
      const combinedEvidence = mergeEvidence(existing.evidence, evidence)
      const candidate = validateResidentEntry(zone, {
        id: existing.id,
        revision: existing.revision + 1,
        ...fields,
        evidence: combinedEvidence,
        updatedAt: now,
      })
      if (!sameContent(zone, existing, candidate) || combinedEvidence.length !== existing.evidence.length) {
        list[idx] = candidate
        changed = true
      }
    } else {
      const created = validateResidentEntry(zone, {
        id: createId(),
        revision: 1,
        ...fields,
        evidence,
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
