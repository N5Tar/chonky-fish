import { validateClockSnapshot } from './clock.ts'
import type { AbsState } from './core.ts'

const MAX_RECORDS = 2000
const MAX_BYTES = 8 * 1024 * 1024
const MAX_DEDUPE_KEYS = 10_000
const MAX_LEDGER_ROWS = 200

const clone = <T>(value: T): T => structuredClone(value)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

function isValidLedgerRow(row: unknown): boolean {
  if (!isRecord(row)) return false
  if (row.driveId !== 'social' || typeof row.realAt !== 'string' || !Number.isFinite(Date.parse(row.realAt))) return false
  if (typeof row.reason !== 'string') return false
  const before = row.before
  const after = row.after
  const delta = row.delta
  if (typeof before !== 'number' || !Number.isFinite(before) || before < 0 || before > 1) return false
  if (typeof after !== 'number' || !Number.isFinite(after) || after < 0 || after > 1) return false
  return typeof delta === 'number' && Number.isFinite(delta) && Math.abs(after - before - delta) <= 1e-10
}

function validate(state: unknown): asserts state is AbsState {
  if (!isRecord(state) || state.schemaVersion !== 1 || typeof state.revision !== 'number'
      || !Number.isSafeInteger(state.revision) || state.revision < 0) {
    throw new Error('ABS state schema invalid; refusing reset')
  }
  if (state.drives) {
    const rawDrives = isRecord(state.drives) ? state.drives : null
    state.drives = { social: rawDrives?.social }
  }
  if (isUnknownArray(state.changeLedger)) {
    state.changeLedger = state.changeLedger.filter((row: unknown) => isRecord(row) && row.driveId === 'social')
  }
  if (Object.hasOwn(state, 'clock')) validateClockSnapshot(state.clock)
  if (Object.hasOwn(state, 'changeLedger')) {
    const ledger = state.changeLedger
    if (!isUnknownArray(ledger) || ledger.length > MAX_LEDGER_ROWS) throw new Error('ABS change ledger invalid')
    for (let i = 0; i < ledger.length; i++) {
      if (!isValidLedgerRow(ledger[i])) throw new Error('ABS change ledger invalid')
    }
  }
  const drives = isRecord(state.drives) ? state.drives : null
  const social = drives && isRecord(drives.social) ? drives.social : null
  if (!social || typeof social.satisfaction !== 'number' || !Number.isFinite(social.satisfaction)
      || social.satisfaction < 0 || social.satisfaction > 1
      || typeof social.setpoint !== 'number' || !(social.setpoint > 0 && social.setpoint <= 1)
      || typeof social.decayPerHour !== 'number' || !Number.isFinite(social.decayPerHour) || social.decayPerHour < 0
      || typeof social.updatedAt !== 'string' || !Number.isFinite(Date.parse(social.updatedAt))) {
    throw new Error('ABS drive state invalid')
  }
  if (!isUnknownArray(state.feedbackKeys)) throw new Error('ABS state feedbackKeys invalid')
  if (state.feedbackKeys.length > MAX_DEDUPE_KEYS) throw new Error('ABS state capacity exceeded; refusing unsafe dedupe eviction')
  if (typeof state.updatedAt !== 'string' || !Number.isFinite(Date.parse(state.updatedAt))) throw new Error('ABS state metadata invalid')
  const seen = new Set<string>()
  for (let i = 0; i < state.feedbackKeys.length; i++) {
    const key = state.feedbackKeys[i]
    if (typeof key !== 'string' || !key || seen.has(key)) throw new Error('ABS invalid dedupe keys: feedbackKeys')
    seen.add(key)
  }
}

export interface AbsStorePorts {
  readSnapshot(): Promise<string>
  readAudit(): Promise<string>
  writeSnapshot(content: string): Promise<void>
  writeAudit(content: string): Promise<void>
  release(): Promise<void> | void
}

export interface AbsStore {
  read(): AbsState | null
  commit(nextState: AbsState, records?: readonly unknown[]): Promise<void>
  records(options?: { limit?: number }): unknown[]
  close(): Promise<void>
}

/** Single process writer. Snapshot is authoritative; audit failure never rolls it back.
 * commit rejects on audit failure, exposing stateCommitted=true for reconciliation.
 * No automatic external side-effect retry is safe after any commit error.
 */
export async function createAbsStore({ readSnapshot, readAudit, writeSnapshot, writeAudit, release }: AbsStorePorts): Promise<AbsStore> {
  let state: AbsState | null = null
  let audit: unknown[] = []
  let auditLines: string[] = []
  let auditLineBytes: number[] = []
  let queue: Promise<void> = Promise.resolve()
  let closed = false
  try {
    try {
      const raw = await readSnapshot()
      if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('ABS snapshot size exceeds limit')
      const parsed: unknown = JSON.parse(raw)
      validate(parsed)
      state = parsed
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
    }
    try {
      const raw = await readAudit()
      if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('ABS audit size exceeds limit')
      const rawLines = raw.split('\n')
      const parsed: unknown[] = []
      for (let i = 0; i < rawLines.length; i++) {
        if (rawLines[i]) parsed.push(JSON.parse(rawLines[i]))
      }
      const kept = parsed.slice(-MAX_RECORDS)
      audit = kept
      auditLines = new Array<string>(kept.length)
      auditLineBytes = new Array<number>(kept.length)
      for (let i = 0; i < kept.length; i++) {
        const line = JSON.stringify(kept[i])
        auditLines[i] = line
        auditLineBytes[i] = Buffer.byteLength(line) + 1
      }
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw new Error('ABS audit corrupt; reconciliation required', { cause: error })
    }
    if (!state && audit.length) throw new Error('ABS snapshot missing with existing audit; refusing reset')
  } catch (error) {
    await release()
    throw error
  }
  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    if (closed) return Promise.reject(new Error('ABS store closed'))
    const result = queue.then(fn)
    queue = result.catch(() => {})
    return result
  }
  return {
    read: () => clone(state),
    commit(nextState: AbsState, records: readonly unknown[] = []) {
      let next: AbsState
      let added: unknown[]
      try {
        validate(nextState)
        if (!Array.isArray(records)) throw new TypeError('ABS records must be an array')
        next = clone(nextState)
        added = clone(Array.from(records))
      } catch (error) {
        return Promise.reject(error)
      }
      return enqueue(async () => {
        if (state && next.revision < state.revision) throw new Error('ABS stale state revision')
        const snapshot = `${JSON.stringify(next)}\n`
        if (Buffer.byteLength(snapshot) > MAX_BYTES) throw new Error('ABS snapshot size exceeds limit')
        // Slice to the retained tail first so dropped records are never serialized.
        const total = audit.length + added.length
        const dropOld = Math.max(0, total - MAX_RECORDS)
        const keptOld = Math.max(0, audit.length - dropOld)
        const skipAdded = Math.max(0, dropOld - audit.length)
        const combinedCount = keptOld + (added.length - skipAdded)
        const nextAudit = new Array<unknown>(combinedCount)
        const nextLines = new Array<string>(combinedCount)
        const nextBytes = new Array<number>(combinedCount)
        let bytes = 0
        let cursor = 0
        for (let i = audit.length - keptOld; i < audit.length; i++) {
          nextAudit[cursor] = audit[i]
          nextLines[cursor] = auditLines[i]
          nextBytes[cursor] = auditLineBytes[i]
          bytes += auditLineBytes[i]
          cursor++
        }
        for (let i = skipAdded; i < added.length; i++) {
          const line = JSON.stringify(added[i])
          const lineBytes = Buffer.byteLength(line) + 1
          nextAudit[cursor] = added[i]
          nextLines[cursor] = line
          nextBytes[cursor] = lineBytes
          bytes += lineBytes
          cursor++
        }
        let trimStart = 0
        while (bytes > MAX_BYTES && trimStart < combinedCount) {
          bytes -= nextBytes[trimStart]
          trimStart++
        }
        const finalAudit = trimStart === 0 ? nextAudit : nextAudit.slice(trimStart)
        const finalLines = trimStart === 0 ? nextLines : nextLines.slice(trimStart)
        const finalBytes = trimStart === 0 ? nextBytes : nextBytes.slice(trimStart)
        await writeSnapshot(snapshot)
        state = next
        try {
          await writeAudit(finalLines.length ? `${finalLines.join('\n')}\n` : '')
          audit = finalAudit
          auditLines = finalLines
          auditLineBytes = finalBytes
        } catch (error) {
          if (isRecord(error)) Object.assign(error, { stateCommitted: true })
          throw error
        }
      })
    },
    records({ limit = 200 }: { limit?: number } = {}) {
      const count = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(0, Math.min(MAX_RECORDS, Math.floor(limit))) : 200
      return clone(count ? audit.slice(-count) : [])
    },
    async close() {
      if (closed) return
      closed = true
      await queue
      await release()
    },
  }
}
