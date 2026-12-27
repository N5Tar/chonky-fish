import { redactSecrets } from '../../../../shared/adapters/memory/algorithms/redact.js'

const bytes = value => Buffer.byteLength(JSON.stringify(value))

// Only settings may browse the collection. Never forward the storage or tool record itself.
function displayItem({ source, record }) {
  const { projectId, project, scratch, threadId, thread } = source
  const { id, topic, action, body, person, place, date, sourceRole, kind, confirmation } = record
  return {
    id, topic: redactSecrets(topic), action: redactSecrets(action), body: redactSecrets(body),
    person: redactSecrets(person), place: redactSecrets(place), date,
    ...(sourceRole && { sourceRole }), ...(kind && { kind }), ...(confirmation && { confirmation: redactSecrets(confirmation) }),
    projectId, project: scratch ? '无项目' : redactSecrets(project), threadId, thread: redactSecrets(thread || '新会话'),
  }
}

// Group by recent thread activity, with stable record order across filesystem enumerations.
export function memoryPage(rows, offset, budget) {
  rows.sort((a, b) => a.source.index - b.source.index || a.record.id.localeCompare(b.record.id))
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
