import { mountMcpPanel } from '../mcp-panel.ts'
import { mountCuaPanel } from '../cua-panel.ts'
import { createSettingsShell, type SettingsShellHandle } from '../settings/shell.ts'
import { mountKeepAwakeCard, mountOwnerAvatarCard, type CompanionPanelHandle } from '../settings/companion-panels.ts'
import { createCompanionSections, type CompanionSectionsHandle } from '../settings/companion-sections.ts'
import { onLocaleChange, t } from '../i18n.ts'
import { providerPanel, type ProviderPanelHostState, type ProviderProject } from './provider-panel.tsx'
import { mountMemorySettings, type MemorySettingsRequest, type MemorySettingsStatus } from './memory-settings.tsx'
import type { MemoryListChunk } from './memory-list.tsx'
import type { MemoryEvidenceView, MemoryListItem } from './algorithms/memory-list.ts'
import { mountMonitor } from './monitor.tsx'
import type {
  CallMonitorContextBlock,
  CallMonitorContextData,
  CallMonitorData,
  CallMonitorProjectContext,
  CallMonitorSkill,
  CallMonitorTool,
  CallMonitorZones,
} from '../../work/call-monitor-types.ts'
import { mountStorageSettings, type StorageSettingsWorkspace } from './storage-settings.tsx'
import { mountAgentRolesSettings, type AgentRolesWorkspace } from './agent-roles-settings.ts'
import { mountQuickDecision, type QuickDecisionRequestInput, type QuickDecisionViewState } from './quick-decision.ts'
import { mountSettledRetentionSettings, type SettledRetentionWorkspace } from './settled-retention-settings.ts'
import type { SettledRetentionUiPolicy } from './algorithms/settled-retention.ts'
import type { TextGeneratorsWorkspace } from './text-generators.tsx'
import type { ThreadLike } from './algorithms/spell-forge-inline.ts'
import { mountSpellbook, type SpellbookWorkspace } from './spellbook.ts'
import { element, get } from './timeline.ts'

declare const globalThis: {
  openWorkSettingsOverlay?: (section?: string) => void
  closeWorkSettingsOverlay?: () => void
}

interface HostBridgeHandler {
  postMessage(message: Record<string, unknown>): Promise<unknown>
}

interface SettingsWindow extends Window {
  readonly webkit?: {
    readonly messageHandlers?: {
      readonly workMcp?: HostBridgeHandler
      readonly workCua?: HostBridgeHandler
      readonly workQuickDecision?: { postMessage(input: QuickDecisionRequestInput): Promise<QuickDecisionViewState> }
      readonly workCompanionSettings?: HostBridgeHandler
    }
  }
}

interface CompanionMeta {
  readonly ok: true
  readonly petName?: string
  readonly sleepDescription?: string
  readonly active?: Record<string, unknown> & { readonly preferences?: boolean }
}

interface WorktreeProject {
  readonly id: string
  readonly name?: string
  readonly path?: string
}

interface WorktreeItem {
  readonly id: string
  readonly projectId: string
  readonly projectName: string
  readonly branch?: string
  readonly path: string
  readonly status: string
  readonly threadCount?: number
  readonly canClean?: boolean
}

interface WorktreeListResult {
  readonly ok: boolean
  readonly worktrees: readonly WorktreeItem[]
  readonly maxSelection?: number
  readonly skippedProjects?: number
  readonly error?: string
}

interface WorktreeFailure {
  readonly id: string
  readonly error: string
}

interface WorktreeCleanResult {
  readonly ok: boolean
  readonly cancelled?: boolean
  readonly removed?: number
  readonly failures?: readonly WorktreeFailure[]
  readonly error?: string
}

export interface WorkSettingsViewState {
  readonly memoryStatus?: MemorySettingsStatus
  readonly revision?: number
  readonly followUpMode?: string
  readonly locale?: string
  readonly noticeLevel?: string
  readonly noticeEnabled?: boolean
  readonly supportsWorktrees?: boolean
  readonly supportsSettlement?: boolean
  readonly settledRetentionDays?: number
  readonly providerSettings?: unknown
  readonly projects: readonly WorktreeProject[]
}

export interface WorkSettingsView {
  readonly ready: boolean
  readonly busy: boolean
  readonly thread?: ThreadLike | null
  readonly state: WorkSettingsViewState
}

export interface WorkSettingsWorkspace extends
  AgentRolesWorkspace,
  StorageSettingsWorkspace,
  SettledRetentionWorkspace,
  TextGeneratorsWorkspace,
  SpellbookWorkspace {
  action(type: string, value?: string | number): void
  view(): WorkSettingsView
  callMonitor(): Promise<unknown>
  memories(input: MemorySettingsRequest | { readonly action: 'list'; readonly offset?: number }): Promise<unknown>
  listWorktrees(): Promise<unknown>
  cleanWorktrees(ids: readonly string[]): Promise<unknown>
}

interface WorktreeChoice {
  readonly tree: WorktreeItem
  readonly box: HTMLInputElement
  readonly button: HTMLButtonElement
}

const WORKTREE_STATUSES = new Set([
  'clean', 'linked', 'running', 'shared', 'draft', 'dirty', 'locked', 'unavailable', 'detached', 'project', 'changed',
])
const WARN_STATUSES = new Set(['dirty', 'unavailable', 'locked', 'running'])
const OK_STATUSES = new Set(['clean', 'linked'])

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] => element(tag, text, className)

export function statusKey(status: string): string {
  return 'settings.worktrees.status.' + (WORKTREE_STATUSES.has(status) ? status : 'other')
}

function requireNode<T extends HTMLElement>(id: string, check: (node: Element | null) => node is T): T {
  const node = get(id)
  if (!check(node)) throw new Error(`Missing settings element: #${id}`)
  return node
}

function queryPanel(dialog: HTMLDialogElement, name: string): HTMLElement | null {
  const node = dialog.querySelector(`[data-panel=${name}]`)
  return node instanceof HTMLElement ? node : null
}

function requirePanel(dialog: HTMLDialogElement, name: string): HTMLElement {
  const node = queryPanel(dialog, name)
  if (!node) throw new Error(`Missing settings panel: ${name}`)
  return node
}

function isElement(node: Element | null): node is HTMLElement { return node instanceof HTMLElement }
function isDialog(node: Element | null): node is HTMLDialogElement { return node instanceof HTMLDialogElement }
function isButton(node: Element | null): node is HTMLButtonElement { return node instanceof HTMLButtonElement }
function isInput(node: Element | null): node is HTMLInputElement { return node instanceof HTMLInputElement }
function isSelect(node: Element | null): node is HTMLSelectElement { return node instanceof HTMLSelectElement }
function isTemplate(node: Element | null): node is HTMLTemplateElement { return node instanceof HTMLTemplateElement }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasNamedProjects(projects: readonly WorktreeProject[]): projects is readonly ProviderProject[] {
  return projects.every(project => typeof project.name === 'string')
}

function normalizeProjects(projects: readonly WorktreeProject[]): readonly ProviderProject[] {
  return hasNamedProjects(projects)
    ? projects
    : projects.map(project => ({ id: project.id, name: project.name ?? '', path: project.path }))
}

function toProviderHostState(state: WorkSettingsViewState): ProviderPanelHostState {
  return hasNamedProjects(state.projects)
    ? { ...state, projects: state.projects }
    : { ...state, projects: normalizeProjects(state.projects) }
}

function isWorktreeItem(value: unknown): value is WorktreeItem {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.projectName === 'string' &&
    typeof value.path === 'string' &&
    typeof value.status === 'string' &&
    (value.branch === undefined || typeof value.branch === 'string') &&
    (value.threadCount === undefined || typeof value.threadCount === 'number') &&
    (value.canClean === undefined || typeof value.canClean === 'boolean')
}

function isWorktreeFailure(value: unknown): value is WorktreeFailure {
  return isRecord(value) && typeof value.id === 'string' && typeof value.error === 'string'
}

function parseWorktreeListResult(raw: unknown): WorktreeListResult | null {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') return null
  const error = typeof raw.error === 'string' ? raw.error : undefined
  if (!raw.ok) return { ok: false, worktrees: [], error }
  if (!Array.isArray(raw.worktrees) || !raw.worktrees.every(isWorktreeItem)) {
    return { ok: false, worktrees: [], error }
  }
  return {
    ok: true,
    worktrees: raw.worktrees,
    ...(typeof raw.maxSelection === 'number' ? { maxSelection: raw.maxSelection } : {}),
    ...(typeof raw.skippedProjects === 'number' ? { skippedProjects: raw.skippedProjects } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

function parseWorktreeCleanResult(raw: unknown): WorktreeCleanResult | null {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') return null
  const failures = Array.isArray(raw.failures) && raw.failures.every(isWorktreeFailure) ? raw.failures : undefined
  return {
    ok: raw.ok,
    ...(typeof raw.cancelled === 'boolean' ? { cancelled: raw.cancelled } : {}),
    ...(typeof raw.removed === 'number' ? { removed: raw.removed } : {}),
    ...(failures ? { failures } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
  }
}

const MONITOR_BLOCK_NAMES = new Set(['residentMemory', 'memoryTools', 'workbenchInstructions', 'otherTools'])
const MEMORY_STRING_KEYS = [
  'id', 'zone', 'topic', 'action', 'body', 'mistake', 'fix', 'updatedAt',
  'person', 'place', 'confirmation', 'projectId', 'project', 'threadId', 'thread', 'sourceRole', 'kind',
] as const

function isCallMonitorTool(value: unknown): value is CallMonitorTool {
  return isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.count === 'number' &&
    typeof value.timed === 'number' &&
    (value.total === null || typeof value.total === 'number') &&
    (value.average === null || typeof value.average === 'number')
}

function isCallMonitorSkill(value: unknown): value is CallMonitorSkill {
  return isRecord(value) && typeof value.name === 'string' && typeof value.count === 'number'
}

function isResidentZoneMetric(value: unknown): boolean {
  return isRecord(value) && typeof value.count === 'number' && typeof value.chars === 'number'
}

function isCallMonitorZones(value: unknown): value is CallMonitorZones {
  return isRecord(value) &&
    isResidentZoneMetric(value.preferences) &&
    isResidentZoneMetric(value.pitfalls) &&
    isResidentZoneMetric(value.workflows) &&
    isRecord(value.episodes) && typeof value.episodes.count === 'number'
}

function isCallMonitorProjectContext(value: unknown): value is CallMonitorProjectContext {
  return isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.residentChars === 'number' &&
    typeof value.budgetChars === 'number' &&
    typeof value.truncated === 'boolean' &&
    typeof value.turns === 'number' &&
    typeof value.injectedResidentChars === 'number' &&
    isCallMonitorZones(value.zones)
}

function isCallMonitorContextBlock(value: unknown): value is CallMonitorContextBlock {
  return isRecord(value) &&
    typeof value.name === 'string' && MONITOR_BLOCK_NAMES.has(value.name) &&
    typeof value.count === 'number' &&
    typeof value.totalChars === 'number' &&
    (value.averageChars === null || typeof value.averageChars === 'number') &&
    typeof value.maxChars === 'number'
}

function isCallMonitorContextData(value: unknown): value is CallMonitorContextData {
  return isRecord(value) &&
    typeof value.budgetChars === 'number' &&
    typeof value.turns === 'number' &&
    typeof value.injectedTurns === 'number' &&
    typeof value.totalInjectedChars === 'number' &&
    (value.averageInjectedChars === null || typeof value.averageInjectedChars === 'number') &&
    typeof value.maxInjectedChars === 'number' &&
    Array.isArray(value.blocks) && value.blocks.every(isCallMonitorContextBlock) &&
    Array.isArray(value.projects) && value.projects.every(isCallMonitorProjectContext)
}

export function parseCallMonitorData(raw: unknown): CallMonitorData {
  if (!isRecord(raw) ||
    !Array.isArray(raw.tools) || !raw.tools.every(isCallMonitorTool) ||
    !Array.isArray(raw.skills) || !raw.skills.every(isCallMonitorSkill)) {
    throw new Error('Monitor unavailable')
  }
  if (raw.context === undefined) return { tools: raw.tools, skills: raw.skills }
  if (!isCallMonitorContextData(raw.context)) throw new Error('Monitor unavailable')
  return { tools: raw.tools, skills: raw.skills, context: raw.context }
}

function isMemoryEvidenceView(value: unknown): value is MemoryEvidenceView {
  return isRecord(value) &&
    (value.quote === undefined || typeof value.quote === 'string') &&
    (value.role === undefined || typeof value.role === 'string')
}

function isMemoryListItem(value: unknown): value is MemoryListItem {
  if (!isRecord(value)) return false
  if (!MEMORY_STRING_KEYS.every(key => value[key] === undefined || typeof value[key] === 'string')) return false
  if (value.date !== undefined && value.date !== null && typeof value.date !== 'string') return false
  if (value.revision !== undefined && typeof value.revision !== 'number') return false
  if (value.steps !== undefined && (!Array.isArray(value.steps) || !value.steps.every(step => typeof step === 'string'))) return false
  if (value.evidence !== undefined && (!Array.isArray(value.evidence) || !value.evidence.every(isMemoryEvidenceView))) return false
  return true
}

export function parseMemoryListChunk(raw: unknown): MemoryListChunk {
  if (!isRecord(raw) || !Array.isArray(raw.items) || !raw.items.every(isMemoryListItem)) {
    throw new Error(t('memories.requestFailed'))
  }
  const nextOffset = raw.nextOffset
  if (nextOffset !== undefined && nextOffset !== null && typeof nextOffset !== 'number') {
    throw new Error(t('memories.requestFailed'))
  }
  return { items: raw.items, nextOffset }
}

function isCompanionMeta(value: unknown): value is CompanionMeta {
  return typeof value === 'object' && value !== null && 'ok' in value && value.ok === true
}

export function createWorkSettings(
  workspace: WorkSettingsWorkspace,
  beforeOpen?: () => void,
  settledRetention?: SettledRetentionUiPolicy,
): { sync(view: WorkSettingsView): void } {
  const hostWindow: SettingsWindow = window
  const entry = requireNode('settings', isButton)
  const dialog = requireNode('workSettings', isDialog)
  const list = requireNode('treeList', isElement)
  const refresh = requireNode('refreshWorktrees', isButton)
  const feedback = requireNode('treeFeedback', isElement)
  const all = requireNode('selectWorktrees', isInput)
  const clean = requireNode('cleanWorktrees', isButton)
  const folderIcon = requireNode('folder-icon', isTemplate)
  const worktreeIcon = requireNode('worktree-icon', isTemplate)
  const noticeSource = requireNode('notice', isSelect)
  let pending = false
  let choices: WorktreeChoice[] = []
  let limit = 0

  const general = requirePanel(dialog, 'general')
  const chat = requirePanel(dialog, 'chat')
  const memoriesPane = requirePanel(dialog, 'memories')
  const providers = providerPanel(requirePanel(dialog, 'providers'), workspace)
  const agentRolesPane = requirePanel(dialog, 'agentRoles')
  const agentRoles = mountAgentRolesSettings(get('agentRolesSettings'), workspace)
  const spellbookPane = queryPanel(dialog, 'spellbook')
  const spellbook = spellbookPane ? mountSpellbook(spellbookPane, workspace, {
    dialog,
    isOpen: () => dialog.open && !spellbookPane.hidden,
  }) : null
  const trees = requirePanel(dialog, 'worktrees')
  const monitorPane = requirePanel(dialog, 'monitor')
  const monitor = mountMonitor(monitorPane, {
    callMonitor: async () => parseCallMonitorData(await workspace.callMonitor()),
    view: () => ({ state: { projects: normalizeProjects(workspace.view().state.projects) } }),
  })
  const storagePane = queryPanel(dialog, 'storage')
  const mcp = requirePanel(dialog, 'mcp')
  const bridge = hostWindow.webkit?.messageHandlers?.workMcp
  if (bridge) {
    mcp.dataset.available = 'true'
    const refreshMcp = mountMcpPanel(mcp, (action: string, input: unknown) => bridge.postMessage({ action, input }))
    mcp.addEventListener('settings-selected', refreshMcp)
  }
  const cua = queryPanel(dialog, 'cua')
  const cuaBridge = hostWindow.webkit?.messageHandlers?.workCua
  if (cua && cuaBridge) {
    cua.dataset.available = 'true'
    const refreshCua = mountCuaPanel(cua, (action: string, input: unknown) => cuaBridge.postMessage({ action, input }))
    cua.addEventListener('settings-selected', refreshCua)
  }
  const quickBridge = hostWindow.webkit?.messageHandlers?.workQuickDecision
  const quickPane = queryPanel(dialog, 'quickDecision')
  const quick = quickBridge && quickPane ? mountQuickDecision(quickPane, input => quickBridge.postMessage(input)) : null
  if (!quickBridge) quickPane?.remove()
  const companionBridge = hostWindow.webkit?.messageHandlers?.workCompanionSettings
  const ownerAvatarHost = get('ownerAvatarHost')
  const keepAwakeHost = get('keepAwakeHost')
  const companionApi = companionBridge ? {
    http: (op: string, input?: unknown, extra?: { readonly expectedRevision?: string }) => companionBridge.postMessage({
      action: 'http', op, input: input ?? {}, ...(extra?.expectedRevision ? { expectedRevision: extra.expectedRevision } : {}),
    }),
    migrationDownload: (exportId: string) => companionBridge.postMessage({ action: 'migrationDownload', id: exportId }),
    migrationInspectPick: () => companionBridge.postMessage({ action: 'migrationInspectPick' }),
    voiceSynthesize: (input: unknown) => companionBridge.postMessage({ action: 'voiceSynthesize', input }),
  } : null
  const companionSections: CompanionSectionsHandle | null = companionApi && companionBridge ? createCompanionSections(dialog, companionApi, {
    mcpRequest: (action: string, input: unknown) => companionBridge.postMessage({ action: 'mcp', op: action, input }),
    cuaRequest: (action: string, input: unknown) => companionBridge.postMessage({ action: 'cua', op: action, input }),
  }) : null
  let ownerAvatarCtrl: CompanionPanelHandle | null = null
  let keepAwakeCtrl: CompanionPanelHandle | null = null
  let shell: SettingsShellHandle | undefined
  const settledRetentionSettings = mountSettledRetentionSettings(get('settledRetentionGroup'), workspace, settledRetention)
  function memoriesRequest(input: { readonly action: 'list'; readonly offset?: number }): Promise<MemoryListChunk>
  function memoriesRequest(input: MemorySettingsRequest): Promise<unknown>
  function memoriesRequest(
    input: MemorySettingsRequest | { readonly action: 'list'; readonly offset?: number },
  ): Promise<unknown> {
    const result = workspace.memories(input)
    return input.action === 'list' ? result.then(parseMemoryListChunk) : result
  }
  const memorySettings = mountMemorySettings(requireNode('memorySettings', isElement), {
    memories: memoriesRequest,
    view: () => workspace.view(),
  })
  const storageSettings = mountStorageSettings(
    requireNode('storageSettings', isElement),
    workspace,
    section => shell?.open(section),
    section => queryPanel(dialog, section)?.dataset.available === 'true',
  )
  function applyCompanionMeta(meta: unknown): void {
    if (!isCompanionMeta(meta) || !companionApi) return
    shell?.setCompanionName(typeof meta.petName === 'string' ? meta.petName : '')
    const active = meta.active ?? {}
    if (ownerAvatarHost) {
      ownerAvatarHost.hidden = !active.preferences
      if (active.preferences && !ownerAvatarCtrl) {
        ownerAvatarCtrl = mountOwnerAvatarCard(ownerAvatarHost, companionApi)
      }
    }
    if (keepAwakeHost) {
      keepAwakeHost.hidden = !active.preferences
      if (active.preferences && !keepAwakeCtrl) {
        keepAwakeCtrl = mountKeepAwakeCard(keepAwakeHost, companionApi, {
          sleepDescription: typeof meta.sleepDescription === 'string' ? meta.sleepDescription : '',
        })
      }
    }
    companionSections?.sync(active)
    shell?.sync()
  }
  async function refreshCompanionMeta(): Promise<unknown> {
    if (!companionBridge) return null
    try {
      const meta = await companionBridge.postMessage({ action: 'meta' })
      applyCompanionMeta(meta)
      return meta
    } catch { return null }
  }
  shell = createSettingsShell({
    entry, dialog,
    beforeOpen() {
      beforeOpen?.()
      void refreshCompanionMeta()
    },
    onSelect(id: string, requested?: string) {
      providers.show(id === 'providers', requested)
      agentRoles.show(id === 'agentRoles')
      spellbook?.show(id === 'spellbook')
      quick?.show(id === 'quickDecision')
      memorySettings.show(id === 'memories')
      monitor.show(id === 'monitor')
      storageSettings.show(id === 'storage')
      if (id === 'general') {
        void ownerAvatarCtrl?.load()
        void keepAwakeCtrl?.load()
      } else companionSections?.select(id)
      if (id === 'worktrees') void scan()
    },
    afterClose() {
      settledRetentionSettings.reset()
      companionSections?.stopPreview()
      providers.show(false)
      spellbook?.show(false)
      memorySettings.show(false)
      quick?.show(false)
      monitor.show(false)
      storageSettings.show(false)
      if (document.documentElement.dataset.settingsOverlay === 'true') {
        delete document.documentElement.dataset.settingsOverlay
        companionBridge?.postMessage({ action: 'closeOverlay' }).catch(() => {})
        return
      }
      const menu = requireNode('menu', isButton)
      const create = requireNode('new', isButton)
      const target = entry.offsetWidth && !entry.disabled ? entry : menu.offsetWidth ? menu : create
      target.focus({ preventScroll: true })
    },
  })
  globalThis.openWorkSettingsOverlay = section => {
    document.documentElement.dataset.settingsOverlay = 'true'
    const openNow = (): void => {
      if (document.documentElement.dataset.settingsOverlay !== 'true') return
      shell?.open(section || undefined)
    }
    if (companionBridge) void refreshCompanionMeta().finally(openNow)
    else openNow()
  }
  globalThis.closeWorkSettingsOverlay = () => {
    if (shell?.isOpen()) shell.close()
    else delete document.documentElement.dataset.settingsOverlay
  }
  dialog.addEventListener('close', () => {
    if (document.documentElement.dataset.settingsOverlay === 'true') {
      delete document.documentElement.dataset.settingsOverlay
      companionBridge?.postMessage({ action: 'closeOverlay' }).catch(() => {})
    }
  })
  void refreshCompanionMeta()
  const rawLanguage = get('settingsLanguage')
  const language = isSelect(rawLanguage) ? rawLanguage : null
  language?.addEventListener('change', () => workspace.action('setLocale', language.value))
  const notice = requireNode('settingsNotice', isSelect)
  const noticeGroup = get('noticeSettingsGroup')
  let syncedMemoryStatus: MemorySettingsStatus | undefined
  let syncedMemoryRevision: number | undefined
  function syncNoticeOptions(): void {
    const selected = notice.value
    notice.replaceChildren(...Array.from(noticeSource.options, option => option.cloneNode(true)))
    if (selected) notice.value = selected
  }
  syncNoticeOptions()
  onLocaleChange(syncNoticeOptions)
  notice.addEventListener('change', () => workspace.action('setNotice', notice.value))
  const mode = requireNode('followUpMode', isSelect)
  mode.addEventListener('change', () => workspace.action('setFollowUpMode', mode.value))
  const followUpSetting = requireNode('followUpSetting', isElement)
  const treeCount = requireNode('treeCount', isElement)
  const selectWorktreesLabel = requireNode('selectWorktreesLabel', isElement)

  function sync(view: WorkSettingsView): void {
    const { ready, busy, state } = view
    if (state.memoryStatus !== syncedMemoryStatus || state.revision !== syncedMemoryRevision) {
      syncedMemoryStatus = state.memoryStatus
      syncedMemoryRevision = state.revision
      memorySettings.syncStatus(state.memoryStatus, state.revision)
    }
    followUpSetting.hidden = !state.followUpMode
    mode.disabled = !ready || busy
    mode.value = state.followUpMode || 'steer'
    if (language) {
      language.value = state.locale || 'system'
      language.disabled = !ready || busy
    }
    notice.value = state.noticeLevel || 'off'
    notice.disabled = !ready || busy
    if (noticeGroup) noticeGroup.hidden = !state.noticeEnabled
    settledRetentionSettings.sync({ ready, busy, state })
    general.dataset.available = 'true'
    chat.dataset.available = String(Boolean(chat.querySelector(':scope > .prefs-group:not([hidden])')))
    memoriesPane.dataset.available = String(Boolean(ready))
    agentRolesPane.dataset.available = String(Boolean(ready))
    if (spellbookPane) spellbookPane.dataset.available = String(Boolean(ready))
    trees.dataset.available = String(Boolean(state.supportsWorktrees && ready))
    monitorPane.dataset.available = String(Boolean(ready))
    if (storagePane) storagePane.dataset.available = String(Boolean(ready))
    if (quick && quickPane) quickPane.dataset.available = String(Boolean(ready))
    providers.sync(ready, toProviderHostState(state))
    spellbook?.sync(view)
    shell?.sync()
  }

  function controls(): void {
    const count = choices.filter(item => item.box.checked).length
    const maximum = Math.min(limit, choices.length)
    all.indeterminate = count > 0 && count < maximum
    all.checked = count > 0 && count === maximum
    all.disabled = pending || !choices.length
    clean.disabled = pending || !count
    clean.textContent = count ? t('settings.worktrees.cleanSelectedCount', { count }) : t('settings.worktrees.cleanSelected')
    refresh.disabled = pending
    list.setAttribute('aria-busy', String(pending))
    for (const { box, button } of choices) {
      box.disabled = pending || (!box.checked && count >= maximum)
      button.disabled = pending
    }
    sync(workspace.view())
  }

  function row(tree: WorktreeItem): HTMLDivElement {
    const item = el('div', '', 'tree-row')
    const box = el('input')
    box.type = 'checkbox'
    const details = el('div', '', 'tree-info')
    const branch = el('strong', tree.branch || t('settings.worktrees.detachedHead'), 'truncate')
    branch.title = branch.textContent ?? ''
    details.append(branch, el('span', tree.path, 'tree-path'))
    const state = el('div', '', 'tree-state')
    const tone = WARN_STATUSES.has(tree.status) ? 'is-warn' : OK_STATUSES.has(tree.status) ? 'is-ok' : ''
    state.append(
      el('span', t(statusKey(tree.status)), 'cf-pill ' + tone),
      el('small', tree.threadCount ? t('settings.worktrees.threadCount', { count: tree.threadCount }) : t('settings.worktrees.noThreads')),
    )
    const button = el('button', t('settings.worktrees.clean'), 'cf-btn is-ghost is-sm')
    const name = [tree.projectName, branch.textContent, tree.path].join(' · ')
    box.setAttribute('aria-label', name)
    button.setAttribute('aria-label', t('settings.worktrees.clean') + ' ' + name)
    box.disabled = button.disabled = !tree.canClean
    if (tree.canClean) {
      choices.push({ tree, box, button })
      box.addEventListener('change', controls)
      button.addEventListener('click', () => { void remove([tree]) })
    }
    item.append(box, details, state, button)
    return item
  }

  function renderList({ worktrees, maxSelection, skippedProjects }: WorktreeListResult): void {
    const groups = new Map<string, WorktreeItem[]>()
    const content = document.createDocumentFragment()
    const projects = workspace.view().state.projects
    for (const tree of worktrees) {
      const bucket = groups.get(tree.projectId)
      if (bucket) bucket.push(tree)
      else groups.set(tree.projectId, [tree])
    }
    for (const [projectId, groupTrees] of groups) {
      const firstTree = groupTrees[0]
      if (!firstTree) continue
      const group = el('section', '', 'tree-group')
      const title = el('h2')
      const name = firstTree.projectName
      const repeated = projects.some(item => item.name === name && item.id !== projectId)
      title.title = projects.find(p => p.id === projectId)?.path || name
      title.append(
        folderIcon.content.cloneNode(true),
        el('span', repeated ? title.title : name, 'truncate'),
        el('small', String(groupTrees.length)),
      )
      group.append(title, ...groupTrees.map(row))
      content.append(group)
    }
    if (!worktrees.length) {
      const empty = el('div', '', 'trees-empty')
      empty.append(
        worktreeIcon.content.cloneNode(true),
        el('strong', t('settings.worktrees.empty')),
        el('span', t('settings.worktrees.emptyHint')),
      )
      content.append(empty)
    }
    if (skippedProjects) feedback.append(el('div', t('settings.worktrees.skippedProjects', { count: skippedProjects }), 'tree-warning'))
    limit = maxSelection ?? choices.length
    selectWorktreesLabel.textContent = choices.length > limit
      ? t('settings.worktrees.selectFirst', { limit }) : t('settings.worktrees.selectAll')
    treeCount.textContent = t('settings.worktrees.count', { total: worktrees.length, cleanable: choices.length })
    list.replaceChildren(content)
  }

  // The native host issues fresh IDs for each scan. A cancelled confirmation
  // keeps them valid, all other outcomes require a fresh inventory.
  async function scan(keepFeedback = false): Promise<void> {
    if (!dialog.open || pending) return
    const scrollTop = keepFeedback ? list.scrollTop : 0
    pending = true
    choices = []
    if (!keepFeedback) feedback.replaceChildren()
    treeCount.textContent = t('settings.worktrees.checking')
    list.replaceChildren(el('div', t('settings.worktrees.loading'), 'trees-empty'))
    controls()
    const result = parseWorktreeListResult(await workspace.listWorktrees())
    pending = false
    if (dialog.open) {
      if (result?.ok) renderList(result)
      else {
        treeCount.textContent = ''
        list.replaceChildren(el('div', result?.error || t('settings.worktrees.readFailed'), 'trees-empty tree-warning'))
      }
      list.scrollTop = scrollTop
    }
    controls()
  }

  async function remove(selectedTrees: readonly WorktreeItem[]): Promise<void> {
    if (pending || !dialog.open || !selectedTrees.length) return
    pending = true
    const progressNotice = el('div', t('settings.worktrees.processing', { count: selectedTrees.length }))
    feedback.prepend(progressNotice)
    controls()
    const result = parseWorktreeCleanResult(await workspace.cleanWorktrees(selectedTrees.map(tree => tree.id)))
    pending = false
    progressNotice.remove()
    if (result?.cancelled || !dialog.open) { controls(); return }
    feedback.replaceChildren()
    if (result?.ok) {
      if (result.removed) feedback.append(el('div', t('settings.worktrees.cleaned', { count: result.removed }), 'tree-success'))
      const names = new Map(selectedTrees.map(tree => [tree.id, tree.projectName + ' / ' + (tree.branch || tree.path)]))
      for (const failure of result.failures ?? []) {
        feedback.append(el('div', (names.get(failure.id) || t('settings.worktrees.title')) + ' · ' + failure.error, 'tree-warning'))
      }
    } else feedback.append(el('div', result?.error || t('settings.worktrees.cleanFailed'), 'tree-warning'))
    await scan(true)
  }

  all.addEventListener('change', () => {
    choices.forEach(({ box }, index) => { box.checked = all.checked && index < limit })
    controls()
  })
  clean.addEventListener('click', () => { void remove(choices.filter(item => item.box.checked).map(item => item.tree)) })
  refresh.addEventListener('click', () => { void scan() })
  return { sync }
}
