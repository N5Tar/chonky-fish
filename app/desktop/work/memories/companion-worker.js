import { parentPort, workerData } from 'node:worker_threads'
import { readWorkEpisodes } from './companion-read.js'

const { directory, query, projectId } = workerData
parentPort.postMessage(readWorkEpisodes(directory, query, projectId))
