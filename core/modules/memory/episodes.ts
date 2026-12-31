import { EPISODES } from '../../contracts/spec.ts'
import { CONTROL_CHARS, normalizeWorkTopics } from './algorithms/work-topics.ts'
import type {
  EpisodeDoc,
  EpisodeError,
  EpisodeEvidence,
  EpisodeFields,
  EpisodeInput,
  EpisodeLink,
  EpisodeLinkStatus,
  EpisodeOrigin,
  EpisodeProvenance,
  EpisodeRevisionChange,
  WorkTopicOptions,
} from './types.ts'

const EPISODE_ID = /^[a-f0-9]{32}$/
const states = new Set<string>(['active', 'unknown', 'disputed', 'withdrawn'])

const topicLimits = (strict = true): WorkTopicOptions => ({
  maxItems: EPISODES.maxWorkTopics,
  maxChars: EPISODES.maxWorkTopicChars,
  strict,
  code: 'INVALID_EPISODE',
})

export function requireEpisode(condition: unknown, code = 'INVALID_EPISODE', field?: string): asserts condition {
  if (!condition) {
    const error: EpisodeError = Object.assign(new Error(code), { code, field })
    throw error
  }
}

export const isEpisodeId = (value: unknown): value is string => typeof value === 'string' && EPISODE_ID.test(value)

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

const isCleanField = (s: unknown, limit: number = EPISODES.maxField): s is string =>
  typeof s === 'string' && s.length <= limit && s === s.trim() && !CONTROL_CHARS.test(s)

function isValidLinkStatus(value: unknown): value is EpisodeLinkStatus {
  return typeof value === 'string' && states.has(value)
}

export function assertEpisodeFields(raw: Record<string, unknown>): asserts raw is Record<string, unknown> & EpisodeFields {
  requireEpisode(isCleanField(raw.action) && raw.action)
  requireEpisode(isCleanField(raw.topic) && raw.topic && isCleanField(raw.person) && isCleanField(raw.place))
  requireEpisode(isCleanField(raw.body, EPISODES.maxBody) && raw.body)
  if (raw.workTopics !== undefined) normalizeWorkTopics(raw.workTopics, topicLimits(true))
  if (raw.sourceRole !== undefined) requireEpisode(raw.sourceRole === 'user' || raw.sourceRole === 'assistant')
  if (raw.confirmation !== undefined) {
    requireEpisode(raw.sourceRole === 'assistant' && raw.confirmation && isCleanField(raw.confirmation, EPISODES.maxQuote))
  }
  if (raw.kind !== undefined) requireEpisode(raw.sourceRole === 'assistant' && raw.kind === 'result')
  if (raw.date !== null) {
    requireEpisode(typeof raw.date === 'string')
    const date = new Date(raw.date)
    requireEpisode(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw.date)
  }
}

function assertEpisodeDoc(doc: unknown): asserts doc is EpisodeDoc {
  requireEpisode(isObject(doc) && doc.version === EPISODES.version && isEpisodeId(doc.id) && isEpisodeId(doc.sourceId))
  requireEpisode(typeof doc.revision === 'number' && Number.isSafeInteger(doc.revision) && doc.revision > 0)
  assertEpisodeFields(doc)
  requireEpisode(Array.isArray(doc.history) && doc.history.length <= EPISODES.history)
  const links: unknown[] = [doc.link, ...doc.history]
  for (const link of links) {
    requireEpisode(isObject(link) && isValidLinkStatus(link.status) && isEpisodeId(link.basis))
    if (link.quote !== undefined) requireEpisode(isCleanField(link.quote, EPISODES.maxQuote))
    if (link.status === 'withdrawn' || link.status === 'unknown') requireEpisode(link.prior === null)
    else requireEpisode(isEpisodeId(link.prior) && link.prior !== doc.id)
  }
}

export function validateEpisodeFields<T>(doc: T): T {
  requireEpisode(isObject(doc))
  assertEpisodeFields(doc)
  return doc
}

export function validateEpisode(doc: unknown): EpisodeDoc {
  assertEpisodeDoc(doc)
  return doc
}

function provenance({ sourceRole, confirmation, kind }: EpisodeProvenance): EpisodeProvenance {
  return { ...(sourceRole && { sourceRole }), ...(confirmation && { confirmation }), ...(kind && { kind }) }
}

export function createEpisode(id: string, input: EpisodeInput): EpisodeDoc {
  const { sourceId, topic, action, person = '', place = '', date = null, body } = input
  const workTopics = input.workTopics !== undefined ? normalizeWorkTopics(input.workTopics, topicLimits(false)) : undefined
  return validateEpisode({
    version: EPISODES.version,
    id,
    sourceId,
    revision: 1,
    topic,
    action,
    person,
    place,
    date,
    body,
    ...(workTopics !== undefined && { workTopics }),
    ...provenance(input),
    link: { status: 'unknown', basis: sourceId, prior: null },
    history: [],
  })
}

// Relationships are explicit, revision-checked decisions made through the link tool.
// Nothing about a topic, location, wording or verb establishes a relationship.
export function compatibleOrigin(doc: Pick<EpisodeDoc, 'id'>, origin: Pick<EpisodeOrigin, 'id'> | null | undefined): origin is Pick<EpisodeOrigin, 'id'> {
  return !!origin && doc.id !== origin.id
}

// Host-resolved relation operations only. A lookup failure is not a dispute.
export function reviseEpisode(doc: EpisodeDoc, change: EpisodeRevisionChange): EpisodeDoc {
  if (change.type === 'unavailable') return doc
  const { link, history } = doc
  let next: EpisodeLink
  let older = [link, ...history].slice(0, EPISODES.history)
  switch (change.type) {
    case 'correct': {
      const nextInput = change.input.workTopics === undefined && doc.workTopics !== undefined
        ? { ...change.input, workTopics: [...doc.workTopics] }
        : change.input
      const nextDoc = createEpisode(doc.id, { ...nextInput, sourceId: change.basis })
      return { ...nextDoc, revision: doc.revision + 1, link, history }
    }
    case 'confirm':
      next = { status: 'active', prior: change.prior, basis: change.basis }
      break
    case 'dispute':
      requireEpisode(link.status === 'active')
      next = { status: 'disputed', prior: link.prior, basis: change.basis }
      break
    case 'withdraw':
      requireEpisode(link.prior)
      next = { status: 'withdrawn', prior: null, basis: change.basis }
      older = []
      break
    case 'undo':
      requireEpisode(link.status === 'active' && history.length, 'NO_EPISODE_HISTORY')
      next = history[0]
      older = history.slice(1)
      break
    default:
      requireEpisode(false)
  }
  if (change.type !== 'undo' && change.type !== 'withdraw' && change.quote) next.quote = change.quote
  return validateEpisode({ ...doc, revision: doc.revision + 1, link: next, history: older })
}

export function dropEpisodeReferences(doc: EpisodeDoc, id: string): EpisodeDoc {
  if (doc.link.prior === id) return reviseEpisode(doc, { type: 'withdraw', basis: doc.sourceId })
  const index = doc.history.findIndex(link => link.prior === id)
  return index < 0 ? doc : { ...doc, revision: doc.revision + 1, history: doc.history.slice(0, index) }
}

// Retrieval and revision have different data contracts.
export function episodeEvidence(doc: EpisodeDoc, origin?: EpisodeOrigin | null): EpisodeEvidence {
  const { id, revision, topic, action, date, place, person, body, workTopics } = doc
  const result: EpisodeEvidence = {
    id, revision, topic, action, date, place, person, body,
    ...(Array.isArray(workTopics) && { workTopics: [...workTopics] }),
    ...provenance(doc),
    relation: doc.link.status,
  }
  if (doc.link.status === 'active' && origin?.id === doc.link.prior && compatibleOrigin(doc, origin)) {
    result.prior = { id: origin.id, topic: origin.topic, action: origin.action, date: origin.date, place: origin.place }
  }
  return result
}
