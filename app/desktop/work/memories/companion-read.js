import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.js'
import { residentSearchRecords } from '../../../../core/modules/memory/algorithms/resident-format.js'
import { projectResidentId, readResidentCollections } from '../../../shared/storage/memory/resident.js'
import { searchEpisodes } from '../../../../core/modules/memory/episode-tools.js'
import { inspectPrivateDatabase } from '../../../shared/platform/private-fs.js'
import { readEpisodeCollections } from '../../../shared/storage/memory/episodes.js'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.js'
import { memoryPage } from './algorithms/memory-page.js'

export function workSources(db, projectId = null, companion = false) {
  const projects = db.prepare(`SELECT id AS projectId, name AS project, scratch FROM project
    WHERE (? IS NULL OR id=?) AND (SELECT useMemories FROM settings)=1 ORDER BY id`).all(projectId, projectId)
  const streams = db.prepare(`SELECT s.id, t.projectId, p.name AS project, p.scratch, t.id AS threadId, t.title AS thread FROM episodeStream s
    JOIN thread t ON t.id=s.threadId JOIN project p ON p.id=t.projectId
    WHERE (? IS NULL OR t.projectId=?)
    AND (SELECT useMemories FROM settings)=1
    AND (?=0 OR NOT EXISTS(SELECT 1 FROM turn r WHERE r.inputId LIKE ?
      AND (r.threadId=t.id OR r.id IN (SELECT turnId FROM forkHistory WHERE threadId=t.id))))
    ORDER BY t.updatedAt DESC, t.id`).all(projectId, projectId, Number(companion), DESKTOP.scheduledTasks.workInputPrefix + '%')
  return [...streams, ...projects.map(row => ({ ...row, id: projectResidentId(row.projectId) }))]
}

function readWorkRows(directory, projectId, companion = false) {
  const home = join(directory, DESKTOP.files.workDirectory)
  const file = join(home, DESKTOP.files.workStore)
  if (!lstatSync(file, { throwIfNoEntry: false }) || !lstatSync(directory).isDirectory()) return []
  const checkIdentity = inspectPrivateDatabase(file)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    checkIdentity()
    db.exec(`PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=${EPISODES.busyMs}`)
    if (db.prepare('PRAGMA user_version').get().user_version !== DESKTOP.work.schema) return []
    const sources = workSources(db, projectId, companion)
    const resources = { paths: { home }, work: true }
    const rows = readEpisodeCollections(resources, sources.filter(row => row.threadId).map(row => row.id))
    const docs = readResidentCollections(resources, sources.filter(row => !row.threadId).map(row => row.id))
    for (const [ownerId, doc] of docs) {
      for (const record of residentSearchRecords(doc)) {
        const entry = doc[record.zone].find(item => item.id === record.id)
        rows.push({ ownerId, record, entry })
      }
    }
    const current = new Map(workSources(db, projectId, companion).map((row, index) => [row.id, { ...row, index }]))
    checkIdentity()
    return rows.filter(row => current.has(row.ownerId)).map(row => ({ ...row, source: current.get(row.ownerId) }))
  } finally { db.close() }
}

export function readWorkEpisodes(directory, query, projectId) {
  const records = readWorkRows(directory, projectId, projectId == null).map(({ record, ownerId, generation, source }) => ({
    zone: 'episodes', ...record, source: 'workbench', project: source.scratch ? '无项目' : redactSecrets(source.project).slice(0, EPISODES.maxQuery), ownerId, generation,
  }))
  return searchEpisodes(records, query)
}

export function readWorkMemoryPage(directory, offset) {
  return memoryPage(readWorkRows(directory), offset, DESKTOP.work.maxResponseBytes - DESKTOP.work.maxRequestBytes)
}

// ACL checks and file reads must not block either desktop event loop.
function runWorker(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./companion-worker.js', import.meta.url), {
      workerData, execArgv: [],
    })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('EPISODE_WORKER_CLOSED')))
  })
}

export function searchWorkEpisodes(directory, query, projectId) {
  return runWorker({ directory, query, projectId })
}

export function listWorkEpisodes(directory, offset) {
  return runWorker({ directory, offset })
}

// The companion never receives work identifiers, write handles or source text from chats.
export function companionWorkSearch(directory, { enabled }) {
  return () => {
    if (!enabled()) return null
    return async query => {
      if (!enabled() || typeof query !== 'string' || !query.trim() || query.length > EPISODES.maxQuery) return []
      const hits = await searchWorkEpisodes(directory, { subject: query.trim() })
      return enabled() ? hits.map(({ source, project, zone, topic, workTopics, action, date, body, place, person, sourceRole, kind, confirmation }) =>
        ({ source, project, zone, topic, ...(Array.isArray(workTopics) && { workTopics }), action, date, place, person, excerpt: body,
          ...(sourceRole && { sourceRole }), ...(kind && { kind }), ...(confirmation && { confirmed: true }) })) : []
    }
  }
}
