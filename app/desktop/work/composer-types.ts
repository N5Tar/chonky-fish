export type DraftFileKind = 'image' | 'file' | 'folder' | 'skill'

export interface DraftFile {
  readonly path: string
  readonly kind: DraftFileKind
  readonly mention?: string
}

export interface AssistantTextSelector {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly prefix: string
  readonly suffix: string
}

export interface AssistantCitation extends AssistantTextSelector {
  readonly version: 1
  readonly messageId: string
  readonly threadId?: string
  readonly comment?: string
}

// The selected text is bound to a thread before it becomes a draft.
export interface DraftCitation extends AssistantCitation {
  readonly threadId: string
}

export interface DraftCitationEntry {
  readonly offset: number
  readonly citation: DraftCitation
}

export interface ReplyReference {
  readonly messageId: string
  readonly text: string
  readonly agents: string[]
}

export interface DraftIssueReference {
  readonly id: number
  readonly title: string
}

export interface DecodedDraft {
  readonly text: string
  readonly files: DraftFile[]
  readonly replyTo?: ReplyReference
  readonly citations?: DraftCitationEntry[]
  readonly issue?: DraftIssueReference
  readonly invalidIssue?: true
}

export interface ParsedSpellCommand {
  readonly cmd: string
  readonly appendix: string
}

export interface RebindDraftPredicates {
  readonly hasReply: (messageId: string) => boolean
  readonly hasCitation: (messageId: string) => boolean
}

export interface ResponseAgentRef {
  readonly title: string
  readonly childId: string
}

export interface ReplySource {
  readonly text?: string
  readonly agents?: readonly ResponseAgentRef[]
}

export type ReadReply = (messageId: string) => ReplySource | null | undefined

export interface PromptTextOptions {
  readonly expandCommands?: boolean
}
