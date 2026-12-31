import type { MonitorTokens, MonitorUsage } from '../../call-monitor-types.ts'

export type RequestEvidence = {
  readonly id: string
  readonly provider: string
  readonly fullInput: number | null
  readonly read: number | null
  readonly write: number | null
  readonly output: number | null
  readonly nativeTurnId?: string
  readonly timestampMs: number
}

const blank = (): MonitorTokens => ({ input: null, output: null, read: null, write: null,
  validRead: 0, validInput: 0, validRequests: 0, requests: 0, writeRequests: 0, unknownInput: 0 })

function addKnown(a: number | null, b: number | null): number | null {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0)
}

export function dedupeMonitorRequests(requests: readonly RequestEvidence[]): RequestEvidence[] {
  const seen = new Set<string>(), result: RequestEvidence[] = []
  for (const item of requests) {
    const replayKey = JSON.stringify([item.provider, item.id])
    if (seen.has(replayKey)) continue
    seen.add(replayKey)
    result.push(item)
  }
  return result
}

function localHour(timestampMs: number): number {
  const date = new Date(timestampMs)
  date.setMinutes(0, 0, 0)
  return date.getTime()
}

export function combine(a: MonitorTokens, b: MonitorTokens): MonitorTokens {
  return {
    input: addKnown(a.input, b.input), output: addKnown(a.output, b.output),
    read: addKnown(a.read, b.read), write: addKnown(a.write, b.write),
    validRead: (a.validRead ?? a.read ?? 0) + (b.validRead ?? b.read ?? 0),
    validInput: a.validInput + b.validInput, validRequests: a.validRequests + b.validRequests,
    requests: a.requests + b.requests, writeRequests: a.writeRequests + b.writeRequests,
    unknownInput: a.unknownInput === null || b.unknownInput === null ? null : a.unknownInput + b.unknownInput,
  }
}

/** Aggregate only complete, deduplicated request evidence. */
function aggregateUniqueRequests(
  requests: readonly RequestEvidence[], uniqueTurnByNativeId: ReadonlyMap<string, string | null>,
  includeEvents = true,
): { usage: MonitorUsage; byTurn: ReadonlyMap<string, MonitorTokens>; hitByDate: ReadonlyMap<string, number>;
  eventsByTurn: ReadonlyMap<string, readonly { at: string; tokens: number }[]>; hitRate: number | null } {
  const byProvider = new Map<string, MonitorTokens>(), byTurn = new Map<string, MonitorTokens>()
  const hitByDay = new Map<string, { input: number; read: number }>(), events = includeEvents ? new Map<string, { at: string; tokens: number }[]>() : undefined
  let total = blank(), exactRequests = 0, partial = false
  for (const item of requests) {
    const knownInput = item.fullInput
    const knownRead = knownInput !== null && item.read !== null && item.read > knownInput ? null : item.read
    const knownWrite = item.write
    const denominatorValid = knownInput !== null && knownRead !== null && knownInput > 0 && knownRead <= knownInput
    const validInput = denominatorValid && knownInput !== null ? knownInput : 0
    const requestPartial = knownInput === null || knownRead === null || knownWrite === null || item.output === null ||
      (knownInput !== null && knownRead !== null && knownRead > knownInput)
    const current: MonitorTokens = { input: knownInput, output: item.output, read: knownRead, write: knownWrite,
      validRead: denominatorValid && knownRead !== null ? knownRead : 0, validInput, validRequests: denominatorValid ? 1 : 0, requests: 1,
      writeRequests: knownWrite !== null ? 1 : 0,
      unknownInput: knownRead === null ? knownInput : 0 }
    total = combine(total, current)
    if (denominatorValid && knownInput !== null && knownRead !== null) {
      const localDate = new Date(item.timestampMs)
      const date = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, '0')}-${String(localDate.getDate()).padStart(2, '0')}`
      const day = hitByDay.get(date) ?? { input: 0, read: 0 }
      day.input += knownInput; day.read += knownRead; hitByDay.set(date, day)
    }
    const provider = byProvider.get(item.provider)
    byProvider.set(item.provider, provider ? combine(provider, current) : current)
    if (requestPartial) partial = true
    const turnId = item.nativeTurnId ? uniqueTurnByNativeId.get(item.nativeTurnId) : undefined
    if (turnId) {
      exactRequests++
      const existing = byTurn.get(turnId)
      byTurn.set(turnId, existing ? combine(existing, current) : current)
      if (events && knownInput !== null && item.output !== null) {
        const turnEvents = events.get(turnId) ?? []
        turnEvents.push({ at: new Date(item.timestampMs).toISOString(), tokens: knownInput + item.output })
        events.set(turnId, turnEvents)
      }
    }
  }
  const providerValues = [...byProvider].map(([name, value]) => ({ ...value, name }))
  const usage: MonitorUsage = { ...total, unassigned: Math.max(0, total.requests - exactRequests),
    partial,
    providers: providerValues }
  return { usage, byTurn,
    hitByDate: new Map([...hitByDay].map(([date, value]) => [date, value.input > 0 ? value.read / value.input : 0])),
    eventsByTurn: events ?? new Map(), hitRate: total.validInput > 0 ? (total.validRead ?? 0) / total.validInput : null }
}

export function aggregateMonitorRequests(
  requests: readonly RequestEvidence[], uniqueTurnByNativeId: ReadonlyMap<string, string | null>, includeEvents = true,
): ReturnType<typeof aggregateUniqueRequests> {
  return aggregateUniqueRequests(dedupeMonitorRequests(requests), uniqueTurnByNativeId, includeEvents)
}

export function aggregateMonitorHours(
  requests: readonly RequestEvidence[], uniqueTurnByNativeId: ReadonlyMap<string, string | null>,
): { overall: ReturnType<typeof aggregateUniqueRequests>; hours: readonly { hour: number; value: ReturnType<typeof aggregateUniqueRequests> }[];
  duplicateSpans: readonly { canonical: number; timestamps: readonly number[] }[] } {
  const unique: RequestEvidence[] = [], replayTimes = new Map<string, number[]>()
  const byHour = new Map<number, RequestEvidence[]>()
  for (const item of requests) {
    const key = JSON.stringify([item.provider, item.id])
    const times = replayTimes.get(key)
    if (times) { times.push(item.timestampMs); continue }
    replayTimes.set(key, [item.timestampMs])
    unique.push(item)
    const hour = localHour(item.timestampMs), bucket = byHour.get(hour)
    if (bucket) bucket.push(item)
    else byHour.set(hour, [item])
  }
  const hours = [...byHour].sort((a, b) => a[0] - b[0]).map(([hour, rows]) => ({
    hour, value: aggregateUniqueRequests(rows, uniqueTurnByNativeId, false),
  }))
  const overall = hours.length === 1 ? hours[0].value : aggregateUniqueRequests(unique, uniqueTurnByNativeId, false)
  return { overall, hours,
    duplicateSpans: [...replayTimes.values()].filter(times => times.length > 1)
      .map(times => ({ canonical: times[0], timestamps: times })) }
}
