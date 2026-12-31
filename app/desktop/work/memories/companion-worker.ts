import { parentPort, workerData } from 'node:worker_threads'
import { readWorkEpisodes, readWorkMemoryPage } from './companion-read.ts'

interface CompanionWorkerData {
  readonly directory: string
  readonly query?: unknown
  readonly projectId?: string | null
  readonly offset?: number
}

const { directory, query, projectId, offset } = workerData as CompanionWorkerData
parentPort?.postMessage(offset === undefined
  ? readWorkEpisodes(directory, query, projectId)
  : readWorkMemoryPage(directory, offset))
