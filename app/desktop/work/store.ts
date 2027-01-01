/** Work-only SQLite projections. Provider objects and native references never enter a snapshot. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { createI18n, isLocalePreference } from '../../shared/i18n/index.ts'
import { readResolvedLocale, writeLocalePreference } from '../../shared/i18n/storage.ts'
import { modelMessage, rejectModel } from '../providers/errors.ts'
import { apiConnections } from '../providers/api.ts'
import { packCatalogs } from '../providers/algorithms/catalog-wire.ts'
import { apiId, connectionNames, conversationId, validApiModel, type CatalogEdit } from '../providers/algorithms/catalog.ts'
import type { StorageService } from '../storage/service.ts'
import { createObservationPipeline, createScopedEventBus } from '../observability/pipeline.ts'
import { contextObservationLengths, createContextObservationStore } from './context-observation.ts'
import type { ContextObservation } from './context-observation.ts'
import type { CallMonitorContextLengths } from './algorithms/call-monitor.ts'
import type { TaskAnalysisData } from './call-monitor-types.ts'
import { createMonitorDashboardPrebuilder, parseMonitorQuery, readMonitorDashboard, readMonitorTaskAnalysis } from './monitor-dashboard.ts'
import { readMonitorHealth } from './monitor-health.ts'
import { createMonitorUsageReader } from './usage/monitor.ts'
import { createAnalysisScheduler } from './analysis/scheduler.ts'
import { createTaskAnalysis } from './analysis/task-analysis.ts'
import type { TaskAnalysisQuick } from './analysis/task-analysis.ts'
import type { WorkTurnObservation } from './turn-observation.ts'
import { bindProject, createProjectValidator, validateProject } from './project.ts'
import type { QuestionAnswer } from './algorithms/answers.ts'
import { decodeDraft } from './algorithms/composer.ts'
import { HANDOFF_INPUT_PREFIX, validateOrigin } from './algorithms/companion-handoff.ts'
import { plainDraftText } from './algorithms/citations.ts'
import { correctMessage, forkThread, installHistoryViews, type ForkResult } from './forks.ts'
import { checkouts, type CheckoutsRunner, type CheckoutUpdateRequest } from './checkouts.ts'
import { isValidSettledRetentionDays } from './algorithms/settled-retention.ts'
import { startSettledRetention } from './settled-retention.ts'
import { scratchFolders } from './scratch.ts'
import { now, openDatabase, readAgentConcurrency, reject, WorkError } from './database.ts'
import { decodeStepBody } from './algorithms/step-codec.ts'
import { timeline, titleOf, type TimelineControlRequest, type TimelineStartResult } from './timeline.ts'
import { agentReader, createAgyAgentRecovery, legacyAgent, type AgentReaderRunner, type AgyRecoveryRunner } from './agent-threads.ts'
import type { AgentThreadMessage } from './background-types.ts'
import { textGeneration, type TextGenerationRunner, type TextHandleInput } from './text-generation.ts'
import { validPrices } from './algorithms/usage-settings.ts'
import { providerSettings, type ProviderRunnerPort, type ProviderSettingsInput } from './provider-settings.ts'
import { driverOf, providerId } from './algorithms/provider-settings.ts'
import { providers } from './manifest.ts'
import type { DriverId } from './drivers.ts'
import type { TurnOptions, TurnResult, UsageConfigItem } from './executor-types.ts'
import type { UsageQueryInput, UsageQueryMode } from './usage/service.ts'
import { isEffort, isModelId } from './models.ts'
import { workIssues } from './issues.ts'
import { createSpellbook, validateSpellInput, type SpellbookHandleInput } from './spellbook.ts'
import { forgeSpell } from './spell-forge.ts'
import { createMemories, type MemoryHandleInput, type MemoryListResponse, type MemoryStatus } from './memories/index.ts'
import { scheduledWork } from './scheduled-tasks.ts'
import { applyThreadSettle, createCompanionHandoff, notifyThreadSettled } from './companion-handoff.ts'
import { isFixedAgentAvatarId, type AgentAvatarId } from './algorithms/agent-avatars.ts'
import { defaultAgentRoles, isValidAgentConcurrency, normalizeAgentRole } from './algorithms/agent-routing.ts'
import { monitorCalls, monitorContext } from './algorithms/call-monitor.ts'
import { commands, type WorkCommandType } from './commands.ts'
import type { MonitorEvent, MonitorLimits } from './background-types.ts'
import type { createDetails, CreateDetailsOptions, DetailsRequest } from './details/index.ts'

const limits = DESKTOP.work
const IDENTIFIER_RE = /^[A-Za-z0-9_.:-]+$/
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

const BOOLEAN_KEYS: ReadonlySet<string> = new Set(['startFromOrigin', 'isRemote', 'create', 'deleteWorktree', 'settled', 'pinned'])
const NOTICE_KINDS: ReadonlySet<string> = new Set(['needs_attention', 'completed', 'failed'])
const NOTICE_LEVELS: ReadonlySet<string> = new Set(['off', 'attention', 'all'])
const ACTIVE_TURN_STATUSES: ReadonlySet<string> = new Set(['starting', 'running', 'waiting', 'cancelling'])
const ISSUE_READ_ACTIONS: ReadonlySet<string> = new Set(['read', 'preview', 'visuals'])
const STORAGE_ACTIONS: ReadonlySet<string> = new Set(['status', 'scan', 'cancel', 'clearCache'])
const USAGE_MODES: ReadonlySet<string> = new Set(['index', 'limits', 'history'])
const USAGE_METRICS: ReadonlySet<string> = new Set(['cost', 'tokens', 'limits'])
const USAGE_PERIODS: ReadonlySet<number> = new Set(limits.usage.periods)
const PROVIDER_REFRESH_ACTIONS: ReadonlySet<string> = new Set(['delete', 'save', 'reset', 'login', 'logout'])
const TEXT_GEN_REFRESH_OPS: ReadonlySet<string> = new Set(['select', 'remove', 'connect'])
const RESERVE_CHECK_TYPES: ReadonlySet<string> = new Set([
  'saveDraft', 'saveSessionDraft', 'createThread', 'forkThread', 'correctMessage',
  'renameThread', 'openProject', 'openScratch', 'followUp', 'manageFollowUp', 'issues', 'spells',
])
const TURN_EXPECTED_KEYS = ['expectedProvider', 'expectedProjectId', 'expectedModel', 'expectedEffort', 'expectedWorkspaceId'] as const
const DRAFT_OPTIONAL_KEYS = ['model', 'effort', 'modelGeneration'] as const
const ROLE_REQUIRED_KEYS = ['id', 'title', 'providerId', 'model', 'effort', 'whenToUse'] as const
const ROLE_ALLOWED_KEYS: ReadonlySet<string> = new Set([...ROLE_REQUIRED_KEYS, 'avatarId'])
const MEMORY_SIMPLE_ACTIONS: ReadonlySet<string> = new Set(['status', 'importHistory', 'reset'])
const TRIGGER_EVENTS = { i: 'INSERT', u: 'UPDATE', d: 'DELETE' } as const
const HISTORY_TRIGGERS: readonly (readonly [string, 'i' | 'u' | 'd', string])[] = (() => {
  const markId = (expr: string) => `INSERT INTO temp._histDirty(id) SELECT ${expr} WHERE NOT EXISTS(SELECT 1 FROM temp._histDirty WHERE id=${expr});`
  const markQuery = (sql: string) => `INSERT INTO temp._histDirty(id) SELECT DISTINCT x FROM (${sql}) WHERE NOT EXISTS(SELECT 1 FROM temp._histDirty WHERE id=x);`
  const markMsg = (expr: string) => markQuery(`SELECT m.threadId x FROM message m WHERE m.id=${expr} UNION SELECT h.threadId x FROM message m JOIN forkHistory h ON h.turnId=m.turnId WHERE m.id=${expr}`)
  const markHandoff = (expr: string) => markQuery(`SELECT c.threadId x FROM turn c WHERE c.forkHandoffFrom=${expr} UNION SELECT h.threadId x FROM turn c JOIN forkHistory h ON h.turnId=c.id WHERE c.forkHandoffFrom=${expr}`)
  return [
    ['message', 'i', `${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=NEW.turnId')}`],
    ['message', 'u', `${markId('OLD.threadId')} ${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId IN (OLD.turnId,NEW.turnId)')}`],
    ['message', 'd', `${markId('OLD.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=OLD.turnId')}`],
    ['turn', 'i', `${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=NEW.id')}`],
    ['turn', 'u', `${markId('OLD.threadId')} ${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId IN (OLD.id,NEW.id)')} ${markHandoff('OLD.id')} ${markHandoff('NEW.id')}`],
    ['turn', 'd', `${markId('OLD.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=OLD.id')} ${markHandoff('OLD.id')}`],
    ['stepInfo', 'i', markMsg('NEW.messageId')],
    ['stepInfo', 'u', `${markMsg('OLD.messageId')} ${markMsg('NEW.messageId')}`],
    ['stepInfo', 'd', markMsg('OLD.messageId')],
    ['agentThread', 'i', markMsg('NEW.messageId')],
    ['agentThread', 'u', `${markMsg('OLD.messageId')} ${markMsg('NEW.messageId')}`],
    ['agentThread', 'd', markMsg('OLD.messageId')],
    ['forkHistory', 'i', markId('NEW.threadId')],
    ['forkHistory', 'u', `${markId('OLD.threadId')} ${markId('NEW.threadId')}`],
    ['forkHistory', 'd', markId('OLD.threadId')],
  ]
})()

type SqlRow = Record<string, SQLOutputValue>
type MutateRequest = Record<string, unknown> & { type: WorkCommandType; requestId: string }

interface ProviderModelInfo {
  readonly id: string
  readonly name?: string
  readonly displayName?: string
  readonly efforts?: readonly string[]
  readonly defaultEffort?: string
  readonly hidden?: boolean
  readonly favorite?: boolean
}
export interface ProviderHealthInfo {
  readonly available: boolean
  readonly enabled?: boolean
  readonly checking?: boolean
  readonly reason?: string
  readonly model?: string
  readonly name?: string
  readonly displayName?: string
  readonly driver?: string
  readonly generation?: string
  readonly modelsStatus?: string
  readonly removed?: readonly string[]
  readonly overrides?: Readonly<Record<string, boolean | undefined>>
  readonly models?: readonly ProviderModelInfo[]
}
export interface WorkspaceRunner extends
  AgyRecoveryRunner,
  Partial<ProviderRunnerPort>,
  TextGenerationRunner,
  Omit<CheckoutsRunner, 'branchName'> {
  run?(options: TurnOptions): Promise<TurnResult>
  inspect(id: string, projectId?: string | null): ProviderHealthInfo
  notices(): boolean
  agentEnabled?(driver: string): boolean
  background?(): boolean
  agentThreads?: (params: Record<string, unknown>) => Promise<readonly unknown[] | null | undefined>
  usage?: ((input: UsageQueryInput, configs: UsageConfigItem[]) => Promise<unknown>) | null
  onHealthChange?: (listener: () => void) => void
  retryHealth?: () => void
  refreshModels?: (onChange: () => void, onlyMissing: boolean) => void
  registerAgentStop?: (providerId: string, stop: () => void) => () => void
  close?: () => Promise<unknown> | void
}
export interface WorkspaceQuick {
  handle(request: Record<string, unknown>): unknown
  status?: TaskAnalysisQuick['status']
  decideReady?: TaskAnalysisQuick['decideReady']
  acquire?: TaskAnalysisQuick['acquire']
  onStateChange?: (() => void) | undefined
}
type DetailsPanel = ReturnType<typeof createDetails>
type WorkspaceDetailsRef = Pick<DetailsPanel, 'handle' | 'removed' | 'close'> &
  Partial<Pick<DetailsPanel, 'hasRunningJobs' | 'settled' | 'command' | 'created' | 'record'>>
export interface OpenWorkspaceOptions {
  readonly directory: string
  readonly protectedRoots: readonly string[]
  readonly runner?: WorkspaceRunner
  readonly details?: ((options: CreateDetailsOptions & { readonly runner?: WorkspaceRunner }) => WorkspaceDetailsRef) | null
  readonly detailsEnabled?: () => boolean
  readonly issuesEnabled?: () => boolean
  readonly memoriesEnabled?: () => boolean
  readonly scheduleEnabled?: () => boolean
  readonly handoffEnabled?: () => boolean
  readonly reportEnabled?: () => boolean
  readonly providerDrivers?: readonly string[]
  readonly allowTextGeneration?: boolean
  readonly modelsFile?: string
  readonly modelsEnabled?: () => boolean
  readonly quick?: WorkspaceQuick | null
  readonly storage?: StorageService | null
  readonly clock?: { readonly now: () => number; readonly setTimeout?: typeof setTimeout; readonly clearTimeout?: typeof clearTimeout }
  readonly monitorLimits?: MonitorLimits
  readonly onMonitorEvent?: (event: MonitorEvent) => void
}
export interface Workspace {
  handle(request: unknown): unknown
  handleScheduledWork?: (frame: unknown) => unknown
  handleCompanion?: (frame: unknown) => unknown
  handleReportRead?: (frame: unknown) => unknown
  subscribe(callback: (event: unknown) => void): void
  close(): Promise<void>
}
interface ProjectRow { id: string; name: string; path: string; device: string; inode: string; scratch: number; pinned: number }
interface DraftRow { projectId: string; provider: string; model: string; effort: string; turnId: string | null }
interface ProjectedHistoryItem {
  id: string; turnId: string; role: string; title: string; status: string
  steeredAt?: string; phase?: string; provider: string; inputId?: string
  agentHistory?: true; agentRevision?: number; agentInstanceId?: string; agentModel?: string | null
  agentRole?: string; agentAvatar?: AgentAvatarId; text: string | null
  kind?: string; summary?: string; startedAt?: number; exitCode?: number; durationMs?: number
  viewedImagePath?: string; appId?: string
  forkHandoff?: { from: { provider: SQLOutputValue; model: SQLOutputValue }; to: { provider: SQLOutputValue; model: SQLOutputValue } }
}
interface TurnTiming { startedAt: string | null; completedAt: string }
interface HistoryRowEntry { readonly item: ProjectedHistoryItem; readonly itemBytes: number; readonly timing: TurnTiming | null; readonly timingPairBytes: number }
interface HistoryPage { messages: ProjectedHistoryItem[]; historyTruncated: boolean; completedTurns: Record<string, TurnTiming> }
interface HistoryCacheEntry { rows: HistoryRowEntry[] | null; hasMore: boolean; hasVisible: boolean | null; cachedLimit: number; providers: string[] | null; cacheBytes: number }

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const str = (value: SQLOutputValue | undefined): string => typeof value === 'string' ? value : ''
const nullStr = (value: SQLOutputValue | undefined): string | null => typeof value === 'string' ? value : null
const num = (value: SQLOutputValue | undefined): number => typeof value === 'number' ? value : Number(value ?? 0)
const nullNum = (value: SQLOutputValue | undefined): number | null => typeof value === 'number' ? value : null
const toProviderRunnerPort = (runner: WorkspaceRunner): ProviderRunnerPort => {
  const requireFn = <T>(fn: T | undefined, name: string): T => {
    if (typeof fn !== 'function') throw new TypeError(`runner.${name} is not a function`)
    return fn
  }
  return {
    configure: value => requireFn(runner.configure, 'configure').call(runner, value),
    inspect: id => runner.inspect(id),
    status: id => requireFn(runner.status, 'status').call(runner, id),
    reconfigure: (id, restart) => requireFn(runner.reconfigure, 'reconfigure').call(runner, id, restart),
    scheduleChecks: seconds => requireFn(runner.scheduleChecks, 'scheduleChecks').call(runner, seconds),
    checkProviders: () => requireFn(runner.checkProviders, 'checkProviders').call(runner),
    manageProvider: (id, operation) => requireFn(runner.manageProvider, 'manageProvider').call(runner, id, operation),
    releaseInstance: id => runner.releaseInstance?.(id),
  }
}
const toSpellHandleInput = (input: Record<string, unknown>): SpellbookHandleInput => {
  const action = typeof input.action === 'string' ? input.action : ''
  const spell = isRecord(input.spell) &&
    typeof input.spell.cmd === 'string' && typeof input.spell.hint === 'string' &&
    typeof input.spell.body === 'string' && typeof input.spell.category === 'string'
    ? { cmd: input.spell.cmd, hint: input.spell.hint, body: input.spell.body, category: input.spell.category }
    : undefined
  return {
    action,
    ...(typeof input.id === 'string' && { id: input.id }),
    ...(typeof input.revision === 'number' && { revision: input.revision }),
    ...(spell && { spell }),
  }
}
const isQuestionAnswer = (value: unknown): value is QuestionAnswer =>
  value === null || typeof value === 'string' || (Array.isArray(value) && value.every(n => typeof n === 'number'))
const optStr = (value: unknown): boolean => value === undefined || typeof value === 'string'
const optBool = (value: unknown): boolean => value === undefined || typeof value === 'boolean'
const optNum = (value: unknown): boolean => value === undefined || typeof value === 'number'
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const isStringRecord = (value: unknown): value is Record<string, string> => {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i++) {
    if (typeof Object.getOwnPropertyDescriptor(value, keys[i])?.value !== 'string') return false
  }
  return true
}
const isCatalogEdit = (value: unknown): value is CatalogEdit =>
  isRecord(value) && typeof value.action === 'string' && optStr(value.id) && optStr(value.name) && optNum(value.offset)
function assertProviderSettingsInput(input: Record<string, unknown>): asserts input is Record<string, unknown> & ProviderSettingsInput {
  if (typeof input.action !== 'string') reject('未知的提供方操作。')
  if (input.generation !== undefined && typeof input.generation !== 'string') rejectModel('reopen')
  if (!optStr(input.id)) reject('实例 ID 只能使用字母、数字、短横线和下划线。')
  if (!optNum(input.seconds)) {
    reject('请输入 0，或 ' + limits.providerSettings.minCheckSeconds + ' 到 ' + limits.providerSettings.maxCheckSeconds + ' 之间的整数。')
  }
  if (input.projects !== undefined && !isStringArray(input.projects)) reject('项目设置无效。')
  if (input.enabled !== undefined && input.enabled !== null && typeof input.enabled !== 'boolean') reject('项目设置无效。')
  if (input.config !== undefined && !isRecord(input.config)) reject('提供方配置无效。')
}
function assertTextHandleInput(input: Record<string, unknown>): asserts input is Record<string, unknown> & TextHandleInput {
  if (typeof input.op !== 'string') rejectModel('operation')
  if (input.revision !== undefined && typeof input.revision !== 'string') rejectModel('changed')
  if (input.provider !== undefined && input.provider !== null && typeof input.provider !== 'string') rejectModel('choose')
  if (input.generation !== undefined && typeof input.generation !== 'string') {
    rejectModel(providerId(input.provider) ? 'account' : 'changed')
  }
  if (!optStr(input.model)) rejectModel('choose')
  if (!optStr(input.id)) rejectModel('changed')
  if (!optStr(input.kind) || !optStr(input.name) || !optStr(input.endpoint) || !optStr(input.key)) rejectModel('nameKey')
  if (!optBool(input.clearKey) || !optBool(input.discover)) rejectModel('operation')
  if (input.models !== undefined && !isStringArray(input.models)) rejectModel('invalidIds')
  if ((input.hidden !== undefined && !isStringArray(input.hidden)) ||
      (input.favorites !== undefined && !isStringArray(input.favorites)) ||
      (input.modelOrder !== undefined && !isStringArray(input.modelOrder))) rejectModel('badList')
  if (input.labels !== undefined && !isStringRecord(input.labels)) rejectModel('badName')
  if (!optNum(input.contextWindow)) rejectModel('badContext')
  if (!optBool(input.enabled)) rejectModel('badEnabled')
  if (input.catalogEdit !== undefined && !isCatalogEdit(input.catalogEdit)) rejectModel('changed')
  if (!optStr(input.threadId) || !optStr(input.projectId) || !optStr(input.text)) rejectModel('operation')
}
type MutateResult =
  | (ForkResult & { readonly afterCommit?: () => void })
  | TimelineStartResult
  | ({ readonly afterCommit?: () => void } & Record<string, unknown>)

const toAgentReaderRunner = (runner: WorkspaceRunner): AgentReaderRunner => ({
  get agentThreads() {
    const fn = runner.agentThreads
    if (!fn) return undefined
    return async (params: Record<string, unknown>) => {
      const rows = await fn.call(runner, params)
      if (rows == null) return rows
      if (!Array.isArray(rows)) return undefined
      return rows.flatMap(entry => {
        if (!isRecord(entry) || !Array.isArray(entry.messages)) return []
        return [{
          ...(typeof entry.id === 'string' && { id: entry.id }),
          ...(typeof entry.name === 'string' && { name: entry.name }),
          ...(typeof entry.status === 'string' && { status: entry.status }),
          ...(typeof entry.agentAvatar === 'string' && { agentAvatar: entry.agentAvatar }),
          ...(typeof entry.truncated === 'boolean' && { truncated: entry.truncated }),
          messages: entry.messages as readonly AgentThreadMessage[],
        }]
      })
    }
  },
})
const asProjectRow = (row: SqlRow): ProjectRow => ({
  id: str(row.id), name: str(row.name), path: str(row.path),
  device: str(row.device), inode: str(row.inode), scratch: num(row.scratch), pinned: num(row.pinned),
})
const asDraftRow = (row: SqlRow): DraftRow => ({
  projectId: str(row.projectId), provider: str(row.provider), model: str(row.model),
  effort: str(row.effort), turnId: nullStr(row.turnId),
})
const isDriverId = (value: unknown): value is DriverId => typeof value === 'string' && Object.hasOwn(providers, value)
const toUsageQueryInput = (input: Record<string, unknown>): UsageQueryInput | null => {
  const { mode, days, prices, refresh, instance, provisional } = input
  if (typeof mode !== 'string' || !USAGE_MODES.has(mode) || typeof days !== 'number' || !USAGE_PERIODS.has(days)) return null
  if (prices !== undefined && !validPrices(prices, limits.maxModelNameChars)) return null
  return {
    mode: mode as UsageQueryMode,
    days,
    ...(prices !== undefined && { prices }),
    ...(typeof refresh === 'boolean' && { refresh }),
    ...(typeof instance === 'string' && { instance }),
    ...(typeof provisional === 'boolean' && { provisional }),
  }
}
const toMemoryInput = (input: Record<string, unknown>): MemoryHandleInput | null => {
  const action = input.action
  if (typeof action === 'string' && MEMORY_SIMPLE_ACTIONS.has(action)) {
    return Object.keys(input).length === 1 ? { action: action as 'status' | 'importHistory' | 'reset' } : null
  }
  if (action === 'list') {
    if (!Object.keys(input).every(k => k === 'action' || k === 'offset')) return null
    if (!Object.hasOwn(input, 'offset')) return { action: 'list' }
    return typeof input.offset === 'number' ? { action: 'list', offset: input.offset } : null
  }
  if (action === 'setSettings' && Object.keys(input).length === 2 && typeof input.useMemories === 'boolean') {
    return { action: 'setSettings', useMemories: input.useMemories }
  }
  return null
}

// macOS's display name can contain spaces and Unicode that its DNS name loses.
// Resolve it once in the work host, without gating the first SQLite snapshot.
let computerName: Promise<string> | undefined
function localDeviceName(onChange: () => void): () => string {
  let name = hostname().replace(/\.local\.?$/i, '')
  if (process.platform === 'darwin') {
    computerName ??= new Promise<string>(resolve => {
      execFile('/usr/sbin/scutil', ['--get', 'ComputerName'], {
        cwd: '/', env: {}, timeout: limits.availabilityTimeoutMs, maxBuffer: limits.maxPathChars,
      }, (error, output) => resolve(error ? '' : output.trim()))
    }).catch(() => '')
    computerName.then(value => {
      if (!value || value === name || CONTROL_CHARS_RE.test(value)) return
      name = value
      onChange()
    })
  }
  return () => name
}

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= limits.maxRequestIdChars && IDENTIFIER_RE.test(value)
const size = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
const PAGE_TRUE_BYTES = size({ messages: [], historyTruncated: true, completedTurns: {} })
const PAGE_FALSE_BYTES = size({ messages: [], historyTruncated: false, completedTurns: {} })
const RECENT_COLUMNS = `SELECT m.id,m.turnId,m.role,m.title,m.status,m.steeredAt,m.phase,t.provider,
  CASE WHEN m.role='user' AND m.steeredAt IS NULL AND t.source='workbench'
    AND NOT EXISTS(SELECT 1 FROM message u WHERE u.turnId=m.turnId AND u.role='user' AND u.steeredAt IS NULL AND u.seq<m.seq)
    THEN t.inputId END AS inputId,
  coalesce(src.instanceId,src.provider) fromProvider,src.selectedModel fromModel,
  coalesce(t.instanceId,t.provider) toProvider,t.selectedModel toModel,
  t.startedAt AS turnStart,CASE WHEN t.status='completed' THEN t.updatedAt END AS turnEnd,
  ${legacyAgent} AS agentHistory, a.revision agentRevision,a.instanceId agentInstanceId,a.model agentModel,a.roleId agentRole,a.avatar agentAvatar,
  CASE WHEN s.kind='agent' THEN '' WHEN m.role='step' AND s.kind!='compaction' AND m.status!='running'
    AND (s.detailZstd IS NOT NULL OR length(m.text)>${limits.inlineStepChars})
    THEN NULL ELSE m.text END AS text, s.kind,s.summary,s.startedAt,s.exitCode,s.durationMs,s.viewedImagePath,s.appId
  FROM message m JOIN turn t ON t.id=m.turnId LEFT JOIN stepInfo s ON s.messageId=m.id
  LEFT JOIN turn src ON src.id=t.forkHandoffFrom AND m.role='user' AND m.steeredAt IS NULL
  LEFT JOIN agentThread a ON a.messageId=m.id`

function installHistoryCache(db: DatabaseSync): void {
  // Avoid OR IGNORE inside triggers: SQLite lets an outer statement's ON CONFLICT
  // clause (e.g. stepInfo's DO UPDATE) override trigger-level conflict resolution.
  db.exec('CREATE TEMP TABLE _histDirty(id TEXT PRIMARY KEY) WITHOUT ROWID;\n' +
    HISTORY_TRIGGERS.map(([t, e, body]) => `CREATE TEMP TRIGGER _hd_${t}_${e} AFTER ${TRIGGER_EVENTS[e]} ON ${t} BEGIN ${body} END;`).join('\n'))
}

function projectRow(raw: SqlRow): { item: ProjectedHistoryItem; itemBytes: number; turnStart: string | null; turnEnd: string | null } {
  const inputId = raw.inputId
  const item: ProjectedHistoryItem = {
    id: str(raw.id), turnId: str(raw.turnId), role: raw.agentHistory ? 'agent' : str(raw.role),
    title: str(raw.title), status: str(raw.status),
    ...(raw.steeredAt !== null && { steeredAt: str(raw.steeredAt) }),
    ...(raw.phase !== null && { phase: str(raw.phase) }),
    provider: str(raw.provider),
    // A manual steer can change a companion turn's source to workbench.
    ...(identifier(inputId) && !inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix) && !inputId.startsWith(HANDOFF_INPUT_PREFIX) && { inputId }),
    ...(raw.agentHistory ? { agentHistory: true as const } : {}),
    ...(raw.agentRevision !== null && { agentRevision: num(raw.agentRevision) }),
    ...(raw.agentInstanceId ? { agentInstanceId: str(raw.agentInstanceId), agentModel: nullStr(raw.agentModel) } : {}),
    ...(raw.agentRole ? { agentRole: str(raw.agentRole) } : {}),
    ...(isFixedAgentAvatarId(raw.agentAvatar) && { agentAvatar: raw.agentAvatar }),
    text: nullStr(raw.text),
    ...(raw.kind !== null && { kind: str(raw.kind) }),
    ...(raw.summary !== null && { summary: str(raw.summary) }),
    ...(raw.startedAt !== null && { startedAt: num(raw.startedAt) }),
    ...(raw.exitCode !== null && { exitCode: num(raw.exitCode) }),
    ...(raw.durationMs !== null && { durationMs: num(raw.durationMs) }),
    ...(raw.viewedImagePath !== null && { viewedImagePath: str(raw.viewedImagePath) }),
    ...(raw.appId !== null && { appId: str(raw.appId) }),
    ...(raw.fromProvider && { forkHandoff: { from: { provider: raw.fromProvider, model: raw.fromModel }, to: { provider: raw.toProvider, model: raw.toModel } } }),
  }
  return { item, itemBytes: size(item), turnStart: nullStr(raw.turnStart), turnEnd: nullStr(raw.turnEnd) }
}

function cloneItem(item: ProjectedHistoryItem): ProjectedHistoryItem {
  return item.forkHandoff
    ? { ...item, forkHandoff: { from: { ...item.forkHandoff.from }, to: { ...item.forkHandoff.to } } }
    : { ...item }
}

const disabled: WorkspaceRunner = {
  inspect: () => ({ available: false, reason: '未启用执行器。', model: '' }),
  notices: () => false,
}

function validField(key: string, value: unknown): boolean {
  if (key === 'days') return isValidSettledRetentionDays(value, limits.settledRetention)
  if (key === 'nativeConfirmedReset') return value === true
  if (key === 'answers') return Array.isArray(value) && value.length <= limits.maxApprovalOptions && size(value) < limits.maxRequestBytes
  if (key === 'input') return isRecord(value) && identifier(value.action) && size(value) < limits.maxRequestBytes / 2
  if (key === 'workspaceId' && !value) return value === ''
  if (key === 'worktreeIds') {
    return Array.isArray(value) && value.length > 0 && value.length <= limits.maxEntries &&
      new Set(value).size === value.length && value.every(identifier)
  }
  if (BOOLEAN_KEYS.has(key)) return typeof value === 'boolean'
  if (typeof value !== 'string') return false
  if (key === 'inputId' && value.startsWith(DESKTOP.scheduledTasks.workInputPrefix)) return false
  if (key === 'title') return value.isWellFormed() && !CONTROL_CHARS_RE.test(value)
  if (key === 'mode') return value === 'queue' || value === 'steer'
  if (key === 'locale') return isLocalePreference(value)
  if (key === 'envMode') return value === 'local' || value === 'worktree'
  if (key === 'branch') return value.length <= limits.maxPathChars && value.isWellFormed() && !CONTROL_CHARS_RE.test(value)
  if (key === 'previousThreadId' && !value) return true
  if (key === 'draft' || key === 'expectedDraft' || key === 'path') return true
  if (key === 'modelGeneration') return !value || identifier(value)
  if (key === 'model' || key === 'expectedModel') return value === '' || isModelId(value) || validApiModel(value, limits.textGeneration.modelChars)
  if (key === 'effort' || key === 'expectedEffort') return value === '' || isEffort(value)
  return identifier(value)
}

function validate(request: Record<string, unknown>): asserts request is MutateRequest {
  const type = request.type
  const baseKeys = typeof type === 'string' ? commands.get(type as WorkCommandType) : undefined
  if (!baseKeys) reject('工作请求格式不正确。')
  let expectedCount = baseKeys.length
  for (let i = 0; i < baseKeys.length; i++) {
    const key = baseKeys[i]
    if (!Object.hasOwn(request, key) || !validField(key, request[key])) reject('工作请求格式不正确。')
  }
  const checkOptional = (key: string) => {
    if (!Object.hasOwn(request, key)) return
    expectedCount++
    if (!validField(key, request[key])) reject('工作请求格式不正确。')
  }
  if (type === 'startTurn' || type === 'retryTurn') {
    for (let i = 0; i < TURN_EXPECTED_KEYS.length; i++) checkOptional(TURN_EXPECTED_KEYS[i])
  }
  if (type === 'callMonitor' && Object.hasOwn(request, 'input')) {
    // A monitor filter is an optional read query. Other commands require input.action.
    if (!isRecord(request.input) || size(request.input) >= limits.maxRequestBytes / 2) reject('监控查询格式不正确。')
    expectedCount++
  } else if ((type === 'startTurn' || type === 'followUp') && Object.hasOwn(request, 'expectedDraft')) {
    checkOptional('expectedDraft')
  } else if (type === 'issues' && Object.hasOwn(request, 'threadId')) {
    checkOptional('threadId')
  } else if (type === 'deleteThread' && request.deleteWorktree === true) {
    if (!Object.hasOwn(request, 'expectedWorkspaceId') || !validField('expectedWorkspaceId', request.expectedWorkspaceId)) {
      reject('工作请求格式不正确。')
    }
    expectedCount += 2
  } else if (type === 'memories' && isRecord(request.input) && request.input.action === 'reset' && request.nativeConfirmedReset === true) {
    expectedCount++
  } else if (type === 'saveSessionDraft' || type === 'saveDraft') {
    for (let i = 0; i < DRAFT_OPTIONAL_KEYS.length; i++) checkOptional(DRAFT_OPTIONAL_KEYS[i])
    if (type === 'saveDraft') checkOptional('provider')
  }
  if (Object.keys(request).length !== expectedCount + 2) reject('工作请求格式不正确。')
  if ('provider' in request && !conversationId(request.provider)) reject('请选择已登记的模型连接。')
  if ((type === 'saveSessionDraft' || type === 'moveSessionDraft') &&
      (typeof request.threadId !== 'string' || !UUID_V4_RE.test(request.threadId))) reject('草稿标识无效。')
  for (const field of ['draft', 'expectedDraft'] as const) {
    if (field in request) {
      const value = request[field]
      if (typeof value !== 'string' || value.length > limits.maxDraftChars || value.includes('\0') || !value.isWellFormed()) {
        reject('草稿过长或包含无效字符。')
      }
    }
  }
}

export function openWorkspace({
  directory, protectedRoots, runner = disabled, details, detailsEnabled, issuesEnabled = () => false,
  memoriesEnabled = () => false, scheduleEnabled = () => false, handoffEnabled = () => false, reportEnabled = () => false,
  providerDrivers, allowTextGeneration = true, modelsFile, modelsEnabled = () => true, quick, storage,
  clock, monitorLimits, onMonitorEvent,
}: OpenWorkspaceOptions): Workspace {
  const database: { db: DatabaseSync; transaction: <T>(action: () => T) => T; close: () => void } = openDatabase(directory)
  const { db, transaction } = database
  installHistoryViews(db)
  installHistoryCache(db)
  const contextObservations = createContextObservationStore(db, transaction)
  const observability = createObservationPipeline<ContextObservation>({
    ...DESKTOP.work.observability,
    streamId: contextObservations.streamId,
    writeBatch: contextObservations.persist,
    onGap: contextObservations.recordGaps,
    gapSubject: event => event.turnId,
  })
  const turnObservations = createScopedEventBus<WorkTurnObservation>()
  const policy = { protectedRoots: [...protectedRoots, directory] }
  const localeFile = join(directory, DESKTOP.files.locale)
  const translate = (key: string, values?: Record<string, unknown>) => createI18n(readResolvedLocale(localeFile).resolvedLocale).t(key, values)
  const scratch = scratchFolders(directory, policy)
  let publish: ((event: unknown) => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let closing = false, broken = false
  function available(project: unknown): boolean {
    try { return Boolean(validateProject(project, policy)) }
    catch { return false }
  }
  function push(fatal = false): void {
    if (closing) return
    if (fatal) broken = true
    if (!publish || timer) return
    timer = setTimeout(() => {
      timer = undefined
      try {
        if (broken) throw new Error()
        publish?.({ type: 'update', state: snapshot() })
      } catch { publish?.({ type: 'disconnected' }) }
    }, limits.pushDelayMs)
  }
  const stmts = {
    noticeLevel: db.prepare('SELECT noticeLevel FROM settings'),
    settingsMeta: db.prepare('SELECT revision,noticeLevel,followUpMode,providerRefreshSeconds,useMemories,settledRetentionDays FROM settings'),
    projects: db.prepare('SELECT * FROM project ORDER BY rowid'),
    pending: db.prepare('SELECT turnId,body FROM pending ORDER BY rowid'),
    rawThreads: db.prepare(`SELECT t.id,t.projectId,coalesce(t.instanceId,t.provider) provider,t.draft,t.title,t.updatedAt,t.settledAt,t.model,t.effort,t.turnId,t.unread,
      EXISTS(SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=t.id) reconfirm,
      EXISTS(SELECT 1 FROM forkHistory WHERE threadId=t.id) hasFork,
      CASE WHEN turn.status IN ('completed','background') THEN coalesce(turn.instanceId,turn.provider)
        WHEN turn.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM forkHistory WHERE threadId=t.id) THEN
          (SELECT coalesce(instanceId,provider) FROM turn pt WHERE pt.threadId=t.id AND pt.status IN ('completed','background') ORDER BY pt.rowid DESC LIMIT 1)
        WHEN turn.id IS NOT NULL THEN
          (SELECT coalesce(instanceId,provider) FROM (
            SELECT pt.rowid ordinal,pt.instanceId,pt.provider FROM turn pt WHERE pt.threadId=t.id AND pt.status IN ('completed','background')
            UNION ALL
            SELECT vt.rowid ordinal,vt.instanceId,vt.provider FROM forkHistory fh JOIN turn vt ON vt.id=fh.turnId
              WHERE fh.threadId=t.id AND vt.status IN ('completed','background')
          ) ORDER BY ordinal DESC LIMIT 1)
      END lastProvider,
      coalesce(turn.status,'idle') status,coalesce(turn.error,'') error,turn.startedAt turnStart,turn.retrySuggested,
      f.sourceThreadId,f.turnId AS forkPoint,u.used,u.size FROM thread t LEFT JOIN turn ON t.turnId=turn.id
      LEFT JOIN threadFork f ON f.threadId=t.id
      LEFT JOIN contextUsage u ON u.threadId=t.id AND u.provider=coalesce(t.instanceId,t.provider) AND u.model=t.model
      ORDER BY t.updatedAt DESC,t.rowid DESC`),
    recentOwned: db.prepare(`${RECENT_COLUMNS} WHERE m.threadId=? AND m.seq<? ORDER BY m.seq DESC LIMIT ?`),
    recentForked: db.prepare(`${RECENT_COLUMNS} WHERE m.seq IN (SELECT seq FROM visibleMessage WHERE viewId=? AND seq<? ORDER BY seq DESC LIMIT ?) ORDER BY m.seq DESC`),
    hasFork: db.prepare('SELECT 1 FROM forkHistory WHERE threadId=? LIMIT 1'),
    hasVisibleOwned: db.prepare('SELECT 1 FROM message WHERE threadId=? LIMIT 1'),
    hasVisibleForked: db.prepare('SELECT 1 FROM message WHERE threadId=? UNION ALL SELECT 1 FROM forkHistory h JOIN message m ON m.turnId=h.turnId WHERE h.threadId=? LIMIT 1'),
    dataVersion: db.prepare('PRAGMA data_version'),
    dirtyRows: db.prepare('SELECT id FROM temp._histDirty'),
    clearDirty: db.prepare('DELETE FROM temp._histDirty'),
    providerHistoryOwned: db.prepare('SELECT coalesce(instanceId,provider) provider FROM turn WHERE threadId=? GROUP BY coalesce(instanceId,provider) ORDER BY min(rowid)'),
    providerHistoryForked: db.prepare('SELECT coalesce(instanceId,provider) provider FROM visibleTurn WHERE viewId=? GROUP BY coalesce(instanceId,provider) ORDER BY min(ordinal)'),
    cursor: db.prepare('SELECT seq FROM visibleMessage WHERE viewId=? AND id=?'),
    prompts: db.prepare("SELECT id,role,CASE WHEN role='user' THEN text ELSE substr(text,1,?) END AS text FROM visibleMessage WHERE viewId=? AND seq<? AND role IN ('user','assistant') ORDER BY seq DESC"),
    setMaxConcurrent: db.prepare('UPDATE settings SET maxConcurrentAgents=?'),
    roleById: db.prepare('SELECT id,avatarId FROM agentRole WHERE id=?'),
    roleCount: db.prepare('SELECT count(*) count FROM agentRole'),
    upsertRole: db.prepare(`INSERT INTO agentRole(id,title,providerId,model,effort,whenToUse,avatarId,updatedAt) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,providerId=excluded.providerId,model=excluded.model,
      effort=excluded.effort,whenToUse=excluded.whenToUse,avatarId=excluded.avatarId,updatedAt=excluded.updatedAt`),
    roleExists: db.prepare('SELECT 1 FROM agentRole WHERE id=?'),
    deleteRole: db.prepare('DELETE FROM agentRole WHERE id=?'),
    roleIds: db.prepare('SELECT id FROM agentRole'),
    clearRoles: db.prepare('DELETE FROM agentRole'),
    insertDefaultRole: db.prepare('INSERT INTO agentRole(id,title,whenToUse,updatedAt) VALUES(?,?,?,?)'),
    listRoles: db.prepare('SELECT * FROM agentRole ORDER BY id'),
    readDraft: db.prepare('SELECT projectId,coalesce(instanceId,provider) provider,model,effort,turnId FROM thread WHERE id=?'),
    hasAnyTurn: db.prepare('SELECT 1 FROM turn WHERE threadId=? LIMIT 1'),
    projectById: db.prepare('SELECT * FROM project WHERE id=?'),
    hasReconfirm: db.prepare("SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=?"),
    deleteReconfirm: db.prepare("DELETE FROM modelReconfirm WHERE scope='thread' AND target=?"),
    isScratchProject: db.prepare('SELECT 1 FROM project WHERE id=? AND scratch=1'),
    projectIdOfThread: db.prepare('SELECT projectId FROM thread WHERE id=?'),
    threadIdsByProject: db.prepare('SELECT id FROM thread WHERE projectId=?'),
    deleteThread: db.prepare('DELETE FROM thread WHERE id=?'),
    deleteProject: db.prepare('DELETE FROM project WHERE id=?'),
    pinProject: db.prepare('UPDATE project SET pinned=? WHERE id=?'),
    getScratchProject: db.prepare('SELECT * FROM project WHERE scratch=1'),
    insertScratchProject: db.prepare('INSERT INTO project (id,name,path,device,inode,scratch) VALUES (?,?,?,?,?,1)'),
    projectByIdentity: db.prepare('SELECT * FROM project WHERE path = ? OR (device = ? AND inode = ?)'),
    rebindProject: db.prepare('UPDATE project SET name=?,path=?,device=?,inode=? WHERE id=?'),
    deleteSessionsByProject: db.prepare('DELETE FROM providerSession WHERE threadId IN (SELECT id FROM thread WHERE projectId=?)'),
    deleteNativeTurnsByProject: db.prepare('DELETE FROM nativeTurn WHERE turnId IN (SELECT t.id FROM turn t JOIN thread h ON t.threadId=h.id WHERE h.projectId=?)'),
    deleteContextByProject: db.prepare('DELETE FROM contextUsage WHERE threadId IN (SELECT id FROM thread WHERE projectId=?)'),
    insertProject: db.prepare('INSERT INTO project (id, name, path, device, inode) VALUES (?, ?, ?, ?, ?)'),
    deleteCheckout: db.prepare('DELETE FROM checkout WHERE threadId=?'),
    moveThread: db.prepare('UPDATE thread SET projectId=?, updatedAt=? WHERE id=?'),
    renameThread: db.prepare('UPDATE thread SET title=? WHERE id=? AND turnId IS NOT NULL'),
    updateThreadDraft: db.prepare('UPDATE thread SET provider=?, instanceId=?, model=?, effort=?, draft=?, updatedAt=? WHERE id=?'),
    insertThread: db.prepare('INSERT INTO thread (id, projectId, provider, instanceId, model, effort, draft, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    deleteContextByThread: db.prepare('DELETE FROM contextUsage WHERE threadId=?'),
    markRead: db.prepare('UPDATE thread SET unread=0 WHERE id=? AND turnId=? AND unread=1'),
    threadTurnId: db.prepare('SELECT turnId FROM thread WHERE id=?'),
    setRetentionDays: db.prepare('UPDATE settings SET settledRetentionDays=?'),
    setFollowUpMode: db.prepare('UPDATE settings SET followUpMode=?'),
    setNoticeLevel: db.prepare('UPDATE settings SET noticeLevel=?'),
    citationSource: db.prepare("SELECT 1 FROM visibleMessage WHERE viewId=? AND id=? AND role='assistant'"),
    replySource: db.prepare("SELECT 1 FROM visibleMessage m JOIN turn t ON t.id=m.turnId WHERE m.viewId=? AND m.id=? AND m.role='assistant' AND m.status!='continuation' AND t.status IN ('completed','failed','cancelled','background')"),
    savedProvider: db.prepare('SELECT coalesce(instanceId,provider) AS provider FROM thread WHERE id=?'),
    setUsagePrefs: db.prepare('INSERT OR REPLACE INTO usagePreferences VALUES(1,?)'),
    getUsagePrefs: db.prepare('SELECT value FROM usagePreferences WHERE id=1'),
    monitorSteps: db.prepare("SELECT m.turnId,m.title,m.status,s.kind,s.durationMs,CASE WHEN s.kind IN ('tool','mcp','read','command') THEN s.summary END AS summary FROM stepInfo s JOIN message m ON m.id=s.messageId WHERE m.status IN ('completed','failed','cancelled','unknown')"),
    monitorDrafts: db.prepare("SELECT turnId,text FROM message WHERE role='user' AND instr(text,?)>0"),
    monitorContext: db.prepare('SELECT * FROM turnContext'),
    stepOutput: db.prepare(`SELECT m.text,m.status,s.kind,s.detailZstd FROM visibleMessage m JOIN turn t ON t.id=m.turnId LEFT JOIN stepInfo s ON s.messageId=m.id WHERE m.viewId=? AND m.id=? AND m.role='step' AND (m.status!='running' OR ?) AND NOT coalesce((${legacyAgent}),0)`),
  }
  function notice(kind: string): void {
    if (closing || !publish || !NOTICE_KINDS.has(kind)) return
    try {
      if (!runner.notices()) return
      const level = stmts.noticeLevel.get()?.noticeLevel
      if (level === 'all' || (level === 'attention' && kind === 'needs_attention')) {
        // The committed transition is consumed once. Never scan old rows on restart.
        publish({ v: 1, kind })
      }
    } catch { /* Losing a bubble must never affect execution. */ }
  }
  const settings = runner.configure ? providerSettings({ ...database, directory }, toProviderRunnerPort(runner), providerDrivers) : undefined
  const monitorConfigs = (): UsageConfigItem[] => (settings?.handle({ action: 'read' }) ?? [])
    .filter((item: { driver?: string; enabled?: boolean; usageEnabled?: boolean; overrides?: Record<string, boolean> }) =>
      item.usageEnabled !== false && isDriverId(item.driver) && (item.enabled === true || Object.values(item.overrides ?? {}).includes(true)))
  const monitorUsage = createMonitorUsageReader(db, runner.usage, monitorConfigs)
  const monitorDashboardPrebuilder = createMonitorDashboardPrebuilder(db)
  const api = settings && allowTextGeneration ? apiConnections({ ...database, directory }) : null
  const canManage = (): boolean => !!api && modelsEnabled()
  let importError: true | undefined
  try { if (api && canManage()) api.migrate(modelsFile) }
  catch { importError = true }
  const inspect = (id: string, projectId?: string | null): ProviderHealthInfo => apiId(id)
    ? api && canManage() ? api.inspect(id) : { available: false, reason: translate('models.error.disabled') }
    : settings ? settings.inspect(id, projectId) : runner.inspect(id)
  const resolveApi = (id: string, model: string, generation?: string, chat?: boolean, selecting?: boolean) => {
    if (!api || !canManage()) { rejectModel('disabled'); throw new Error() }
    return api.resolve(id, model, generation, Boolean(chat), Boolean(selecting))
  }
  const generators = api ? textGeneration({ ...database, directory, runner, inspect, push, api, canManage }) : null
  const roleModels = (id: string): readonly ProviderModelInfo[] => settings?.inspect(id)?.models ?? []
  const resolveAgentProvider = (value: string): string => {
    if (settings?.has(value)) return value
    const match = settings?.handle({ action: 'read' }).find((item: { driver: string; id: string }) => item.driver === value)
    return match?.id ?? ''
  }
  const normalizeRole = (role: unknown) => normalizeAgentRole(role, {
    now, driverOf, resolveProvider: resolveAgentProvider, models: roleModels, isEffort,
  })
  let turns!: ReturnType<typeof timeline>
  const analysisScheduler = createAnalysisScheduler({ db, backgroundWaiting: threadId => Boolean(turns?.background(threadId).backgroundWaiting) })
  const memories = createMemories({
    ...database, directory, enabled: memoriesEnabled, push,
    textGeneration: generators ? { runPrompt: async (task, prompt, opts) => (await generators.runPrompt(task, prompt, opts)) ?? '' } : null,
    backgroundWaiting: threadId => Boolean(turns.background(threadId).backgroundWaiting),
    analysisScheduler,
  })
  const taskQuick = quick?.status && quick.decideReady ? quick as WorkspaceQuick & TaskAnalysisQuick : undefined
  const taskAnalysis = createTaskAnalysis({ db, transaction, scheduler: analysisScheduler, quick: taskQuick })
  const unbindTaskAnalysis = turnObservations.subscribe('work-turn', event => taskAnalysis.observe(event))
  const unbindMonitorUsage = turnObservations.subscribe('monitor-usage', event => {
    if (event.kind === 'settled') monitorUsage.changed()
  })
  if (taskQuick) taskQuick.onStateChange = () => taskAnalysis.stateChanged()
  let memoryModel: unknown = generators?.memoryModel
  function refreshMemoryModel(): void {
    const next = generators?.memoryModel
    if (isDeepStrictEqual(memoryModel, next)) return
    memoryModel = next
    memories.onModelChanged()
  }

  function agentRoles(input: unknown) {
    if (!isRecord(input)) reject('分工配置无效。')
    const { maxRoles, minConcurrent, maxConcurrent: maxConcurrentLimit } = limits.crossAgents
    const action = input.action
    if (action === 'read') {
      if (Object.keys(input).length !== 1) reject('分工配置无效。')
    } else if (action === 'setMaxConcurrent') {
      if (Object.keys(input).length !== 2 || !Object.hasOwn(input, 'maxConcurrent') ||
          !isValidAgentConcurrency(input.maxConcurrent, limits.crossAgents)) reject('分工配置无效。')
      stmts.setMaxConcurrent.run(input.maxConcurrent)
    } else if (action === 'save') {
      const role = input.role
      if (!isRecord(role)) reject('分工配置无效。')
      const roleKeys = Object.keys(role)
      if (Object.keys(input).length !== 2 ||
          !ROLE_REQUIRED_KEYS.every(key => Object.hasOwn(role, key)) ||
          roleKeys.some(key => !ROLE_ALLOWED_KEYS.has(key))) reject('分工配置无效。')
      const normalized = normalizeRole(role)
      if (!normalized) reject('分工配置无效。')
      if (normalized.providerId && !settings?.has(normalized.providerId)) reject('请选择已登记的提供方实例。')
      const exists = stmts.roleById.get(normalized.id)
      if (!exists && num(stmts.roleCount.get()?.count) >= maxRoles) reject('分工角色数量已达到上限。')
      const avatarId = Object.hasOwn(normalized, 'avatarId') ? (normalized.avatarId ?? '') : str(exists?.avatarId)
      stmts.upsertRole.run(normalized.id, normalized.title, normalized.providerId, normalized.model, normalized.effort, normalized.whenToUse, avatarId, normalized.updatedAt)
    } else if (action === 'delete') {
      if (Object.keys(input).length !== 2 || typeof input.id !== 'string' || !ROLE_ID_RE.test(input.id)) reject('分工配置无效。')
      if (stmts.roleExists.get(input.id)) {
        memories.removeRoleHandbook(input.id)
        stmts.deleteRole.run(input.id)
      }
    } else if (action === 'reset') {
      if (Object.keys(input).length !== 1) reject('分工配置无效。')
      const removed = stmts.roleIds.all().map(row => str(row.id)).filter(id => !defaultAgentRoles.some(role => role.id === id))
      for (const id of removed) memories.removeRoleHandbook(id)
      stmts.clearRoles.run()
      for (const role of defaultAgentRoles) stmts.insertDefaultRole.run(role.id, role.title, role.whenToUse, now())
    } else reject('未知的分工配置操作。')
    const catalog: { id: string; driver: string; name?: string; enabled?: boolean; available?: boolean; models?: readonly ProviderModelInfo[] }[] =
      settings?.handle({ action: 'read' }) ?? []
    return {
      roles: stmts.listRoles.all(),
      maxRoles, maxConcurrent: readAgentConcurrency(db), minConcurrent, maxConcurrentLimit,
      providers: catalog.map(item => ({
        id: item.id, driver: item.driver, name: item.name, enabled: item.enabled, available: item.available,
        models: (item.models ?? roleModels(item.id)).map(model => ({
          id: model.id, name: model.name, efforts: model.efforts, defaultEffort: model.defaultEffort,
        })),
      })),
    }
  }
  function agentRolesFromTurn(input: unknown) {
    if (!isRecord(input) || (input.action !== 'read' && input.action !== 'save')) reject('仅支持读取或保存分工配置。')
    const result = transaction(() => agentRoles(input))
    if (input.action === 'save') push()
    return { ...result, roles: result.roles.map(({ avatarId: _avatarId, ...role }) => role) }
  }
  const workspaces = Object.assign(
    checkouts({ ...database, directory, policy, scratch, available, push, runner, generators: generators ?? undefined }),
    { generators: generators ?? undefined, details: undefined as WorkspaceDetailsRef | undefined },
  )
  let panelRevision = 0
  const panel = details?.({
    db, workspaces, enabled: detailsEnabled ?? (() => true), runner, changed() { panelRevision++; push() },
  })
  workspaces.details = panel
  const issues = workIssues(db, issuesEnabled)
  const spells = createSpellbook({ db, limits })
  const agentProviders = (projectId: string) => (settings?.handle({ action: 'read' }) ?? []).flatMap((item: { id: string; driver: string; name?: string }) => {
    const info = inspect(item.id, projectId)
    return info?.available && runner.agentEnabled?.(item.driver)
      ? [{ id: item.id, driver: item.driver, name: item.name, model: info.model || '' }] : []
  })
  let companionRef: { recordReportEvent(event: unknown): void } | undefined
  function emitReport(frame: unknown): void {
    if (closing || !publish || !handoffEnabled() || !reportEnabled()) return
    try { publish(frame) } catch { /* Losing a report event must never affect execution. */ }
  }
  turns = timeline({
    ...database, available, runner, inspect, resolveApi, translate, agentProviders, agentRoles: agentRolesFromTurn,
    push, notice, workspaces, issues, memories,
    onReportEvent: event => companionRef?.recordReportEvent(event),
    bindContextObservation: (scope, turnId) => observability.bind(
      () => scope,
      (input: CallMonitorContextLengths) => {
        const lengths = contextObservationLengths(input)
        return lengths ? { type: 'context.injected', eventVersion: 1, turnId,
          residentChars: lengths.residentChars, memoryToolChars: lengths.memoryToolChars,
          workbenchChars: lengths.workbenchChars, otherChars: lengths.otherChars } : undefined
      },
    ),
    onTurnObservation: event => turnObservations.publish('work-turn', event),
    clock, monitorLimits, onMonitorEvent,
  })
  const companion = createCompanionHandoff({
    db, transaction, available, settings, inspect, runner, panel,
    turns: {
      background: id => turns.background(id),
      start: (input, preserveDraft, wake, source) => turns.start(input, preserveDraft, wake, source),
      // Keep follow-ups.ts idempotency checks ahead of its !turnId STALE_TARGET check.
      followUpExternal: input => turns.followUpExternal({ ...input, turnId: input.turnId ?? '' }),
    },
    push,
    enabled: handoffEnabled,
    reportEnabled: () => handoffEnabled() && reportEnabled(),
    emitReport,
    isClosing: () => closing || broken,
    hasRunningJobs: threadId => Boolean(panel?.hasRunningJobs?.(threadId)),
  })
  companionRef = companion
  runner.onHealthChange?.(() => push())
  // Stream live output. Once settled, fetch longer logs only on expansion.
  const MAX_CACHE_BYTES = limits.maxTimelineBytes * 2
  const historyCache = new Map<string, HistoryCacheEntry>()
  let cachedBytes = 0, cachedDataVersion = num(stmts.dataVersion.get()?.data_version), hasThreads = false
  const evictEntry = (id: string): void => {
    const entry = historyCache.get(id)
    if (!entry) return
    cachedBytes -= entry.cacheBytes
    historyCache.delete(id)
  }
  const clearHistoryCache = (): void => { historyCache.clear(); cachedBytes = 0 }
  const putHistoryCache = (id: string, entry: HistoryCacheEntry): void => {
    if (db.isTransaction || entry.cacheBytes > MAX_CACHE_BYTES) return
    evictEntry(id)
    while (historyCache.size >= limits.maxEntries || cachedBytes + entry.cacheBytes > MAX_CACHE_BYTES) {
      const oldest = historyCache.keys().next()
      if (oldest.done) break
      evictEntry(oldest.value)
    }
    historyCache.set(id, entry)
    cachedBytes += entry.cacheBytes
  }
  const touchHistoryCache = (id: string, entry: HistoryCacheEntry): void => {
    if (db.isTransaction) return
    historyCache.delete(id)
    historyCache.set(id, entry)
  }
  function syncHistoryCache(): Set<string> | null {
    const version = num(stmts.dataVersion.get()?.data_version)
    if (version !== cachedDataVersion) { clearHistoryCache(); cachedDataVersion = version }
    const dirty = stmts.dirtyRows.all()
    if (!dirty.length) return null
    if (db.isTransaction) return new Set(dirty.map(row => str(row.id)))
    for (let i = 0; i < dirty.length; i++) evictEntry(str(dirty[i].id))
    stmts.clearDirty.run()
    return null
  }
  function cursor(threadId: string, before: string): number {
    const seq = before === 'latest' ? Number.MAX_SAFE_INTEGER : num(stmts.cursor.get(threadId, before)?.seq)
    if (!seq) reject('无法定位原消息。')
    return seq
  }

  // Index only the selected thread, independently of the 80-row transcript
  // pages. Never send step output or the composer's attachment metadata.
  function historyIndex(threadId: string, before: string) {
    const items: { id: string; user: string; assistant: string }[] = []
    let assistant = '', bytes = limits.historyBytes
    for (const row of stmts.prompts.iterate(limits.minimapPreviewChars, threadId, cursor(threadId, before))) {
      const text = str(row.text)
      if (row.role === 'assistant') { assistant ||= text; continue }
      const draft = decodeDraft(text)
      const user = (plainDraftText(draft) || draft.replyTo?.text || '').slice(0, limits.minimapPreviewChars).toWellFormed()
      const item = { id: str(row.id), user, assistant }
      bytes -= size(item) + 1
      if (bytes < 0 || items.length === limits.historyRows) return { items: items.reverse(), more: true }
      items.push(item)
      assistant = ''
    }
    return { items: items.reverse(), more: false }
  }

  function readHistory(threadId: string, seq: number, hasFork: boolean, budget: number) {
    const stmt = hasFork ? stmts.recentForked : stmts.recentOwned
    const rows: HistoryRowEntry[] = [], seenTurns = new Set<string>()
    let remaining = budget, usedBytes = 0, hasMore = false, cachedLimit = limits.maxTimelineBytes, cacheBytes = 64
    for (const raw of stmt.iterate(threadId, seq, limits.historyRows + 1)) {
      const { item, itemBytes, turnStart, turnEnd } = projectRow(raw)
      // Every smaller page is a prefix of this newest-first list.
      const timing: TurnTiming | null = turnEnd && !seenTurns.has(item.turnId) ? { startedAt: turnStart, completedAt: turnEnd } : null
      const timingPairBytes = timing ? Buffer.byteLength(JSON.stringify(item.turnId)) + 1 + Buffer.byteLength(JSON.stringify(timing)) : 0
      const length = itemBytes + 1 + (timing ? timingPairBytes + 2 : 0)
      if (length > remaining || rows.length >= limits.historyRows) {
        hasMore = true
        if (rows.length < limits.historyRows) cachedLimit = usedBytes + length - 1
        break
      }
      if (timing) seenTurns.add(item.turnId)
      rows.push({ item, itemBytes, timing, timingPairBytes })
      cacheBytes += itemBytes + timingPairBytes + 24
      usedBytes += length
      remaining -= length
    }
    return { rows, hasMore, hasVisible: rows.length > 0 || hasMore, cachedLimit, cacheBytes }
  }

  function sliceRows(rows: readonly HistoryRowEntry[], hasMore: boolean, bytes: number, clone = true): { page: HistoryPage; pageBytes: number } {
    const messages: ProjectedHistoryItem[] = [], completedTurns: Record<string, TurnTiming> = {}
    let remaining = bytes, itemSum = 0, timingSum = 0, timingCount = 0, historyTruncated = false
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const { timing } = row
      const length = row.itemBytes + 1 + (timing ? row.timingPairBytes + 2 : 0)
      if (length > remaining || messages.length >= limits.historyRows) { historyTruncated = true; break }
      if (timing) { completedTurns[row.item.turnId] = clone ? { ...timing } : timing; timingSum += row.timingPairBytes; timingCount++ }
      messages.push(clone ? cloneItem(row.item) : row.item)
      itemSum += row.itemBytes
      remaining -= length
    }
    if (!historyTruncated && hasMore) historyTruncated = true
    messages.reverse()
    const pageBytes = (historyTruncated ? PAGE_TRUE_BYTES : PAGE_FALSE_BYTES) +
      itemSum + (messages.length > 1 ? messages.length - 1 : 0) +
      timingSum + (timingCount > 1 ? timingCount - 1 : 0)
    return { page: { messages, historyTruncated, completedTurns }, pageBytes }
  }

  function latestHistoryPage(threadId: string, hasFork: boolean, bytes: number, dirtySet: Set<string> | null): { page: HistoryPage; pageBytes: number } {
    const canUseCache = !dirtySet?.has(threadId)
    const entry = canUseCache ? historyCache.get(threadId) : undefined
    if (bytes < 3) {
      let hasVisible = entry?.hasVisible
      if (hasVisible === null || hasVisible === undefined) {
        hasVisible = !!(hasFork ? stmts.hasVisibleForked.get(threadId, threadId) : stmts.hasVisibleOwned.get(threadId))
        if (canUseCache && !db.isTransaction) {
          if (entry) entry.hasVisible = hasVisible
          else putHistoryCache(threadId, { rows: null, hasMore: false, hasVisible, cachedLimit: 0, providers: null, cacheBytes: 64 })
        }
      }
      return { page: { messages: [], historyTruncated: hasVisible, completedTurns: {} }, pageBytes: hasVisible ? PAGE_TRUE_BYTES : PAGE_FALSE_BYTES }
    }
    if (bytes <= limits.maxTimelineBytes && entry?.rows && (!entry.hasMore || bytes <= entry.cachedLimit)) {
      touchHistoryCache(threadId, entry)
      return sliceRows(entry.rows, entry.hasMore, bytes)
    }
    const cacheable = bytes <= limits.maxTimelineBytes && canUseCache && !db.isTransaction
    const loaded = readHistory(threadId, Number.MAX_SAFE_INTEGER, hasFork, bytes)
    if (cacheable) putHistoryCache(threadId, { ...loaded, providers: entry?.providers ?? null })
    return sliceRows(loaded.rows, loaded.hasMore, bytes, cacheable)
  }

  function history(threadId: string, before: string, bytes: number): HistoryPage {
    const seq = cursor(threadId, before)
    const hasFork = !!stmts.hasFork.get(threadId)
    if (before === 'latest') return latestHistoryPage(threadId, hasFork, bytes, syncHistoryCache()).page
    const loaded = readHistory(threadId, seq, hasFork, bytes)
    return sliceRows(loaded.rows, loaded.hasMore, bytes, false).page
  }

  const deviceName = localDeviceName(() => { if (hasThreads) push() })
  function snapshot() {
    const dirtySet = syncHistoryCache()
    const checkAvailable = createProjectValidator(policy)
    const meta = stmts.settingsMeta.get() ?? {}
    const health: Record<string, ProviderHealthInfo> = settings?.health() ?? Object.fromEntries(
      Object.keys(providers).map(name => [name, runner.inspect(name)]),
    )
    if (api && canManage()) Object.assign(health, api.health())
    const healthKeys = Object.keys(health)
    let hasApi = false
    for (const row of connectionNames(healthKeys.map(id => ({ id, name: health[id]?.name })))) {
      if (row.displayName) health[row.id] = { ...health[row.id], displayName: row.displayName }
    }
    for (let i = 0; i < healthKeys.length; i++) {
      if (health[healthKeys[i]]?.driver === 'api') { hasApi = true; break }
    }
    const projectRows = stmts.projects.all().map(asProjectRow)
    const projects = projectRows.map(row => ({
      id: row.id, name: row.scratch ? '无项目' : row.name, path: row.path, unavailable: !checkAvailable(row),
      ...(row.scratch ? { scratch: true as const } : {}), ...(row.pinned ? { pinned: true as const } : {}),
    }))
    const pendingByTurn = new Map<string, unknown[]>()
    for (const raw of stmts.pending.iterate()) {
      const turnId = str(raw.turnId)
      let list = pendingByTurn.get(turnId)
      if (!list) pendingByTurn.set(turnId, list = [])
      list.push(JSON.parse(str(raw.body)))
    }
    const projectThread = workspaces.projectThreads(projectRows, checkAvailable)
    const rawThreads = stmts.rawThreads.all().map(raw => ({
      id: str(raw.id), projectId: str(raw.projectId), provider: str(raw.provider),
      draft: str(raw.draft), title: str(raw.title), updatedAt: str(raw.updatedAt), settledAt: nullStr(raw.settledAt),
      model: str(raw.model), effort: str(raw.effort), turnId: nullStr(raw.turnId), lastProvider: nullStr(raw.lastProvider),
      status: str(raw.status), error: str(raw.error), retrySuggested: nullNum(raw.retrySuggested),
      reconfirm: Boolean(raw.reconfirm), unread: Boolean(raw.unread),
      sourceThreadId: nullStr(raw.sourceThreadId), forkPoint: nullStr(raw.forkPoint),
      turnStart: nullStr(raw.turnStart), used: raw.used, size: raw.size, hasFork: Boolean(raw.hasFork),
    }))
    const followUpsByThread = turns.followUpsAll(rawThreads)
    const forkFlags: boolean[] = new Array(rawThreads.length)
    hasThreads = false
    const threads = rawThreads.map(({ turnStart, used, size: contextSize, sourceThreadId, forkPoint, unread, hasFork, reconfirm, ...row }, index) => {
      const { id, turnId, status, draft, title } = row
      forkFlags[index] = hasFork
      const threadRow = {
        ...row,
        ...(reconfirm ? { reconfirm: true as const } : {}),
        ...(unread ? { unread: true as const } : {}),
        ...(sourceThreadId ? { forkedFrom: { threadId: sourceThreadId, turnId: forkPoint } } : {}),
      }
      const approvals = turnId ? (pendingByTurn.get(turnId) ?? []) : []
      const startedAt = ACTIVE_TURN_STATUSES.has(status) ? turnStart : null
      let usedProviders: string[] = []
      if (turnId) {
        hasThreads = true
        const canUseCache = !dirtySet?.has(id)
        const entry = canUseCache ? historyCache.get(id) : undefined
        let allProviders = entry?.providers
        if (!allProviders) {
          allProviders = (hasFork ? stmts.providerHistoryForked : stmts.providerHistoryOwned).all(id).map(r => str(r.provider))
          if (canUseCache && !db.isTransaction) {
            if (entry) entry.providers = allProviders
            else putHistoryCache(id, { rows: null, hasMore: false, hasVisible: null, cachedLimit: 0, providers: allProviders, cacheBytes: 64 })
          }
        }
        usedProviders = allProviders.filter(pid => Object.hasOwn(health, pid))
      }
      const rawCheckout = projectThread(threadRow)
      const checkout = detailsEnabled && !detailsEnabled() && rawCheckout.canDeleteWorktree
        ? { ...rawCheckout, canDeleteWorktree: false }
        : rawCheckout
      return {
        ...threadRow, ...turns.background(id),
        ...(used != null ? { contextUsage: { used, size: contextSize } } : {}),
        ...checkout, approvals, followUps: followUpsByThread.get(id) ?? [],
        ...((status === 'failed' || row.retrySuggested) && turns.canRetry(row) ? { canRetry: true as const } : {}),
        canSteer: turns.canSteer(row), startedAt, usedProviders, isDraft: turnId === null,
        title: title || titleOf(draft) || '新会话',
      }
    })
    const state: Record<string, unknown> & {
      projects: typeof projects
      threads: (typeof threads[number] & Partial<HistoryPage>)[]
      providers: typeof health
      issues?: unknown
      spells: ReturnType<typeof spells.menu>
    } = {
      ...meta, ...readResolvedLocale(localeFile), projects, threads, deviceName: deviceName(), providers: health,
      supportsWorktrees: !detailsEnabled || !!detailsEnabled(), supportsSettlement: true, noticeEnabled: runner.notices(),
      spells: spells.menu(cachedDataVersion), memoryStatus: memories.status(),
    }
    if (panel) Object.assign(state, { details: true, panelRevision })
    const issueIndex = issues.index()
    if (issueIndex) state.issues = issueIndex
    if (settings) {
      state.providerSettings = true
      if (runner.usage) state.usage = true
      if (generators) state.textGeneration = { cleanup: generators.voice(), manage: canManage(), importError }
    }
    // Page older rows instead of truncating diffs, losing a draft or overflowing the pipe.
    let stateBytes = size(state)
    if (stateBytes > limits.maxRequestBytes && hasApi) stateBytes = size(packCatalogs({ state }).state)
    let bytes = Math.min(limits.maxTimelineBytes, limits.maxResponseBytes - stateBytes - limits.maxRequestBytes)
    for (let i = 0; i < threads.length; i++) {
      const thread = state.threads[i]
      const { page, pageBytes } = latestHistoryPage(thread.id, forkFlags[i], bytes, dirtySet)
      Object.assign(thread, page)
      bytes -= pageBytes
    }
    return state
  }

  function readDraft(id: string, projectId: string): DraftRow | undefined {
    const raw = stmts.readDraft.get(id)
    const row = raw ? asDraftRow(raw) : undefined
    if (row && (row.projectId !== projectId || row.turnId !== null || stmts.hasAnyTurn.get(id))) {
      reject('此草稿已发送或不属于所选项目。')
    }
    return row
  }
  function checkDestination(projectId: string): void {
    const raw = stmts.projectById.get(projectId)
    if (!raw || !available(asProjectRow(raw))) reject('项目目录不可用，请重新选择。')
  }
  // Keep text edits available offline. A new model never implicitly inherits
  // the previous model's effort. agy encodes the level in its invocation ID.
  function selectedModel(row: DraftRow | undefined, provider: string, request: MutateRequest): { model: string; effort: string } {
    if (request.modelGeneration !== undefined && request.modelGeneration !== (inspect(provider).generation || '')) {
      reject('连接账号已变化，请重新选择模型。')
    }
    const previous = row?.provider === provider ? row : null
    const model = (typeof request.model === 'string' ? request.model : undefined) ?? previous?.model ?? ''
    const sameModel = model === previous?.model
    const effort = (typeof request.effort === 'string' ? request.effort : undefined) ?? (sameModel ? previous.effort : '')
    if (request.model !== undefined && previous && request.modelGeneration === undefined && stmts.hasReconfirm.get(String(request.threadId))) {
      reject('连接账号已变化，请重新选择模型。')
    }
    if (effort && (driverOf(provider) !== 'codex' || !model)) reject('请先选择支持思考强度的 Codex 模型。')
    if (apiId(provider)) {
      if (model && (!previous || !sameModel) && !inspect(provider).models?.some(m => m.id === model && !m.hidden)) reject('模型不可用，请重新选择。')
    } else if (model && !isModelId(model)) reject('CLI 模型 ID 无效。')
    if (request.model !== undefined || !previous) {
      stmts.deleteReconfirm.run(typeof request.threadId === 'string' ? request.threadId : '')
    }
    return { model, effort }
  }
  // Record-only removal. Worktree deletion is a separate, explicitly confirmed operation.
  function removeRecords({ type, projectId, threadId }: { type: 'deleteThread' | 'removeProject'; projectId?: string; threadId?: string }): string[] {
    if (type === 'removeProject' && stmts.isScratchProject.get(projectId ?? '')) reject('请单独管理无项目会话。')
    workspaces.assertReady(projectId ?? str(stmts.projectIdOfThread.get(threadId ?? '')?.projectId), threadId)
    const ids = type === 'deleteThread' ? [threadId ?? ''] : stmts.threadIdsByProject.all(projectId ?? '').map(row => str(row.id))
    turns.assertIdle(ids)
    const result = type === 'deleteThread' ? stmts.deleteThread.run(threadId ?? '') : stmts.deleteProject.run(projectId ?? '')
    if (!result.changes) reject('此记录已不存在。')
    if (type === 'deleteThread') evictEntry(threadId ?? '')
    else clearHistoryCache()
    return ids
  }
  function afterRemoval(ids: readonly string[]): void {
    // A failed release must not suppress other cleanup after a committed delete.
    for (let i = 0; i < ids.length; i++) {
      try { runner.release?.(ids[i])?.catch?.(() => {}) } catch {}
    }
    try { panel?.removed(ids) } catch {}
    try { memories.cleanupDetached() } catch {}
  }

  function mutate(request: MutateRequest): MutateResult {
    const { type } = request
    const projectId = typeof request.projectId === 'string' ? request.projectId : undefined
    const threadId = typeof request.threadId === 'string' ? request.threadId : undefined
    const provider = typeof request.provider === 'string' ? request.provider : undefined
    const draft = typeof request.draft === 'string' ? request.draft : undefined
    switch (type) {
      case 'agentRoles': return { data: agentRoles(request.input) }
      case 'issues': return issues.handle({ input: request.input, ...(threadId !== undefined && { threadId }) })
      case 'spells': {
        const input = isRecord(request.input) ? request.input : {}
        return { data: spells.handle(toSpellHandleInput(input)) }
      }
      case 'pinProject': {
        if (!stmts.pinProject.run(Number(request.pinned), projectId ?? '').changes) reject('项目已移除。')
        return { projectId }
      }
      case 'openScratch': {
        const raw = stmts.getScratchProject.get()
        if (raw) {
          const current = asProjectRow(raw)
          if (!available(current) || current.path !== scratch.root) reject('无项目会话目录已变化。')
          return { projectId: current.id }
        }
        const { name, path, device, inode } = scratch.open()
        const id = randomUUID()
        stmts.insertScratchProject.run(id, name, path, device, inode)
        return { projectId: id }
      }
      case 'openProject': {
        let binding: { name: string; path: string; device: string; inode: string }
        try { binding = bindProject(request.path, policy) }
        catch { reject('无法使用这个文件夹。请选择与陪伴和工作数据分开的项目目录。') }
        const { name, path, device, inode } = binding
        workspaces.manager.assertOutsideRemoval(path)
        const rawSame = stmts.projectByIdentity.get(path, device, inode)
        const same = rawSame ? asProjectRow(rawSame) : undefined
        if (same?.scratch || path === scratch.root) reject('请选择「无项目」来创建独立会话。')
        if (same) {
          // Explicitly choosing a replacement checkout rebinds the existing project.
          if (!available(same)) {
            const threads = stmts.threadIdsByProject.all(same.id).map(t => str(t.id))
            workspaces.assertReady(same.id)
            turns.assertIdle(threads)
            stmts.rebindProject.run(name, path, device, inode, same.id)
            stmts.deleteSessionsByProject.run(same.id)
            stmts.deleteNativeTurnsByProject.run(same.id)
            stmts.deleteContextByProject.run(same.id)
            return { projectId: same.id, afterCommit() { for (let i = 0; i < threads.length; i++) runner.release?.(threads[i]) } }
          }
          return { projectId: same.id }
        }
        const id = randomUUID()
        stmts.insertProject.run(id, name, path, device, inode)
        return { projectId: id }
      }
      case 'moveSessionDraft': {
        const targetProjectId = String(request.targetProjectId)
        if (projectId === targetProjectId || !readDraft(threadId ?? '', projectId ?? '')) reject('请选择不同的目标项目。')
        checkDestination(targetProjectId)
        workspaces.assertReady(projectId ?? '', threadId)
        stmts.deleteCheckout.run(threadId ?? '')
        stmts.moveThread.run(targetProjectId, now(), threadId ?? '')
        return { threadId, projectId: targetProjectId }
      }
      case 'forkThread': return forkThread(db, workspaces, { threadId: threadId ?? '', messageId: String(request.messageId) })
      case 'correctMessage': return correctMessage(db, workspaces, { threadId: threadId ?? '', messageId: String(request.messageId) })
      case 'renameThread': {
        const title = String(request.title).trim()
        if (!title) reject('会话标题不能为空。')
        if (Array.from(title).length > limits.maxTitleChars) reject('会话标题最多 ' + limits.maxTitleChars + ' 个字符。')
        // Renaming is metadata-only, including while a CLI turn is running.
        if (!stmts.renameThread.run(title, threadId ?? '').changes) reject('会话已不存在或尚未发送。')
        return { threadId }
      }
      case 'createThread':
      case 'saveSessionDraft': {
        // The window allocates a local draft UUID. Saving it never schedules work.
        // A first accepted turn permanently closes this provider-selection path.
        const id = threadId ?? randomUUID(), targetProjectId = projectId ?? '', targetProvider = provider ?? ''
        const row = readDraft(id, targetProjectId)
        if (!row || row.provider !== targetProvider) checkDestination(targetProjectId)
        const { model, effort } = selectedModel(row, targetProvider, request)
        const instanceId = targetProvider.includes('.') ? targetProvider : null
        if (row) stmts.updateThreadDraft.run(driverOf(targetProvider), instanceId, model, effort, draft ?? '', now(), id)
        else stmts.insertThread.run(id, targetProjectId, driverOf(targetProvider), instanceId, model, effort, draft ?? '', now())
        return { threadId: id }
      }
      case 'saveDraft': {
        const raw = stmts.readDraft.get(threadId ?? '')
        if (!raw) reject('此线程已不存在。')
        const row = asDraftRow(raw)
        const target = provider ?? row.provider
        if (target !== row.provider && (!row.turnId || request.model === undefined)) reject('请明确选择下一轮使用的模型。')
        const { model, effort } = selectedModel(row, target, request)
        if (target !== row.provider || model !== row.model) stmts.deleteContextByThread.run(threadId ?? '')
        stmts.updateThreadDraft.run(driverOf(target), target.includes('.') ? target : null, model, effort, draft ?? '', now(), threadId ?? '')
        return { threadId }
      }
      case 'markRead': {
        // A delayed acknowledgement must not clear a later turn or reorder the inbox.
        stmts.markRead.run(threadId ?? '', String(request.turnId))
        return { threadId }
      }
      case 'setSettled': {
        const row = stmts.threadTurnId.get(threadId ?? '')
        if (!row?.turnId) reject('请先发送新会话的首条消息。')
        turns.assertIdle([threadId ?? ''])
        if (applyThreadSettle(db, threadId ?? '', request.settled === true, now()) && request.settled === true) {
          return { threadId, afterCommit: () => notifyThreadSettled(threadId ?? '', runner, panel) }
        }
        return { threadId }
      }
      case 'deleteThread':
      case 'removeProject': {
        const ids = removeRecords({ type, projectId, threadId })
        return { afterCommit: () => afterRemoval(ids) }
      }
      case 'setSettledRetentionDays':
        stmts.setRetentionDays.run(num(request.days as SQLOutputValue))
        return { afterCommit: () => { retention.configure(request.days); push() } }
      case 'setFollowUpMode':
        stmts.setFollowUpMode.run(String(request.mode))
        return {}
      case 'manageFollowUp':
      case 'followUp':
        return { ...turns.followUp({
          type,
          threadId: threadId ?? '',
          turnId: String(request.turnId),
          inputId: String(request.inputId),
          ...(draft !== undefined && { draft }),
          ...(typeof request.mode === 'string' && { mode: request.mode }),
          ...(typeof request.action === 'string' && { action: request.action }),
          ...(typeof request.expectedDraft === 'string' && { expectedDraft: request.expectedDraft }),
        }) }
      case 'startTurn':
        return turns.start({
          threadId: threadId ?? '',
          inputId: String(request.inputId),
          draft: draft ?? '',
          expectedDraft: typeof request.expectedDraft === 'string' ? request.expectedDraft : undefined,
          expectedProvider: typeof request.expectedProvider === 'string' ? request.expectedProvider : undefined,
          expectedProjectId: typeof request.expectedProjectId === 'string' ? request.expectedProjectId : undefined,
          expectedModel: typeof request.expectedModel === 'string' ? request.expectedModel : undefined,
          expectedEffort: typeof request.expectedEffort === 'string' ? request.expectedEffort : undefined,
          expectedWorkspaceId: typeof request.expectedWorkspaceId === 'string' ? request.expectedWorkspaceId : undefined,
        })
      case 'retryTurn': return turns.retry({ threadId: threadId ?? '', turnId: String(request.turnId) })
      case 'stopBackground': {
        if (runner.background && !runner.background()) reject('后台任务插件未启用。')
        return turns.control({
          type: 'stopBackground',
          threadId: threadId ?? '',
          turnId: String(request.turnId),
          ...(typeof request.itemId === 'string' && { itemId: request.itemId }),
          ...(typeof request.approvalId === 'string' && { approvalId: request.approvalId }),
          ...(typeof request.optionId === 'string' && { optionId: request.optionId }),
        })
      }
      case 'answerQuestions': {
        if (!Array.isArray(request.answers) || !request.answers.every(isQuestionAnswer)) reject('审批已失效，请刷新核对。')
        return turns.control({
          type: 'answerQuestions',
          threadId: threadId ?? '',
          turnId: String(request.turnId),
          answers: request.answers,
          ...(typeof request.approvalId === 'string' && { approvalId: request.approvalId }),
          ...(typeof request.optionId === 'string' && { optionId: request.optionId }),
        })
      }
      case 'answer':
      case 'cancel': {
        const controlReq: TimelineControlRequest = {
          type,
          threadId: threadId ?? '',
          turnId: String(request.turnId),
          ...(typeof request.approvalId === 'string' && { approvalId: request.approvalId }),
          ...(typeof request.optionId === 'string' && { optionId: request.optionId }),
        }
        return turns.control(controlReq)
      }
      case 'setNotice':
        if (!runner.notices() || !NOTICE_LEVELS.has(String(request.level))) reject('当前无法启用工作提醒。')
        stmts.setNoticeLevel.run(String(request.level))
        return {}
      case 'setLocale':
        writeLocalePreference(localeFile, request.locale)
        return {}
      default: reject('未识别的工作请求。')
    }
  }

  const agyRecovery = createAgyAgentRecovery({
    db, transaction, runner, isTurnLive: turnId => turns.hasLive?.(turnId) ?? false, onRecovered: push,
  })
  const readAgent = agentReader(db, toAgentReaderRunner(runner), () => !closing && !broken, agyRecovery)
  function handle(inputRequest: unknown): unknown {
    const request = isRecord(inputRequest) ? inputRequest : null
    const requestId = request?.requestId
    if (!identifier(requestId) || !request) return { requestId: '', ok: false, error: '工作请求标识无效。' }
    try {
      if (closing || broken) reject('请重新连接工作台，核实运行状态。')
      if (request.type === 'quickDecision') {
        if (!quick) return { requestId, ok: false, error: '当前工作台不支持快速决策。' }
        return quick.handle(request)
      }
      validate(request)
      if (typeof request.draft === 'string' && request.draft) {
        const { replyTo: reply, citations } = decodeDraft(request.draft)
        if (citations) {
          for (const { citation: c } of citations) {
            if (c.threadId !== request.threadId || !stmts.citationSource.get(String(request.threadId), c.messageId)) reject('引用的文字不在当前会话中。')
            if (c.text.length > limits.composer.citationTextChars || (c.comment?.length ?? 0) > limits.composer.citationCommentChars ||
              c.prefix.length > limits.composer.citationContextChars || c.suffix.length > limits.composer.citationContextChars) reject('引用或批注过长。')
          }
        }
        if (reply && (reply.text.length > limits.composer.replyPreviewChars || reply.agents.length > limits.composer.replyAgents ||
            !stmts.replySource.get(String(request.threadId), reply.messageId))) reject('引用的回答不在当前会话中或尚未完成。')
      }
      const reqProvider = typeof request.provider === 'string' ? request.provider : ''
      if (reqProvider && !(apiId(reqProvider) ? inspect(reqProvider).driver === 'api'
        : settings?.has(reqProvider) ?? Object.hasOwn(providers, reqProvider))) {
        const saved = typeof request.threadId === 'string' ? stmts.savedProvider.get(request.threadId) : undefined
        if (saved?.provider !== reqProvider) reject('提供方不存在。')
      }
      const reqInput = isRecord(request.input) ? request.input : undefined
      if (request.type === 'issues' && typeof reqInput?.action === 'string' && ISSUE_READ_ACTIONS.has(reqInput.action)) {
        return {
          requestId, ok: true,
          ...issues.handle({ input: request.input, ...(typeof request.threadId === 'string' && { threadId: request.threadId }) }),
        }
      }
      if (request.type === 'spells' && reqInput) {
        validateSpellInput(reqInput, limits)
        if (reqInput.action === 'list') return { requestId, ok: true, data: spells.list() }
        if (reqInput.action === 'forge') {
          return (async () => {
            try {
              const data = await forgeSpell({
                db,
                generators: generators ? {
                  forge: (prompt, opts) => generators.forge(prompt, {
                    provider: opts.provider,
                    model: opts.model,
                    ...(typeof opts.generation === 'string' && { generation: opts.generation }),
                    ...(typeof opts.projectId === 'string' && { projectId: opts.projectId }),
                    ...(opts.signal && { signal: opts.signal }),
                  }),
                } : undefined,
                inspect: (provider, pid) => inspect(provider, typeof pid === 'string' ? pid : undefined),
                available,
              }, reqInput)
              if (closing || broken) reject('请重新连接工作台，核实运行状态。')
              if (!isRecord(data) || size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('拟令结果无效或过大，请重试。')
              return { requestId, ok: true, data }
            } catch (error: unknown) {
              return { requestId, ok: false, error: error instanceof WorkError ? modelMessage(error, translate) : '拟令失败，请稍后重试。' }
            }
          })()
        }
      }
      if (request.type === 'storage') {
        if (!storage) reject('存储空间统计暂不可用。')
        const action = reqInput?.action
        if (typeof action !== 'string' || !STORAGE_ACTIONS.has(action)) reject('存储空间请求无效。')
        if (action === 'status') return { requestId, ok: true, data: storage.status() }
        if (action === 'cancel') return { requestId, ok: true, data: storage.cancel() }
        if (action === 'scan') {
          if (reqInput?.force !== undefined && typeof reqInput.force !== 'boolean') reject('存储空间请求无效。')
          return storage.scan({ force: reqInput?.force === true })
            .then(report => ({ requestId, ok: true, data: { scanning: false, report } }))
            .catch((error: unknown) => {
              const err = isRecord(error) ? error : undefined
              return err?.cancelled
                ? { requestId, ok: true, data: { cancelled: true, ...storage.status() } }
                : { requestId, ok: false, error: (typeof err?.message === 'string' && err.message) || '计算磁盘占用失败。' }
            })
        }
        return storage.clearCache()
          .then(result => ({ requestId, ok: true, data: result }))
          .catch((error: unknown) => ({ requestId, ok: false, error: (isRecord(error) && typeof error.message === 'string' && error.message) || '清理缓存失败。' }))
      }
      if (request.type === 'memories' && reqInput) {
        if (reqInput.action !== 'status' && !memoriesEnabled()) reject('记忆插件未启用。')
        if (reqInput.action === 'reset' && request.nativeConfirmedReset !== true) reject('重置记忆需要原生确认。')
        const memoryInput = toMemoryInput(reqInput)
        if (!memoryInput) reject(memoriesEnabled() ? '记忆设置无效。' : '工作台记忆未启用。')
        const data = memories.handle(memoryInput)
        const finish = (value: MemoryStatus | MemoryListResponse) => ({
          requestId, ok: true, data: value,
          ...(memoryInput.action !== 'status' && memoryInput.action !== 'list' ? { state: snapshot() } : {}),
        })
        return data instanceof Promise
          ? data.then(finish, (error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '无法访问本机工作记录。' }))
          : finish(data)
      }
      if (request.type === 'providerSettings' && reqInput) {
        if (!settings) reject('提供方设置不可用。')
        if (reqInput.action === 'usage') {
          if (!runner.usage) reject('用量插件未启用。')
          const usage = runner.usage
          if (reqInput.mode === 'preferences') {
            const { value } = reqInput
            if (value != null) {
              if (!isRecord(value)) reject('用量设置无效。')
              const { metric, days, hidden, prices } = value
              if (typeof metric !== 'string' || !USAGE_METRICS.has(metric) ||
                  typeof days !== 'number' || !USAGE_PERIODS.has(days) ||
                  !Array.isArray(hidden) || !hidden.every(providerId) ||
                  !validPrices(prices, limits.maxModelNameChars)) reject('用量设置无效。')
              stmts.setUsagePrefs.run(JSON.stringify({ metric, days, hidden, prices }))
            }
            return { requestId, ok: true, data: JSON.parse(str(stmts.getUsagePrefs.get()?.value) || 'null') }
          }
          const enabled = (): UsageConfigItem[] => settings.handle({ action: 'read' })
            .filter((c: { driver?: string; enabled?: boolean; overrides?: Record<string, boolean> }) =>
              isDriverId(c.driver) && (c.enabled || Object.values(c.overrides ?? {}).includes(true)))
          const rows = enabled()
          const query = toUsageQueryInput(reqInput)
          if (!query) return Promise.resolve({ requestId, ok: false, error: '读取用量失败，请刷新后重试。' })
          return usage(query, rows).then(data => {
            const active = enabled()
            if (rows.some(c => c.plugin && c.usageAccess && !active.some(v =>
              v.id === c.id && v.plugin && v.usageAccess && v.generation === c.generation))) reject('提供方设置已变更，请刷新。')
            if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('用量明细过多，请选择较短的时间范围。')
            return { requestId, ok: true, data }
          }).catch((error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '读取用量失败，请刷新后重试。' }))
        }
        if (reqInput.action === 'textGenerators' && generators) {
          // The UI sends both fields as null when restoring automatic selection.
          const textInput = reqInput.op === 'select' && reqInput.provider === null && reqInput.model === null
            ? { ...reqInput, model: undefined } : reqInput
          assertTextHandleInput(textInput)
          return generators.handle(textInput).then(data => {
            if (typeof reqInput.op === 'string' && TEXT_GEN_REFRESH_OPS.has(reqInput.op)) refreshMemoryModel()
            return { requestId, ok: true, data }
          }).catch((error: unknown) => ({ requestId, ok: false, error: modelMessage(error, translate, 'connect') }))
        }
        assertProviderSettingsInput(reqInput)
        const data = settings.handle(reqInput)
        if (typeof reqInput.action === 'string' && PROVIDER_REFRESH_ACTIONS.has(reqInput.action)) refreshMemoryModel()
        const update = reqInput.action !== 'read'
        if (update) push()
        // A large collection of settings travels separately from the scheduled
        // snapshot so a successful save cannot overflow the native pipe.
        const response: { requestId: string; ok: true; data: unknown; state?: ReturnType<typeof snapshot> } = { requestId, ok: true, data }
        if (update && size(response) < limits.maxRequestBytes) response.state = snapshot()
        return response
      }
      if (request.type === 'threadDetails') {
        if (!panel) reject('会话详情插件未启用。')
        const detailsReq: DetailsRequest = {
          threadId: String(request.threadId), projectId: String(request.projectId), workspaceId: String(request.workspaceId),
          input: (reqInput ?? {}) as DetailsRequest['input'],
        }
        return panel.handle(detailsReq).then(data => {
          if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('内容过大，请缩小范围后重试。')
          return { requestId, ok: true, data }
        }).catch((error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '项目操作失败，请检查目录、工具和登录状态。' }))
      }
      if (request.type === 'listWorktrees' || request.type === 'cleanWorktrees') {
        if (detailsEnabled && !detailsEnabled()) reject('会话详情与项目操作插件未启用。')
        const listing = request.type === 'listWorktrees'
        const operation = listing ? workspaces.manager.list() : workspaces.manager.clean(request.worktreeIds as readonly string[])
        return operation.then(result => ({ requestId, ok: true, ...result, ...(!listing && { state: snapshot() }) }))
          .catch((error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '工作树操作失败，请刷新后重试。' }))
      }
      if (request.type === 'loadRefs') {
        if (detailsEnabled && !detailsEnabled()) reject('会话详情与项目操作插件未启用。')
        return workspaces.refs(String(request.projectId)).then(({ git }) => ({ requestId, ok: true, git }))
          .catch((error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '无法读取 Git 分支。' }))
      }
      if (request.type === 'setWorkspace' || request.type === 'switchBranch' || request.deleteWorktree === true) {
        if (detailsEnabled && !detailsEnabled()) reject('会话详情与项目操作插件未启用。')
        const targetThreadId = String(request.threadId)
        turns.assertIdle([targetThreadId])
        runner.release?.(targetThreadId)
        const removingThread = request.type === 'deleteThread'
        const updateReq: CheckoutUpdateRequest = request.type === 'setWorkspace'
          ? {
              type: 'setWorkspace',
              projectId: String(request.projectId),
              threadId: targetThreadId,
              envMode: request.envMode === 'worktree' ? 'worktree' : 'local',
              ...(typeof request.branch === 'string' && { branch: request.branch }),
              ...(typeof request.isRemote === 'boolean' && { isRemote: request.isRemote }),
              ...(typeof request.startFromOrigin === 'boolean' && { startFromOrigin: request.startFromOrigin }),
              ...(typeof request.previousThreadId === 'string' && { previousThreadId: request.previousThreadId }),
            }
          : request.type === 'switchBranch'
            ? {
                type: 'switchBranch',
                projectId: String(request.projectId),
                threadId: targetThreadId,
                ...(typeof request.branch === 'string' && { branch: request.branch }),
                ...(typeof request.create === 'boolean' && { create: request.create }),
                ...(typeof request.isRemote === 'boolean' && { isRemote: request.isRemote }),
              }
            : {
                type: 'deleteThread',
                threadId: targetThreadId,
                ...(typeof request.projectId === 'string' && { projectId: request.projectId }),
                ...(typeof request.expectedWorkspaceId === 'string' && { expectedWorkspaceId: request.expectedWorkspaceId }),
              }
        return workspaces.update(updateReq)
          .then(result => {
            if (removingThread) { evictEntry(targetThreadId); panel?.removed([targetThreadId]); memories.cleanupDetached() }
            return { requestId, ok: true, ...result, state: snapshot() }
          })
          .catch((error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '无法更新工作区，请核对 Git 状态。' }))
      }
      if (request.type === 'agentThread') {
        return readAgent({ threadId: String(request.threadId), messageId: String(request.messageId), requestId }).catch(() => ({ requestId, ok: false }))
      }
      if (request.type === 'callMonitor') {
        if (request.input !== undefined) {
          const query = parseMonitorQuery(request.input)
          if (!query) reject('监控查询格式不正确。')
          if (query.projectId && !available(stmts.projectById.get(query.projectId))) reject('项目不可用。')
          const current = Date.now()
          const queued = observability.queued
          const health = readMonitorHealth(db, query, current, queued)
          observability.flushNow()
          return monitorUsage.read(query, current).then(usageData => {
            if (query.projectId && !available(stmts.projectById.get(query.projectId))) {
              return { requestId, ok: false, error: '项目不可用。' }
            }
            const locale = readResolvedLocale(localeFile).resolvedLocale
            const taskTitleCache = new Map<string, string>()
            const taskAnalysisData = readMonitorTaskAnalysis(db, taskAnalysis.data(), query, current, locale, taskTitleCache)
            const projectMetrics = memories.projectContextMetrics().filter(item => !query.projectId || item.projectId === query.projectId)
            const result = readMonitorDashboard({ db, query, now: current, projectMetrics, usage: usageData.usage,
              byTurn: usageData.byTurn, eventsByTurn: usageData.eventsByTurn, hitByDate: usageData.hitByDate, health,
              usagePending: usageData.usagePending, locale, titleCache: taskTitleCache })
            const data = { ...result.calls, context: result.context, taskAnalysis: taskAnalysisData, dashboard: result.dashboard }
            if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('监控记录过多。')
            return { requestId, ok: true, data }
          }).catch((error: unknown) => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '读取监控失败，请刷新后重试。' }))
        }
        observability.flushNow()
        const contextRows = Array.from(stmts.monitorContext.iterate(), row => ({
          projectId: str(row.projectId), residentChars: num(row.residentChars), memoryToolChars: num(row.memoryToolChars),
          workbenchChars: num(row.workbenchChars), otherChars: num(row.otherChars),
        }))
        const stepRows = Array.from(stmts.monitorSteps.iterate(), row => ({
          turnId: str(row.turnId), kind: str(row.kind), title: str(row.title), status: str(row.status),
          durationMs: nullNum(row.durationMs), summary: nullStr(row.summary),
        }))
        const draftRows = Array.from(stmts.monitorDrafts.iterate('"skill"'), row => ({
          turnId: str(row.turnId), text: str(row.text),
        }))
        let taskAnalysisData: TaskAnalysisData
        try { taskAnalysisData = taskAnalysis.data() }
        catch { taskAnalysisData = { status: 'unavailable' as const, pending: 0, tasks: [] } }
        const { tools, skills } = monitorCalls(stepRows, draftRows)
        const data = {
          tools: tools.map(({ name, count, timed, total, average }) => ({ name, count, timed, total, average })),
          skills, context: monitorContext(contextRows, memories.projectContextMetrics()), taskAnalysis: taskAnalysisData,
        }
        if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('监控记录过多。')
        return { requestId, ok: true, data }
      }
      if (request.type === 'stepOutput') {
        const targetThreadId = String(request.threadId), messageId = String(request.messageId)
        const active = Boolean(turns.background(targetThreadId).background?.some(item => item.id === messageId))
        const row = stmts.stepOutput.get(targetThreadId, messageId, active ? 1 : 0)
        if (!row) reject('未找到对应的步骤记录。')
        try {
          return { requestId, ok: true, text: decodeStepBody({ text: str(row.text), kind: nullStr(row.kind), status: nullStr(row.status), detailZstd: row.detailZstd }, limits) }
        } catch { reject('步骤内容已损坏，无法读取。') }
      }
      if (request.type === 'historyIndex') {
        return { requestId, ok: true, ...historyIndex(String(request.threadId), String(request.before)) }
      }
      if (request.type === 'history') {
        const targetThreadId = String(request.threadId)
        return { requestId, ok: true, threadId: targetThreadId, ...history(targetThreadId, String(request.before), limits.historyBytes) }
      }
      if (request.type === 'snapshot' || request.type === 'refreshModels' || request.type === 'loadModels') {
        if (request.type === 'snapshot') agyRecovery.recoverAll({ notify: false })
        if (request.type !== 'loadModels') runner.retryHealth?.()
        if (request.type !== 'snapshot') runner.refreshModels?.(() => push(), request.type === 'loadModels')
        return { requestId, ok: true, state: snapshot() }
      }
      let after: (() => void) | undefined
      const result = transaction(() => {
        const { afterCommit, ...ids } = mutate(request)
        after = afterCommit
        const state = snapshot()
        // Reserve space for future live requests. A large saved draft cannot break an approval.
        if (RESERVE_CHECK_TYPES.has(request.type)) {
          const base = state.threads.map(({ messages: _m, approvals: _a, ...thread }) => thread)
          if (size([base, state.projects, state.issues, state.spells]) > limits.maxResponseBytes - limits.maxApprovalBytes - limits.maxRequestBytes) {
            reject('工作记录空间不足，请清理不需要的草稿。')
          }
        }
        return { requestId, ok: true, ...ids, state }
      })
      after?.()
      return result
    } catch (error: unknown) {
      return {
        requestId, ok: false,
        error: error instanceof WorkError ? modelMessage(error, translate) : '无法访问本机工作记录。',
        ...(error instanceof WorkError && 'code' in error && error.code === 'STALE_DRAFT' ? { code: 'STALE_DRAFT' } : {}),
      }
    }
  }
  const retention = startSettledRetention({
    db, transaction, active: () => !closing && !broken,
    remove(threadId: string, projectId: string) {
      workspaces.assertRetentionSafe(projectId, threadId)
      if (panel?.hasRunningJobs?.(threadId)) reject('此会话仍有脚本在运行。')
      removeRecords({ type: 'deleteThread', projectId, threadId })
    },
    onRemoved(ids: string[]) { afterRemoval(ids); push() },
  })
  monitorDashboardPrebuilder.start()
  monitorUsage.start()
  return {
    handle,
    handleScheduledWork: scheduledWork({
      db, transaction, available, turns, push,
      targets: {
        insertThread: companion.targets.insertThread,
        loadProjectState: companion.targets.loadProjectState,
        scopedTarget(args) {
          const origin = validateOrigin(args.origin)
          if (!origin) reject('定时工作请求无效', 'VALIDATION')
          return companion.targets.scopedTarget({ origin, projectRef: args.projectRef, sessionRef: args.sessionRef })
        },
      },
      enabled: scheduleEnabled, closing: () => closing || broken,
    }),
    handleCompanion: companion.handle,
    handleReportRead: companion.handleReportRead,
    subscribe(callback: (event: unknown) => void) { publish = callback },
    async close() {
      if (closing) return
      closing = true
      companion.clearRefs()
      companion.clearReports()
      retention.close()
      monitorDashboardPrebuilder.close()
      clearTimeout(timer)
      // Cancel discovery and ongoing turns together within the native quit timeout.
      const stopping = turns.shutdown()
      const closingMemories = memories.close()
      unbindTaskAnalysis()
      unbindMonitorUsage()
      turnObservations.close()
      const closingTaskAnalysis = taskAnalysis.close()
      const closingMonitorUsage = monitorUsage.close()
      if (taskQuick) taskQuick.onStateChange = undefined
      generators?.close()
      const closingPanel = panel?.close()
      const closingObservability = stopping.then(async () => {
        if (await observability.close()) contextObservations.closeStream()
      })
      try { await runner.close?.() }
      finally {
        await Promise.allSettled([stopping, closingMemories, closingTaskAnalysis, closingMonitorUsage, closingPanel, closingObservability, workspaces.close(), storage?.close()])
        database.close()
      }
    },
  }
}
