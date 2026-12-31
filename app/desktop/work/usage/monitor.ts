import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import type { MonitorQuery, MonitorTokens, MonitorUsage } from '../call-monitor-types.ts'
import type { UsageConfigItem } from '../executor-types.ts'
import { usageStart } from './algorithms/history.ts'
import { monitorEvidenceDigest } from './algorithms/monitor-evidence.ts'
import type { MonitorCacheRequest, MonitorHistoryRecord, UsageQueryInput } from './service.ts'

import { aggregateMonitorHours, aggregateMonitorRequests, combine, type RequestEvidence } from './algorithms/monitor-requests.ts'
export { aggregateMonitorRequests } from './algorithms/monitor-requests.ts'

type UsageQuery = (input: UsageQueryInput, configs: UsageConfigItem[]) => Promise<unknown>
type MonitorUsageInput = {
  db: DatabaseSync
  usage: UsageQuery | null | undefined
  configs: () => UsageConfigItem[]
  query: MonitorQuery
  now: number
}
type MonitorHistory = {
  monitorRecords: MonitorHistoryRecord[]
  warnings: string[]
  sourceFingerprint?: string
  maxIncludedTimestamp?: number | null
  nextTimestamp?: number | null
  cachedSnapshot?: unknown
}
type NativeTurnRow = { turnId: string; projectId: string; instanceId: string; sessionId: string; nativeId: string }
type NativeTurnMatch = { turnId: string; projectId: string }
type MonitorUsageResult = {
  usage: MonitorUsage | null
  byTurn: ReadonlyMap<string, MonitorTokens>
  hitByDate: ReadonlyMap<string, number>
  eventsByTurn: ReadonlyMap<string, readonly { at: string; tokens: number }[]>
  hourBuckets?: readonly MonitorUsageHour[]
  duplicateSpans?: readonly { canonical: number; timestamps: readonly number[] }[]
  usagePending?: boolean
}
type MonitorUsageHour = { hour: number; usage: MonitorUsage; byTurn: ReadonlyMap<string, MonitorTokens>;
  providersById: ReadonlyMap<string, MonitorTokens> }
type NativeIndex = { matches: Map<string, NativeTurnMatch | null>; fingerprint: string }
type HistorySnapshot = { history: MonitorHistory; at: number; version: number; restored?: MonitorUsageResult }
type DerivedSnapshot = {
  scope: string; projectId: string | null; fingerprint: string; throughNow: number; at: number
  maxIncludedTimestamp: number | null; nextTimestamp: number | null; eventsIncluded: boolean
  historyVersion: number; persistentAttempted: boolean; value: MonitorUsageResult
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const empty = () => ({ usage: null, byTurn: new Map<string, MonitorTokens>(), hitByDate: new Map<string, number>(),
  eventsByTurn: new Map<string, readonly { at: string; tokens: number }[]>() })

function isHistory(value: unknown): value is MonitorHistory {
  return record(value) && Array.isArray(value.monitorRecords) && Array.isArray(value.warnings) &&
    (value.sourceFingerprint === undefined || typeof value.sourceFingerprint === 'string') &&
    (value.maxIncludedTimestamp === undefined || value.maxIncludedTimestamp === null || count(value.maxIncludedTimestamp) !== null) &&
    (value.nextTimestamp === undefined || value.nextTimestamp === null || count(value.nextTimestamp) !== null) &&
    value.warnings.every(item => typeof item === 'string') && value.monitorRecords.every(row => record(row) &&
      typeof row.id === 'string' && typeof row.driver === 'string' && count(row.timestampMs) !== null &&
      typeof row.requestDigest === 'string' && (row.turnDigest === undefined || typeof row.turnDigest === 'string') &&
      (row.input === null || count(row.input) !== null) && (row.read === null || count(row.read) !== null) &&
      (row.write === null || count(row.write) !== null) && (row.output === null || count(row.output) !== null) &&
      typeof row.inputReported === 'boolean' && typeof row.readReported === 'boolean' &&
      typeof row.writeReported === 'boolean' && typeof row.outputReported === 'boolean')
}

const isNullableCount = (value: unknown): boolean => value === null || count(value) !== null
const isMonitorEvent = (value: unknown): value is { at: string; tokens: number } =>
  record(value) && typeof value.at === 'string' && count(value.tokens) !== null
function isMonitorTokens(value: unknown): value is MonitorTokens {
  return record(value) && isNullableCount(value.input) && isNullableCount(value.output) && isNullableCount(value.read) &&
    isNullableCount(value.write) && count(value.validInput) !== null && count(value.validRequests) !== null &&
    count(value.requests) !== null && count(value.writeRequests) !== null && isNullableCount(value.unknownInput) &&
    (value.validRead === undefined || count(value.validRead) !== null)
}

function isMonitorUsage(value: unknown): value is MonitorUsage {
  if (!record(value) || count(value.unassigned) === null || typeof value.partial !== 'boolean' || !Array.isArray(value.providers)) {
    return false
  }
  const providers = value.providers
  if (!isMonitorTokens(value)) return false
  return providers.every(provider => record(provider) && typeof provider.name === 'string' && isMonitorTokens(provider))
}

function monitorTurnCacheKey(turnId: string): string {
  return monitorEvidenceDigest('monitor-summary-turn', turnId)
}

function isLocalHourStart(timestamp: number): boolean {
  const date = new Date(timestamp)
  date.setMinutes(0, 0, 0)
  return date.getTime() === timestamp
}

function serializeMonitorUsage(value: MonitorUsageResult): unknown {
  return {
    usage: value.usage,
    byTurn: [...value.byTurn].map(([turnId, tokens]) => [monitorTurnCacheKey(turnId), tokens]),
    hitByDate: [...value.hitByDate],
    eventsByTurn: [],
    hourBuckets: (value.hourBuckets ?? []).map(bucket => ({ hour: bucket.hour, usage: bucket.usage,
      byTurn: [...bucket.byTurn].map(([turnId, tokens]) => [monitorTurnCacheKey(turnId), tokens]),
      providersById: [...bucket.providersById] })),
    duplicateSpans: value.duplicateSpans ?? [],
  }
}

function restoreMonitorUsage(value: unknown, native: NativeIndex, allowed: ReadonlySet<string>): MonitorUsageResult | undefined {
  if (!record(value) || !(value.usage === null || isMonitorUsage(value.usage)) ||
      !Array.isArray(value.byTurn) || !Array.isArray(value.hitByDate) || !Array.isArray(value.eventsByTurn) ||
      !Array.isArray(value.hourBuckets) || !Array.isArray(value.duplicateSpans)) return undefined
  const turnIds = new Map<string, string>()
  for (const match of native.matches.values()) if (match) turnIds.set(monitorTurnCacheKey(match.turnId), match.turnId)
  const restoreTurns = (pairs: unknown): Map<string, MonitorTokens> | undefined => {
    if (!Array.isArray(pairs)) return undefined
    const byTurn = new Map<string, MonitorTokens>()
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !isMonitorTokens(pair[1])) return undefined
      const turnId = turnIds.get(pair[0])
      if (!turnId) return undefined
      byTurn.set(turnId, pair[1])
    }
    return byTurn
  }
  const byTurn = restoreTurns(value.byTurn)
  if (!byTurn) return undefined
  const hitByDate = new Map<string, number>()
  for (const pair of value.hitByDate) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        typeof pair[1] !== 'number' || !Number.isFinite(pair[1])) return undefined
    hitByDate.set(pair[0], pair[1])
  }
  const eventsByTurn = new Map<string, readonly { at: string; tokens: number }[]>()
  for (const pair of value.eventsByTurn) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !Array.isArray(pair[1])) return undefined
    const turnId = turnIds.get(pair[0])
    if (!turnId) return undefined
    const events: { at: string; tokens: number }[] = []
    for (const event of pair[1]) {
      if (!isMonitorEvent(event)) return undefined
      events.push(event)
    }
    eventsByTurn.set(turnId, events)
  }
  const hourBuckets: MonitorUsageHour[] = []
  let previousHour = -Infinity
  for (const candidate of value.hourBuckets) {
    if (!record(candidate)) return undefined
    const hour = count(candidate.hour), bucketUsage = candidate.usage
    if (hour === null || hour <= previousHour || !isLocalHourStart(hour) || !isMonitorUsage(bucketUsage)) return undefined
    previousHour = hour
    const turns = restoreTurns(candidate.byTurn)
    if (!turns || !Array.isArray(candidate.providersById)) return undefined
    const providersById = new Map<string, MonitorTokens>()
    for (const pair of candidate.providersById) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !allowed.has(pair[0]) ||
          !isMonitorTokens(pair[1])) return undefined
      providersById.set(pair[0], pair[1])
    }
    hourBuckets.push({ hour, usage: bucketUsage, byTurn: turns, providersById })
  }
  const duplicateSpans: { canonical: number; timestamps: number[] }[] = []
  for (const candidate of value.duplicateSpans) {
    if (!record(candidate)) return undefined
    const canonical = count(candidate.canonical), timestamps = candidate.timestamps
    if (canonical === null || !Array.isArray(timestamps) || timestamps.length < 2 || timestamps[0] !== canonical ||
        !timestamps.every(item => count(item) !== null)) return undefined
    duplicateSpans.push({ canonical, timestamps: timestamps as number[] })
  }
  return { usage: value.usage, byTurn, hitByDate, eventsByTurn, hourBuckets, duplicateSpans }
}

function windowCovers(maxIncludedTimestamp: number | null | undefined, nextTimestamp: number | null | undefined, now: number): boolean {
  return (maxIncludedTimestamp == null || now >= maxIncludedTimestamp) && (nextTimestamp == null || now < nextTimestamp)
}

function grantScope(items: readonly UsageConfigItem[]): string {
  return JSON.stringify(items.map(item => [item.id, item.driver, item.generation]).sort((a, b) =>
    String(a[0]).localeCompare(String(b[0]))))
}

function nativeIndexKey(instanceId: string, evidence: string): string {
  return monitorEvidenceDigest('native-turn-index', instanceId, evidence)
}

function readNativeIndex(db: DatabaseSync, allowed: ReadonlySet<string>): NativeIndex {
  const rows = db.prepare(`SELECT nt.turnId, th.projectId, coalesce(t.instanceId,t.provider) AS instanceId,
      nt.sessionId, nt.nativeId
    FROM nativeTurn nt JOIN turn t ON t.id=nt.turnId JOIN thread th ON th.id=t.threadId
    ORDER BY nt.turnId, th.projectId, coalesce(t.instanceId,t.provider), nt.sessionId, nt.nativeId`).all()
  const hash = createHash('sha256')
  const matches = new Map<string, NativeTurnMatch | null>()
  for (const row of rows) {
    if (typeof row.turnId !== 'string' || typeof row.projectId !== 'string' || typeof row.instanceId !== 'string' ||
        !allowed.has(row.instanceId) || typeof row.sessionId !== 'string' || typeof row.nativeId !== 'string') continue
    for (const value of [row.turnId, row.projectId, row.instanceId, row.sessionId, row.nativeId]) {
      hash.update(String(value.length)).update(':').update(value).update(';')
    }
    const evidence = monitorEvidenceDigest('native-turn', row.sessionId, row.nativeId)
    const key = nativeIndexKey(row.instanceId, evidence)
    const previous = matches.get(key)
    if (previous === undefined) matches.set(key, { turnId: row.turnId, projectId: row.projectId })
    else if (previous !== null && (previous.turnId !== row.turnId || previous.projectId !== row.projectId)) matches.set(key, null)
  }
  return { matches, fingerprint: hash.digest('hex') }
}

function createNativeIndexReader(db: DatabaseSync): {
  read(allowed: ReadonlySet<string>): NativeIndex
  clear(): void
} {
  const readChanges = db.prepare('SELECT total_changes() AS changes')
  const readVersion = db.prepare('PRAGMA data_version')
  let cached: { scope: string; changes: string; version: number; index: NativeIndex } | undefined
  return {
    read(allowed) {
      const scope = monitorEvidenceDigest('native-index-grants', ...[...allowed].sort())
      if (db.isTransaction) return readNativeIndex(db, allowed)
      const changes = String(readChanges.get()?.changes)
      const version = readVersion.get()?.data_version
      if (typeof version === 'number' && cached?.scope === scope && cached.changes === changes && cached.version === version) {
        return cached.index
      }
      const index = readNativeIndex(db, allowed)
      if (typeof version === 'number') cached = { scope, changes, version, index }
      return index
    },
    clear() {
      cached = undefined
    },
  }
}

async function loadMonitorHistory(usage: UsageQuery, configs: () => UsageConfigItem[], authorized: UsageConfigItem[],
  expectedGrants: string, query: MonitorQuery, now: number, cache?: MonitorCacheRequest): Promise<MonitorHistory | undefined> {
  try {
    const response = await usage({ mode: 'history', days: query.days, monitor: { now, ...(cache && { cache }) } }, authorized)
    if (grantScope(configs().filter(config => config.plugin === true && config.usageAccess === true)) !== expectedGrants ||
        !isHistory(response)) return undefined
    return response
  } catch { return undefined }
}

function mapMonitorHistory(db: DatabaseSync, response: MonitorHistory, authorized: UsageConfigItem[], query: MonitorQuery,
  now: number, native?: NativeIndex, includeEvents = true): MonitorUsageResult {
  const allowed = new Set(authorized.map(config => config.id))
  const index = native ?? readNativeIndex(db, allowed)
  const since = usageStart(now, query.days)
  const requests: RequestEvidence[] = []
  const exactTurnByRef = new Map<string, string | null>()
  let lastId: string | undefined, lastDigest: string | undefined, lastRef: string | undefined
  let lastMatch: NativeTurnMatch | null | undefined
  for (const row of response.monitorRecords) {
    if (!allowed.has(row.id) || row.timestampMs < since || row.timestampMs > now) continue
    const turnDigest = row.turnDigest
    let ref: string | undefined, matched: NativeTurnMatch | null | undefined
    if (turnDigest) {
      if (row.id !== lastId || turnDigest !== lastDigest) {
        lastId = row.id
        lastDigest = turnDigest
        lastRef = JSON.stringify([row.id, turnDigest])
        lastMatch = index.matches.get(nativeIndexKey(row.id, turnDigest))
      }
      ref = lastRef
      matched = lastMatch
    }
    if (query.projectId && (matched === undefined || matched === null || matched.projectId !== query.projectId)) continue
    const stableTurnRef = ref && matched !== undefined && matched !== null ? ref : undefined
    if (stableTurnRef && matched !== undefined && matched !== null) exactTurnByRef.set(stableTurnRef, matched.turnId)
    requests.push({
      id: row.requestDigest, provider: row.id,
      fullInput: row.inputReported ? row.input : null,
      read: row.readReported ? row.read : null,
      write: row.writeReported ? row.write : null,
      output: row.outputReported ? row.output : null,
      ...(stableTurnRef && { nativeTurnId: stableTurnRef }), timestampMs: row.timestampMs,
    })
  }
  if (!requests.length) return !includeEvents ? { ...empty(), hourBuckets: [], duplicateSpans: [] } : empty()
  const materialize = (result: ReturnType<typeof aggregateMonitorRequests>): MonitorUsageResult => {
    const providers = authorized.flatMap(config => {
      const found = result.usage.providers.find(item => item.name === config.id)
      return found ? [{ ...found, name: config.name || config.driver }] : []
    })
    return { usage: { ...result.usage, providers, partial: result.usage.partial || response.warnings.length > 0 },
      byTurn: result.byTurn, hitByDate: result.hitByDate, eventsByTurn: result.eventsByTurn }
  }
  if (includeEvents) return materialize(aggregateMonitorRequests(requests, exactTurnByRef, true))
  const hours = aggregateMonitorHours(requests, exactTurnByRef)
  const hourBuckets = hours.hours.map(({ hour, value }) => {
    const providersById = new Map<string, MonitorTokens>(
      value.usage.providers.map(({ name, ...tokens }) => [name, tokens] as const))
    return { hour, usage: materialize(value).usage as MonitorUsage, byTurn: value.byTurn, providersById }
  })
  return { ...materialize(hours.overall), hourBuckets, duplicateSpans: hours.duplicateSpans }
}

function selectMonitorUsageWindow(all: MonitorUsageResult, days: number, now: number,
  authorized: readonly UsageConfigItem[]): MonitorUsageResult | undefined {
  const since = usageStart(now, days)
  if ((all.duplicateSpans ?? []).some(span => !(span.canonical >= since && span.canonical <= now) &&
      span.timestamps.some(timestamp => timestamp >= since && timestamp <= now))) return undefined
  const buckets = (all.hourBuckets ?? []).filter(bucket => bucket.hour >= since && bucket.hour <= now)
  if (!buckets.length) return { ...empty(), hourBuckets: all.hourBuckets, usagePending: all.usagePending,
    duplicateSpans: all.duplicateSpans }
  let total: MonitorTokens = { input: null, output: null, read: null, write: null, validRead: 0, validInput: 0,
    validRequests: 0, requests: 0, writeRequests: 0, unknownInput: 0 }
  let partial = false
  const byProviderId = new Map<string, MonitorTokens>(), byTurn = new Map<string, MonitorTokens>()
  const hitDays = new Map<string, { read: number; input: number }>()
  for (const bucket of buckets) {
    total = combine(total, bucket.usage)
    partial ||= bucket.usage.partial
    for (const [providerId, tokens] of bucket.providersById) {
      const previous = byProviderId.get(providerId)
      byProviderId.set(providerId, previous ? combine(previous, tokens) : tokens)
    }
    for (const [turnId, tokens] of bucket.byTurn) {
      const previous = byTurn.get(turnId)
      byTurn.set(turnId, previous ? combine(previous, tokens) : tokens)
    }
    const date = new Date(bucket.hour)
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    if (bucket.usage.validInput > 0) {
      const previous = hitDays.get(key) ?? { read: 0, input: 0 }
      previous.read += bucket.usage.validRead ?? 0
      previous.input += bucket.usage.validInput
      hitDays.set(key, previous)
    }
  }
  const exactRequests = [...byTurn.values()].reduce((sum, tokens) => sum + tokens.requests, 0)
  const providers = authorized.flatMap(config => {
    const tokens = byProviderId.get(config.id)
    return tokens ? [{ ...tokens, name: config.name || config.driver }] : []
  })
  const usage: MonitorUsage = { ...total, providers,
    unassigned: Math.max(0, total.requests - exactRequests), partial }
  return { usage, byTurn, eventsByTurn: new Map(),
    hitByDate: new Map([...hitDays].map(([date, value]) => [date, value.input ? value.read / value.input : 0])),
    hourBuckets: all.hourBuckets, usagePending: all.usagePending, duplicateSpans: all.duplicateSpans }
}

/** Reads sanitized request evidence from the existing local history worker. */
async function loadMonitorUsage({ db, usage, configs, query, now }: MonitorUsageInput): Promise<MonitorUsageResult> {
  if (!usage) return empty()
  try {
    const authorized = configs().filter(config => config.plugin === true && config.usageAccess === true)
    if (!authorized.length) return empty()
    const grants = grantScope(authorized)
    const history = await loadMonitorHistory(usage, configs, authorized, grants, query, now)
    if (!history || grantScope(configs().filter(config => config.plugin === true && config.usageAccess === true)) !== grants) return empty()
    return mapMonitorHistory(db, history, authorized, query, now)
  } catch { return empty() }
}

/** Compatibility API: one immediate, uncached monitor history read. */
export function readMonitorUsage(input: MonitorUsageInput): Promise<MonitorUsageResult> {
  return loadMonitorUsage(input)
}

/**
 * Shares local history evidence across project filters. Project results bind to
 * the current native-turn mapping, so database edits never reuse stale joins.
 */
export function createMonitorUsageReader(db: DatabaseSync, usage: UsageQuery | null | undefined,
  configs: () => UsageConfigItem[]): { start(): void; changed(): void;
    read(query: MonitorQuery, now: number): Promise<MonitorUsageResult>; close(): void } {
  const histories = new Map<string, HistorySnapshot>()
  const derived = new Map<string, DerivedSnapshot>()
  const pending = new Map<string, Promise<HistorySnapshot | undefined>>()
  const historyRevision = new Map<string, number>()
  const nativeIndex = createNativeIndexReader(db)
  const timeZoneKey = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  let closed = false
  let started = false
  let backgroundRefreshRunning = false
  let backgroundRefreshQueued = false
  let precomputeTimer: ReturnType<typeof setTimeout> | undefined
  let maintenanceTimer: ReturnType<typeof setTimeout> | undefined
  let changedTimer: ReturnType<typeof setTimeout> | undefined
  let lastGrantScope: string | undefined
  let nextHistoryRevision = 0
  const isCurrentGrant = (expected: string): boolean => {
    try { return grantScope(configs().filter(item => item.plugin === true && item.usageAccess === true)) === expected }
    catch { return false }
  }
  const clearPersistentSummaries = (): void => {
    if (!usage) return
    void usage({ mode: 'history', days: DESKTOP.work.usage.monitorBucketWindowDays,
      monitor: { now: Date.now(), cache: { action: 'clear', scope: 'monitor-usage-revoked' } } }, []).catch(() => {})
  }
  const rememberDerived = (key: string, entry: DerivedSnapshot): void => {
    derived.set(key, entry)
    while (derived.size > DESKTOP.work.usage.monitorDerivedCacheEntries) {
      const oldest = derived.keys().next().value
      if (oldest !== undefined) derived.delete(oldest)
    }
  }
  const versionedSnapshot = (history: MonitorHistory): HistorySnapshot => ({
    history, at: Date.now(), version: ++nextHistoryRevision,
  })

  const readHistory: (query: MonitorQuery, now: number, checkWorker?: boolean) => Promise<MonitorUsageResult> = async (query, now, checkWorker = false) => {
    if (closed || !usage) return empty()
    let authorized: UsageConfigItem[]
    try { authorized = configs().filter(item => item.plugin === true && item.usageAccess === true) }
    catch { return empty() }
    if (!authorized.length) {
      if (lastGrantScope !== undefined) clearPersistentSummaries()
      histories.clear(); derived.clear(); pending.clear(); historyRevision.clear(); nativeIndex.clear(); lastGrantScope = undefined
      return empty()
    }
    const grants = grantScope(authorized)
    if (lastGrantScope !== undefined && lastGrantScope !== grants) {
      clearPersistentSummaries()
      histories.clear(); derived.clear(); pending.clear(); historyRevision.clear(); nativeIndex.clear()
    }
    lastGrantScope = grants
    const zone = timeZoneKey()
    const scope = JSON.stringify([grants, usageStart(now, query.days), zone])
    const allowed = new Set(authorized.map(item => item.id))
    let currentNative: NativeIndex
    try { currentNative = nativeIndex.read(allowed) }
    catch { return empty() }
    const summaryScopeFor = (index: NativeIndex): string => monitorEvidenceDigest('monitor-summary-scope', grants,
      String(usageStart(now, query.days)), query.projectId ?? '', index.fingerprint, zone)
    let summaryScope = summaryScopeFor(currentNative)
    const eventsIncluded = Boolean(query.taskId)
    const restore = (snapshot: HistorySnapshot, index: NativeIndex) => {
      const value = restoreMonitorUsage(snapshot.history.cachedSnapshot, index, allowed)
      if (value) rememberDerived(JSON.stringify([scope, query.projectId ?? null, index.fingerprint, now, eventsIncluded]),
        { scope, projectId: query.projectId ?? null, fingerprint: index.fingerprint, throughNow: now, at: snapshot.at,
          maxIncludedTimestamp: snapshot.history.maxIncludedTimestamp ?? null, nextTimestamp: snapshot.history.nextTimestamp ?? null,
          eventsIncluded, historyVersion: snapshot.version, persistentAttempted: true, value })
      return value
    }
    const cached = histories.get(scope)
    const workKey = JSON.stringify([scope, summaryScope, eventsIncluded])
    let work = pending.get(workKey)
    const reusable = [...derived.values()].find(item => item.scope === scope &&
      item.projectId === (query.projectId ?? null) && item.fingerprint === currentNative.fingerprint &&
      item.throughNow <= now && item.eventsIncluded === eventsIncluded &&
      windowCovers(item.maxIncludedTimestamp, item.nextTimestamp, now))
    const needsPersistentWrite = reusable && !reusable.persistentAttempted && cached?.history.sourceFingerprint &&
      !cached.history.warnings.length
    const freshReusable = reusable && Date.now() - reusable.at < DESKTOP.work.usage.monitorCacheTtlMs
    if (!work && !checkWorker && query.refresh !== true && freshReusable && !needsPersistentWrite && isCurrentGrant(grants)) return reusable.value
    const needsWork = checkWorker || query.refresh === true || !cached || Date.now() - cached.at >= DESKTOP.work.usage.monitorCacheTtlMs ||
      !windowCovers(cached.history.maxIncludedTimestamp, cached.history.nextTimestamp, now)
    // Join refresh work before looking at the last derived snapshot.
    if (!work && needsWork && pending.size < DESKTOP.work.usage.monitorMaxInFlight) {
      const grantSnapshot = grants
      const revision = ++nextHistoryRevision
      historyRevision.set(scope, revision)
      const taskRef: { task?: Promise<HistorySnapshot | undefined> } = {}
      const task = loadMonitorHistory(usage, configs, authorized, grantSnapshot, query, now,
        { action: eventsIncluded || query.refresh === true ? 'scan' : 'read', scope: summaryScope }).then(history => {
        if (closed || !isCurrentGrant(grantSnapshot) || !history) return undefined
        const snapshot: HistorySnapshot = { history, at: Date.now(), version: revision }
        if (historyRevision.get(scope) === revision) {
          if (history.cachedSnapshot === undefined) {
            histories.set(scope, snapshot)
            for (const [key, entry] of derived) if (entry.scope === scope) derived.delete(key)
          } else {
            const prior = histories.get(scope)
            if (prior && prior.history.sourceFingerprint !== history.sourceFingerprint) histories.delete(scope)
            for (const [key, entry] of derived) {
              if (entry.scope === scope && entry.projectId === (query.projectId ?? null) &&
                  entry.eventsIncluded === eventsIncluded) derived.delete(key)
            }
            histories.set(scope, snapshot)
            // The first view may have timed out and its follow-up may not have arrived yet.
            // Keep the result under the exact mapping key used for this disk read.
            snapshot.restored = restore(snapshot, currentNative)
          }
        }
        while (histories.size > DESKTOP.work.usage.monitorHistoryCacheEntries) {
          const oldest = histories.keys().next().value
          if (oldest !== undefined) {
            histories.delete(oldest)
            for (const [key, entry] of derived) if (entry.scope === oldest) derived.delete(key)
          }
        }
        return snapshot
      }).catch(() => undefined).finally(() => {
        if (pending.get(workKey) === taskRef.task) pending.delete(workKey)
        if (historyRevision.get(scope) === revision) historyRevision.delete(scope)
      })
      taskRef.task = task
      work = task
      pending.set(workKey, task)
    }
    if (!query.waitForUsage && query.refresh !== true && reusable && !needsPersistentWrite && isCurrentGrant(grants)) {
      return { ...reusable.value, usagePending: true }
    }
    const waitForUsage = query.waitForUsage === true
    const capacityBlocked = !work && needsWork && pending.size >= DESKTOP.work.usage.monitorMaxInFlight
    if (!work && needsWork && waitForUsage && pending.size) {
      await Promise.race(pending.values())
      return closed ? empty() : read(query, now)
    }
    let snapshot = cached
    let stillPending = capacityBlocked
    if (work) {
      if (waitForUsage) snapshot = await work
      else {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<{ timedOut: true }>(resolve => {
          timer = setTimeout(() => resolve({ timedOut: true }), DESKTOP.work.usage.monitorPendingMs)
        })
        const result = await Promise.race([work, timeout])
        if (timer) clearTimeout(timer)
        if (result && 'timedOut' in result) {
          if (closed || !isCurrentGrant(grants)) return empty()
          snapshot = histories.get(scope)
          stillPending = true
        } else snapshot = result
      }
    }
    if (closed || !isCurrentGrant(grants)) return empty()
    if (!snapshot) return stillPending ? { ...empty(), usagePending: true } : empty()
    if (!windowCovers(snapshot.history.maxIncludedTimestamp, snapshot.history.nextTimestamp, now)) {
      return closed ? empty() : read(query, now)
    }
    try {
      let native = nativeIndex.read(allowed)
      if (!isCurrentGrant(grants)) return empty()
      if (snapshot.history.cachedSnapshot !== undefined) {
        for (let attempt = 0; attempt < 4; attempt++) {
          const currentScope = summaryScopeFor(native)
          if (currentScope === summaryScope) break
          summaryScope = currentScope
          const refreshed = await loadMonitorHistory(usage, configs, authorized, grants, query, now,
            { action: 'read', scope: summaryScope })
          if (closed || !isCurrentGrant(grants) || !refreshed) return empty()
          snapshot = versionedSnapshot(refreshed)
          native = nativeIndex.read(allowed)
          if (refreshed.cachedSnapshot === undefined) {
            histories.set(scope, snapshot)
            break
          }
        }
        if (snapshot.history.cachedSnapshot !== undefined && summaryScopeFor(native) !== summaryScope) {
          return { ...empty(), usagePending: true }
        }
        if (snapshot.history.cachedSnapshot !== undefined) {
          const restored = snapshot.restored ?? restore(snapshot, native)
          if (restored) return stillPending ? { ...restored, usagePending: true } : restored
          const fresh = await loadMonitorHistory(usage, configs, authorized, grants, query, now,
            { action: 'scan', scope: summaryScope })
          if (closed || !isCurrentGrant(grants) || !fresh || fresh.cachedSnapshot !== undefined) return empty()
          snapshot = versionedSnapshot(fresh)
          histories.set(scope, snapshot)
        }
      }
      const historyVersion = snapshot.version
      const previous = [...derived.values()].find(item => item.scope === scope && item.projectId === (query.projectId ?? null) &&
        item.fingerprint === native.fingerprint && item.throughNow <= now && item.eventsIncluded === eventsIncluded &&
        item.historyVersion === historyVersion && windowCovers(item.maxIncludedTimestamp, item.nextTimestamp, now))
      let value: MonitorUsageResult
      let derivedEntry: DerivedSnapshot
      if (previous) {
        value = previous.value
        derivedEntry = previous
      }
      else {
        value = mapMonitorHistory(db, snapshot.history, authorized, query, now, native, eventsIncluded)
        const key = JSON.stringify([scope, query.projectId ?? null, native.fingerprint, now, eventsIncluded])
        derivedEntry = { scope, projectId: query.projectId ?? null, fingerprint: native.fingerprint,
          throughNow: now, at: Date.now(), maxIncludedTimestamp: snapshot.history.maxIncludedTimestamp ?? null,
          nextTimestamp: snapshot.history.nextTimestamp ?? null, eventsIncluded, historyVersion,
          persistentAttempted: false, value }
        rememberDerived(key, derivedEntry)
      }
      if (!stillPending && !eventsIncluded && !derivedEntry.persistentAttempted && snapshot.history.sourceFingerprint &&
          !snapshot.history.warnings.length && isCurrentGrant(grants)) {
        derivedEntry.persistentAttempted = true
        try {
          await usage({ mode: 'history', days: query.days, monitor: { now, cache: {
            action: 'write', scope: summaryScope, sourceFingerprint: snapshot.history.sourceFingerprint,
            maxIncludedTimestamp: snapshot.history.maxIncludedTimestamp ?? null,
            nextTimestamp: snapshot.history.nextTimestamp ?? null,
            data: serializeMonitorUsage(value),
          } } }, authorized)
        } catch { /* Persistent cache is disposable. */ }
      }
      if (closed || !isCurrentGrant(grants)) return empty()
      const latestNative = nativeIndex.read(allowed)
      if (latestNative.fingerprint !== native.fingerprint) {
        value = mapMonitorHistory(db, snapshot.history, authorized, query, now, latestNative, eventsIncluded)
        const key = JSON.stringify([scope, query.projectId ?? null, latestNative.fingerprint, now, eventsIncluded])
        rememberDerived(key, { scope, projectId: query.projectId ?? null, fingerprint: latestNative.fingerprint,
          throughNow: now, at: Date.now(), maxIncludedTimestamp: snapshot.history.maxIncludedTimestamp ?? null,
          nextTimestamp: snapshot.history.nextTimestamp ?? null, eventsIncluded, historyVersion: snapshot.version,
          persistentAttempted: false, value })
      }
      return stillPending ? { ...value, usagePending: true } : value
    } catch { return empty() }
  }

  const read = async (query: MonitorQuery, now: number): Promise<MonitorUsageResult> => {
    if (query.taskId) return readHistory(query, now)
    let expectedGrants: string
    try { expectedGrants = grantScope(configs().filter(item => item.plugin === true && item.usageAccess === true)) }
    catch { return empty() }
    const basisDays = query.days === 0 ? 0 : DESKTOP.work.usage.monitorBucketWindowDays
    const all = await readHistory({ ...query, days: basisDays }, now)
    if (closed || !isCurrentGrant(expectedGrants)) return empty()
    let authorized: UsageConfigItem[]
    try { authorized = configs().filter(item => item.plugin === true && item.usageAccess === true) }
    catch { return empty() }
    if (!authorized.length || grantScope(authorized) !== expectedGrants) return empty()
    const selected = selectMonitorUsageWindow(all, query.days, now, authorized)
    return selected ?? readHistory(query, now)
  }

  const refreshBackground = (): void => {
    if (closed) return
    if (backgroundRefreshRunning) {
      backgroundRefreshQueued = true
      return
    }
    backgroundRefreshRunning = true
    void readHistory({ days: DESKTOP.work.usage.monitorBucketWindowDays, waitForUsage: true }, Date.now(), true)
      .finally(() => {
        backgroundRefreshRunning = false
        const runTrailing = backgroundRefreshQueued
        backgroundRefreshQueued = false
        if (closed) return
        if (runTrailing) refreshBackground()
        else scheduleMaintenance()
      })
  }

  function scheduleMaintenance(): void {
    if (closed || !started || maintenanceTimer) return
    const now = Date.now()
    const nextMidnight = new Date(now)
    nextMidnight.setHours(24, 0, 0, 0)
    const delay = Math.max(1, Math.min(DESKTOP.work.usage.monitorMaintenanceMs, nextMidnight.getTime() - now))
    maintenanceTimer = setTimeout(() => {
      maintenanceTimer = undefined
      refreshBackground()
    }, delay)
    maintenanceTimer.unref?.()
  }

  return {
    start() {
      if (closed || started) return
      started = true
      precomputeTimer = setTimeout(() => {
        precomputeTimer = undefined
        if (closed) return
        void readHistory({ days: DESKTOP.work.usage.monitorBucketWindowDays, waitForUsage: true }, Date.now())
          .finally(scheduleMaintenance)
      }, DESKTOP.work.usage.monitorPrecomputeDelayMs)
      precomputeTimer.unref?.()
    },
    read,
    changed() {
      if (closed || !started) return
      if (changedTimer) clearTimeout(changedTimer)
      changedTimer = setTimeout(() => {
        changedTimer = undefined
        refreshBackground()
      }, DESKTOP.work.usage.monitorChangeDebounceMs)
      changedTimer.unref?.()
    },
    close() {
      closed = true
      if (precomputeTimer) clearTimeout(precomputeTimer)
      if (maintenanceTimer) clearTimeout(maintenanceTimer)
      if (changedTimer) clearTimeout(changedTimer)
      precomputeTimer = undefined
      maintenanceTimer = undefined
      changedTimer = undefined
      histories.clear()
      derived.clear()
      nativeIndex.clear()
      pending.clear()
      historyRevision.clear()
    },
  }
}
