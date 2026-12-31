import { parentPort, workerData } from 'node:worker_threads'
import { usageCache } from './cache.ts'
import { scan, scanManifest, resetHistory } from './reader.ts'
import type { ScanEntry } from './reader.ts'
import { summarize, usageStart } from './algorithms/history.ts'
import type { WorkerHistoryOptions } from './service.ts'
import { parseRateTable } from './algorithms/pricing.ts'
import fallback from './rates.json' with { type: 'json' }
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { monitorEvidenceDigest } from './algorithms/monitor-evidence.ts'

interface WorkerMessage { token: number; entries: ScanEntry[]; options: WorkerHistoryOptions; clear?: boolean }

const config = DESKTOP.work.usage
const port = parentPort
if (!port) throw new Error('Usage worker requires a parent port')
const persistent = typeof workerData === 'string' && workerData ? usageCache(workerData) : undefined
let rates = parseRateTable(fallback), updated = 0

async function refreshRates(): Promise<void> {
  // Public LiteLLM list only. No account data, model names or session metadata leave the device.
  const response = await fetch(config.priceSource, { redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs) })
  if (!response.ok || !response.body) return
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > config.maxPriceBytes) return
    chunks.push(chunk)
  }
  const next = parseRateTable(JSON.parse(Buffer.concat(chunks, length).toString('utf8')))
  if (next.size > rates.size) rates = next
}

let queue = Promise.resolve()
port.on('message', ({ token, entries, options, clear }: WorkerMessage) => {
  queue = queue.then(async () => {
    if (clear) { resetHistory(); persistent?.clear(); return }
    if (options.saved) {
      const data = persistent?.summary(options.days, options.scope)
      const match = data !== null && typeof data === 'object' && 'since' in data && data.since === usageStart(options.now, options.days)
      port.postMessage({ token, data: match ? { ...data, refreshing: true } : { miss: true } })
      return
    }
    if (options.monitor) {
      const since = usageStart(options.now, options.days)
      const monitorCache = options.monitorCache
      const hasAgy = entries.some(entry => entry.driver === 'agy')
      const summaryKey = (sourceFingerprint: string): string => JSON.stringify([
        options.scope, sourceFingerprint, ...(hasAgy ? [config.monitorAgySummaryVersion] : []),
      ])
      if (monitorCache?.action === 'clear') {
        persistent?.clearMonitorSummaries()
        port.postMessage({ token, data: { monitorRecords: [], warnings: [] } })
        return
      }
      if (monitorCache?.action === 'write') {
        if (monitorCache.sourceFingerprint && monitorCache.data !== undefined) {
          persistent?.rememberMonitorSummary(summaryKey(monitorCache.sourceFingerprint), {
            version: config.monitorSummaryVersion,
            snapshot: monitorCache.data,
            maxIncludedTimestamp: monitorCache.maxIncludedTimestamp ?? null,
            nextTimestamp: monitorCache.nextTimestamp ?? null,
          })
        }
        port.postMessage({ token, data: { monitorRecords: [], warnings: [], sourceFingerprint: monitorCache.sourceFingerprint } })
        return
      }
      const manifest = persistent && monitorCache ? scanManifest(entries, since) : undefined
      const sourceFingerprint = manifest?.fingerprint
      const summaryScope = sourceFingerprint ? summaryKey(sourceFingerprint) : undefined
      if (monitorCache?.action === 'read' && persistent && summaryScope && manifest && !manifest.warnings.length) {
        const cachedSnapshot = persistent?.monitorSummary(summaryScope)
        if (cachedSnapshot !== null && typeof cachedSnapshot === 'object' && 'version' in cachedSnapshot &&
            cachedSnapshot.version === config.monitorSummaryVersion && 'snapshot' in cachedSnapshot &&
            'maxIncludedTimestamp' in cachedSnapshot && 'nextTimestamp' in cachedSnapshot) {
          const maxIncluded = cachedSnapshot.maxIncludedTimestamp
          const next = cachedSnapshot.nextTimestamp
          const windowMatches = (maxIncluded === null || (typeof maxIncluded === 'number' && maxIncluded <= options.now)) &&
            (next === null || (typeof next === 'number' && options.now < next))
          if (windowMatches) {
            port.postMessage({ token, data: { monitorRecords: [], warnings: [], sourceFingerprint,
              maxIncludedTimestamp: maxIncluded, nextTimestamp: next, cachedSnapshot: cachedSnapshot.snapshot } })
            return
          }
        }
      }
      const { sources, warnings: scanWarnings } = await scan(entries, since, persistent, true)
      const warnings = [...new Set([...(manifest?.warnings ?? []), ...scanWarnings])]
      let maxIncludedTimestamp: number | null = null, nextTimestamp: number | null = null
      const monitorRecords: {
        id: string; driver: string; timestampMs: number; requestDigest: string; turnDigest?: string
        input: number | null; read: number | null; write: number | null; output: number | null
        inputReported: boolean; readReported: boolean; writeReported: boolean; outputReported: boolean
      }[] = []
      for (const source of sources) for (const record of source.records) {
        const timestampMs = Math.trunc(record.timestampMs)
        if (!Number.isSafeInteger(timestampMs) || timestampMs < since) continue
        if (timestampMs > options.now) {
          nextTimestamp = nextTimestamp === null ? timestampMs : Math.min(nextTimestamp, timestampMs)
          continue
        }
        maxIncludedTimestamp = maxIncludedTimestamp === null ? timestampMs : Math.max(maxIncludedTimestamp, timestampMs)
        const evidence = record.monitor
        const legacyCodex = source.driver === 'codex' && !evidence
        const inputReported = evidence?.inputReported === true || legacyCodex
        const readReported = evidence?.readReported === true
        const writeReported = evidence?.writeReported === true
        const outputReported = evidence?.outputReported === true || legacyCodex
        monitorRecords.push({
          id: source.id, driver: source.driver, timestampMs,
          requestDigest: evidence?.requestDigest ?? monitorEvidenceDigest('legacy-usage-request', source.id,
            record.sessionId, String(record.timestampMs), JSON.stringify(record.totals)),
          ...(evidence?.turnDigest && { turnDigest: evidence.turnDigest }),
          input: inputReported ? record.totals.uncachedInputTokens + record.totals.cachedInputTokens + record.totals.cacheCreationTokens : null,
          read: readReported ? record.totals.cachedInputTokens : null,
          write: writeReported ? record.totals.cacheCreationTokens : null,
          output: outputReported ? record.totals.outputTokens : null,
          inputReported, readReported, writeReported, outputReported,
        })
      }
      port.postMessage({ token, data: { monitorRecords, warnings, sourceFingerprint, maxIncludedTimestamp, nextTimestamp } })
      return
    }
    if (!options.monitor && entries.length && Date.now() - updated > config.ratesRefreshMs) {
      updated = Date.now()
      refreshRates().catch(() => {})
    }
    const { sources, warnings } = await scan(entries, usageStart(options.now, options.days), persistent)
    const data = { ...summarize([...sources, ...(options.remote ?? [])], options, rates), warnings }
    if (!options.monitor && !options.partial && !warnings.length) persistent?.remember(options.days, options.scope, data)
    port.postMessage({ token, data })
  }).catch(() => port.postMessage({ token, failed: true }))
})
