import { parentPort, workerData } from 'node:worker_threads'
import { readWorkEpisodes, readWorkMemoryPage } from './companion-read.js'

const { directory, query, projectId, offset } = workerData
parentPort.postMessage(offset === undefined
  ? readWorkEpisodes(directory, query, projectId)
  : readWorkMemoryPage(directory, offset))
