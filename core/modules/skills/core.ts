import { SKILL_LIMITS, VERSIONS } from '../../contracts/spec.ts'

export { SKILL_LIMITS }
export const LIMITS = SKILL_LIMITS
export const SKILL_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/

const EXPERIENCE_ID_PATTERN = /^experience-[1-9][0-9]*$/
const HEADING_PATTERN = /^#{1,6}\s+\S/
const HEADING_PREFIX_PATTERN = /^#{1,6}\s+/
const LIST_ITEM_PATTERN = /^[-*+]\s/
const LINE_SPLIT_PATTERN = /\r?\n/

export type SkillAction = 'list' | 'read' | 'history' | 'export' | 'import' | 'create' | 'record' | 'revise' | 'rollback'
export type SkillSection = 'guide' | 'experiences'
export type SkillSnapshotAction = 'create' | 'record' | 'revise' | 'rollback'

export interface SkillExperience {
  id: string
  claim: string
  evidenceRefs: string[]
  status: 'observed'
  createdAt: string
}

export interface SkillSnapshot {
  revision: number
  action: SkillSnapshotAction
  reason: string
  createdAt: string
  guide: string
  experiences: SkillExperience[]
  sourceRevision?: number
}

export interface SkillState {
  format: number
  skillId: string
  title: string
  description: string
  snapshots: SkillSnapshot[]
}

export interface SkillStoragePort {
  lockKey: string
  ensureReady(): Promise<unknown>
  listIds(): Promise<string[]>
  read(id: string): Promise<unknown>
  exists(id: string): Promise<boolean>
  write(id: string, state: SkillState, options?: { exclusive?: boolean }): Promise<unknown>
}

export interface SkillServiceOptions {
  storage: SkillStoragePort
  isVisible?: (id: string) => boolean
}

interface SkillError extends Error {
  code: string
}

const queues = new Map<string, Promise<unknown>>()

/**
 * Per-action fields. The tool schema advertises every field, so a caller may
 * include another action's field as an empty placeholder; those are accepted
 * and ignored, while fields outside this complete set still fail.
 */
const ACTION_FIELDS = Object.freeze({
  list: ['offset', 'limit'],
  read: ['skillId', 'section', 'revision', 'offset', 'limit'],
  history: ['skillId', 'offset', 'limit'],
  export: ['skillId'],
  import: ['archive'],
  create: ['skillId', 'title', 'description', 'guide', 'reason'],
  record: ['skillId', 'claim', 'evidenceRefs', 'expectedRevision'],
  revise: ['skillId', 'section', 'content', 'reason', 'expectedRevision'],
  rollback: ['skillId', 'revision', 'reason', 'expectedRevision'],
} as const)

const KNOWN_FIELDS: ReadonlySet<string> = new Set(['action', ...Object.values(ACTION_FIELDS).flat()])
const STATE_KEYS: ReadonlySet<string> = new Set(['format', 'skillId', 'title', 'description', 'snapshots'])
const SNAPSHOT_KEYS: ReadonlySet<string> = new Set(['revision', 'action', 'reason', 'createdAt', 'guide', 'experiences', 'sourceRevision'])
const EXPERIENCE_KEYS: ReadonlySet<string> = new Set(['id', 'claim', 'evidenceRefs', 'status', 'createdAt'])
const SNAPSHOT_ACTIONS: ReadonlySet<string> = new Set(['create', 'record', 'revise', 'rollback'])
const READ_SECTIONS: ReadonlySet<string> = new Set(['guide', 'experiences'])

const own = (target: object, key: string): boolean => Object.hasOwn(target, key)

function fail(code: string, message: string): never {
  const error: SkillError = Object.assign(new Error(message), { code })
  throw error
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function latestSnapshot(state: SkillState): SkillSnapshot {
  const snapshot = state.snapshots[state.snapshots.length - 1]
  if (!snapshot) fail('CORRUPT_STATE', 'Invalid skill state; refusing to reset or overwrite it')
  return snapshot
}

function text(value: unknown, maximum: number, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    fail('INVALID_ARGUMENT', `${name} must be a nonempty string of at most ${maximum} characters`)
  }
  return value
}

function integer(value: unknown, minimum: number, maximum: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail('INVALID_ARGUMENT', `${name} must be an integer from ${minimum} to ${maximum}`)
  }
  return value
}

function assertKeys(value: unknown, allowed: ReadonlySet<string>): asserts value is Record<string, unknown> {
  if (!isObject(value)) fail('INVALID_ARGUMENT', 'Expected an argument object')
  let unexpected: string[] | null = null
  for (const key in value) {
    if (own(value, key) && !allowed.has(key)) {
      if (unexpected === null) unexpected = [key]
      else unexpected.push(key)
    }
  }
  if (unexpected !== null) fail('INVALID_ARGUMENT', `Unexpected argument: ${unexpected.join(', ')}`)
}

function checkSkillId(value: unknown): string {
  if (typeof value !== 'string' || !SKILL_ID_PATTERN.test(value)) fail('INVALID_ARGUMENT', 'Invalid skillId')
  return value
}

function paginate<T>(items: readonly T[], offset: number, limit: number): {
  offset: number
  limit: number
  total: number
  nextOffset: number | null
  items: T[]
}
function paginate(items: string, offset: number, limit: number): {
  offset: number
  limit: number
  total: number
  nextOffset: number | null
  items: string
}
function paginate<T>(items: readonly T[] | string, offset: number, limit: number) {
  return {
    offset,
    limit,
    total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null,
    items: items.slice(offset, offset + limit),
  }
}

async function serialize<T>(directory: string, callback: () => Promise<T>): Promise<T> {
  const previous = queues.get(directory) || Promise.resolve()
  const pending = previous.catch(() => {}).then(callback)
  queues.set(directory, pending)
  try {
    return await pending
  } finally {
    if (queues.get(directory) === pending) queues.delete(directory)
  }
}

function cloneExperiences(experiences: readonly SkillExperience[]): SkillExperience[] {
  return experiences.map(entry => ({
    id: entry.id,
    claim: entry.claim,
    evidenceRefs: entry.evidenceRefs.slice(),
    status: entry.status,
    createdAt: entry.createdAt,
  }))
}

/**
 * Legacy state (before local `create`) had `{format, skillId, snapshots}` and a
 * first snapshot with action `seed`. Upgrade it in memory so existing content is
 * never dropped: derive title/description from the original guide and rename the
 * seed action. Everything else is preserved verbatim.
 */
function migrateLegacyState(state: unknown, id: string): { state: unknown; migrated: boolean } {
  if (!isObject(state) || state.title !== undefined || state.description !== undefined) return { state, migrated: false }
  if (!isUnknownArray(state.snapshots) || state.snapshots.length === 0) return { state, migrated: false }
  const first = state.snapshots[0]
  if (!isObject(first) || first.action !== 'seed' || typeof first.guide !== 'string') return { state, migrated: false }
  const lines = first.guide.split(LINE_SPLIT_PATTERN).map(line => line.trim())
  const heading = lines.find(line => HEADING_PATTERN.test(line))
  const paragraph = lines.find(line => line !== '' && !/^#{1,6}\s/.test(line) && !LIST_ITEM_PATTERN.test(line))
  const title = (heading ? heading.replace(HEADING_PREFIX_PATTERN, '') : '').slice(0, LIMITS.maxTitleChars) || id
  const description = (paragraph || '本地保存的活动技能').slice(0, LIMITS.maxDescriptionChars)
  return {
    migrated: true,
    state: {
      ...state,
      format: VERSIONS.skills,
      title,
      description,
      snapshots: state.snapshots.map((snapshot, index) => index === 0 ? { ...first, action: 'create' } : snapshot),
    },
  }
}

function initialState({ id, title, description, guide, reason, now }: {
  id: string
  title: string
  description: string
  guide: string
  reason: string
  now: string
}): SkillState {
  return {
    format: VERSIONS.skills,
    skillId: id,
    title,
    description,
    snapshots: [{ revision: 1, action: 'create', reason, createdAt: now, guide, experiences: [] }],
  }
}

function validateRefs(refs: unknown): string[] {
  if (!isUnknownArray(refs) || refs.length > LIMITS.maxEvidenceRefs) {
    fail('INVALID_ARGUMENT', 'evidenceRefs must be a bounded string array')
  }
  const result: string[] = []
  for (const ref of refs) result.push(text(ref, LIMITS.maxEvidenceRefChars, 'evidenceRefs item'))
  return result
}

function isValidIsoTimestamp(value: unknown, cache: Set<string>): value is string {
  if (typeof value !== 'string') return false
  if (cache.has(value)) return true
  if (!Number.isFinite(Date.parse(value))) return false
  cache.add(value)
  return true
}

function validateExperience(entry: unknown, ids: Set<string>, validDates: Set<string>): SkillExperience {
  assertKeys(entry, EXPERIENCE_KEYS)
  if (typeof entry.id !== 'string' || !EXPERIENCE_ID_PATTERN.test(entry.id) || ids.has(entry.id)) {
    throw new Error()
  }
  ids.add(entry.id)
  if (entry.status !== 'observed' || !isValidIsoTimestamp(entry.createdAt, validDates)) {
    throw new Error()
  }
  const claim = text(entry.claim, LIMITS.maxClaimChars, 'claim')
  const evidenceRefs = validateRefs(entry.evidenceRefs)
  return { id: entry.id, claim, evidenceRefs, status: 'observed', createdAt: entry.createdAt }
}

function isSnapshotAction(value: unknown): value is SkillSnapshotAction {
  return typeof value === 'string' && SNAPSHOT_ACTIONS.has(value)
}

function validateState(state: unknown, id: string): SkillState {
  try {
    assertKeys(state, STATE_KEYS)
    if (state.format !== VERSIONS.skills || state.skillId !== id || !isUnknownArray(state.snapshots)) {
      throw new Error()
    }
    const title = text(state.title, LIMITS.maxTitleChars, 'title')
    const description = text(state.description, LIMITS.maxDescriptionChars, 'description')
    integer(state.snapshots.length, 1, LIMITS.maxRevisions, 'snapshots')
    const validDates = new Set<string>()
    const snapshots: SkillSnapshot[] = []
    for (let index = 0; index < state.snapshots.length; index += 1) {
      const snapshot: unknown = state.snapshots[index]
      assertKeys(snapshot, SNAPSHOT_KEYS)
      if (snapshot.revision !== index + 1 || !isSnapshotAction(snapshot.action)) throw new Error()
      if ((index === 0) !== (snapshot.action === 'create')) throw new Error()
      const reason = text(snapshot.reason, LIMITS.maxReasonChars, 'reason')
      const guide = text(snapshot.guide, LIMITS.maxGuideChars, 'guide')
      if (!isValidIsoTimestamp(snapshot.createdAt, validDates)) throw new Error()
      let sourceRevision: number | undefined
      if (snapshot.action === 'rollback') {
        sourceRevision = integer(snapshot.sourceRevision, 1, index, 'sourceRevision')
      } else if (own(snapshot, 'sourceRevision')) {
        throw new Error()
      }
      if (!isUnknownArray(snapshot.experiences)) throw new Error()
      integer(snapshot.experiences.length, 0, LIMITS.maxExperiences, 'experiences')
      const ids = new Set<string>()
      const experiences: SkillExperience[] = []
      for (const entry of snapshot.experiences) {
        experiences.push(validateExperience(entry, ids, validDates))
      }
      snapshots.push(
        sourceRevision !== undefined
          ? { revision: snapshot.revision, action: snapshot.action, reason, createdAt: snapshot.createdAt, guide, experiences, sourceRevision }
          : { revision: snapshot.revision, action: snapshot.action, reason, createdAt: snapshot.createdAt, guide, experiences },
      )
    }
    return { format: state.format, skillId: state.skillId, title, description, snapshots }
  } catch {
    fail('CORRUPT_STATE', 'Invalid skill state; refusing to reset or overwrite it')
  }
}

export function validateSkillArchive(state: unknown): SkillState {
  if (!isObject(state) || typeof state.skillId !== 'string') fail('INVALID_ARGUMENT', 'Invalid skill archive')
  return validateState(state, state.skillId)
}

/** Returns null when the skill has never been written; no bundled fallback exists. */
async function load(storage: SkillStoragePort, id: string): Promise<SkillState | null> {
  const parsed = await storage.read(id)
  if (parsed === undefined) return null
  const legacy = migrateLegacyState(parsed, id)
  const state = validateState(legacy.state, id)
  if (legacy.migrated) {
    // Heal the stored file once; if that fails, keep serving the upgraded
    // in-memory state and retry on the next write. Never reset user content.
    try {
      await storage.write(id, state)
    } catch {}
  }
  return state
}

/** Skill ids come from the repository only: the library is what has been written locally. */
async function listIds(storage: SkillStoragePort): Promise<string[]> {
  const ids = await storage.listIds()
  if (ids.length > LIMITS.maxSkills) {
    fail('LIMIT_EXCEEDED', 'Skill library capacity reached; archive unused skills before adding more')
  }
  return ids
}

function summary(state: SkillState) {
  const snapshot = latestSnapshot(state)
  return {
    skillId: state.skillId,
    title: state.title,
    description: state.description,
    revision: snapshot.revision,
    sections: ['guide', 'experiences'],
    experienceCount: snapshot.experiences.length,
  }
}

/** Local knowledge only. Calls never publish, authorize actions, or verify claims. */
export function createSkillService(options?: SkillServiceOptions) {
  const storage = options?.storage
  const isVisible = options?.isVisible ?? (() => true)
  if (
    !storage ||
    typeof storage.ensureReady !== 'function' ||
    typeof storage.listIds !== 'function' ||
    typeof storage.read !== 'function' ||
    typeof storage.exists !== 'function' ||
    typeof storage.write !== 'function' ||
    typeof storage.lockKey !== 'string' ||
    !storage.lockKey
  ) {
    throw new TypeError('createSkillService requires a skill storage port')
  }

  return {
    async run(args: unknown) {
      if (!isObject(args)) fail('INVALID_ARGUMENT', 'Expected an argument object')
      if (typeof args.action !== 'string' || !own(ACTION_FIELDS, args.action)) {
        fail('INVALID_ARGUMENT', 'Unknown skill action')
      }
      // Accept placeholder fields belonging to sibling actions; ignore them below.
      assertKeys(args, KNOWN_FIELDS)
      // Copy before queuing so caller mutation cannot change validated arguments.
      let cloned: unknown
      try {
        cloned = structuredClone(args)
      } catch {
        fail('INVALID_ARGUMENT', 'Arguments must contain cloneable JSON values')
      }
      if (!isObject(cloned)) fail('INVALID_ARGUMENT', 'Expected an argument object')
      const input = cloned
      if (input.action === 'read') input.section ??= 'guide'
      if (input.action === 'record') input.evidenceRefs ??= []

      let archive: SkillState | null = null
      if (input.action === 'import') {
        // The archive owns its id; sibling action placeholders are ignored.
        if (!isObject(input.archive)) fail('INVALID_ARGUMENT', 'archive must be a single skill JSON object')
        let encoded: string
        try {
          encoded = JSON.stringify(input.archive)
        } catch {
          fail('INVALID_ARGUMENT', 'archive must be JSON')
        }
        if (Buffer.byteLength(encoded) > LIMITS.maxFileBytes) {
          fail('LIMIT_EXCEEDED', 'Archive exceeds the byte limit')
        }
        const archiveId = checkSkillId(input.archive.skillId)
        try {
          archive = validateState(input.archive, archiveId)
        } catch {
          fail('INVALID_ARGUMENT', 'Invalid skill archive; no changes saved')
        }
      }

      const id = input.action === 'list' ? null : checkSkillId(archive ? archive.skillId : input.skillId)
      if (id && !isVisible(id)) fail('NOT_FOUND', 'Skill is not available')

      return serialize(storage.lockKey, async () => {
        await storage.ensureReady()
        const guideRead = input.action === 'read' && input.section === 'guide'
        const transfer = input.action === 'import' || input.action === 'export'
        const offset = transfer ? 0 : integer(input.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 'offset')
        const limit = transfer
          ? LIMITS.defaultPageSize
          : integer(
            input.limit ?? (guideRead ? LIMITS.defaultGuideChars : LIMITS.defaultPageSize),
            1,
            guideRead ? LIMITS.maxReadGuideChars : LIMITS.maxPageSize,
            'limit',
          )

        if (input.action === 'list') {
          const entries: ReturnType<typeof summary>[] = []
          for (const entryId of await listIds(storage)) {
            if (!isVisible(entryId)) continue
            const state = await load(storage, entryId)
            if (state) entries.push(summary(state))
          }
          return paginate(entries, offset, limit)
        }

        if (input.action === 'import' && archive && id) {
          if (await storage.exists(id)) fail('CONFLICT', 'Skill already exists; import never overwrites')
          if ((await listIds(storage)).length >= LIMITS.maxSkills) fail('LIMIT_EXCEEDED', 'Skill library capacity reached')
          await storage.write(id, archive, { exclusive: true })
          return { ...summary(archive), action: 'import', revisionCount: archive.snapshots.length }
        }

        if (input.action === 'create' && id) {
          const title = text(input.title, LIMITS.maxTitleChars, 'title')
          const description = text(input.description, LIMITS.maxDescriptionChars, 'description')
          const guide = text(input.guide, LIMITS.maxGuideChars, 'guide')
          const reason = input.reason === undefined
            ? 'Initial guide written locally'
            : text(input.reason, LIMITS.maxReasonChars, 'reason')
          if (await storage.exists(id)) fail('CONFLICT', 'Skill already exists; use read then revise')
          if ((await listIds(storage)).length >= LIMITS.maxSkills) {
            fail('LIMIT_EXCEEDED', 'Skill library capacity reached; archive unused skills first')
          }
          const state = initialState({ id, title, description, guide, reason, now: new Date().toISOString() })
          await storage.write(id, state)
          return { skillId: id, revision: 1, action: 'create', title, description }
        }

        if (!id) fail('INVALID_ARGUMENT', 'Invalid skillId')
        const state = await load(storage, id)
        if (!state) fail('NOT_FOUND', 'Unknown skillId; use list to discover skills')
        if (input.action === 'export') return state
        const current = latestSnapshot(state)

        if (input.action === 'history') {
          const historyItems = state.snapshots.map(({ guide: _guide, experiences, ...metadata }) => ({
            ...metadata,
            experienceCount: experiences.length,
          }))
          return { skillId: id, title: state.title, revision: current.revision, ...paginate(historyItems, offset, limit) }
        }

        if (input.action === 'read') {
          if (typeof input.section !== 'string' || !READ_SECTIONS.has(input.section)) {
            fail('INVALID_ARGUMENT', 'section must be guide or experiences')
          }
          const revision = input.revision === undefined
            ? current.revision
            : integer(input.revision, 1, Number.MAX_SAFE_INTEGER, 'revision')
          const snapshot = state.snapshots[revision - 1]
          if (!snapshot) fail('NOT_FOUND', 'Revision not found')
          const base = { skillId: id, revision, currentRevision: current.revision, section: input.section }
          if (input.section === 'experiences') return { ...base, ...paginate(snapshot.experiences, offset, limit) }
          const { items, ...page } = paginate(snapshot.guide, offset, limit)
          return { ...base, ...page, content: items }
        }

        if (input.action !== 'record' || input.expectedRevision !== undefined) {
          integer(input.expectedRevision, 1, Number.MAX_SAFE_INTEGER, 'expectedRevision')
          if (input.expectedRevision !== current.revision) {
            fail('CONFLICT', `Expected revision ${input.expectedRevision}; current revision is ${current.revision}`)
          }
        }
        if (state.snapshots.length >= LIMITS.maxRevisions) {
          fail('LIMIT_EXCEEDED', 'Revision capacity reached; no changes saved')
        }

        if (input.action === 'record') {
          const claim = text(input.claim, LIMITS.maxClaimChars, 'claim')
          const evidenceRefs = validateRefs(input.evidenceRefs)
          if (current.experiences.length >= LIMITS.maxExperiences) fail('LIMIT_EXCEEDED', 'Experience capacity reached')
          const revision = current.revision + 1
          const createdAt = new Date().toISOString()
          const experience: SkillExperience = {
            id: `experience-${revision}`,
            claim,
            evidenceRefs,
            status: 'observed',
            createdAt,
          }
          const experiences = cloneExperiences(current.experiences)
          experiences.push(experience)
          const snapshot: SkillSnapshot = {
            revision,
            action: 'record',
            reason: 'Recorded observation (not verified)',
            createdAt,
            guide: current.guide,
            experiences,
          }
          state.snapshots.push(snapshot)
          await storage.write(id, state)
          return { skillId: id, revision, action: 'record', experience }
        }

        const reason = text(input.reason, LIMITS.maxReasonChars, 'reason')
        const revision = current.revision + 1
        const createdAt = new Date().toISOString()
        if (input.action === 'revise') {
          if (input.section !== 'guide') fail('INVALID_ARGUMENT', 'Only guide can be revised')
          const guide = text(input.content, LIMITS.maxGuideChars, 'content')
          const snapshot: SkillSnapshot = {
            revision,
            action: 'revise',
            reason,
            createdAt,
            guide,
            experiences: cloneExperiences(current.experiences),
          }
          state.snapshots.push(snapshot)
          await storage.write(id, state)
          return { skillId: id, revision, action: 'revise' }
        }

        if (input.action === 'rollback') {
          const targetRevision = integer(input.revision, 1, Number.MAX_SAFE_INTEGER, 'revision')
          const source = state.snapshots[targetRevision - 1]
          if (!source) fail('NOT_FOUND', 'Rollback revision not found')
          const snapshot: SkillSnapshot = {
            revision,
            action: 'rollback',
            reason,
            createdAt,
            guide: source.guide,
            experiences: cloneExperiences(source.experiences),
            sourceRevision: source.revision,
          }
          state.snapshots.push(snapshot)
          await storage.write(id, state)
          return { skillId: id, revision, action: 'rollback', sourceRevision: source.revision }
        }

        fail('INVALID_ARGUMENT', 'Unknown skill action')
      })
    },
  }
}

export default createSkillService
