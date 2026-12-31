export const MAX_TIME_SCALE = 120
const MAX_SEGMENTS = 4096
const MAX_DATE_MS = 8.64e15

export interface ClockSegment {
  realAt: number
  virtualAt: number
  scale: number
}

export interface ClockSnapshot {
  version: 1
  segments: ClockSegment[]
  lastRealAt: number
  lastVirtualAt: number
}

export interface CreateAbsClockOptions {
  realNow?: () => number
  snapshot?: unknown
  initialVirtualMs?: number
  scale?: number
}

export interface AbsClock {
  now(): number
  realNow(): number
  readonly timeScale: number
  setScale(value: number): void
  snapshot(): ClockSnapshot
  toVirtual(realTimestampMs: number): number
  delayUntil(virtualTargetMs: number): number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`ABS clock ${label} must be finite`)
  return value
}

function timestamp(value: unknown, label: string): number {
  const numeric = finite(value, label)
  if (Math.abs(numeric) > MAX_DATE_MS) throw new RangeError(`ABS clock ${label} exceeds Date range`)
  return numeric
}

export function validateTimeScale(value: unknown): number {
  const numeric = finite(value, 'timeScale')
  if (numeric < 0 || numeric > MAX_TIME_SCALE) throw new RangeError(`ABS timeScale must be between 0 and ${MAX_TIME_SCALE}`)
  return numeric === 0 ? 0 : numeric
}

function project(segment: ClockSegment, realAt: number): number {
  return timestamp(segment.virtualAt + (realAt - segment.realAt) * segment.scale, 'projected time')
}

function parseSnapshot(snapshot: unknown): ClockSnapshot {
  if (!isRecord(snapshot) || snapshot.version !== 1 || !isUnknownArray(snapshot.segments)
      || snapshot.segments.length === 0 || snapshot.segments.length > MAX_SEGMENTS) {
    throw new Error('ABS clock snapshot invalid')
  }
  const rawSegments = snapshot.segments
  const segments = new Array<ClockSegment>(rawSegments.length)
  let previous: ClockSegment | undefined
  for (let i = 0; i < rawSegments.length; i++) {
    const raw = rawSegments[i]
    if (!isRecord(raw)) throw new Error('ABS clock segment invalid')
    const realAt = timestamp(raw.realAt, 'segment realAt')
    const virtualAt = timestamp(raw.virtualAt, 'segment virtualAt')
    const scale = validateTimeScale(raw.scale)
    if (previous && (realAt < previous.realAt || virtualAt !== project(previous, realAt))) {
      throw new Error('ABS clock segments are not continuous')
    }
    const segment: ClockSegment = { realAt, virtualAt, scale }
    segments[i] = segment
    previous = segment
  }
  const lastRealAt = timestamp(snapshot.lastRealAt, 'lastRealAt')
  const lastVirtualAt = timestamp(snapshot.lastVirtualAt, 'lastVirtualAt')
  if (!previous || lastRealAt < previous.realAt || lastVirtualAt !== project(previous, lastRealAt)) {
    throw new Error('ABS clock watermark invalid')
  }
  return { version: 1, segments, lastRealAt, lastVirtualAt }
}

function cloneSegments(segments: readonly ClockSegment[]): ClockSegment[] {
  const copy = new Array<ClockSegment>(segments.length)
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]
    copy[i] = { realAt: s.realAt, virtualAt: s.virtualAt, scale: s.scale }
  }
  return copy
}

function assertSnapshot(snapshot: unknown): asserts snapshot is ClockSnapshot {
  parseSnapshot(snapshot)
}

export function validateClockSnapshot(snapshot: unknown): ClockSnapshot {
  assertSnapshot(snapshot)
  return snapshot
}

/** Wall regressions freeze at the watermark: elapsed periods are never counted
 * twice. Receipt objects are untouched; callers explicitly map timestamps. */
export function createAbsClock({ realNow = Date.now, snapshot = null, initialVirtualMs, scale = 1 }: CreateAbsClockOptions = {}): AbsClock {
  if (typeof realNow !== 'function') throw new TypeError('ABS realNow must be a function')
  const initialScale = validateTimeScale(scale)
  let segments: ClockSegment[]
  let lastRealAt: number
  let lastVirtualAt: number
  if (snapshot !== null) {
    // Validate and copy in a single pass to avoid structuredClone overhead and getter TOCTOU.
    ({ segments, lastRealAt, lastVirtualAt } = parseSnapshot(snapshot))
  } else {
    lastRealAt = timestamp(realNow(), 'realNow')
    lastVirtualAt = initialVirtualMs === undefined ? lastRealAt : timestamp(initialVirtualMs, 'initialVirtualMs')
    segments = [{ realAt: lastRealAt, virtualAt: lastVirtualAt, scale: initialScale }]
  }
  const current = (): ClockSegment => segments[segments.length - 1]
  function sample(): number {
    const realAt = Math.max(lastRealAt, timestamp(realNow(), 'realNow'))
    const virtualAt = project(current(), realAt)
    lastRealAt = realAt
    lastVirtualAt = virtualAt
    return virtualAt
  }
  return {
    now: sample,
    realNow(): number { sample(); return lastRealAt },
    get timeScale(): number { return current().scale },
    setScale(value: number): void {
      const next = validateTimeScale(value)
      if (next !== current().scale && segments.length >= MAX_SEGMENTS) {
        throw new RangeError('ABS clock segment capacity exceeded; refusing mapping eviction')
      }
      sample()
      if (next !== current().scale) segments.push({ realAt: lastRealAt, virtualAt: lastVirtualAt, scale: next })
    },
    snapshot(): ClockSnapshot {
      sample()
      return { version: 1, segments: cloneSegments(segments), lastRealAt, lastVirtualAt }
    },
    toVirtual(realTimestampMs: number): number {
      timestamp(realTimestampMs, 'receipt timestamp')
      const first = segments[0]
      if (realTimestampMs < first.realAt) {
        return timestamp(first.virtualAt + (realTimestampMs - first.realAt), 'legacy projected time')
      }
      // Rightmost anchor wins when multiple changes share a wall tick.
      let low = 0
      let high = segments.length
      while (low + 1 < high) {
        const middle = (low + high) >>> 1
        if (segments[middle].realAt <= realTimestampMs) low = middle
        else high = middle
      }
      return project(segments[low], realTimestampMs)
    },
    delayUntil(virtualTargetMs: number): number | null {
      timestamp(virtualTargetMs, 'target timestamp')
      const now = sample()
      const activeScale = current().scale
      return activeScale === 0 ? null : Math.max(0, (virtualTargetMs - now) / activeScale)
    },
  }
}
