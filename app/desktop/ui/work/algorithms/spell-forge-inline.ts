export type SpellCategory = 'debug' | 'refactor' | 'guard' | 'ship' | 'spark'

export interface SpellLimits {
  readonly maxEntries: number
  readonly maxNameChars: number
  readonly maxHintChars: number
  readonly maxChars: number
  readonly maxFocusChars: number
}

export interface SpellDraft {
  cmd: string
  hint: string
  body: string
  category: SpellCategory
}

export interface SpellSummary {
  readonly cmd: string
  readonly hint: string
}

export interface SpellRecord extends SpellSummary {
  readonly id: string
  readonly body?: string
  readonly category?: string
  readonly revision?: number
  readonly uses?: number
}

export type InlineSpellPhase = 'forging' | 'ready' | 'error' | 'saved' | 'cancelled'

export interface InlineSpellEntry {
  readonly id: string
  readonly threadId: string
  seq: number
  phase: InlineSpellPhase
  rawFocus: string
  focus: string
  focusDirty: boolean
  draft: SpellDraft
  dirty: boolean
  hasCandidate: boolean
  lastCandidateBody: string
  saving: boolean
  error: string
  errorField: 'focus' | 'cmd' | 'hint' | 'body' | 'category' | null
  savedCmd: string
  notice: string
  sourceTitle: string
}

export interface ThreadLike {
  readonly id?: string
  readonly title?: string
  readonly isDraft?: boolean
  readonly historyTruncated?: boolean
  readonly messages?: readonly unknown[]
}

export interface WorkViewLike {
  readonly ready?: boolean
  readonly disconnected?: boolean
  readonly thread?: ThreadLike | null
  readonly state?: {
    readonly threads?: readonly ThreadLike[]
    readonly spells?: readonly SpellSummary[]
  }
}

export type StartEligibility =
  | { readonly ok: true; readonly threadId: string; readonly title: string }
  | { readonly ok: false; readonly reason: 'unavailable' | 'noHistory' }

export type StartConflict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly reason: 'busy' | 'activeDraft' }

export interface ForgeRequestPayload {
  readonly action: 'forge'
  readonly threadId: string
  readonly focus: string
  readonly previous?: string
}

export interface ForgeCandidateInput {
  readonly cmd?: unknown
  readonly hint?: unknown
  readonly body?: unknown
  readonly category?: unknown
}

export type DraftValidationResult =
  | { readonly ok: true; readonly spell: SpellDraft }
  | { readonly ok: false; readonly field: 'cmd' | 'hint' | 'body' | 'category'; readonly message: string }

export type SavePlan =
  | { readonly ok: true; readonly payload: { readonly action: 'save'; readonly spell: SpellDraft } }
  | {
    readonly ok: false
    readonly reason: 'busy' | 'limit' | 'validation'
    readonly field: 'cmd' | 'hint' | 'body' | 'category' | null
    readonly message: string
  }

export interface InlineSpellHelpers {
  readonly countChars: (value: string) => number
  readonly normalizeCmd: (value: unknown) => string
  readonly normalizeCategory: (value: unknown) => SpellCategory
  readonly validateDraft: (
    draft: SpellDraft,
    limits: SpellLimits,
    existing: readonly SpellRecord[],
  ) => DraftValidationResult
}

export function hasThreadHistory(thread: ThreadLike | null | undefined): boolean {
  return Boolean(
    thread?.id &&
    !thread.isDraft &&
    (thread.historyTruncated || !Array.isArray(thread.messages) || thread.messages.length > 0),
  )
}

export function canStartInlineSpell(view: WorkViewLike | null | undefined, hasSpellsApi: boolean): StartEligibility {
  const thread = view?.thread
  if (!view?.ready || view.disconnected || !hasSpellsApi || !thread?.id) {
    return { ok: false, reason: 'unavailable' }
  }
  if (!hasThreadHistory(thread)) {
    return { ok: false, reason: 'noHistory' }
  }
  return { ok: true, threadId: thread.id, title: typeof thread.title === 'string' ? thread.title : '' }
}

export function checkStartConflict(entry: InlineSpellEntry | null | undefined): StartConflict {
  if (!entry || entry.phase === 'saved' || entry.phase === 'cancelled') {
    return { blocked: false }
  }
  if (entry.phase === 'forging' || entry.saving) {
    return { blocked: true, reason: 'busy' }
  }
  if (entry.phase === 'ready' || entry.hasCandidate || entry.dirty || entry.focusDirty) {
    return { blocked: true, reason: 'activeDraft' }
  }
  return { blocked: false }
}

export function createInlineSpellEntry(
  id: string,
  threadId: string,
  rawFocus: string,
  sourceTitle: string,
  seq: number,
): InlineSpellEntry {
  const safeFocus = typeof rawFocus === 'string' ? rawFocus : ''
  return {
    id,
    threadId,
    seq,
    phase: 'forging',
    rawFocus: safeFocus,
    focus: safeFocus.trimEnd(),
    focusDirty: false,
    draft: { cmd: '', hint: '', body: '', category: 'spark' },
    dirty: false,
    hasCandidate: false,
    lastCandidateBody: '',
    saving: false,
    error: '',
    errorField: null,
    savedCmd: '',
    notice: '',
    sourceTitle,
  }
}

export function beginReforge(
  entry: InlineSpellEntry,
  nextSeq: number,
  limits: SpellLimits,
  countChars: (value: string) => number,
): { readonly ok: true; readonly payload: ForgeRequestPayload } | { readonly ok: false; readonly count: number } {
  if (entry.phase === 'forging' || entry.saving || entry.phase === 'cancelled' || entry.phase === 'saved') {
    return { ok: false, count: countChars(entry.focus) }
  }
  const focus = entry.focus.trim()
  const count = countChars(focus)
  if (count > limits.maxFocusChars) {
    return { ok: false, count }
  }
  const previousCandidate = entry.draft.body.trim() || entry.lastCandidateBody.trim()
  const includePrevious = entry.hasCandidate && Boolean(previousCandidate) && countChars(previousCandidate) <= limits.maxChars
  entry.seq = nextSeq
  entry.phase = 'forging'
  entry.saving = false
  entry.error = ''
  entry.errorField = null
  entry.notice = ''
  const payload: ForgeRequestPayload = includePrevious
    ? { action: 'forge', threadId: entry.threadId, focus, previous: previousCandidate }
    : { action: 'forge', threadId: entry.threadId, focus }
  return { ok: true, payload }
}

export function buildInitialForgeRequest(entry: InlineSpellEntry): ForgeRequestPayload {
  return {
    action: 'forge',
    threadId: entry.threadId,
    focus: entry.focus.trim(),
  }
}

export function applyForgeSuccess(
  entry: InlineSpellEntry,
  reqSeq: number,
  reqThreadId: string,
  candidate: ForgeCandidateInput | null | undefined,
  helpers: Pick<InlineSpellHelpers, 'normalizeCmd' | 'normalizeCategory'>,
  emptyCandidateMessage: string,
): boolean {
  if (entry.seq !== reqSeq || entry.threadId !== reqThreadId || entry.phase !== 'forging') return false
  const body = String(candidate?.body ?? '').trim()
  if (!body) {
    return applyForgeError(entry, reqSeq, reqThreadId, emptyCandidateMessage)
  }
  entry.draft = {
    cmd: helpers.normalizeCmd(candidate?.cmd),
    hint: String(candidate?.hint ?? '').trim(),
    body,
    category: helpers.normalizeCategory(candidate?.category),
  }
  entry.lastCandidateBody = body
  entry.hasCandidate = true
  entry.dirty = false
  entry.phase = 'ready'
  entry.saving = false
  entry.error = ''
  entry.errorField = null
  return true
}

export function applyForgeError(
  entry: InlineSpellEntry,
  reqSeq: number,
  reqThreadId: string,
  message: string,
): boolean {
  if (entry.seq !== reqSeq || entry.threadId !== reqThreadId || entry.phase !== 'forging') return false
  // Preserve any existing edited candidate when a reforge fails.
  entry.phase = entry.hasCandidate ? 'ready' : 'error'
  entry.saving = false
  entry.error = message
  entry.errorField = null
  return true
}

export function updateInlineFocus(entry: InlineSpellEntry, nextFocus: string): void {
  if (entry.phase === 'saved' || entry.phase === 'cancelled') return
  if (entry.focus === nextFocus) return
  entry.focus = nextFocus
  entry.focusDirty = true
  if (entry.errorField === 'focus' || entry.error) {
    entry.error = ''
    entry.errorField = null
  }
}

export function updateInlineDraft(entry: InlineSpellEntry, patch: Partial<SpellDraft>): void {
  if (entry.phase !== 'ready' || entry.saving) return
  entry.draft = { ...entry.draft, ...patch }
  entry.dirty = true
  entry.error = ''
  entry.errorField = null
}

export function toExistingSpellRecords(
  loaded: readonly SpellRecord[] | null,
  menuSpells: readonly SpellSummary[] | undefined,
): readonly SpellRecord[] {
  // Settings can rename or remove a command while an inline draft stays open.
  // The live menu reflects those changes immediately, unlike the initial list.
  if (!Array.isArray(menuSpells)) return loaded ?? []
  return menuSpells.map((item, idx) => ({
    id: `__menu__${idx}`,
    cmd: String(item?.cmd ?? ''),
    hint: String(item?.hint ?? ''),
  }))
}

export function beginInlineSave(
  entry: InlineSpellEntry,
  limits: SpellLimits,
  existing: readonly SpellRecord[],
  helpers: Pick<InlineSpellHelpers, 'validateDraft'>,
  limitMessage: string,
): SavePlan {
  if (entry.phase !== 'ready' || entry.saving) {
    return { ok: false, reason: 'busy', field: null, message: '' }
  }
  if (existing.length >= limits.maxEntries) {
    entry.error = limitMessage
    entry.errorField = null
    return { ok: false, reason: 'limit', field: null, message: limitMessage }
  }
  const checked = helpers.validateDraft(entry.draft, limits, existing)
  if (!checked.ok) {
    entry.error = checked.message
    entry.errorField = checked.field
    return { ok: false, reason: 'validation', field: checked.field, message: checked.message }
  }
  entry.saving = true
  entry.error = ''
  entry.errorField = null
  return { ok: true, payload: { action: 'save', spell: checked.spell } }
}

export function applySaveSuccess(
  entry: InlineSpellEntry,
  reqSeq: number,
  reqThreadId: string,
  cmd: string,
): boolean {
  if (entry.seq !== reqSeq || entry.threadId !== reqThreadId || !entry.saving || entry.phase === 'cancelled') {
    return false
  }
  entry.saving = false
  entry.phase = 'saved'
  entry.savedCmd = cmd
  entry.error = ''
  entry.errorField = null
  entry.dirty = false
  entry.focusDirty = false
  return true
}

export function applySaveError(
  entry: InlineSpellEntry,
  reqSeq: number,
  reqThreadId: string,
  message: string,
): boolean {
  if (entry.seq !== reqSeq || entry.threadId !== reqThreadId || !entry.saving || entry.phase === 'cancelled') {
    return false
  }
  entry.saving = false
  entry.phase = 'ready'
  entry.error = message
  entry.errorField = null
  return true
}

export function applyCancel(entry: InlineSpellEntry, nextSeq: number): boolean {
  if (entry.saving) return false
  entry.seq = nextSeq
  entry.phase = 'cancelled'
  entry.saving = false
  entry.error = ''
  entry.errorField = null
  return true
}

export function shouldIgnoreListResult(
  reqSeq: number,
  currentListSeq: number,
  reqDataVersion: number,
  currentDataVersion: number,
): boolean {
  return reqSeq !== currentListSeq || reqDataVersion !== currentDataVersion
}

export function pruneRemovedThreads(
  entries: Map<string, InlineSpellEntry>,
  threads: readonly ThreadLike[] | undefined,
): void {
  if (!Array.isArray(threads)) return
  const alive = new Set<string>()
  for (const thread of threads) {
    if (typeof thread?.id === 'string' && thread.id) alive.add(thread.id)
  }
  for (const threadId of entries.keys()) {
    if (!alive.has(threadId)) entries.delete(threadId)
  }
}
