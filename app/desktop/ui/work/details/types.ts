import type { ContextUsage } from '../algorithms/context.ts'
import type { DetailsLayoutLimits, GitActionOp, GitOptionKey, GitOptionsInput } from '../algorithms/details.ts'

export interface DetailsCacheLimits {
  readonly maxGitCache: number
  readonly maxScriptsCache: number
  readonly maxThreadCache: number
  readonly maxBranchCache: number
  readonly now?: () => number
}

export interface DetailsLimits extends DetailsLayoutLimits, DetailsCacheLimits {
  readonly maxFiles: number
  readonly maxPatchBytes: number
  readonly maxStatBytes: number
  readonly maxScripts: number
  readonly maxCommandChars: number
  readonly maxLabelChars: number
  readonly maxLogChars: number
  readonly maxJobs: number
  readonly maxConfigBytes: number
  readonly statusIntervalMs: number
  readonly terminalIntervalMs: number
  readonly scanTimeoutMs: number
  readonly serviceCacheMs: number
  readonly stopTimeoutMs: number
  readonly maxSubrepos: number
}

export interface GitDiffFile {
  readonly path: string
  readonly added: number
  readonly deleted: number
  readonly binary?: boolean
}

export interface GitEntry {
  readonly path: string
  readonly status: string
}

export interface GitPr {
  readonly number?: number
  readonly title: string
  readonly url: string
}

export interface GitInfo extends GitOptionsInput {
  readonly repo: boolean
  readonly quick: GitOptionKey
  readonly dirty: number
  readonly entries: readonly GitEntry[]
  readonly files: readonly GitDiffFile[]
  readonly branch: string
  readonly primary?: boolean
  readonly main?: string
  readonly remote?: string | null
  readonly upstream?: string | null
  readonly version: string
  readonly compare: string
  readonly base?: string
  readonly refs: readonly string[]
  readonly count: number
  readonly added: number
  readonly deleted: number
  readonly binary?: boolean
  readonly partial?: boolean
  readonly ahead?: number
  readonly behind?: number
  readonly pr?: GitPr | null
  readonly forge?: string | null
}

export type DetailsScriptIcon = 'play' | 'test' | 'build' | 'debug' | 'configure' | 'lint'

export interface DetailsScript {
  readonly id?: string
  readonly name: string
  readonly command: string
  readonly icon: DetailsScriptIcon
  readonly shortcut?: string
  readonly previewUrl?: string
  readonly autoOpenPreview?: boolean
  readonly runOnWorktreeCreate?: boolean
  readonly async?: boolean
  readonly stopOnSettle?: boolean
  readonly runOnSettle?: boolean
}

export interface DetailsJob {
  readonly id: string
  readonly name: string
  readonly finished?: boolean
  readonly code?: number | null
  readonly preview?: string
  readonly log?: string
}

export interface DetailsServer {
  readonly pid: number
  readonly port: number
  readonly host: string
  readonly name: string
  readonly source: string
  readonly url: string
  readonly jobId?: string
}

export interface DetailsRuntime {
  readonly servers: readonly DetailsServer[]
  readonly jobs: readonly DetailsJob[]
}

export interface DetailsRepository {
  readonly name: string
  readonly branch: string
  readonly dirty: number
  readonly pinned?: boolean
}

export interface DetailsUsage {
  readonly total?: number | null
  readonly primary?: number | null
  readonly secondary?: number | null
}

export interface DetailsInfo {
  readonly cwd: string
  readonly tree?: boolean
  readonly git?: GitInfo
  readonly gitError?: string
  readonly scripts: readonly DetailsScript[]
  readonly usage?: DetailsUsage
  readonly repositories?: readonly DetailsRepository[]
}

export interface DetailsEditor {
  readonly id: string
  readonly label: string
  readonly icon: string
  readonly terminal?: boolean
}

export interface DetailsSettings {
  readonly hidden?: readonly string[]
  readonly preferred?: string
  readonly [key: string]: unknown
}

export interface DetailsPrefs {
  settings: DetailsSettings
  readonly editors: readonly DetailsEditor[]
  readonly folderId?: string
  readonly folderLabel?: string
}

export interface DetailsAgentItem {
  readonly id: string
  readonly role?: string
  readonly title?: string
  readonly summary?: string
  readonly status?: string
  readonly agentHistory?: boolean
  readonly agentRevision?: number | string
  readonly provider?: string
  readonly agentInstanceId?: string
  readonly agentModel?: string
  readonly agentRole?: string
  readonly agentAvatar?: string
}

export interface DetailsProject {
  readonly id: string
  readonly path?: string
  readonly name?: string
  readonly scratch?: boolean
  readonly unavailable?: boolean
}

export interface DetailsThread {
  readonly id: string
  readonly projectId?: string
  readonly workspaceId?: string
  readonly worktreePath?: string | null
  readonly worktreeUnavailable?: boolean
  readonly worktreeCleaned?: boolean
  readonly envMode?: string
  readonly status?: string
  readonly turnId?: string
  readonly isDraft?: boolean
  readonly contextUsage?: ContextUsage | null
  readonly messages?: readonly DetailsAgentItem[]
}

export interface DetailsViewState {
  readonly details?: boolean
  readonly panelRevision?: number
  readonly deviceName?: string
  readonly projects?: readonly DetailsProject[]
  readonly threads?: readonly DetailsThread[]
}

export interface DetailsView {
  readonly ready?: boolean
  readonly disconnected?: boolean
  readonly persisted?: boolean
  readonly project?: DetailsProject | null
  readonly thread?: DetailsThread | null
  readonly state?: DetailsViewState | null
  readonly git?: { readonly currentBranch?: string } | null
}

export interface SessionKeys {
  readonly projectId: string
  readonly projectPath: string
  readonly threadId: string
  readonly workspaceId: string
  readonly cwd: string
  readonly terminalOnly: boolean
  readonly sessionKey: string
  readonly gitKey: string
}

export interface DetailsCachePayload {
  readonly cwd?: string
  readonly tree?: boolean
  readonly git?: GitInfo
  readonly gitError?: string
  readonly scripts?: readonly DetailsScript[]
  readonly usage?: DetailsUsage
  readonly repositories?: readonly DetailsRepository[]
  readonly servers?: readonly DetailsServer[]
  readonly jobs?: readonly DetailsJob[]
}

export type DetailsModal =
  | { readonly type: 'git'; readonly op: GitActionOp; readonly git: GitInfo; readonly repository?: string; readonly cwd?: string }
  | { readonly type: 'changes'; readonly git: GitInfo; readonly repository?: string; readonly cwd?: string }
  | { readonly type: 'script'; readonly script?: DetailsScript; readonly imports?: readonly DetailsScript[]; readonly repository?: string; readonly cwd?: string }
  | { readonly type: 'delete'; readonly script: DetailsScript; readonly repository?: string; readonly cwd?: string }
  | { readonly type: 'terminal'; readonly id: string; readonly name?: string; readonly repository?: string; readonly cwd?: string }

export type DetailsMenuType = 'directory' | 'custom' | 'editors' | 'git' | 'scripts'

export interface DetailsMenu {
  readonly type: DetailsMenuType
  readonly anchor: HTMLElement
  readonly x?: number
  readonly y?: number
}

export type DetailsOptionKey =
  | 'environment'
  | 'openIn'
  | 'terminal'
  | 'scripts'
  | 'branch'
  | 'gitActions'
  | 'changes'
  | 'servers'
  | 'agents'
  | 'usage'
  | 'context'

export interface DetailsRequestInput {
  readonly action: string
  readonly [key: string]: unknown
}

export interface DetailsResponse {
  readonly cwd?: string
  readonly tree?: boolean
  readonly git?: GitInfo
  readonly gitError?: string
  readonly scripts?: readonly DetailsScript[]
  readonly usage?: DetailsUsage
  readonly repositories?: readonly DetailsRepository[]
  readonly servers?: readonly DetailsServer[]
  readonly jobs?: readonly DetailsJob[]
  readonly text?: string
  readonly truncated?: boolean
  readonly preview?: string
  readonly id?: string
}

export type DetailsRequestFn = (input: DetailsRequestInput) => Promise<DetailsResponse>

export interface DetailsWorkspace {
  view(): DetailsView
  details(input: DetailsRequestInput): Promise<DetailsResponse>
  loadRefs(force?: boolean): void
}

export interface DetailsBranches {
  close(): void
  openWorkspace(anchor: HTMLElement): void
  openBranch(anchor: HTMLElement): void
}

export interface DetailsTimeline {
  openAgent(trigger: HTMLElement, item: DetailsAgentItem): void
}

export interface StaleError extends Error {
  stale?: boolean
}

export interface DetailsHandle {
  sync(view: DetailsView): void
}

declare global {
  const __DETAILS__: DetailsLimits
}
