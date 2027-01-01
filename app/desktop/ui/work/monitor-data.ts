import type {
  CallMonitorContextBlock,
  CallMonitorContextData,
  CallMonitorData,
  MonitorDashboard,
  MonitorHealth,
  MonitorTask,
  MonitorTaskDetail,
  MonitorStatus,
  MonitorTokens,
  MonitorUsage,
  CallMonitorProjectContext,
  CallMonitorSkill,
  CallMonitorTool,
  CallMonitorZones,
  TaskAnalysisData,
  TaskAnalysisItem,
  TaskAnalysisRelation,
  TaskAnalysisStatus,
} from '../../work/call-monitor-types.ts'

const MONITOR_BLOCK_NAMES = new Set(['residentMemory', 'memoryTools', 'workbenchInstructions', 'otherTools'])
const TASK_STATUSES: ReadonlySet<string> = new Set<TaskAnalysisStatus>(['unavailable', 'not-installed', 'stopped', 'ready'])
const TASK_RELATIONS: ReadonlySet<string> = new Set<TaskAnalysisRelation>(['new', 'continue', 'refine', 'review', 'rework', 'unknown'])
const MONITOR_STATUSES = new Set(['completed', 'failed', 'running', 'cancelled', 'unknown'])
const GAP_REASONS = new Set(['overflow', 'write-failed', 'close-timeout', 'unknown'])
const DETAIL_EVENT_KINDS = new Set(['start', 'context', 'request', 'tool', 'child', 'wait', 'retry', 'finish'])
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const MAX_TASK_ID_LEN = 256
const MAX_TASK_TIME_LEN = 128

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCallMonitorTool(value: unknown): CallMonitorTool | null {
  if (!isRecord(value) ||
    typeof value.name !== 'string' ||
    typeof value.count !== 'number' || !Number.isFinite(value.count) ||
    typeof value.timed !== 'number' || !Number.isFinite(value.timed) ||
    (value.total !== null && (typeof value.total !== 'number' || !Number.isFinite(value.total))) ||
    (value.average !== null && (typeof value.average !== 'number' || !Number.isFinite(value.average))) ||
    (value.failed !== undefined && !isNonNegativeSafeInt(value.failed))) return null
  return { name: value.name, count: value.count, timed: value.timed, total: value.total,
    average: value.average, ...(value.failed !== undefined ? { failed: value.failed } : {}) }
}

function parseCallMonitorSkill(value: unknown): CallMonitorSkill | null {
  return isRecord(value) && typeof value.name === 'string' && isFiniteNonNegative(value.count)
    ? { name: value.name, count: value.count }
    : null
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isNullableNonNegative(value: unknown): value is number | null {
  return value === null || isFiniteNonNegative(value)
}

function isResidentZoneMetric(value: unknown): boolean {
  return isRecord(value) && typeof value.count === 'number' && typeof value.chars === 'number'
}

function isCallMonitorZones(value: unknown): value is CallMonitorZones {
  return isRecord(value) &&
    isResidentZoneMetric(value.preferences) &&
    isResidentZoneMetric(value.pitfalls) &&
    isResidentZoneMetric(value.workflows) &&
    isRecord(value.episodes) && typeof value.episodes.count === 'number'
}

function isCallMonitorProjectContext(value: unknown): value is CallMonitorProjectContext {
  return isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.residentChars === 'number' &&
    typeof value.budgetChars === 'number' &&
    typeof value.truncated === 'boolean' &&
    typeof value.turns === 'number' &&
    typeof value.injectedResidentChars === 'number' &&
    isCallMonitorZones(value.zones)
}

function isCallMonitorContextBlock(value: unknown): value is CallMonitorContextBlock {
  return isRecord(value) &&
    typeof value.name === 'string' && MONITOR_BLOCK_NAMES.has(value.name) &&
    typeof value.count === 'number' &&
    typeof value.totalChars === 'number' &&
    (value.averageChars === null || typeof value.averageChars === 'number') &&
    typeof value.maxChars === 'number'
}

function isCallMonitorContextData(value: unknown): value is CallMonitorContextData {
  return isRecord(value) &&
    typeof value.budgetChars === 'number' &&
    typeof value.turns === 'number' &&
    typeof value.injectedTurns === 'number' &&
    typeof value.totalInjectedChars === 'number' &&
    (value.averageInjectedChars === null || typeof value.averageInjectedChars === 'number') &&
    typeof value.maxInjectedChars === 'number' &&
    Array.isArray(value.blocks) && value.blocks.every(isCallMonitorContextBlock) &&
    Array.isArray(value.projects) && value.projects.every(isCallMonitorProjectContext)
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isTaskStatus(value: unknown): value is TaskAnalysisStatus {
  return typeof value === 'string' && TASK_STATUSES.has(value)
}

function isTaskRelation(value: unknown): value is TaskAnalysisRelation {
  return typeof value === 'string' && TASK_RELATIONS.has(value)
}

function parseTextField(value: unknown, maxLen: number): string | null {
  return typeof value === 'string' && value.length <= maxLen && !CONTROL_CHARS.test(value)
    ? value.trim()
    : null
}

function parseTaskAnalysisItem(raw: unknown): TaskAnalysisItem | null {
  if (!isRecord(raw) || !isNonNegativeSafeInt(raw.turns)) return null
  const taskId = parseTextField(raw.taskId, MAX_TASK_ID_LEN)
  const projectId = parseTextField(raw.projectId, MAX_TASK_ID_LEN)
  const updatedAt = parseTextField(raw.updatedAt, MAX_TASK_TIME_LEN)
  if (!taskId || projectId === null || updatedAt === null) return null
  const title = parseTextField(raw.title, MAX_TASK_ID_LEN) || undefined
  return {
    taskId,
    projectId,
    turns: raw.turns,
    updatedAt,
    relation: isTaskRelation(raw.relation) ? raw.relation : 'unknown',
    ...(title !== undefined ? { title } : {}),
  }
}

export function parseTaskAnalysisData(raw: unknown): TaskAnalysisData | undefined {
  if (!isRecord(raw) || !isTaskStatus(raw.status) || !isNonNegativeSafeInt(raw.pending) || !Array.isArray(raw.tasks)) {
    return undefined
  }
  const tasks: TaskAnalysisItem[] = []
  for (const item of raw.tasks) {
    const parsed = parseTaskAnalysisItem(item)
    if (parsed) tasks.push(parsed)
  }
  return { status: raw.status, pending: raw.pending, tasks }
}

function isMonitorStatus(value: unknown): value is MonitorStatus {
  return typeof value === 'string' && MONITOR_STATUSES.has(value)
}

function parseMonitorTask(raw: unknown): MonitorTask | null {
  if (!isRecord(raw) || !isMonitorStatus(raw.status) ||
    typeof raw.startedAt !== 'string' || !isFiniteNonNegative(raw.tools) ||
    !isNullableNonNegative(raw.durationMs) || !isNullableNonNegative(raw.tokens) ||
    !isNullableNonNegative(raw.retries) || !(raw.verified === null || typeof raw.verified === 'boolean') ||
    typeof raw.gap !== 'boolean') return null
  const item = parseTaskAnalysisItem(raw)
  if (!item) return null
  const reason = raw.tokens === null ? raw.tokenMissingReason : undefined
  return { ...item, title: item.title ?? '', status: raw.status, startedAt: raw.startedAt,
    durationMs: raw.durationMs, tools: raw.tools, tokens: raw.tokens, retries: raw.retries,
    verified: raw.verified, gap: raw.gap,
    ...(reason === 'no-data' || reason === 'unlinked' || reason === 'unreported' ? { tokenMissingReason: reason } : {}) }
}

function parseTokens(raw: unknown): MonitorTokens | null {
  if (!isRecord(raw) || !isNullableNonNegative(raw.input) || !isNullableNonNegative(raw.output) ||
    !isNullableNonNegative(raw.read) || !isNullableNonNegative(raw.write) ||
    !isFiniteNonNegative(raw.validInput) || !isFiniteNonNegative(raw.validRequests) ||
    (raw.validRead !== undefined && (!isFiniteNonNegative(raw.validRead) || raw.validRead > raw.validInput)) ||
    !isFiniteNonNegative(raw.requests) || !isFiniteNonNegative(raw.writeRequests) ||
    !isNullableNonNegative(raw.unknownInput)) return null
  return { input: raw.input, output: raw.output, read: raw.read, write: raw.write,
    ...(raw.validRead !== undefined ? { validRead: raw.validRead } : {}),
    validInput: raw.validInput, validRequests: raw.validRequests, requests: raw.requests,
    writeRequests: raw.writeRequests, unknownInput: raw.unknownInput }
}

function parseUsage(raw: unknown): MonitorUsage | null {
  if (!isRecord(raw) || typeof raw.partial !== 'boolean' || !isFiniteNonNegative(raw.unassigned) ||
    !Array.isArray(raw.providers)) return null
  const totals = parseTokens(raw)
  if (!totals) return null
  const providers: (MonitorTokens & { readonly name: string })[] = []
  for (const item of raw.providers) {
    if (!isRecord(item) || typeof item.name !== 'string') return null
    const parsed = parseTokens(item)
    if (!parsed) return null
    providers.push({ ...parsed, name: item.name })
  }
  return { ...totals, providers, unassigned: raw.unassigned, partial: raw.partial }
}

function parseHealth(raw: unknown): MonitorHealth | null {
  if (!isRecord(raw) || !isFiniteNonNegative(raw.queued) || !isFiniteNonNegative(raw.capacity) ||
    !isFiniteNonNegative(raw.batchSize) || !isFiniteNonNegative(raw.flushIntervalMs) ||
    !isFiniteNonNegative(raw.affectedTasks) || !isFiniteNonNegative(raw.gapCount) || !Array.isArray(raw.gaps)) return null
  const gaps: MonitorHealth['gaps'][number][] = []
  for (const item of raw.gaps) {
    if (!isRecord(item) || typeof item.at !== 'string' || typeof item.reason !== 'string' || !GAP_REASONS.has(item.reason) ||
      !isNullableNonNegative(item.count) ||
      (item.projectId !== undefined && typeof item.projectId !== 'string') ||
      (item.taskId !== undefined && typeof item.taskId !== 'string')) return null
    const reason = item.reason
    if (reason !== 'overflow' && reason !== 'write-failed' && reason !== 'close-timeout' && reason !== 'unknown') return null
    const title = parseTextField(item.title, MAX_TASK_ID_LEN) || undefined
    gaps.push({ at: item.at, reason, count: item.count,
      ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
      ...(item.taskId !== undefined ? { taskId: item.taskId } : {}),
      ...(title !== undefined ? { title } : {}) })
  }
  return { queued: raw.queued, capacity: raw.capacity, batchSize: raw.batchSize,
    flushIntervalMs: raw.flushIntervalMs, affectedTasks: raw.affectedTasks, gapCount: raw.gapCount, gaps }
}

function parseDetail(raw: unknown): MonitorTaskDetail | null {
  if (!isRecord(raw) || !Array.isArray(raw.events) || typeof raw.truncated !== 'boolean' ||
    !isRecord(raw.calls) || !Array.isArray(raw.calls.tools) || !Array.isArray(raw.calls.skills) ||
    !isNullableNonNegative(raw.waitMs) || !isNullableNonNegative(raw.children)) return null
  const task = parseMonitorTask(raw.task)
  const usage = raw.usage === null ? null : parseTokens(raw.usage)
  if (!task || (raw.usage !== null && !usage)) return null
  const tools = raw.calls.tools.map(parseCallMonitorTool)
  const skills = raw.calls.skills.map(parseCallMonitorSkill)
  if (tools.some(item => item === null) || skills.some(item => item === null)) return null
  const events: MonitorTaskDetail['events'][number][] = []
  for (const item of raw.events) {
    if (!isRecord(item) || typeof item.at !== 'string' || typeof item.kind !== 'string' || !DETAIL_EVENT_KINDS.has(item.kind) ||
      (item.label !== undefined && typeof item.label !== 'string') ||
      (item.status !== undefined && !isMonitorStatus(item.status)) ||
      (item.durationMs !== undefined && !isFiniteNonNegative(item.durationMs)) ||
      (item.chars !== undefined && !isFiniteNonNegative(item.chars)) ||
      (item.tokens !== undefined && !isFiniteNonNegative(item.tokens))) return null
    const kind = item.kind
    if (kind !== 'start' && kind !== 'context' && kind !== 'request' && kind !== 'tool' &&
      kind !== 'child' && kind !== 'wait' && kind !== 'retry' && kind !== 'finish') return null
    events.push({ at: item.at, kind,
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.status !== undefined ? { status: item.status } : {}),
      ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      ...(item.chars !== undefined ? { chars: item.chars } : {}),
      ...(item.tokens !== undefined ? { tokens: item.tokens } : {}) })
  }
  return { task, waitMs: raw.waitMs, children: raw.children, events,
    calls: { tools: tools.filter(item => item !== null), skills: skills.filter(item => item !== null) },
    usage, truncated: raw.truncated }
}

function parseDashboard(raw: unknown): MonitorDashboard | null {
  if (!isRecord(raw) || !isRecord(raw.summary) || !Array.isArray(raw.trend) ||
    !Array.isArray(raw.recent) || !Array.isArray(raw.tasks) || !isFiniteNonNegative(raw.matched) ||
    !isFiniteNonNegative(raw.page) || !isFiniteNonNegative(raw.pageSize) ||
    (raw.usagePending !== undefined && typeof raw.usagePending !== 'boolean')) return null
  const summary = raw.summary
  if (!isFiniteNonNegative(summary.total) || !isFiniteNonNegative(summary.completed) ||
    !isFiniteNonNegative(summary.failed) || !isFiniteNonNegative(summary.skillTurns) ||
    !isFiniteNonNegative(summary.turns) ||
    !isNullableNonNegative(summary.retried) || !isNullableNonNegative(summary.verified) ||
    !isNullableNonNegative(summary.medianMs) || !isNullableNonNegative(summary.p95Ms)) return null
  const trend: MonitorDashboard['trend'][number][] = []
  for (const item of raw.trend) {
    if (!isRecord(item) || typeof item.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(item.date) ||
      !isFiniteNonNegative(item.total) || !isFiniteNonNegative(item.failed) ||
      !isFiniteNonNegative(item.completed) || !isNullableNonNegative(item.medianMs) ||
      !(item.hitRate === null || (typeof item.hitRate === 'number' && Number.isFinite(item.hitRate) && item.hitRate >= 0 && item.hitRate <= 1))) return null
    trend.push({ date: item.date, total: item.total, failed: item.failed, completed: item.completed,
      medianMs: item.medianMs, hitRate: item.hitRate })
  }
  const recent: MonitorTask[] = []
  for (const item of raw.recent) {
    const parsed = parseMonitorTask(item)
    if (!parsed) return null
    recent.push(parsed)
  }
  const tasks: MonitorTask[] = []
  for (const item of raw.tasks) {
    const parsed = parseMonitorTask(item)
    if (!parsed) return null
    tasks.push(parsed)
  }
  const usage = raw.usage === null ? null : parseUsage(raw.usage)
  const health = parseHealth(raw.health)
  const detail = raw.detail === undefined ? undefined : parseDetail(raw.detail)
  if ((raw.usage !== null && !usage) || !health || (raw.detail !== undefined && !detail)) return null
  return {
    summary: { total: summary.total, completed: summary.completed, failed: summary.failed,
      retried: summary.retried, verified: summary.verified, medianMs: summary.medianMs, p95Ms: summary.p95Ms,
      skillTurns: summary.skillTurns, turns: summary.turns },
    trend, recent, tasks,
    matched: raw.matched, page: raw.page, pageSize: raw.pageSize, usage, health,
    ...(raw.usagePending !== undefined ? { usagePending: raw.usagePending } : {}),
    ...(detail ? { detail } : {}),
  }
}

export function parseCallMonitorData(raw: unknown): CallMonitorData {
  if (!isRecord(raw) || !Array.isArray(raw.tools) || !Array.isArray(raw.skills)) {
    throw new Error('Monitor unavailable')
  }
  const tools: CallMonitorTool[] = []
  for (const item of raw.tools) {
    const parsed = parseCallMonitorTool(item)
    if (!parsed) throw new Error('Monitor unavailable')
    tools.push(parsed)
  }
  const skills: CallMonitorSkill[] = []
  for (const item of raw.skills) {
    const parsed = parseCallMonitorSkill(item)
    if (!parsed) throw new Error('Monitor unavailable')
    skills.push(parsed)
  }
  let context: CallMonitorContextData | undefined
  if (raw.context !== undefined) {
    if (!isCallMonitorContextData(raw.context)) throw new Error('Monitor unavailable')
    context = raw.context
  }
  const taskAnalysis = parseTaskAnalysisData(raw.taskAnalysis)
  const dashboard = raw.dashboard === undefined ? undefined : parseDashboard(raw.dashboard)
  if (raw.dashboard !== undefined && !dashboard) throw new Error('Monitor unavailable')
  return {
    tools,
    skills,
    ...(context !== undefined ? { context } : {}),
    ...(taskAnalysis !== undefined ? { taskAnalysis } : {}),
    ...(dashboard ? { dashboard } : {}),
  }
}
