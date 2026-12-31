export type ResidentZone = 'preferences' | 'pitfalls' | 'workflows'
export type MemoryZone = ResidentZone | 'episodes'
export type EpisodeLinkStatus = 'active' | 'unknown' | 'disputed' | 'withdrawn'
export type EpisodeSourceRole = 'user' | 'assistant'
export type EpisodeKind = 'result'

export interface EpisodeError extends Error {
  code: string
  field?: string
}

export interface EpisodeLink {
  status: EpisodeLinkStatus
  basis: string
  prior: string | null
  quote?: string
}

export interface EpisodeProvenance {
  sourceRole?: EpisodeSourceRole
  confirmation?: string
  kind?: EpisodeKind
}

export interface EpisodeFields extends EpisodeProvenance {
  topic: string
  action: string
  person: string
  place: string
  date: string | null
  body: string
  workTopics?: string[]
}

export interface EpisodeDoc extends EpisodeFields {
  version: number
  id: string
  sourceId: string
  revision: number
  link: EpisodeLink
  history: EpisodeLink[]
}

export interface EpisodeInput extends EpisodeProvenance {
  sourceId: string
  topic: string
  action: string
  person?: string
  place?: string
  date?: string | null
  body: string
  workTopics?: readonly string[]
}

export interface EpisodeOrigin {
  id: string
  topic: string
  action: string
  date: string | null
  place: string
}

export interface EpisodeEvidence extends EpisodeFields {
  id: string
  revision: number
  relation: EpisodeLinkStatus
  prior?: EpisodeOrigin
}

export type EpisodeRevisionChange =
  | { type: 'unavailable' }
  | { type: 'correct'; basis: string; input: Omit<EpisodeInput, 'sourceId'>; quote?: string }
  | { type: 'confirm'; basis: string; prior: string; quote?: string }
  | { type: 'dispute'; basis: string; quote?: string }
  | { type: 'withdraw'; basis: string }
  | { type: 'undo' }

export interface ResidentEvidence {
  quote: string
  sourceId?: string
  role?: EpisodeSourceRole
}

export interface ResidentPreferenceFields {
  scope: string
  rule: string
}

export interface ResidentPitfallFields {
  scenario: string
  mistake: string
  fix: string
}

export interface ResidentWorkflowFields {
  trigger: string
  steps: string[]
}

export type ResidentSnapshotBase = {
  revision: number
  workTopics?: string[]
  evidence: ResidentEvidence[]
  updatedAt: string
}

export type ResidentSnapshotMap = {
  preferences: ResidentSnapshotBase & ResidentPreferenceFields
  pitfalls: ResidentSnapshotBase & ResidentPitfallFields
  workflows: ResidentSnapshotBase & ResidentWorkflowFields
}

export type ResidentSnapshot<Z extends ResidentZone = ResidentZone> = ResidentSnapshotMap[Z]

export type ResidentEntryMap = {
  preferences: ResidentSnapshot<'preferences'> & {
    id: string
    zone: 'preferences'
    history?: ResidentSnapshot<'preferences'>[]
  }
  pitfalls: ResidentSnapshot<'pitfalls'> & {
    id: string
    zone: 'pitfalls'
    history?: ResidentSnapshot<'pitfalls'>[]
  }
  workflows: ResidentSnapshot<'workflows'> & {
    id: string
    zone: 'workflows'
    history?: ResidentSnapshot<'workflows'>[]
  }
}

export type ResidentEntry<Z extends ResidentZone = ResidentZone> = ResidentEntryMap[Z]

export interface ResidentDocument {
  version: number
  revision: number
  preferences: ResidentEntry<'preferences'>[]
  pitfalls: ResidentEntry<'pitfalls'>[]
  workflows: ResidentEntry<'workflows'>[]
}

export type ResidentDocumentInput = {
  preferences?: readonly Partial<ResidentEntry<'preferences'>>[] | null
  pitfalls?: readonly Partial<ResidentEntry<'pitfalls'>>[] | null
  workflows?: readonly Partial<ResidentEntry<'workflows'>>[] | null
} | null | undefined

export type ResidentChange =
  | {
    op: 'remove'
    zone: ResidentZone
    id?: string
    key?: string
    evidence?: readonly ResidentEvidence[]
  }
  | {
    op: 'classify'
    zone: ResidentZone
    id: string
    expectedRevision: number
    workTopics: readonly string[]
  }
  | {
    op: 'add' | 'update'
    zone: 'preferences'
    id?: string
    fromId?: string
    expectedRevision?: number
    scope: string
    rule: string
    workTopics?: readonly string[]
    evidence: readonly ResidentEvidence[]
  }
  | {
    op: 'add' | 'update'
    zone: 'pitfalls'
    id?: string
    fromId?: string
    expectedRevision?: number
    scenario: string
    mistake: string
    fix: string
    workTopics?: readonly string[]
    evidence: readonly ResidentEvidence[]
  }
  | {
    op: 'add' | 'update'
    zone: 'workflows'
    id?: string
    fromId?: string
    expectedRevision?: number
    trigger: string
    steps: readonly string[]
    workTopics?: readonly string[]
    evidence: readonly ResidentEvidence[]
  }

export interface ResidentApplyOptions {
  createId: () => string
  now?: string
}

export interface ResidentApplyResult {
  doc: ResidentDocument
  changed: boolean
}

export interface WorkTopicOptions {
  maxItems?: number
  maxChars?: number
  strict?: boolean
  code?: string
}

export interface WorkTopicMatchOptions {
  maxActive?: number
  zones?: readonly ResidentZone[]
}

export interface WorkTopicResolveOptions extends WorkTopicMatchOptions {
  maxFollowUpChars?: number
  maxBridgeChars?: number
}

export interface ResidentZoneMetric {
  count: number
  totalCount: number
  chars: number
}

export interface FormatResidentOptions {
  activeTopics?: readonly string[]
}

export interface ResidentFormatResult {
  text: string
  chars: number
  budgetChars: number
  truncated: boolean
  fingerprint: string
  zones: Record<ResidentZone, ResidentZoneMetric>
  omittedCount?: number
  omittedWorkTopics?: string[]
}

export interface ResidentSearchRecord {
  id: string
  zone: ResidentZone
  revision: number
  topic: string
  action: string
  person: string
  place: string
  date: null
  body: string
  workTopics?: string[]
  quote?: string
  [key: string]: unknown
}

export interface SearchableEpisode {
  project?: string | null
  topic?: string | null
  workTopics?: readonly string[] | null
  action?: string | null
  person?: string | null
  place?: string | null
  date?: string | null
  body?: string | null
  prior?: Partial<EpisodeOrigin> | null
}

export interface EpisodeQuery {
  subject: string
  terms: string[]
  action: string
  place: string
  time: string[]
  modifiers: string[]
  field: string
}

export interface ToolSchemaProperty {
  type: string
  description?: string
  maxLength?: number
  maxItems?: number
  minimum?: number
  enum?: string[]
  items?: { type: string; minLength: number; maxLength: number }
}

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, ToolSchemaProperty>
      required: string[]
      additionalProperties: false
    }
  }
}

export interface ExtractionMessage {
  sourceId: string
  text: string
  role?: EpisodeSourceRole
}

export interface ExtractedFact extends EpisodeFields {
  sourceId: string
}

export type ExtractedResidentOp =
  | {
    op: 'remove'
    zone: ResidentZone
    id: string
    key: string
    evidence: ResidentEvidence[]
  }
  | {
    op: 'add' | 'update'
    zone: 'preferences'
    id?: string
    scope: string
    rule: string
    workTopics?: string[]
    evidence: ResidentEvidence[]
  }
  | {
    op: 'add' | 'update'
    zone: 'pitfalls'
    id?: string
    scenario: string
    mistake: string
    fix: string
    workTopics?: string[]
    evidence: ResidentEvidence[]
  }
  | {
    op: 'add' | 'update'
    zone: 'workflows'
    id?: string
    trigger: string
    steps: string[]
    workTopics?: string[]
    evidence: ResidentEvidence[]
  }

export interface ExtractedClassification {
  op: 'classify'
  zone: ResidentZone
  id: string
  expectedRevision: number
  workTopics: string[]
}

export interface ExtractionBatch {
  resident: ExtractedResidentOp[]
  classifications: ExtractedClassification[]
  events: ExtractedFact[]
}

export interface SkillDocument {
  name: string
  description: string
  content: string
  body: string
}

export interface MemoryPromptContext {
  memoryEnabled?: boolean
  memoryRoot?: string
}
