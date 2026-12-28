import { EPISODES } from '../../contracts/spec.js'
import { normalizeWorkTopics } from './algorithms/work-topics.js'

const states = new Set(['active', 'unknown', 'disputed', 'withdrawn'])
const topicLimits = (strict = true) => ({
  maxItems: EPISODES.maxWorkTopics,
  maxChars: EPISODES.maxWorkTopicChars,
  strict,
  code: 'INVALID_EPISODE',
})
export function requireEpisode(condition, code = 'INVALID_EPISODE', field) {
  if (!condition) throw Object.assign(new Error(code), { code, field })
}
export const isEpisodeId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const field = (s, limit = EPISODES.maxField) => typeof s === 'string' && s.length <= limit &&
  s === s.trim() && !/[\u0000-\u001f\u007f]/u.test(s)

export function validateEpisodeFields(doc) {
  requireEpisode(field(doc.action) && doc.action)
  requireEpisode(field(doc.topic) && doc.topic && field(doc.person) && field(doc.place))
  requireEpisode(field(doc.body, EPISODES.maxBody) && doc.body)
  if (doc.workTopics !== undefined) normalizeWorkTopics(doc.workTopics, topicLimits(true))
  if (doc.sourceRole !== undefined) requireEpisode(['user', 'assistant'].includes(doc.sourceRole))
  if (doc.confirmation !== undefined) requireEpisode(doc.sourceRole === 'assistant' && doc.confirmation && field(doc.confirmation, EPISODES.maxQuote))
  if (doc.kind !== undefined) requireEpisode(doc.sourceRole === 'assistant' && doc.kind === 'result')
  if (doc.date !== null) {
    requireEpisode(typeof doc.date === 'string')
    const date = new Date(doc.date)
    requireEpisode(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === doc.date)
  }
  return doc
}

export function validateEpisode(doc) {
  requireEpisode(doc?.version === EPISODES.version && isEpisodeId(doc.id) && isEpisodeId(doc.sourceId))
  requireEpisode(Number.isSafeInteger(doc.revision) && doc.revision > 0)
  validateEpisodeFields(doc)
  requireEpisode(Array.isArray(doc.history) && doc.history.length <= EPISODES.history)
  for (const link of [doc.link, ...doc.history]) {
    requireEpisode(states.has(link?.status) && isEpisodeId(link.basis))
    if (link.quote !== undefined) requireEpisode(field(link.quote, EPISODES.maxQuote))
    if (link.status === 'withdrawn' || link.status === 'unknown') requireEpisode(link.prior === null)
    else requireEpisode(isEpisodeId(link.prior) && link.prior !== doc.id)
  }
  return doc
}

function provenance({ sourceRole, confirmation, kind }) {
  return { ...(sourceRole && { sourceRole }), ...(confirmation && { confirmation }), ...(kind && { kind }) }
}

export function createEpisode(id, input) {
  const { sourceId, topic, action, person = '', place = '', date = null, body } = input
  const workTopics = input.workTopics !== undefined ? normalizeWorkTopics(input.workTopics, topicLimits(false)) : undefined
  return validateEpisode({ version: EPISODES.version, id, sourceId, revision: 1, topic, action,
    person, place, date, body, ...(workTopics !== undefined && { workTopics }),
    ...provenance(input), link: { status: 'unknown', basis: sourceId, prior: null }, history: [] })
}

// Relationships are explicit, revision-checked decisions made through the link tool.
// Nothing about a topic, location, wording or verb establishes a relationship.
export function compatibleOrigin(doc, origin) {
  return !!origin && doc.id !== origin.id
}

// Host-resolved relation operations only. A lookup failure is not a dispute.
export function reviseEpisode(doc, change) {
  const { type, basis, prior } = change
  const { link, history } = doc
  if (type === 'unavailable') return doc
  let next, older = [link, ...history].slice(0, EPISODES.history)
  switch (type) {
    case 'correct': {
      const nextInput = change.input.workTopics === undefined && doc.workTopics !== undefined
        ? { ...change.input, workTopics: [...doc.workTopics] }
        : change.input
      const nextDoc = createEpisode(doc.id, { ...nextInput, sourceId: basis })
      return { ...nextDoc, revision: doc.revision + 1, link, history }
    }
    case 'confirm':
      next = { status: 'active', prior, basis }
      break
    case 'dispute':
      requireEpisode(link.status === 'active')
      next = { status: 'disputed', prior: link.prior, basis }
      break
    case 'withdraw':
      requireEpisode(link.prior)
      next = { status: 'withdrawn', prior: null, basis }
      older = []
      break
    case 'undo':
      requireEpisode(link.status === 'active' && history.length, 'NO_EPISODE_HISTORY')
      next = history[0]
      older = history.slice(1)
      break
    default: requireEpisode(false)
  }
  if (change.quote && type !== 'undo' && type !== 'withdraw') next.quote = change.quote
  return validateEpisode({ ...doc, revision: doc.revision + 1, link: next, history: older })
}

export function dropEpisodeReferences(doc, id) {
  if (doc.link.prior === id) return reviseEpisode(doc, { type: 'withdraw', basis: doc.sourceId })
  const index = doc.history.findIndex(link => link.prior === id)
  return index < 0 ? doc : { ...doc, revision: doc.revision + 1, history: doc.history.slice(0, index) }
}

// Retrieval and revision have different data contracts.
export function episodeEvidence(doc, origin) {
  const { id, revision, topic, action, date, place, person, body, workTopics } = doc
  const result = {
    id, revision, topic, action, date, place, person, body,
    ...(Array.isArray(workTopics) && { workTopics: [...workTopics] }),
    ...provenance(doc), relation: doc.link.status,
  }
  if (doc.link.status === 'active' && origin?.id === doc.link.prior && compatibleOrigin(doc, origin)) {
    result.prior = { id: origin.id, topic: origin.topic, action: origin.action, date: origin.date, place: origin.place }
  }
  return result
}
