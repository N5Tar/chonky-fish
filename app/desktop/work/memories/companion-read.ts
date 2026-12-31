import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.ts'
import { residentSearchRecords } from '../../../../core/modules/memory/algorithms/resident-format.ts'
import type {
  EpisodeEvidence,
  EpisodeKind,
  EpisodeSourceRole,
  MemoryZone,
  ResidentEntry,
  ResidentSearchRecord,
} from '../../../../core/modules/memory/types.ts'
import { projectResidentId, readResidentCollections } from '../../../shared/storage/memory/resident.ts'
import { searchEpisodes } from '../../../../core/modules/memory/episode-tools.ts'
import { inspectPrivateDatabase } from '../../../shared/platform/private-fs.ts'
import { readEpisodeCollections } from '../../../shared/storage/memory/episodes.ts'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.ts'
import { memoryPage } from './algorithms/memory-page.ts'
import type { MemoryPageResult, MemoryPageRow } from './algorithms/memory-page.ts'

export interface WorkSourceRow {
  readonly id: string
  readonly projectId: string
  readonly project: string
  readonly scratch: number
  readonly threadId?: string
  readonly thread?: string
}

export type WorkEpisodeHit = (EpisodeEvidence | ResidentSearchRecord) & {
  readonly zone: MemoryZone
  readonly source: 'workbench'
  readonly project: string
  readonly ownerId: string
  readonly generation?: string
}

export interface CompanionWorkExcerpt {
  readonly source: 'workbench'
  readonly project: string
  readonly zone: MemoryZone
  readonly topic: string
  readonly workTopics?: string[]
  readonly action: string
  readonly date: string | null
  readonly place: string
  readonly person: string
  readonly excerpt: string
  readonly sourceRole?: EpisodeSourceRole
  readonly kind?: EpisodeKind
  readonly confirmed?: true
}

interface RawWorkRow {
  readonly ownerId: string
  readonly generation?: string
  readonly record: EpisodeEvidence | ResidentSearchRecord
  readonly entry?: ResidentEntry
}

export function workSources(db: DatabaseSync, projectId: string | null = null, companion = false): WorkSourceRow[] {
  const projects = db.prepare(`SELECT id AS projectId, name AS project, scratch FROM project
    WHERE (? IS NULL OR id=?) AND (SELECT useMemories FROM settings)=1 ORDER BY id`).all(projectId, projectId)
    .map(row => ({
      projectId: String(row.projectId),
      project: String(row.project),
      scratch: Number(row.scratch),
    }))
  const streams = db.prepare(`SELECT s.id, t.projectId, p.name AS project, p.scratch, t.id AS threadId, t.title AS thread FROM episodeStream s
    JOIN thread t ON t.id=s.threadId JOIN project p ON p.id=t.projectId
    WHERE (? IS NULL OR t.projectId=?)
    AND (SELECT useMemories FROM settings)=1
    AND (?=0 OR NOT EXISTS(SELECT 1 FROM turn r WHERE r.inputId LIKE ?
      AND (r.threadId=t.id OR r.id IN (SELECT turnId FROM forkHistory WHERE threadId=t.id))))
    ORDER BY t.updatedAt DESC, t.id`).all(projectId, projectId, Number(companion), DESKTOP.scheduledTasks.workInputPrefix + '%')
    .map(row => ({
      id: String(row.id),
      projectId: String(row.projectId),
      project: String(row.project),
      scratch: Number(row.scratch),
      threadId: String(row.threadId),
      thread: String(row.thread),
    }))
  return [...streams, ...projects.map(row => ({ ...row, id: projectResidentId(row.projectId) }))]
}

function readWorkRows(directory: string, projectId: string | null = null, companion = false): Array<MemoryPageRow & { readonly generation?: string }> {
  const home = join(directory, DESKTOP.files.workDirectory)
  const file = join(home, DESKTOP.files.workStore)
  if (!lstatSync(file, { throwIfNoEntry: false }) || !lstatSync(directory).isDirectory()) return []
  const checkIdentity = inspectPrivateDatabase(file)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    checkIdentity()
    db.exec(`PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=${EPISODES.busyMs}`)
    if (db.prepare('PRAGMA user_version').get()?.user_version !== DESKTOP.work.schema) return []
    const sources = workSources(db, projectId, companion)
    const resources = { paths: { home }, work: true }
    const rows: RawWorkRow[] = readEpisodeCollections(resources, sources.filter(row => row.threadId).map(row => row.id))
    const docs = readResidentCollections(resources, sources.filter(row => !row.threadId).map(row => row.id))
    for (const [ownerId, doc] of docs) {
      for (const record of residentSearchRecords(doc)) {
        const entry = doc[record.zone].find(item => item.id === record.id)
        rows.push({ ownerId, record, entry })
      }
    }
    const current = new Map(workSources(db, projectId, companion).map((row, index) => [row.id, { ...row, index }]))
    checkIdentity()
    const matched: Array<MemoryPageRow & { readonly generation?: string }> = []
    for (const row of rows) {
      const source = current.get(row.ownerId)
      if (source) matched.push({ ...row, source })
    }
    return matched
  } finally { db.close() }
}

export function readWorkEpisodes(directory: string, query: unknown, projectId: string | null = null): WorkEpisodeHit[] {
  const records: WorkEpisodeHit[] = readWorkRows(directory, projectId, projectId == null).map(({ record, ownerId, generation, source }) => ({
    zone: 'episodes', ...record, source: 'workbench',
    project: source.scratch ? '无项目' : redactSecrets(source.project).slice(0, EPISODES.maxQuery), ownerId, generation,
  }))
  return searchEpisodes(records, query)
}

export function readWorkMemoryPage(directory: string, offset: number): MemoryPageResult {
  return memoryPage(readWorkRows(directory), offset, DESKTOP.work.maxResponseBytes - DESKTOP.work.maxRequestBytes)
}

// ACL checks and file reads must not block either desktop event loop.
function runWorker<T>(workerData: {
  readonly directory: string
  readonly query?: unknown
  readonly projectId?: string | null
  readonly offset?: number
}): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./companion-worker.ts', import.meta.url), {
      workerData, execArgv: [],
    })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', () => reject(new Error('EPISODE_WORKER_CLOSED')))
  })
}

export function searchWorkEpisodes(directory: string, query: unknown, projectId?: string | null): Promise<WorkEpisodeHit[]> {
  return runWorker({ directory, query, projectId })
}

export function listWorkEpisodes(directory: string, offset: number): Promise<MemoryPageResult> {
  return runWorker({ directory, offset })
}

// The companion never receives work identifiers, write handles or source text from chats.
export function companionWorkSearch(
  directory: string,
  { enabled }: { readonly enabled: () => boolean },
): () => ((query: unknown) => Promise<CompanionWorkExcerpt[]>) | null {
  return () => {
    if (!enabled()) return null
    return async query => {
      if (!enabled() || typeof query !== 'string' || !query.trim() || query.length > EPISODES.maxQuery) return []
      const hits = await searchWorkEpisodes(directory, { subject: query.trim() })
      return enabled() ? hits.map(hit => {
        const { source, project, zone, topic, workTopics, action, date, body, place, person } = hit
        const sourceRole = 'sourceRole' in hit && (hit.sourceRole === 'user' || hit.sourceRole === 'assistant') ? hit.sourceRole : undefined
        const kind = 'kind' in hit && hit.kind === 'result' ? 'result' as const : undefined
        const confirmed = 'confirmation' in hit && typeof hit.confirmation === 'string' && hit.confirmation.length > 0
        return {
          source, project, zone, topic, ...(Array.isArray(workTopics) && { workTopics }), action, date, place, person, excerpt: body,
          ...(sourceRole && { sourceRole }), ...(kind && { kind }), ...(confirmed && { confirmed: true as const }),
        }
      }) : []
    }
  }
}
