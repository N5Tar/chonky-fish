import { driverOf, providerNames } from '../../../work/algorithms/provider-settings.ts'
import { selectedOption } from '../model-options.ts'
import type {
  ForkDividerRow,
  ForkEndpoint,
  ForkSelection,
  TimelineRow,
  TimelineState,
  TimelineThread,
} from '../timeline-types.ts'

const providerNamesMap: Readonly<Record<string, string>> = providerNames

function endpoint(state: TimelineState, selection: ForkSelection): ForkEndpoint {
  const driver = String(driverOf(selection.provider) || '')
  const info = state.providers?.[selection.provider]
  const name = info?.name || (Object.hasOwn(providerNamesMap, driver) ? providerNamesMap[driver]! : selection.provider)
  const label = selection.model ? String(selectedOption(state, selection).name) : name
  return { driver, label, name }
}

// T3 ProjectionStore.buildVisibleTurnItems: inherited prefix, synthetic
// marker, then local rows. Keep the database cursor on real messages.
export function forkRows(
  rows: TimelineRow[],
  thread: TimelineThread | null | undefined,
  state: TimelineState,
): TimelineRow[] {
  if (!thread?.forkedFrom || !rows.length) return rows
  const byId = new Map(state.threads.map(item => [item.id, item]))
  const boundaries = new Map<string, ForkDividerRow[]>()
  const seen = new Set<string>()
  for (let child: TimelineThread | undefined = thread; child?.forkedFrom && !seen.has(child.id);) {
    seen.add(child.id)
    const { threadId, turnId } = child.forkedFrom
    let list = boundaries.get(turnId)
    if (!list) {
      list = []
      boundaries.set(turnId, list)
    }
    list.push({ role: 'fork', id: 'fork/' + child.id, source: threadId })
    child = byId.get(threadId)
  }

  // Walk backwards so a folded or multi-part reply gets exactly one marker
  // after its last visible row. Earlier pages may not be loaded yet.
  const result: TimelineRow[] = []
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!
    const markers = row.turnId !== undefined ? boundaries.get(row.turnId) : undefined
    if (markers && row.turnId !== undefined) {
      result.push(...markers)
      boundaries.delete(row.turnId)
    }
    result.push(row)
    if (row.forkHandoff) {
      const from = endpoint(state, row.forkHandoff.from)
      const to = endpoint(state, row.forkHandoff.to)
      result.push({ role: 'fork-handoff', id: 'handoff/' + row.id, from, to })
    }
  }
  return result.reverse()
}
