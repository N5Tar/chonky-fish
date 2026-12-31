import { resolveConfig, type PerceptionConfig, type PerceptionConfigOverrides } from './config.ts'

export const RULE_VERSION = 'activity-v1.1'
// observedAt is integer milliseconds while the monotonic clock has fractions.
// Snap only quantization-sized differences; real breaks remain gaps.
const TIMESTAMP_ROUNDING_MS = 2
const MINUTE = 60_000

export type KnownAppCategory = 'development' | 'browser' | 'communication' | 'terminal' | 'unclassified'
export type PerceptionAppCategory = KnownAppCategory | 'missing'
export type PerceptionInteraction = 'locked' | 'unknown' | 'recent_input' | 'no_recent_input'
export type PerceptionActivity = 'development' | 'browser' | 'communication' | 'mixed' | 'unknown'

export interface PerceptionApp {
  platform?: string | null
  id?: string | null
  name?: string | null
}

export interface PerceptionSample {
  schemaVersion?: number
  runId: string
  seq: number
  observedAtMs: number
  receivedAtMs: number
  monotonicMs: number
  foregroundApp?: PerceptionApp | null
  idleSeconds?: number | null
  sessionState?: string
  continuityBreak?: boolean
  missing?: readonly string[]
}

export interface PerceptionWorkStreak {
  id: string
  startedAt: string
  observedThrough: string
  workMinutes: number
}

export interface WorkStreakTracker {
  observe(sample: PerceptionSample | null | undefined): PerceptionWorkStreak | null
  snapshot(options?: { nowMs?: number; sampleStaleMs?: number }): PerceptionWorkStreak | null
  reset(): void
}

export interface PerceptionAppSummary {
  platform: string
  id: string
  name: string | null
  durationMs: number
  share: number
}

export type PerceptionCategoryDurations = Record<KnownAppCategory, number>

export interface PerceptionWindowStats {
  windowMs: number
  coveredMs: number
  coverage: number
  gapMs: number
  lockedMs: number
  categoryMs: PerceptionCategoryDurations
  categoryShare: PerceptionCategoryDurations
  clockDiscontinuity: boolean
  apps: PerceptionAppSummary[]
  otherAppMs: number
  observedSwitches: number
  currentAppContinuousMs: number
  recentInputShare: number | null
  currentIdleSeconds: number | null
}

export interface PerceptionInterval {
  fromMs: number
  toMs: number
  kind: 'gap' | 'locked' | 'activity'
  reason?: string
  category?: PerceptionAppCategory
  foregroundApp?: PerceptionApp | null
  interaction?: PerceptionInteraction
  runId?: string
}

export interface PerceptionActivitySummary {
  activity: PerceptionActivity
  interaction: PerceptionInteraction
  continuity: 'insufficient' | 'sustained' | 'brief'
  confidence: 'low' | 'medium' | 'high'
  activitySince: number
  windowStats: { short: PerceptionWindowStats; long: PerceptionWindowStats }
  evidence: string[]
  analyzedAt: number
  sourceThrough: number
  ruleVersion: string
  sourceRunId: string
  sourceSeq: number
  candidateActivity: PerceptionActivity
  candidateCount: number
}

export interface PerceptionFreshness {
  isFresh: boolean
  reasons: string[]
}

// Keep the persisted development key for compatibility; the category is displayed as work.
// Verified from a real foreground API comparison, not inferred from a name.
const MACOS_APP_CATEGORIES: ReadonlyMap<string, KnownAppCategory> = new Map([
  ['com.deepseek.dsh', 'development'],
  ['com.microsoft.VSCode', 'development'],
  ['com.openai.codex', 'development'],
  ['com.apple.dt.Xcode', 'development'],
  ['com.jetbrains.intellij', 'development'],
  ['com.jetbrains.WebStorm', 'development'],
  ['com.google.Chrome', 'browser'],
  ['com.apple.Safari', 'browser'],
  ['org.mozilla.firefox', 'browser'],
  ['com.microsoft.edgemac', 'browser'],
  ['com.tinyspeck.slackmacgap', 'communication'],
  ['com.tencent.xinWeChat', 'communication'],
  ['com.apple.MobileSMS', 'communication'],
  ['com.apple.Terminal', 'terminal'],
  ['com.googlecode.iterm2', 'terminal'],
])

export function classifyApp(app: PerceptionApp | null | undefined): PerceptionAppCategory {
  if (!app?.platform || !app?.id) return 'missing'
  return app.platform === 'macos' ? MACOS_APP_CATEGORIES.get(app.id) ?? 'unclassified' : 'unclassified'
}

/**
 * Incremental, run-scoped work evidence. The tracker counts only adjacent,
 * positively observed development samples; it deliberately does not infer
 * work from wall-clock gaps, idle duration, or the raw-sample retention window.
 */
export function createWorkStreakTracker({ config: overrides }: { config?: PerceptionConfigOverrides } = {}): WorkStreakTracker {
  const config = resolveConfig(overrides)
  let previous: PerceptionSample | null = null
  let streak: { id: string; startedAt: number; observedThrough: number; durationMs: number } | null = null

  function reset(): void {
    previous = null
    streak = null
  }
  function snapshot({ nowMs, sampleStaleMs = config.sampleStaleMs }: { nowMs?: number; sampleStaleMs?: number } = {}): PerceptionWorkStreak | null {
    if (!streak || !previous) return null
    const targetNow = nowMs === undefined ? previous.receivedAtMs : nowMs
    if (!Number.isFinite(targetNow) || targetNow < previous.receivedAtMs || targetNow - previous.receivedAtMs > sampleStaleMs) return null
    return {
      id: streak.id,
      startedAt: new Date(streak.startedAt).toISOString(),
      observedThrough: new Date(streak.observedThrough).toISOString(),
      workMinutes: Math.floor(streak.durationMs / MINUTE),
    }
  }
  function observe(sample: PerceptionSample | null | undefined): PerceptionWorkStreak | null {
    const qualifies = sample != null && classifyApp(sample.foregroundApp) === 'development'
      && sample.sessionState !== 'locked'
      && typeof sample.idleSeconds === 'number' && Number.isFinite(sample.idleSeconds) && sample.idleSeconds >= 0 && sample.idleSeconds <= 60
      && Number.isFinite(sample.observedAtMs) && Number.isFinite(sample.receivedAtMs)
      && Number.isFinite(sample.monotonicMs)
      && typeof sample.runId === 'string' && sample.runId.length > 0
    if (!qualifies) {
      reset()
      return null
    }
    const observed = previous
    const wallDelta = observed ? sample.observedAtMs - observed.observedAtMs : 0
    const monotonicDelta = observed ? sample.monotonicMs - observed.monotonicMs : 0
    const receivedDelta = observed ? sample.receivedAtMs - observed.receivedAtMs : 0
    if (observed && (wallDelta <= 0 || receivedDelta <= 0 || (sample.runId === observed.runId && monotonicDelta <= 0))) {
      reset()
      return null
    }
    const continuous = observed !== null
      && sample.runId === observed.runId
      && sample.continuityBreak !== true
      && sample.seq > observed.seq
      && wallDelta > 0 && wallDelta <= config.maxGapMs
      && monotonicDelta > 0 && monotonicDelta <= config.maxGapMs
      && receivedDelta > 0
      && Math.abs(wallDelta - monotonicDelta) <= config.clockToleranceMs
    if (!continuous || !streak) {
      streak = { id: `${sample.runId}:${sample.seq}`, startedAt: sample.observedAtMs, observedThrough: sample.observedAtMs, durationMs: 0 }
    } else {
      streak.durationMs += monotonicDelta
      streak.observedThrough = sample.observedAtMs
    }
    previous = sample
    return snapshot()
  }
  return { observe, snapshot, reset }
}

type IntervalVisitor = (
  fromMs: number,
  toMs: number,
  kind: 'gap' | 'locked' | 'activity',
  reason: string | undefined,
  category: PerceptionAppCategory | undefined,
  foregroundApp: PerceptionApp | null | undefined,
  interaction: PerceptionInteraction | undefined,
  runId: string | undefined,
) => void

function visitIntervals(
  samples: readonly PerceptionSample[],
  nowMs: number,
  fromMs: number,
  toMs: number,
  config: Readonly<PerceptionConfig>,
  visit: IntervalVisitor,
): void {
  if (!Number.isFinite(nowMs) || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) {
    throw new TypeError('Invalid interval bounds')
  }
  const start = fromMs
  const end = Math.min(nowMs, toMs)
  let cursor = start
  let gapReason = 'no_samples'
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i]
    const b = samples[i + 1]
    let duration: number
    if (b) {
      const mono = b.monotonicMs - a.monotonicMs
      const wall = b.observedAtMs - a.observedAtMs
      const clockJump = Math.abs(wall - mono) > config.clockToleranceMs
      if (a.runId !== b.runId || b.continuityBreak || mono <= 0 || mono > config.maxGapMs || clockJump) {
        if (b.receivedAtMs >= start) gapReason = clockJump ? 'wall_clock_discontinuity' : 'continuity_break'
        continue
      }
      duration = wall > 0 && Math.abs(wall - mono) <= TIMESTAMP_ROUNDING_MS ? wall : mono
    } else {
      duration = Math.min(config.sampleIntervalMs, Math.max(0, nowMs - a.observedAtMs))
    }
    const left = Math.max(start, a.observedAtMs, cursor)
    const right = Math.min(end, a.observedAtMs + duration)
    if (right <= left) continue
    if (left > cursor) visit(cursor, left, 'gap', gapReason, undefined, undefined, undefined, undefined)
    const category = classifyApp(a.foregroundApp)
    const kind = a.sessionState === 'locked' ? 'locked' : category === 'missing' ? 'gap' : 'activity'
    const interaction: PerceptionInteraction = a.sessionState === 'locked'
      ? 'locked'
      : a.idleSeconds == null ? 'unknown' : a.idleSeconds <= 60 ? 'recent_input' : 'no_recent_input'
    visit(left, right, kind, undefined, category, a.foregroundApp, interaction, a.runId)
    cursor = right
    gapReason = 'no_samples'
  }
  if (cursor < end) visit(cursor, end, 'gap', gapReason, undefined, undefined, undefined, undefined)
}

export function buildIntervals(
  samples: readonly PerceptionSample[],
  { nowMs, fromMs = nowMs - 3_600_000, toMs = nowMs, config: overrides }: { nowMs: number; fromMs?: number; toMs?: number; config?: PerceptionConfigOverrides },
): PerceptionInterval[] {
  const config = resolveConfig(overrides)
  const intervals: PerceptionInterval[] = []
  visitIntervals(samples, nowMs, fromMs, toMs, config, (from, to, kind, reason, category, foregroundApp, interaction, runId) => {
    if (reason !== undefined) {
      intervals.push({ fromMs: from, toMs: to, kind: 'gap', reason })
    } else {
      intervals.push({ fromMs: from, toMs: to, kind, category, foregroundApp, interaction, runId })
    }
  })
  return intervals
}

function computeWindowStatsWithConfig(
  samples: readonly PerceptionSample[],
  nowMs: number,
  windowMs: number,
  config: Readonly<PerceptionConfig>,
): PerceptionWindowStats {
  if (!Number.isFinite(nowMs) || !(windowMs > 0)) throw new TypeError('Invalid analysis window')
  const start = nowMs - windowMs
  const durations: PerceptionCategoryDurations = { development: 0, browser: 0, communication: 0, terminal: 0, unclassified: 0 }
  let coveredMs = 0
  let lockedMs = 0
  let clockDiscontinuity = false
  let knownInputTotal = 0
  let knownInputRecent = 0
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]
    if (!clockDiscontinuity && i > 0) {
      const prior = samples[i - 1]
      if (sample.runId === prior.runId && sample.receivedAtMs >= start && sample.receivedAtMs <= nowMs
          && Math.abs((sample.observedAtMs - prior.observedAtMs) - (sample.monotonicMs - prior.monotonicMs)) > config.clockToleranceMs) {
        clockDiscontinuity = true
      }
    }
    if (sample.observedAtMs >= start && sample.observedAtMs <= nowMs && sample.sessionState !== 'locked' && sample.idleSeconds != null) {
      knownInputTotal++
      if (sample.idleSeconds <= 60) knownInputRecent++
    }
  }
  const appTotals = new Map<string, { platform: string; id: string; name: string | null; durationMs: number }>()
  let observedSwitches = 0
  let currentAppContinuousMs = 0
  let hasPrev = false
  let prevToMs = 0
  let prevRunId: string | undefined
  let prevKey: string | null = null
  let prevAppPlatform: string | null | undefined
  let prevAppId: string | null | undefined
  visitIntervals(samples, nowMs, start, nowMs, config, (fromMs, toMs, kind, reason, category, foregroundApp, _interaction, runId) => {
    const span = toMs - fromMs
    const isActivity = kind === 'activity'
    const platform = foregroundApp?.platform
    const appId = foregroundApp?.id
    const key = isActivity && platform && appId ? `${platform}:${appId}` : null
    const adjacent = hasPrev && prevToMs === fromMs && prevRunId === runId
    if (key && prevKey && adjacent && key !== prevKey) observedSwitches++
    currentAppContinuousMs = key ? (key === prevKey && adjacent ? currentAppContinuousMs : 0) + span : 0
    if (key && platform && appId) {
      const entry = appTotals.get(key)
      if (entry) entry.durationMs += span
      else appTotals.set(key, { platform, id: appId, name: foregroundApp?.name ?? null, durationMs: span })
    }
    hasPrev = true
    prevToMs = toMs
    prevRunId = runId
    prevKey = key
    prevAppPlatform = reason === undefined ? foregroundApp?.platform : undefined
    prevAppId = reason === undefined ? foregroundApp?.id : undefined
    if (kind === 'gap') {
      if (reason === 'wall_clock_discontinuity') clockDiscontinuity = true
      return
    }
    if (kind === 'locked') {
      lockedMs += span
      return
    }
    if (category === undefined || category === 'missing') return
    durations[category] += span
    coveredMs += span
  })
  const categoryShare: PerceptionCategoryDurations = coveredMs
    ? {
      development: durations.development / coveredMs,
      browser: durations.browser / coveredMs,
      communication: durations.communication / coveredMs,
      terminal: durations.terminal / coveredMs,
      unclassified: durations.unclassified / coveredMs,
    }
    : { development: 0, browser: 0, communication: 0, terminal: 0, unclassified: 0 }
  const appEntries = [...appTotals.values()].sort((a, b) => b.durationMs - a.durationMs)
  const topCount = Math.min(20, appEntries.length)
  // Bound both the number of identities and label lengths in persisted summaries.
  const apps = new Array<PerceptionAppSummary>(topCount)
  for (let i = 0; i < topCount; i++) {
    const app = appEntries[i]
    apps[i] = {
      platform: app.platform.slice(0, 16),
      id: app.id.slice(0, 64),
      name: app.name?.slice(0, 64) ?? null,
      durationMs: app.durationMs,
      share: coveredMs ? app.durationMs / coveredMs : 0,
    }
  }
  let otherAppMs = 0
  for (let i = 20; i < appEntries.length; i++) otherAppMs += appEntries[i].durationMs
  const latest = samples.length > 0 ? samples[samples.length - 1] : undefined
  if (latest?.sessionState === 'locked' || latest?.continuityBreak || latest?.runId !== prevRunId
      || latest?.foregroundApp?.id !== prevAppId || latest?.foregroundApp?.platform !== prevAppPlatform) {
    currentAppContinuousMs = 0
  }
  return {
    windowMs,
    coveredMs,
    coverage: coveredMs / windowMs,
    gapMs: windowMs - coveredMs - lockedMs,
    lockedMs,
    categoryMs: durations,
    categoryShare,
    clockDiscontinuity,
    apps,
    otherAppMs,
    observedSwitches,
    currentAppContinuousMs,
    recentInputShare: knownInputTotal ? knownInputRecent / knownInputTotal : null,
    currentIdleSeconds: latest?.idleSeconds ?? null,
  }
}

// Input order is receive order, not wall-clock order: sorting by observedAt
// would hide clock rollback and manufacture continuity.
export function computeWindowStats(
  samples: readonly PerceptionSample[],
  { nowMs, windowMs, config: overrides }: { nowMs: number; windowMs: number; config?: PerceptionConfigOverrides },
): PerceptionWindowStats {
  return computeWindowStatsWithConfig(samples, nowMs, windowMs, resolveConfig(overrides))
}

function candidateActivity(stats: PerceptionWindowStats): PerceptionActivity {
  if (stats.coverage < 0.8) return 'unknown'
  const s = stats.categoryShare
  if (s.development >= 0.6 && stats.categoryMs.development >= 5 * MINUTE) return 'development'
  if (s.browser >= 0.6) return 'browser'
  if (s.communication >= 0.6) return 'communication'
  let supporting = 0
  if (s.development >= 0.2) supporting++
  if (s.browser >= 0.2) supporting++
  if (s.communication >= 0.2) supporting++
  if (s.terminal >= 0.2) supporting++
  return supporting >= 2 ? 'mixed' : 'unknown'
}

export function analyzeActivity(
  samples: readonly PerceptionSample[],
  { nowMs, previous = null, config: overrides }: { nowMs: number; previous?: PerceptionActivitySummary | null; config?: PerceptionConfigOverrides },
): PerceptionActivitySummary | null {
  const config = resolveConfig(overrides)
  const source = samples.length > 0 ? samples[samples.length - 1] : undefined
  if (!source) return null
  // Repeated scheduler callbacks must not count as another confirmation round.
  if (previous?.sourceRunId === source.runId && previous?.sourceSeq === source.seq) return previous
  const short = computeWindowStatsWithConfig(samples, nowMs, 5 * MINUTE, config)
  const long = computeWindowStatsWithConfig(samples, nowMs, 15 * MINUTE, config)
  const proposed = candidateActivity(long)
  const prior = previous?.sourceRunId === source.runId ? previous : null
  const candidateCount = prior?.candidateActivity === proposed ? prior.candidateCount + 1 : 1
  const activity: PerceptionActivity = candidateCount >= 2 ? proposed : prior?.activity ?? 'unknown'
  const activitySince = prior?.activity === activity ? prior.activitySince : nowMs
  const interaction: PerceptionInteraction = source.sessionState === 'locked'
    ? 'locked'
    : source.idleSeconds == null ? 'unknown' : source.idleSeconds <= 60 ? 'recent_input' : 'no_recent_input'
  const cs = long.categoryShare
  const dominantShare = Math.max(cs.development, cs.browser, cs.communication, cs.terminal, cs.unclassified)
  const confidence: 'low' | 'medium' | 'high' = proposed === 'unknown' || activity !== proposed
    ? 'low'
    : long.coverage >= 0.9 && dominantShare >= 0.8 && interaction === 'recent_input' ? 'high' : 'medium'
  const evidence: string[] = []
  if (long.coverage < 0.8) evidence.push('insufficient_coverage')
  if (long.clockDiscontinuity) evidence.push('wall_clock_discontinuity')
  if (long.categoryMs.terminal) evidence.push('terminal_is_supporting_evidence_only')
  if (candidateCount < 2 && proposed !== activity) evidence.push('awaiting_second_confirmation')
  if (interaction === 'no_recent_input') evidence.push('no_recent_input_does_not_imply_absence')
  return {
    activity,
    interaction,
    continuity: long.coverage < 0.8 ? 'insufficient' : nowMs - activitySince >= 5 * MINUTE ? 'sustained' : 'brief',
    confidence,
    activitySince,
    windowStats: { short, long },
    evidence,
    analyzedAt: nowMs,
    sourceThrough: source.observedAtMs,
    ruleVersion: RULE_VERSION,
    sourceRunId: source.runId,
    sourceSeq: source.seq,
    candidateActivity: proposed,
    candidateCount: Math.min(candidateCount, 2),
  }
}

export interface ComputeFreshnessInput {
  nowMs: number
  status: string
  runId: string | null | undefined
  sample: PerceptionSample | null | undefined
  summary: PerceptionActivitySummary | null | undefined
  config?: PerceptionConfigOverrides
}

export function computeFreshness({ nowMs, status, runId, sample, summary, config: overrides }: ComputeFreshnessInput): PerceptionFreshness {
  const config = resolveConfig(overrides)
  const reasons: string[] = []
  let hasClockRollback = false
  if (status !== 'running') reasons.push('not_running')
  if (!sample) reasons.push('no_sample')
  else {
    if (nowMs - sample.receivedAtMs > config.sampleStaleMs) reasons.push('sample_stale')
    if (nowMs < sample.receivedAtMs) { hasClockRollback = true; reasons.push('clock_rollback') }
    if (sample.runId !== runId) reasons.push('sample_old_run')
  }
  if (!summary) reasons.push('no_analysis')
  else {
    if (nowMs - summary.analyzedAt > config.analysisStaleMs) reasons.push('analysis_stale')
    if (!Number.isFinite(summary.sourceThrough) || nowMs - summary.sourceThrough > config.analysisStaleMs) reasons.push('source_stale')
    if (!hasClockRollback && (nowMs < summary.analyzedAt || nowMs < summary.sourceThrough)) reasons.push('clock_rollback')
    if (summary.sourceRunId !== runId) reasons.push('analysis_old_run')
    if (nowMs - summary.analyzedAt >= config.summaryTtlMs) reasons.push('summary_expired')
  }
  return { isFresh: reasons.length === 0, reasons }
}

export function shouldPersistSummary(
  summary: PerceptionActivitySummary | null | undefined,
  previousSaved: PerceptionActivitySummary | null | undefined,
): boolean {
  if (!summary) return false
  if (!previousSaved) return true
  const elapsed = summary.analyzedAt - previousSaved.analyzedAt
  if (elapsed < 30_000) return false
  return elapsed >= MINUTE
    || summary.activity !== previousSaved.activity
    || summary.interaction !== previousSaved.interaction
    || summary.continuity !== previousSaved.continuity
    || summary.confidence !== previousSaved.confidence
}
