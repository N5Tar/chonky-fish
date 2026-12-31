export interface CallMonitorTool {
  readonly name: string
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

export interface CallMonitorData extends CallMonitorCallsData {
  readonly context?: CallMonitorContextData
}
