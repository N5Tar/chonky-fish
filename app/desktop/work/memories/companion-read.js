import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.js'
import { searchEpisodes } from '../../../../core/modules/memory/episode-tools.js'
import { inspectPrivateDatabase } from '../../../shared/platform/private-fs.js'
import { readEpisodeCollections } from '../../../shared/storage/memory/episodes.js'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.js'

export function workSources(db, projectId = null) {
  return db.prepare(`SELECT s.id, t.projectId, p.name AS project FROM episodeStream s
    JOIN thread t ON t.id=s.threadId JOIN project p ON p.id=t.projectId
    WHERE t.memoryMode='enabled' AND (? IS NULL OR t.projectId=?)
    AND (SELECT useMemories FROM settings)=1 ORDER BY t.updatedAt DESC`).all(projectId, projectId)
}

export function readWorkEpisodes(directory, query, projectId) {
  const home = join(directory, DESKTOP.files.workDirectory)
  const file = join(home, DESKTOP.files.workStore)
  if (!lstatSync(file, { throwIfNoEntry: false }) || !lstatSync(directory).isDirectory()) return []
  const checkIdentity = inspectPrivateDatabase(file)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    checkIdentity()
    db.exec(`PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=${EPISODES.busyMs}`)
    if (db.prepare('PRAGMA user_version').get().user_version !== DESKTOP.work.schema) return []
    const sources = workSources(db, projectId)
    const rows = readEpisodeCollections({ paths: { home }, work: true }, sources.map(row => row.id))
    const current = new Map(workSources(db, projectId).map(row => [row.id, row]))
    checkIdentity()
    const records = []
    for (const { record, ownerId, generation } of rows) {
      if (!current.has(ownerId)) continue
      const project = redactSecrets(current.get(ownerId).project || '').slice(0, EPISODES.maxQuery)
      records.push({ ...record, source: 'workbench', project, ownerId, generation })
    }
    return searchEpisodes(records, query)
  } finally { db.close() }
}

// ACL checks and file reads must not block either desktop event loop.
export function searchWorkEpisodes(directory, query, projectId) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./companion-worker.js', import.meta.url), {
      workerData: { directory, query, projectId }, execArgv: [],
    })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('EPISODE_WORKER_CLOSED')))
  })
}

// The companion never receives work identifiers, write handles or source text from chats.
export function companionWorkSearch(directory, { enabled }) {
  return () => {
    if (!enabled()) return null
    return async query => {
      if (!enabled() || typeof query !== 'string' || !query.trim() || query.length > EPISODES.maxQuery) return []
      const hits = await searchWorkEpisodes(directory, { subject: query.trim() })
      return enabled() ? hits.map(({ source, project, topic, action, date, body, place, person, sourceRole, kind, confirmation }) =>
        ({ source, project, topic, action, date, place, person, excerpt: body,
          ...(sourceRole && { sourceRole }), ...(kind && { kind }), ...(confirmation && { confirmed: true }) })) : []
    }
  }
}
