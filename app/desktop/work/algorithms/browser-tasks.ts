import type { InteractionStepInput } from './jev-policy.ts'

export interface BrowserTaskTarget {
  kind?: string
  port?: number
  path?: string
  protocol?: string
}

export interface BrowserTaskCommand {
  operation?: string
  tabId?: string | null
  url?: string
  target?: BrowserTaskTarget | string
  reuseExistingTab?: boolean
  keepTab?: boolean
  includeImage?: boolean
  returnScreenshot?: boolean
  action?: string
  paths?: readonly string[]
  tasks?: readonly unknown[]
  steps?: readonly InteractionStepInput[]
  text?: string
  locator?: string
  selector?: string
  key?: string
  clear?: boolean
  values?: readonly string[]
  timeoutMs?: number
  urlIncludes?: string
  goal?: string
  doneWhen?: string
  constraints?: readonly string[]
  allowWrite?: boolean
  maxSteps?: number
  inputs?: Readonly<Record<string, string>>
  parallelTask?: boolean
}

export interface BrowserTaskInput extends BrowserTaskCommand {
  id?: unknown
  dependsOn?: unknown
}

export interface BrowserTaskEntry {
  id: string
  dependsOn: string[]
  command: BrowserTaskCommand
}

const parallelOperations = new Set(['open', 'navigate', 'act', 'execute', 'snapshot', 'wait_for'])

// Check the complete graph before issuing any command. Client task names are
// correlation labels only. They never select the host session or a browser tab.
export function browserTasks(
  tasks: unknown,
  validate: (command: BrowserTaskCommand) => void,
): Map<string, BrowserTaskEntry> {
  if (!Array.isArray(tasks) || !tasks.length) throw Error('Expected independent browser tasks')
  const byId = new Map<string, BrowserTaskEntry>()
  const entries = tasks.map((item: BrowserTaskInput | null | undefined) => {
    const { id, dependsOn = [], ...command } = item ?? {}
    if (typeof id !== 'string' || !id.trim() || byId.has(id) || !Array.isArray(dependsOn)) {
      throw Error('Invalid or duplicate browser task ID')
    }
    if (!parallelOperations.has(command.operation ?? '') ||
        command.includeImage || command.returnScreenshot || command.action === 'upload' || command.paths || command.tasks) {
      throw Error('Use a single browser command for this operation')
    }
    const envTarget = typeof command.target === 'object' && command.target !== null && command.target.kind === 'environment-port'
    const opensFreshTab = command.operation === 'open' ||
      (command.operation === 'execute' && (typeof command.url === 'string' || envTarget) && !command.tabId)
    if (opensFreshTab) {
      if (command.tabId != null || command.reuseExistingTab === true) throw Error('Parallel open requires a new tab')
      command.reuseExistingTab = false
    } else if (!command.tabId) throw Error('Specify an explicit tabId for each task')
    validate(command)
    const entry: BrowserTaskEntry = { id, dependsOn, command }
    byId.set(id, entry)
    return entry
  })
  const checked = new Set<string>(), visiting = new Set<string>()
  function visit(id: string): void {
    if (checked.has(id)) return
    const entry = byId.get(id)
    if (visiting.has(id) || !entry) throw Error('Invalid browser task dependency')
    visiting.add(id)
    for (const parent of entry.dependsOn) visit(parent)
    visiting.delete(id)
    checked.add(id)
  }
  for (const { id } of entries) visit(id)
  return byId
}
