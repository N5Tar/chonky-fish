import { parentPort, workerData } from 'node:worker_threads'
import { usageCache } from './cache.ts'
import { scan, resetHistory } from './reader.ts'
import type { ScanEntry } from './reader.ts'
import { summarize, usageStart } from './algorithms/history.ts'
import type { WorkerHistoryOptions } from './service.ts'
import { parseRateTable } from './algorithms/pricing.ts'
import fallback from './rates.json' with { type: 'json' }
import { DESKTOP } from '../../../../core/contracts/spec.ts'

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
    if (entries.length && Date.now() - updated > config.ratesRefreshMs) {
      updated = Date.now()
      refreshRates().catch(() => {})
    }
    const { sources, warnings } = await scan(entries, usageStart(options.now, options.days), persistent)
    const data = { ...summarize([...sources, ...(options.remote ?? [])], options, rates), warnings }
    if (!options.partial && !warnings.length) persistent?.remember(options.days, options.scope, data)
    port.postMessage({ token, data })
  }).catch(() => port.postMessage({ token, failed: true }))
})
