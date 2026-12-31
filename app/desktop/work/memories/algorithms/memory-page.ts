import { EPISODES } from '../../../../../core/contracts/spec.ts'
import { dedupeWorkTopics } from '../../../../../core/modules/memory/algorithms/work-topics.ts'
import type {
  EpisodeEvidence,
  EpisodeKind,
  EpisodeSourceRole,
  MemoryZone,
  ResidentDocument,
  ResidentEntry,
  ResidentEvidence,
  ResidentSearchRecord,
} from '../../../../../core/modules/memory/types.ts'
import { redactSecrets } from '../../../../shared/adapters/memory/algorithms/redact.ts'

export interface MemoryPageSource {
  readonly id?: string
  readonly projectId: string
  readonly project: string
  readonly scratch?: number | boolean
  readonly threadId?: string
  readonly thread?: string
  readonly index: number
}

export interface MemoryPageRow {
  readonly ownerId: string
  readonly source: MemoryPageSource
  readonly record: EpisodeEvidence | ResidentSearchRecord
  readonly entry?: ResidentEntry
}

export interface MemoryDisplayItem {
  id: string
  zone: MemoryZone
  topic: string
  action: string
  body: string
  projectId: string
  project: string
  workTopics?: string[]
  revision?: number
  updatedAt?: string
  evidence?: { quote: string; role?: EpisodeSourceRole }[]
  mistake?: string
  fix?: string
  steps?: string[]
  threadId?: string
  thread?: string
  person?: string
  place?: string
  date?: string | null
  sourceRole?: EpisodeSourceRole
  kind?: EpisodeKind
  confirmation?: string
}

export interface MemoryPageResult {
  readonly items: MemoryDisplayItem[]
  readonly nextOffset: number | null
  readonly owners: Set<string>
}

export function residentItemCount(doc: Pick<ResidentDocument, 'preferences' | 'pitfalls' | 'workflows'>): number {
  return doc.preferences.length + doc.pitfalls.length + doc.workflows.length
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
const ZONE_ORDER = new Map<string, number>(EPISODES.zones.map((zone, index) => [zone, index]))

function redactEvidence(list: readonly ResidentEvidence[]): { quote: string; role?: EpisodeSourceRole }[] {
  return list.map(({ quote, role }) => ({ quote: redactSecrets(quote), ...(role && { role }) }))
}

// Only settings may browse the collection. Never forward the storage or tool record itself.
function displayItem({ source, record, entry }: MemoryPageRow): MemoryDisplayItem {
  const { projectId, project, scratch, threadId, thread } = source
  const zone: MemoryZone = 'zone' in record && record.zone ? record.zone : 'episodes'
  const { id, topic, action, body, person, place, date, sourceRole, kind, confirmation } = record as EpisodeEvidence & { readonly zone?: MemoryZone }
  const rawWorkTopics = entry ? entry.workTopics : record.workTopics
  const workTopics = Array.isArray(rawWorkTopics) ? dedupeWorkTopics(rawWorkTopics.map(redactSecrets)) : undefined
  const item: MemoryDisplayItem = {
    id, zone, topic: redactSecrets(topic), action: redactSecrets(action), body: redactSecrets(body),
    projectId, project: scratch ? '无项目' : redactSecrets(project),
    ...(workTopics !== undefined && { workTopics }),
  }
  if (entry) {
    item.revision = entry.revision
    item.updatedAt = redactSecrets(entry.updatedAt)
    item.evidence = redactEvidence(entry.evidence)
    if (entry.zone === 'pitfalls') {
      item.mistake = redactSecrets(entry.mistake)
      item.fix = redactSecrets(entry.fix)
      item.body = '错因：' + item.mistake + '\n正解：' + item.fix
    } else if (entry.zone === 'workflows') {
      item.steps = entry.steps.map(redactSecrets)
      item.body = item.steps.map((step, i) => (i + 1) + '. ' + step).join('\n')
    }
    return item
  }
  return {
    ...item, threadId, thread: redactSecrets(thread || '新会话'),
    person: redactSecrets(person), place: redactSecrets(place), date,
    ...(sourceRole && { sourceRole }), ...(kind && { kind }), ...(confirmation && { confirmation: redactSecrets(confirmation) }),
  }
}

const zoneIndex = (row: MemoryPageRow): number => ZONE_ORDER.get(('zone' in row.record && row.record.zone) || 'episodes') ?? -1

// Group by recent thread activity, with stable record order across filesystem enumerations.
export function memoryPage(rows: MemoryPageRow[], offset: number, budget: number): MemoryPageResult {
  rows.sort((a, b) => zoneIndex(a) - zoneIndex(b) ||
    (a.entry && b.entry ? b.entry.updatedAt.localeCompare(a.entry.updatedAt) : 0) ||
    a.source.index - b.source.index || a.record.id.localeCompare(b.record.id))
  const items: MemoryDisplayItem[] = [], owners = new Set<string>()
  let remaining = budget - bytes({ items, nextOffset: Number.MAX_SAFE_INTEGER })
  for (let i = offset; i < rows.length; i++) {
    const item = displayItem(rows[i])
    remaining -= bytes(item) + (items.length ? 1 : 0)
    if (remaining < 0) {
      if (!items.length) throw new Error('MEMORY_ITEM_TOO_LARGE')
      return { items, nextOffset: i, owners }
    }
    items.push(item)
    owners.add(rows[i].ownerId)
  }
  return { items, nextOffset: null, owners }
}
