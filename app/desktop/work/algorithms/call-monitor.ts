import { EPISODES } from '../../../../core/contracts/spec.ts'
import { decodeDraft, fileName } from './composer.ts'
import type {
  CallMonitorCallsData,
  CallMonitorContextBlock,
  CallMonitorContextBlockName,
  CallMonitorContextData,
  CallMonitorProjectContext,
  CallMonitorProjectContextMetrics,
} from '../call-monitor-types.ts'

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

export interface CallMonitorStepRow {
  readonly turnId: string
  readonly kind: string
  readonly title: string
  readonly status: string
  readonly startedAt?: number | null
  readonly durationMs?: number | null
  readonly summary?: string | null
}

export interface CallMonitorDraftRow {
  readonly turnId: string
  readonly text: string
}

export interface CallMonitorContextLengths {
  readonly residentChars: number
  readonly memoryToolChars: number
  readonly workbenchChars: number
  readonly otherChars: number
}

export interface CallMonitorMemoryInput {
  readonly residentText?: string | null
  readonly memoryGuide?: string | null
}

export interface CallMonitorContextRow extends CallMonitorContextLengths {
  readonly projectId: string
}

const kinds = new Set(['read', 'search', 'command', 'list', 'edit', 'web', 'computer', 'mcp', 'tool'])
const identifier = /^[\w.-]+(?: · [\w.-]+)?$/u

export function measuredDuration(
  duration: number | null | undefined,
  start: number | null | undefined,
  end: number,
  status: string,
): number | null | undefined {
  if (duration != null || start == null || !['completed', 'failed', 'cancelled'].includes(status)) return duration
  return end >= start ? end - start : null
}

export function toolName({ kind, title, summary }: Pick<CallMonitorStepRow, 'kind' | 'title' | 'summary'>): string | null | undefined {
  if (!kinds.has(kind)) return
  // RegExp.test historically coerced the summary, even on partial input rows.
  if (kind === 'mcp') return identifier.test(String(summary)) ? 'MCP · ' + summary : 'MCP'
  if (kind !== 'tool') return kind
  if (title.startsWith('JEV ·')) return 'JEV'
  if (title === '生成图片') return 'imageGeneration'
  if (title === '调用工具') return identifier.test(String(summary)) ? summary : kind
}

// Accept a file read or a simple shell reader, never arbitrary mentions in output.
function skillReads({ kind, summary, status }: Pick<CallMonitorStepRow, 'kind' | 'summary' | 'status'>): string[] {
  if (status !== 'completed' || !summary || !/SKILL\.md/i.test(summary)) return []
  if (kind === 'read') return summary.split('、')
  if (kind !== 'command') return []
  const paths: string[] = []
  for (const match of summary.matchAll(/(?:^|[;&|\n"'])\s*(?:Get-Content|cat|type)\s+(?:(?:-Raw|-LiteralPath|-Path|-Encoding\s+\w+)\s+)*["']?([^"';|\r\n]*?[\\/]SKILL\.md)(?=["'\s;&|]|$)/gi)) {
    paths.push(match[1])
  }
  return paths
}

export function monitorCalls(
  steps: Iterable<CallMonitorStepRow>,
  drafts: Iterable<CallMonitorDraftRow>,
  counts?: { skillTurns: Set<string>; tools: Map<string, number> },
): CallMonitorCallsData {
  const tools = new Map<string, { name: string; count: number; failed: number; timed: number; total: number }>()
  const skills = new Map<string, Set<string>>()
  function use(name: string | undefined, turnId: string): void {
    if (!name || name === '.' || name === '..') return
    let turns = skills.get(name)
    if (!turns) {
      turns = new Set()
      skills.set(name, turns)
    }
    turns.add(turnId)
    counts?.skillTurns.add(turnId)
  }
  for (const step of steps) {
    const name = toolName(step)
    if (!name) continue
    let row = tools.get(name)
    if (!row) {
      row = { name, count: 0, failed: 0, timed: 0, total: 0 }
      tools.set(name, row)
    }
    row.count++
    counts?.tools.set(step.turnId, (counts.tools.get(step.turnId) ?? 0) + 1)
    if (step.status === 'failed') row.failed++
    if (step.durationMs != null) {
      row.total += step.durationMs
      row.timed++
    }
    for (const path of skillReads(step)) {
      const match = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/i.exec(path.trim())
      if (match) use(match[1], step.turnId)
    }
  }
  for (const { turnId, text } of drafts) {
    for (const file of decodeDraft(text).files) {
      if (file.kind === 'skill') use(fileName(file), turnId)
    }
  }
  return {
    tools: Array.from(tools.values(), row => ({
      ...row,
      total: row.timed ? row.total : null,
      average: row.timed ? row.total / row.timed : null,
    })),
    skills: Array.from(skills, ([name, turns]) => ({ name, count: turns.size })),
  }
}

export interface MonitorCallsAccumulator {
  readonly tools: Map<string, { name: string; count: number; failed: number; timed: number; total: number }>
  readonly skills: Map<string, number>
}

export function createMonitorCallsAccumulator(): MonitorCallsAccumulator { return { tools: new Map(), skills: new Map() } }

export function updateMonitorCallsAccumulator(accumulator: MonitorCallsAccumulator, group: CallMonitorCallsData, direction: 1 | -1): void {
    for (const row of group.tools) {
      let target = accumulator.tools.get(row.name)
      if (!target) {
        if (direction < 0) continue
        target = { name: row.name, count: 0, failed: 0, timed: 0, total: 0 }
        accumulator.tools.set(row.name, target)
      }
      target.count += direction * row.count
      target.failed += direction * (row.failed ?? 0)
      target.timed += direction * row.timed
      if (row.total !== null) target.total += direction * row.total
      if (target.count <= 0) accumulator.tools.delete(row.name)
    }
    for (const row of group.skills) {
      const count = (accumulator.skills.get(row.name) ?? 0) + direction * row.count
      if (count > 0) accumulator.skills.set(row.name, count)
      else accumulator.skills.delete(row.name)
    }
  }
export function monitorCallsFromAccumulator({ tools, skills }: MonitorCallsAccumulator): CallMonitorCallsData {
  return {
    tools: [...tools.values()].map(row => ({ ...row, total: row.timed ? row.total : null,
      average: row.timed ? row.total / row.timed : null })),
    skills: [...skills].map(([name, count]) => ({ name, count })),
  }
}

export function mergeMonitorCalls(groups: Iterable<CallMonitorCallsData>): CallMonitorCallsData {
  const accumulator = createMonitorCallsAccumulator()
  for (const group of groups) updateMonitorCallsAccumulator(accumulator, group, 1)
  return monitorCallsFromAccumulator(accumulator)
}

// Count instruction bodies as sent, excluding protocol envelopes and user input.
export function contextLengths(
  blocks: Readonly<Record<string, string>>,
  memory?: CallMonitorMemoryInput | null,
  update = '',
): CallMonitorContextLengths {
  const { fish_memory = '', fish_instructions = '', ...other } = blocks
  return {
    residentChars: update.length + (fish_memory && memory?.residentText ? memory.residentText.length : 0),
    memoryToolChars: fish_memory ? (memory?.memoryGuide ?? fish_memory).length : 0,
    workbenchChars: fish_instructions.length,
    otherChars: Object.values(other).reduce((total, value) => total + value.length, 0),
  }
}

const fields: ReadonlyArray<readonly [CallMonitorContextBlockName, keyof CallMonitorContextLengths]> = [
  ['residentMemory', 'residentChars'],
  ['memoryTools', 'memoryToolChars'],
  ['workbenchInstructions', 'workbenchChars'],
  ['otherTools', 'otherChars'],
]
const average = (sum: number, count: number): number => count ? sum / count : 0
const projectKey = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i

export function monitorContext(
  rows: Iterable<CallMonitorContextRow>,
  metrics: Iterable<CallMonitorProjectContextMetrics>,
): CallMonitorContextData {
  const projects = new Map<string, Mutable<CallMonitorProjectContext>>()
  for (const { projectId, residentChars, budgetChars, truncated, zones } of metrics) {
    if (projectKey.test(projectId)) projects.set(projectId, {
      projectId, residentChars, budgetChars, truncated, zones, turns: 0, injectedResidentChars: 0,
    })
  }
  const blocks: Mutable<CallMonitorContextBlock>[] = fields.map(([name]) => ({
    name, count: 0, totalChars: 0, averageChars: 0, maxChars: 0,
  }))
  let turns = 0, injectedTurns = 0, totalInjectedChars = 0, maxInjectedChars = 0
  for (const row of rows) {
    turns++
    const project = projects.get(row.projectId)
    if (project) {
      project.turns++
      project.injectedResidentChars += row.residentChars
    }
    let total = 0
    for (let i = 0; i < fields.length; i++) {
      const chars = row[fields[i][1]]
      if (!chars) continue
      const block = blocks[i]
      total += chars
      block.count++
      block.totalChars += chars
      block.maxChars = Math.max(block.maxChars, chars)
    }
    if (total) injectedTurns++
    totalInjectedChars += total
    maxInjectedChars = Math.max(maxInjectedChars, total)
  }
  for (const block of blocks) block.averageChars = average(block.totalChars, block.count)
  return {
    budgetChars: EPISODES.maxResidentChars,
    turns, injectedTurns, totalInjectedChars,
    averageInjectedChars: average(totalInjectedChars, injectedTurns),
    maxInjectedChars,
    blocks,
    projects: [...projects.values()],
  }
}
