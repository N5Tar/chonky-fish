export interface CallMonitorTool {
  readonly name: string
  readonly failed?: number
  readonly count: number
  readonly timed: number
  readonly total: number | null
  readonly average: number | null
}

export interface CallMonitorSkill {
  readonly name: string
  readonly count: number
}

export interface CallMonitorCallsData {
  readonly tools: readonly CallMonitorTool[]
  readonly skills: readonly CallMonitorSkill[]
}

export interface CallMonitorResidentZoneMetric {
  readonly count: number
  readonly chars: number
}

export interface CallMonitorEpisodesZoneMetric {
  readonly count: number
}

export interface CallMonitorZones {
  readonly preferences: CallMonitorResidentZoneMetric
  readonly pitfalls: CallMonitorResidentZoneMetric
  readonly workflows: CallMonitorResidentZoneMetric
  readonly episodes: CallMonitorEpisodesZoneMetric
}

export interface CallMonitorProjectContextMetrics {
  readonly projectId: string
  readonly residentChars: number
  readonly budgetChars: number
  readonly truncated: boolean
  readonly zones: CallMonitorZones
}

export interface CallMonitorProjectContext extends CallMonitorProjectContextMetrics {
  readonly turns: number
  readonly injectedResidentChars: number
}

export type CallMonitorContextBlockName =
  | 'residentMemory'
  | 'memoryTools'
  | 'workbenchInstructions'
  | 'otherTools'

export interface CallMonitorContextBlock {
  readonly name: CallMonitorContextBlockName
  readonly count: number
  readonly totalChars: number
  // Current monitorContext emits 0 when count is 0; UI also tolerates null.
  readonly averageChars: number | null
  readonly maxChars: number
}

export interface CallMonitorContextData {
  readonly budgetChars: number
  readonly turns: number
  readonly injectedTurns: number
  readonly totalInjectedChars: number
  // Current monitorContext emits 0 when injectedTurns is 0; UI also tolerates null.
  readonly averageInjectedChars: number | null
  readonly maxInjectedChars: number
  readonly blocks: readonly CallMonitorContextBlock[]
  readonly projects: readonly CallMonitorProjectContext[]
}

export type TaskAnalysisStatus = 'unavailable' | 'not-installed' | 'stopped' | 'ready'

export type TaskAnalysisRelation = 'new' | 'continue' | 'refine' | 'review' | 'rework' | 'unknown'

export interface TaskAnalysisItem {
  readonly taskId: string
  readonly projectId: string
  readonly turns: number
  readonly updatedAt: string
  readonly relation: TaskAnalysisRelation
  readonly title?: string
}

export interface TaskAnalysisData {
  readonly status: TaskAnalysisStatus
  readonly pending: number
  readonly tasks: readonly TaskAnalysisItem[]
}

export interface CallMonitorData extends CallMonitorCallsData {
  readonly context?: CallMonitorContextData
  readonly taskAnalysis?: TaskAnalysisData
  readonly dashboard?: MonitorDashboard
}

// Optional query on the existing callMonitor command. An omitted query keeps the legacy response.
export type MonitorDays = 0 | 7 | 14 | 30
export type MonitorStatus = 'completed' | 'failed' | 'running' | 'cancelled' | 'unknown'
export interface MonitorQuery {
  readonly days: MonitorDays // 0 = all local history
  readonly projectId?: string
  readonly taskId?: string
  readonly search?: string
  readonly status?: MonitorStatus
  readonly sort?: 'time' | 'duration' | 'tools' | 'tokens'
  readonly direction?: 1 | -1
  readonly page?: number // zero based
  readonly refresh?: boolean
  readonly waitForUsage?: boolean
}

export interface MonitorTokens {
  readonly input: number | null // complete input, including cache reads and writes
  readonly output: number | null
  readonly read: number | null
  readonly write: number | null
  readonly validRead?: number // numerator from the same eligible requests (absent on older responses)
  readonly validInput: number // denominator for cache hit rate
  readonly validRequests: number
  readonly requests: number // observed requests
  readonly writeRequests: number
  readonly unknownInput: number | null // input tokens without a reported cache read
}
export interface MonitorUsage extends MonitorTokens {
  readonly providers: readonly (MonitorTokens & { readonly name: string })[]
  readonly unassigned: number
  readonly partial: boolean
}
export interface MonitorTask extends TaskAnalysisItem {
  readonly title: string
  readonly status: MonitorStatus
  readonly startedAt: string
  readonly durationMs: number | null
  readonly tools: number
  readonly tokens: number | null
  readonly tokenMissingReason?: 'no-data' | 'unlinked' | 'unreported'
  readonly retries: number | null
  readonly verified: boolean | null
  readonly gap: boolean
}
export interface MonitorTaskDetail {
  readonly task: MonitorTask
  readonly waitMs: number | null
  readonly children: number | null
  readonly events: readonly {
    readonly at: string
    readonly kind: 'start' | 'context' | 'request' | 'tool' | 'child' | 'wait' | 'retry' | 'finish'
    readonly label?: string
    readonly status?: MonitorStatus
    readonly durationMs?: number
    readonly chars?: number
    readonly tokens?: number
  }[]
  readonly calls: CallMonitorCallsData
  readonly usage: MonitorTokens | null
  readonly truncated: boolean
}
export interface MonitorHealth {
  readonly queued: number
  readonly capacity: number
  readonly batchSize: number
  readonly flushIntervalMs: number
  readonly affectedTasks: number
  readonly gapCount: number
  readonly gaps: readonly {
    readonly at: string
    readonly reason: 'overflow' | 'write-failed' | 'close-timeout' | 'unknown'
    readonly count: number | null
    readonly projectId?: string
    readonly taskId?: string
    readonly title?: string
  }[]
}
export interface MonitorDashboard {
  readonly summary: {
    readonly total: number
    readonly completed: number
    readonly failed: number
    readonly retried: number | null
    readonly verified: number | null
    readonly medianMs: number | null
    readonly p95Ms: number | null
    readonly skillTurns: number
    readonly turns: number
  }
  readonly trend: readonly {
    readonly date: string // local YYYY-MM-DD
    readonly total: number
    readonly failed: number
    readonly completed: number
    readonly medianMs: number | null
    readonly hitRate: number | null // fraction [0,1]
  }[]
  readonly recent: readonly MonitorTask[]
  readonly tasks: readonly MonitorTask[]
  readonly matched: number
  readonly page: number
  readonly pageSize: number
  readonly usage: MonitorUsage | null
  readonly usagePending?: boolean
  readonly health: MonitorHealth
  readonly detail?: MonitorTaskDetail
}
