import { EPISODES } from '../../../../../core/contracts/spec.js'
import { dedupeWorkTopics } from '../../../../../core/modules/memory/algorithms/work-topics.js'
import { redactSecrets } from '../../../../shared/adapters/memory/algorithms/redact.js'

export function residentItemCount(doc) {
  return EPISODES.residentZones.reduce((total, zone) => total + doc[zone].length, 0)
}

const bytes = value => Buffer.byteLength(JSON.stringify(value))

// Only settings may browse the collection. Never forward the storage or tool record itself.
function displayItem({ source, record, entry }) {
  const { projectId, project, scratch, threadId, thread } = source
  const { id, zone = 'episodes', topic, action, body, person, place, date, sourceRole, kind, confirmation } = record
  const rawWorkTopics = entry ? entry.workTopics : record.workTopics
  const workTopics = Array.isArray(rawWorkTopics) ? dedupeWorkTopics(rawWorkTopics.map(redactSecrets)) : undefined
  const item = {
    id, zone, topic: redactSecrets(topic), action: redactSecrets(action), body: redactSecrets(body),
    projectId, project: scratch ? '无项目' : redactSecrets(project),
    ...(workTopics !== undefined && { workTopics }),
  }
  if (entry) {
    item.revision = entry.revision
    item.updatedAt = redactSecrets(entry.updatedAt)
    item.evidence = entry.evidence.map(({ quote, role }) => ({ quote: redactSecrets(quote), ...(role && { role }) }))
    if (zone === 'pitfalls') {
      item.mistake = redactSecrets(entry.mistake)
      item.fix = redactSecrets(entry.fix)
      item.body = '错因：' + item.mistake + '\n正解：' + item.fix
    } else if (zone === 'workflows') {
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

const zoneIndex = row => EPISODES.zones.indexOf(row.record.zone ?? 'episodes')

// Group by recent thread activity, with stable record order across filesystem enumerations.
export function memoryPage(rows, offset, budget) {
  rows.sort((a, b) => zoneIndex(a) - zoneIndex(b) ||
    (a.entry && b.entry.updatedAt.localeCompare(a.entry.updatedAt)) ||
    a.source.index - b.source.index || a.record.id.localeCompare(b.record.id))
  const items = [], owners = new Set()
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
