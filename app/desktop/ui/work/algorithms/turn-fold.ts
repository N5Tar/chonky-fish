import { splitVisualBlocks } from '../markdown/algorithms/visual-blocks.ts'
import {
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
} from './turn-fold-replies.ts'
import type { TurnFoldReplyEntry } from './turn-fold-replies.ts'
import { defaultWorkTranslate } from './work-copy.ts'
import type { CompletedTurn, TimelineRow, TurnFoldMap, UserMessage, WorkTranslate } from '../timeline-types.ts'

const EXPLORATORY_KINDS = new Set(['read', 'search', 'list'])

// T3's orchestrationTimingCopy.formatDuration, with localized units.
export function duration(ms: number, translate: WorkTranslate = defaultWorkTranslate): string {
  if (ms < 1000) return translate('activity.duration.ms', { value: Math.max(1, ms) })
  if (ms < 10000) return translate('activity.duration.sec', { value: Math.round(ms / 100) / 10 })
  const total = Math.round(ms / 1000)
  if (total < 60) return translate('activity.duration.sec', { value: total })
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  if (!hours) return translate('activity.duration.minSec', { minutes, seconds })
  if (minutes) return translate('activity.duration.hourMinSec', { hours, minutes, seconds })
  if (seconds) return translate('activity.duration.hourSec', { hours, seconds })
  return translate('activity.duration.hour', { hours })
}

function foldLabel(
  turn: CompletedTurn,
  steer: UserMessage | undefined,
  next: TimelineRow | undefined,
  translate: WorkTranslate,
): string {
  // The first label covers the entire run, including later steers.
  const start = steer ? steer.steeredAt : turn.startedAt
  const end = steer && next?.role === 'user' ? next.steeredAt : turn.completedAt
  const elapsed = Date.parse(end ?? '') - Date.parse(start ?? '')
  if (!Number.isFinite(elapsed) || elapsed < 0) {
    return translate(steer ? 'activity.turnContinued' : 'activity.turnProcess')
  }
  return translate(steer ? 'activity.turnContinuedFor' : 'activity.turnWorkedFor', {
    duration: duration(elapsed, translate),
  })
}

function replyEntries(row: TimelineRow): TurnFoldReplyEntry | TurnFoldReplyEntry[] {
  if (row.role === 'assistant') {
    return {
      kind: 'assistant',
      id: row.id,
      text: row.text,
      phase: row.phase,
      delivery: row.phase === 'async' ? 'async' : undefined,
    }
  }
  if (row.role === 'user') return { kind: 'steer' }
  if (row.role !== 'activity') return { kind: 'work' }
  return row.steps.map((step): TurnFoldReplyEntry => {
    if (!step.kind) return { kind: 'interactive-pause' }
    if (step.kind === 'reasoning') return { kind: 'reasoning' }
    return {
      kind: 'work',
      toolName: step.kind === 'tool' || step.kind === 'mcp' ? step.summary : undefined,
    }
  })
}

function hiddenRows(rows: readonly TimelineRow[]): Set<TimelineRow> {
  const entries = rows.flatMap(replyEntries)
  const terminalIndex = findTerminalTurnFoldAssistantIndex(entries)
  const terminal = terminalIndex >= 0 ? entries[terminalIndex] : undefined
  const terminalId = terminal?.kind === 'assistant' ? terminal.id : undefined
  const retained = selectRetainedTurnFoldAssistantIds(entries)
  return new Set(rows.filter(row => {
    if (row.role === 'assistant') {
      return row.id !== terminalId && !retained.has(row.id) && !splitVisualBlocks(row.text)
    }
    if (row.role === 'activity') {
      return row.steps.every(step =>
        Boolean(step.kind) && step.status !== 'running' && (step.status !== 'failed' || EXPLORATORY_KINDS.has(step.kind!)),
      )
    }
    if (row.role === 'agents') return row.agents.every(agent => agent.status === 'completed')
    return row.role === 'diff'
  }))
}

// As in T3's deriveTurnFolds, decide which replies survive across the whole
// turn, then give each segment following a steer its own disclosure.
function appendTurn(
  result: TimelineRow[],
  rows: readonly TimelineRow[],
  turn: CompletedTurn,
  open: TurnFoldMap,
  translate: WorkTranslate,
): void {
  const hidden = hiddenRows(rows)
  let index = 0
  while (index < rows.length) {
    let steer: UserMessage | undefined
    const head = rows[index]!
    if (head.role === 'user') {
      if (index > 0 || head.steeredAt) steer = head
      result.push(head)
      index += 1
    }
    const start = index
    while (index < rows.length && rows[index]!.role !== 'user') index += 1
    const segment = rows.slice(start, index)
    if (!segment.some(row => hidden.has(row))) {
      result.push(...segment)
      continue
    }
    const id = 'turn-fold/' + rows[0]!.turnId + (steer ? '/' + steer.id : '')
    const expanded = open.get(id) === true
    result.push({ role: 'turn-fold', id, expanded, text: foldLabel(turn, steer, rows[index], translate) })
    for (const row of segment) {
      if (expanded || !hidden.has(row)) result.push(row)
    }
  }
}

export function foldTurns(
  rows: TimelineRow[],
  completedTurns: Readonly<Record<string, CompletedTurn>> | null | undefined,
  open: TurnFoldMap,
  translate: WorkTranslate = defaultWorkTranslate,
): TimelineRow[] {
  if (!completedTurns) return rows
  const result: TimelineRow[] = []
  for (let index = 0; index < rows.length;) {
    const start = index
    const first = rows[index]!
    index += 1
    const turnId = first.turnId
    const turn = turnId && Object.hasOwn(completedTurns, turnId) ? completedTurns[turnId] : undefined
    if (!turn) {
      result.push(first)
      continue
    }
    while (index < rows.length && rows[index]!.turnId === turnId) index += 1
    appendTurn(result, rows.slice(start, index), turn, open, translate)
  }
  return result
}
